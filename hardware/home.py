#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""The program at home: it connects your devices to a hub that runs somewhere else.

    python3 hardware/home.py https://YOUR-HUB CODE     # the first time; the code is on the Hardware tab
    python3 hardware/home.py                           # from then on

It only connects outward, so nothing has to be opened in your router. It finds sensors through your
MQTT server, in your Wi-Fi, over Modbus and in Home Assistant and, if you agree, tells the hub their names. You then add the ones you want in the app, and
only their readings are sent. The hub cannot add an output: you choose and approve switches on this computer, with
--add switches. See DEVICES.md, "The program at home".
"""
import argparse
import getpass
import http.client
import json
import os
import re
import shutil
import socket
import sys
import threading
import time
import types
import urllib.error
import urllib.request

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import devices as approved  # noqa: E402
import eg_node  # noqa: E402
from devices import yes_or_no  # noqa: E402
from eg_devices import DeviceError, clean, fingerprint, hidden  # noqa: E402
from eg_find import TOPICS, Finder  # noqa: E402
from eg_mqtt import Mqtt, check_settings  # noqa: E402
from eg_sources import SOURCES  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
DRIVERS = os.path.join(HERE, "drivers")
WAITING = ".next"          # devices.json with new switches, until they are approved
LONGEST_NAME = 120
MOST_FOUND = 200           # sensors offered to the hub
FOUND_BYTES = 20 * 1024    # a whole message may have 32 KiB
DEVICE_BYTES = 8 * 1024    # besides, for the names of their devices and the like
AGAIN_SECONDS = 10         # before an unanswered list is sent again
EMPTY_SECONDS = 30         # after the start, before an empty list means that there is nothing
CLOSE_SECONDS = 3          # for the sources to end
LOOK_SECONDS = 5           # between looks at what devices say about themselves
MQTT_MORE = "You can use them through devices.json: see DEVICES.md"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """The code goes to the address that was typed and nowhere else."""

    def redirect_request(self, *args):
        return None


def write_private(path, text):
    """In one step, and readable by this user only (on Windows, as private as its folder)."""
    if os.path.lexists(path + ".new"):
        os.unlink(path + ".new")  # left by a start that was cut off
    fd = os.open(path + ".new", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with open(fd, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(path + ".new", path)


def pair(url, code, name):
    """Swap the one-time code for this program's own key. Returns the text of node.env."""
    url = url.rstrip("/")
    if not re.fullmatch(r"https?://[!-~]+", url):
        raise DeviceError("the hub's address must begin with https://")
    node = eg_node.Node(url, "-", "-")  # refuses plain http, except on this computer
    # Plain http is only for this computer, so it goes through no proxy.
    opener = urllib.request.build_opener(NoRedirect, urllib.request.HTTPSHandler(context=node.tls) if node.tls else urllib.request.ProxyHandler({}))
    request = urllib.request.Request(url + "/api/node/v1/pair", data=json.dumps({"code": code, "name": name}).encode(), method="POST",
                                     headers={"Content-Type": "application/json", "User-Agent": eg_node.AGENT})
    try:
        with opener.open(request, timeout=20) as response:
            reply = json.loads(response.read(65536))
    except urllib.error.HTTPError as e:
        e.close()
        if e.code in (301, 302, 303, 307, 308):
            raise DeviceError("the hub is at another address. Copy the line from the Hardware tab again")
        if e.code == 429:
            raise DeviceError("too many wrong codes were tried. Wait a few minutes")
        raise DeviceError("the hub did not accept the code (HTTP %d). A code works once, for 10 minutes: make a new one on the Hardware tab" % e.code)
    except (OSError, ValueError, RecursionError, http.client.HTTPException) as e:
        if "CERTIFICATE_VERIFY_FAILED" in str(e):
            raise DeviceError("this program does not know the hub's certificate. Is the address right? For an address in your home network, download the program again from the Hardware tab: the certificate comes with it")
        raise DeviceError("cannot reach the hub: %s" % clean(str(e) or type(e).__name__)[:200])
    values = [reply.get(k) if isinstance(reply, dict) else None for k in ("node", "key")]
    if not all(isinstance(v, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,200}", v) for v in values):
        raise DeviceError("the hub's answer is not in order")
    return "EG_URL=%s\nEG_NODE_ID=%s\nEG_NODE_KEY=%s\n" % (url, *values)


def possible(number):
    number = float(number)
    if not abs(number) <= 1e9:
        raise ValueError("not a possible reading")
    return number


class Home:
    """Offers the sensors that were found, and reads the ones that the owner has added in the app."""

    def __init__(self, share, log=eg_node.log):
        self.share, self.log = share, log
        self.finder, self.mqtt, self.lock = Finder(), None, threading.Lock()
        self.offered, self.confirmed, self.sent_at, self.turn = {}, None, None, True
        self.found, self.told, self.started = [], False, time.monotonic()
        self.looked, self.picked, self.readings, self.left_out = 0, None, {}, {}  # picked: None until the hub has said it
        self.readable, self.rest, self.first = {}, [], 0  # first: whose reading goes first into the next message
        self.failing, self.odd = set(), {}  # sources whose list failed the last time, and what was wrong with their sensors
        self.sources, self.lists = {}, {"": []}  # of the modules in eg_sources.py, by their KEY; "" is MQTT

    def feed(self, topic, payload):
        with self.lock:
            return self.finder.feed(topic, payload)

    def look(self):
        """What can be offered now, by name."""
        with self.lock:
            heard = self.finder.fresh()
        news = heard is not None and self.look_at("", lambda: self.finder.results(heard))  # without the lock, so that messages go on arriving
        if heard is not None and not news:
            self.finder.news = True  # look at it again
        for key, source in self.sources.items():
            news = self.look_at(key, source.results) or news
        if news:
            self.offer([f for found in self.lists.values() for f in found])

    def look_at(self, key, results):
        """Is there a new list? A source that fails doesn't hide what the others have found."""
        try:
            found = results()
            if found is not None:
                self.lists[key] = [f for f in (self.checked(key, f) for f in found) if f] if key else found
        except Exception as e:
            if key not in self.failing:
                self.failing.add(key)
                self.log("[home] %s: %s" % (key or "MQTT", clean(str(e) or type(e).__name__)[:200]))
            return False
        if key in self.failing:
            self.failing.remove(key)
            self.log("[home] %s works again" % (key or "MQTT"))
        return found is not None

    def checked(self, key, f):
        """What a source found, or None if it does not keep to eg_sources.py."""
        if isinstance(f, dict) and "problem" in f:
            return dict(f, source=key)
        if not isinstance(f, dict) or not all(isinstance(f.get(k), str) for k in ("name", "label", "unit")) or f.get("type") not in ("number", "boolean") or f.get("output") is not False:
            problem = "a sensor that is not described in full"
        elif not f["name"].startswith(key + ":") or len(f["name"].encode("utf-16-le", "replace")) > 2 * LONGEST_NAME or f["name"] != f["name"].strip() or any(hidden(c) for c in f["name"]):
            problem = "a sensor with a name that the hub does not take"
        else:
            return dict({k: v for k, v in f.items() if k not in ("device", "class") or isinstance(v, str)}, source=key, label=f["label"][:60], unit=f["unit"][:12])
        if problem not in self.odd.setdefault(key, set()):
            self.odd[key].add(problem)
            self.log("[home] %s: left out %s: %s" % (key, problem, clean(str(f))[:200]))
        return None

    def offer(self, found):
        """Make the list for the hub. Picked ones go first, and are read also if they don't fit. Then the sources take turns, so that
        a large one leaves room for the others, and what one doesn't need goes to them."""
        self.found, picked = found, set(self.picked or ())
        good, count = [], {}
        for f in found:
            if "problem" not in f and not f["output"] and len(f["name"]) <= LONGEST_NAME:
                source, turn = f.get("source", ""), 0
                if f["name"] not in picked:
                    turn = count[source] = count.get(source, 0) + 1
                good.append((turn, f))
        good = [f for _, f in sorted(good, key=lambda pair: pair[0])]
        offered, size = {}, 0
        for f in good:
            size += len(json.dumps(self.public(f))) + 2
            if len(offered) == MOST_FOUND or size > FOUND_BYTES:
                break
            offered[f["name"]] = f
        # A reading is made anew if the device now describes it in another way.
        readable = {f["name"]: f for f in good if f["name"] in offered or f["name"] in picked}
        self.readings = {name: r for name, r in self.readings.items() if name in readable and readable[name] == self.readable.get(name)}
        self.offered, self.readable, self.rest = offered, readable, [f for f in good if f["name"] not in readable]
        self.tell_left_out()

    def tell_left_out(self):
        """Say what didn't fit and how to get it, for each source, and again only if it became more."""
        if self.picked is None:
            return  # what the hub is about to name goes first
        more = dict({source.KEY: getattr(source, "MORE", "") for source in SOURCES}, **{"": MQTT_MORE})
        for key in sorted({f.get("source", "") for f in self.rest}):
            labels = [clean(f["label"]) for f in self.rest if f.get("source", "") == key]
            if len(labels) > self.left_out.get(key, 0):
                self.left_out[key] = len(labels)
                self.log("[home] the list for the hub is full. Left out from %s: %s%s. %s" % (
                    key or "MQTT", ", ".join(labels[:3]), " and %d more" % (len(labels) - 3) if len(labels) > 3 else "", more.get(key, "")))

    @staticmethod
    def public(f):
        return {k: f[k] for k in ("name", "label", "unit", "type")}

    def listed(self):
        """The list for the hub, with the device of each sensor and what an on/off one stands for, as far as there is room. Both only say how the dashboard begins."""
        out, room = [], DEVICE_BYTES
        for f in self.offered.values():
            more = {"device": clean(f.get("device") or "")[:40].strip(), "class": f.get("class") if f["type"] == "boolean" else None}
            more = {k: v for k, v in more.items() if v}
            room -= len(json.dumps(more))
            out.append(dict(self.public(f), **more) if room >= 0 else self.public(f))
        return out

    def value(self, name):
        """What is sent for this name: the reading, or [reading, its age] if it is not from just now."""
        f = self.readable[name]
        if f.get("source"):
            value, age = self.sources[f["source"]].value(name)
            if f["type"] == "number" and (isinstance(value, bool) or not isinstance(value, (int, float))):
                raise ValueError("not a number")
            if f["type"] == "boolean" and not isinstance(value, bool):
                raise ValueError("neither on nor off")
        else:
            s = f["settings"]
            if name not in self.readings:
                self.readings[name] = self.mqtt.reading(s["value"], [s.get("online"), s.get("online_too")], s["stale_after"])
            reading = self.readings[name]
            value = reading.one_of(s["on"], s["off"]) if f["type"] == "boolean" else reading.number()
            age = reading.source.age
        return eg_node.with_age(value if f["type"] == "boolean" else possible(value), age)

    # -- called by eg_node.Node for each message and each signed reply ------- #

    def outgoing(self):
        if not self.share:
            return {}  # without any source, the hub hears that too: the last one may have been removed
        now = time.monotonic()
        if not self.looked or not self.offered or now - self.looked >= LOOK_SECONDS:
            self.looked = now
            self.look()
        readings = {}
        listed = self.listed()
        # An unanswered list waits, so that one that the hub refuses cannot keep the connection down.
        # Just after the start, an empty list only means that the devices have not been heard yet.
        due = listed != self.confirmed and (listed or self.told or now - self.started >= EMPTY_SECONDS) and (self.sent_at is None or now - self.sent_at >= AGAIN_SECONDS)
        self.turn = not (due and self.turn)  # after a list, readings have their turn
        if not self.turn:
            self.sent_at = now
            self.told = True
            return {"found": listed}  # without readings, or the message could be too long
        picked, size = self.picked or [], 0
        first = self.first if self.first < len(picked) else 0
        self.first = 0
        for i in list(range(first, len(picked))) + list(range(first)):
            name = picked[i]
            if name in self.readable:
                try:
                    value = self.value(name)
                except Exception:  # a device can send anything
                    continue  # left out, so the hub shows it as not reporting
                size += len(json.dumps([name, value])) + 2
                if size > FOUND_BYTES:
                    self.first = i  # the others have their turn in the next message
                    break
                readings[name] = value
        return {"readings": readings}  # also when it is empty: the hub then answers with what was picked

    def incoming(self, reply, sent):
        """`sent` is what outgoing() gave for the message that this answers."""
        if not self.share:
            return
        if "found" in sent:
            self.confirmed, self.sent_at = sent["found"], None
        elif reply.get("find") is True:
            self.confirmed = None
        picked = reply.get("picked")
        if isinstance(picked, list):
            picked = [name for name in picked[:MOST_FOUND] if isinstance(name, str) and len(name) <= LONGEST_NAME]
            new = [name for name in picked if name not in (self.picked or ())]
            first = self.picked is None
            self.picked = picked
            if any(name not in self.offered for name in new):
                self.offer(self.found)  # after a restart, it may have been cut off
            elif first:
                self.tell_left_out()
            if new:
                self.log("[home] now sending: %s" % ", ".join(clean(name) for name in new))


def ask(question, check=lambda answer: answer):
    return approved.ask(question, check)


def reach(server, folder, log):
    client = Mqtt(server, folder, log)
    good, problem = client.wait(8), client.problem
    client.close()
    return good, problem


def set_up_mqtt(folder):
    """Ask for the MQTT server until it answers. None if there is none."""
    while True:
        answer = ask("\nAddress of your MQTT server, such as 192.168.1.10 (empty if you have none): ")
        if not answer:
            return None
        try:
            server = approved.server_from(answer)
            good, problem = reach(server, folder, lambda line: None)
            if not good and ("password" in problem or "not allowed" in problem):
                server["username"] = ask("User name for the MQTT server: ")
                write_private(os.path.join(folder, "mqtt-password.txt"), getpass.getpass("Password (it is not shown): ") + "\n")
                server["password_file"] = "mqtt-password.txt"
                good, problem = reach(server, folder, lambda line: None)
        except (OSError, ValueError) as e:
            good, problem = False, str(e)
        if good:
            return server
        print("  That did not work: %s" % problem)


def set_up(folder):
    """The questions of the first start. Returns what is kept in home.json."""
    server = set_up_mqtt(folder)
    switches = look_for_mqtt(server, folder) if server else []
    settings = {"mqtt": server, "share": False}
    for source in SOURCES:
        settings[source.KEY] = source.set_up(folder, ask, None)
        if settings[source.KEY] is not None:
            source.check_settings(settings[source.KEY])  # before it is kept
    ask_to_share(settings)
    if switches:
        print("\nSwitches found too: %d. The hub can't add those. To choose and approve them on this computer, start this program once with --add switches" % len(switches))
    return settings


def ask_to_share(settings):
    if not settings["share"] and any(settings.get(key) for key in ["mqtt"] + [source.KEY for source in SOURCES]):
        print("\nThe hub needs the names of the sensors, so that you can choose in the app. No reading is sent before you add it there.")
        settings["share"] = ask("Send the names of the sensors found, now and later, to your hub? (yes or no): ", yes_or_no)


def set_up_more(settings, folder, wanted):
    """The questions of one source, for --add."""
    for source in SOURCES:
        if source.KEY == wanted:
            settings[source.KEY] = source.set_up(folder, ask, in_order(source, settings))
            if settings[source.KEY] is not None:
                source.check_settings(settings[source.KEY])  # before it is kept
    ask_to_share(settings)


def add_switches(settings, folder):
    """Choose switches and approve them, both here. They come into devices.json, beside what it has. Until a yes, that file
    stays as it is and the new one waits beside it, so that the program can be closed at any moment."""
    out = os.path.join(folder, "devices.json")
    before = approved.read_file(out) if os.path.lexists(out) else None
    old = approved.parse(before, "devices.json") if before is not None else None
    if old is not None:
        approved.look_at(before, out, DRIVERS)  # it must be in order before something is added
    found, servers = [], {}
    for source in ([types.SimpleNamespace(KEY="mqtt", switches=mqtt_switches)] if settings.get("mqtt") else []) + list(SOURCES):
        if hasattr(source, "switches"):
            try:
                more, server = source.switches(settings["mqtt"] if source.KEY == "mqtt" else in_order(source, settings), folder, ask)
            except (OSError, ValueError) as e:  # the others can still be used
                print("%s is left out: %s" % (source.KEY, clean(str(e) or type(e).__name__)))
                continue
            found, servers = found + more, dict(servers, **server)
    there = [approved.switch_of(d["driver"], d.get("settings", {})) for d in (old or {"devices": []})["devices"]]
    news = [f for f in found if approved.switch_of(f["driver"], f["settings"]) not in there]
    if not news:
        print("\nNo switches found%s." % (" that are not in devices.json already" if found else ""))
        return
    print("\nThe switches:")
    text, chosen = approved.pick(news, servers, "", old)
    real = os.path.realpath(out)  # it may be a link

    def wait():
        write_private(real + WAITING, text)
        if before is not None:
            shutil.copymode(real, real + WAITING)
    try:
        wait()
        done = not approved.approve(text.encode("utf-8"), out, DRIVERS)
        if done:
            wait()  # this program may have been started a second time meanwhile, and that took the file away
    finally:
        settle(out)
    if done:
        print()
        approved.tell(chosen)
        print("In the app, open the Hardware tab of your project (Live hardware): it offers to add those that the project does not have yet.\n"
              "If the project has an output with one of these keys already, that one now switches this device too.")


def settle(out):
    """End what add_switches began, also if the program was closed or the power failed meanwhile. With a yes, approved.json has
    the fingerprint of the file that waits, and that takes its place. Without one, it goes."""
    real = os.path.realpath(out)
    if not os.path.lexists(real + WAITING):
        return
    try:
        wanted = approved.parse(approved.read_file(approved.approval_path(out)), "approved.json")
        yes = isinstance(wanted, dict) and wanted.get("devices") == fingerprint(approved.read_file(real + WAITING))
    except DeviceError:  # there is no approval, or it is damaged
        yes = False
    if yes:
        os.replace(real + WAITING, real)
    else:
        os.unlink(real + WAITING)


def mqtt_switches(server, folder, ask):
    return look_for_mqtt(server, folder), {"mqtt": server}


def look_for_mqtt(server, folder):
    """Print what is there. Returns the switches."""
    finder = Finder()
    client = Mqtt(server, folder, print, finder.feed)
    for topic in TOPICS:
        client.subscribe(topic)
    print("Looking for devices ...", flush=True)
    client.wait(8)
    time.sleep(6)
    client.close()
    found = finder.results()
    sensors = [f for f in found if "problem" not in f and not f["output"]]
    for f in sensors:
        print("  %s%s" % (f["label"], " (%s)" % f["unit"] if f["unit"] else ""))
    for f in found:
        if "problem" in f:
            print("  not usable: %s: %s" % (f["label"], f["problem"]))
    if not sensors:
        print("No sensors found yet. They are added when they appear.")
    return [f for f in found if "problem" not in f and f["output"]]


def read_settings(path):
    with open(path, encoding="utf-8") as fh:
        settings = json.load(fh)
    if not isinstance(settings, dict) or not isinstance(settings.get("share"), bool):
        raise ValueError("home.json is not in order. Delete it to answer the questions again")
    if settings.get("mqtt") is not None:
        check_settings(settings["mqtt"])
    return settings


def in_order(source, settings):
    """The settings of a source, or None. If they are damaged, the rest goes on without it, or with what it can repair."""
    kept = settings.get(source.KEY)
    if kept is None:
        return None
    try:
        source.check_settings(kept)
        return kept
    except Exception as e:
        problem = clean(str(e) or type(e).__name__)[:200]
    try:
        good = source.repair(kept)
        source.check_settings(good)
    except Exception:  # not every source can
        good = None
    eg_node.log("[home] %s is left out%s: %s. Answer its questions again with --add %s" % (source.KEY, "" if good is None else " in part", problem, source.KEY))
    return good


def start(args):
    folder = os.path.abspath(args.folder)
    env, kept, listed = (os.path.join(folder, name) for name in ("node.env", "home.json", "devices.json"))
    os.makedirs(folder, mode=0o700, exist_ok=True)
    if args.hub:
        if not args.code:
            raise DeviceError("the code is missing. Copy the whole line from the Hardware tab")
        if os.path.lexists(env):
            raise DeviceError("this computer is connected already (%s). Start it without the address and the code, or choose another --folder" % env)
        write_private(env, pair(args.hub, args.code, args.name[:60]))
        print("Connected to your hub. The key is in %s" % env)
    if not os.path.exists(env):
        raise DeviceError("not connected to a hub yet. Copy the line from the Hardware tab of your project")
    first = not os.path.exists(kept)
    if first:
        write_private(kept, json.dumps(set_up(folder), indent=2) + "\n")
    settings = read_settings(kept)
    settle(listed)
    if args.add == "switches":
        try:
            add_switches(settings, folder)
        except (DeviceError, OSError, ValueError) as e:  # what was approved before still works
            print("\nNo switch was added: %s." % clean(str(e) or type(e).__name__))
    elif args.add and not first:
        set_up_more(settings, folder, args.add)
        write_private(kept, json.dumps(settings, indent=2) + "\n")
    for source in SOURCES:
        if source.KEY not in settings and getattr(source, "here", lambda: True)():  # home.json is older. Nobody may be there to answer a question
            print("New: this program can now read %s. Start it once with --add %s" % (source.TITLE, source.KEY))

    home = Home(settings["share"])
    try:
        return run(home, settings, folder, env, listed, args)
    finally:
        close(home.sources.values())


def run(home, settings, folder, env, listed, args):
    if home.share:
        for source in SOURCES:
            wanted = in_order(source, settings)
            if wanted is not None:
                try:
                    home.sources[source.KEY] = source.start(wanted, folder, eg_node.log)
                except Exception as e:  # the others go on
                    eg_node.log("[home] %s did not start: %s" % (source.KEY, clean(str(e) or type(e).__name__)[:200]))
    if settings.get("mqtt"):
        home.mqtt = Mqtt(settings["mqtt"], folder, eg_node.log, home.feed)
        if home.share:
            for topic in TOPICS:
                home.mqtt.subscribe(topic)
        if not os.path.exists(listed):  # outputs are made safe first, without waiting
            home.mqtt.wait(5)  # so that the first message to the hub can have the whole list
            time.sleep(1)
    eg_node.NOT_IN_LIMITS = "this computer has no output with this key. A switch has to be approved there first"
    eg_node.LIMITS.clear()
    if os.path.exists(listed):
        found = approved.connect(listed, DRIVERS)
        eg_node.read_sensors, eg_node.apply_command, eg_node.fail_safe = found.read, found.apply, found.safe
        eg_node.LIMITS.update(found.limits())
    else:
        eg_node.read_sensors, eg_node.apply_command, eg_node.fail_safe = dict, no_output, lambda: None
    eg_node.Node.extra = home
    print("Running. Leave this window open; Ctrl+C stops it.", flush=True)
    sys.argv = [sys.argv[0], "--env", env, "--interval", str(args.interval)]
    return eg_node.main()  # it has made the outputs safe when it ends


def close(sources):
    """Every one at the same time, and none for longer than CLOSE_SECONDS."""
    def quietly(source):
        try:
            source.close()
        except Exception:
            pass  # the program ends anyway
    threads = [threading.Thread(target=quietly, args=(source,), daemon=True) for source in sources]
    for thread in threads:
        thread.start()
    end = time.monotonic() + CLOSE_SECONDS
    for thread in threads:
        thread.join(max(0, end - time.monotonic()))


def no_output(channel, value):
    raise eg_node.CommandRefused("this computer has no outputs")


def main():
    ap = argparse.ArgumentParser(description="Connects the devices at home to your hub")
    ap.add_argument("hub", nargs="?", help="the hub's address, the first time only")
    ap.add_argument("code", nargs="?", help="the one-time code from the Hardware tab, the first time only")
    ap.add_argument("--name", default=clean(socket.gethostname()) or "Home", help="how the hub calls this computer (default: its own name)")
    ap.add_argument("--folder", default=os.path.join(os.path.expanduser("~"), "enriched-gravity-home"), help="where the key and the settings are kept (default: enriched-gravity-home in your user folder)")
    ap.add_argument("--add", choices=[source.KEY for source in SOURCES] + ["switches"], help="ask again about one kind of device: " + ", ".join(["%s (%s)" % (source.KEY, source.TITLE) for source in SOURCES] + ["switches (those that the hub may switch)"]))
    ap.add_argument("--interval", type=float, default=2.0, help="seconds between messages to the hub (default 2)")
    args = ap.parse_args()
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(errors="replace")  # a console may not know every sign in a device's name
    try:
        return start(args)
    except (DeviceError, eg_node.NodeError, OSError, ValueError) as e:
        sys.exit("Cannot start: %s" % e)
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
