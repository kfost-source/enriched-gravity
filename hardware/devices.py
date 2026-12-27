#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Connect devices to an Enriched Gravity hub through drivers. See DEVICES.md.

    python3 devices.py find 192.168.1.10          # devices on your network, through an MQTT server
    python3 devices.py find wifi                  # Wi-Fi devices that answer without a server
    python3 devices.py list                       # the drivers in the drivers folder
    python3 devices.py test relay                 # the compatibility test, on a fake device
    python3 devices.py approve devices.json       # shows everything, then asks you
    python3 devices.py run devices.json --env node.env [--fake]
"""
import argparse
import json
import os
import sys
import threading
import time

import eg_node
import eg_wifi_find
from eg_check import check_driver, code_problems, load_fake, local_modules, read_files
from eg_devices import INTERFACE, DeviceError, Devices, check_declaration, check_devices, check_imports, clean, fingerprint, load, parse
from eg_fake import FakeIO
from eg_find import TOPICS, Finder
import eg_homeassistant
from eg_io import LinuxIO, NetworkIO
from eg_mqtt import Mqtt, check_settings
from eg_wifi import Wifi

HERE = os.path.dirname(os.path.abspath(__file__))
NETWORK = {"mqtt", "homeassistant", "wifi"}  # access that needs no pins
WAITING = ".waits-for-approval"  # devices.json with new switches, while home.py asks its owner. A name that nobody gives a file of their own
SAFE_SECONDS = 5  # shorter than HANG_SECONDS in eg_node.py


class ThreadedDevices(Devices):
    """Makes all devices safe at the same time, so that one that hangs does not hold up the others."""

    def safe(self):
        waiting = []
        for device in self.devices:
            if device.outputs:
                result = {"error": "no answer yet"}
                thread = threading.Thread(target=self.one, args=(device, result), daemon=True)
                thread.start()
                waiting.append((device, thread, result))
        end = time.monotonic() + SAFE_SECONDS
        for _, thread, _ in waiting:
            thread.join(max(0, end - time.monotonic()))
        failed = ["%s: %s" % (device.id, result["error"]) for device, _, result in waiting if result["error"]]
        if failed:
            raise DeviceError("not known to be safe: " + "; ".join(failed))

    @staticmethod
    def one(device, result):
        try:
            device.safe()
            result["error"] = None
        except Exception as e:
            result["error"] = eg_node.why(e)


def folder_of(drivers, name):
    return os.path.join(drivers, name)


def drivers_in(drivers):
    try:
        return sorted(n for n in os.listdir(drivers) if os.path.isfile(os.path.join(drivers, n, "driver.json")))
    except OSError as e:
        raise DeviceError("cannot read %s: %s" % (drivers, e.strerror))


def read_file(path):
    try:
        with open(path, "rb") as fh:
            return fh.read()
    except OSError as e:
        raise DeviceError("cannot read %s: %s" % (path, e.strerror))


def approval_path(config):
    return os.path.join(os.path.dirname(os.path.abspath(config)), "approved.json")


def waiting_for(config):
    """Where a new devices.json waits: beside the real file, which may be behind a link. Two folders can lead to the same one, each with an
    approval of its own, so then the name says which."""
    real, folder = os.path.realpath(config), os.path.realpath(os.path.dirname(os.path.abspath(config)))
    return real + WAITING + ("" if os.path.dirname(real) == folder else "-" + fingerprint(os.fsencode(folder))[-12:])


def was_edited(real, waits, text):
    """Did the owner write devices.json after the one that waits? One that is only half written is no JSON."""
    try:
        if os.stat(real).st_mtime <= os.stat(waits).st_mtime:
            return False
        now = read_file(real)
        return now != text and isinstance(parse(now, "devices.json"), dict)
    except (OSError, DeviceError):
        return False


def settle(config):
    """End what home.py began with --add switches, also if the program was closed or the power failed meanwhile. With a yes,
    approved.json has the fingerprint of the file that waits, and that takes its place. Without one, it goes, and also if the owner
    has changed devices.json since: that needs an approval of its own."""
    real, waits = os.path.realpath(config), waiting_for(config)
    try:
        if abs(time.time() - os.lstat(waits + ".new").st_mtime) > 60:  # cut off while it was written. A younger one can still be in work
            os.unlink(waits + ".new")
    except OSError:
        pass
    if not os.path.lexists(waits):
        return
    try:
        text = read_file(waits)
        wanted = parse(read_file(approval_path(config)), "approved.json")
        yes = isinstance(wanted, dict) and wanted.get("devices") == fingerprint(text) and not was_edited(real, waits, text)
    except DeviceError:  # there is no approval, or it is damaged
        yes = False
    try:
        if yes:
            put(waits, text, real)
        else:
            os.unlink(waits)
    except FileNotFoundError:
        pass  # another start of this program was faster
    except OSError as e:
        if yes:  # without it, nothing would start: approved.json is about the new file
            raise DeviceError("cannot write %s: %s. What you approved waits in %s: put that in its place, then start again" % (real, e.strerror, waits))


def put(waits, text, real):
    """In one step where that is possible. A file that is mounted into a container can only be written over: if that is cut off,
    the one that waits is still there, and the next start does it again."""
    try:
        os.replace(waits, real)
    except FileNotFoundError:
        raise
    except OSError:
        with open(real, "wb") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        try:
            os.unlink(waits)
        except OSError:
            pass  # it is the same as the new one now


def show_value(v, p):
    if p["type"] == "boolean":
        return "on" if v else "off"
    return json.dumps(v) + (" " + p["unit"] if "unit" in p else "")


def summary(items, io):
    """What the owner approves, in words."""
    out = []
    for item in items:
        d = item["declaration"]
        out += ["", "%s: %s" % (item["id"], d["title"]), "  driver    %s %s, licence %s" % (d["name"], d["version"], d["license"])]
        for point, p in item["points"].items():
            channel = item["channels"].get(point)
            label = p.get("label", point)
            span = "on/off" if p["type"] == "boolean" else "%s to %s" % (json.dumps(p["min"]), show_value(p["max"], p))
            if p["kind"] == "sensor":
                out.append("  reads     %s (%s)%s" % (label, span, " -> channel %s" % channel if channel else ", not connected"))
                continue
            out.append("  CONTROLS  %s (%s)%s" % (label, span, " <- channel %s" % channel if channel else ", not connected: stays safe"))
            out.append("            safe state: %s" % show_value(p["safe"], p))
            if channel:
                rules = p["limits"]
                longest = "NO LIMIT" if rules["maxOnSec"] is None else "%d s, then a break of %d s" % (rules["maxOnSec"], rules.get("restSec", max(60, rules.get("minOffSec", 0))))
                out.append("            longest run: " + longest)
                if rules.get("minOffSec"):
                    out.append("            shortest pause: %d s" % rules["minOffSec"])
        for key, value in item["settings"].items():
            out.append("  setting   %s = %s   (%s)" % (key, json.dumps(value, ensure_ascii=False), d["settings"][key].get("help", "no explanation given")))
        out.append("  access    %s" % (", ".join(d["uses"]) or "no hardware"))
        if d.get("imports"):
            out.append("  WARNING   it also uses %s, so it can do more than talk to its device. Changes to that are not noticed" % ", ".join(d["imports"]))
        if set(d["uses"]) & {"mqtt", "homeassistant"} and any(p["kind"] == "actuator" and k in item["channels"] for k, p in item["points"].items()):
            out.append("  WARNING   it is switched over the network. If that, the server it goes through or this program fails, nothing here can switch it off. Set the device to do so by itself")
        if "wifi" in d["uses"] and any(p["kind"] == "actuator" and k in item["channels"] for k, p in item["points"].items()):
            back = item["settings"].get("back_after") if item["settings"].get("kind") != "homewizard" else None
            out.append("  WARNING   it is switched over the network. If that or this program fails, nothing here can switch it off. " + (
                "The device is told to go back by itself after %d s, unless it has a time of its own or is too old for that. This was never tried with a real one" % back if back else "This device can't be told to go back by itself"))
    if io:
        out += ["", "Pins, buses and servers: " + json.dumps(io)]
    return "\n".join(out)


def command_list(args):
    for name in drivers_in(args.drivers):
        try:
            d = check_declaration(parse(read_files(folder_of(args.drivers, name), "driver.json")[0], name + "/driver.json"), name)
            print("%-14s %s" % (name, d["title"]))
        except DeviceError as e:
            print("%-14s NOT USABLE: %s" % (clean(name), e))
    return 0


def command_test(args):
    settings = None
    if args.settings:
        settings = parse(args.settings.encode(), "--settings")
    worst = 0
    for name in args.names or drivers_in(args.drivers):
        results = check_driver(folder_of(args.drivers, name), settings)
        problems = [r for r in results if r[1]]
        print("%s: %s" % (clean(name), "FAILED" if problems else "passed, on a fake device only"))
        for title, problem in results:
            print("  %s %s%s" % ("x" if problem else "-", title, "\n      " + problem if problem else ""))
        worst = worst or (1 if problems else 0)
    return worst


def check_server(io):
    if "mqtt" in io:
        try:
            check_settings(io["mqtt"])
        except ValueError as e:
            raise DeviceError("devices.json: %s" % e)
    if "homeassistant" in io:
        try:
            eg_homeassistant.check_server(io["homeassistant"])
        except ValueError as e:
            raise DeviceError("devices.json: %s" % e)


def ask(question, check):
    """Asks until the answer is one that `check` takes."""
    while True:
        print(question, end="", flush=True)
        line = sys.stdin.readline()
        if not line:
            raise DeviceError("no answer, so nothing was written")
        try:
            return check(line.strip())
        except ValueError as e:
            print("  %s" % (e or "Please try again."))


def numbers(most):
    def check(answer):
        if answer.lower() == "all":
            return list(range(1, most + 1))
        out = []
        for part in answer.replace(",", " ").split():
            first, _, last = part.partition("-")
            if not first.isdigit() or (last and not last.isdigit()) or not 1 <= int(first) <= int(last or first) <= most:
                raise ValueError("Numbers from the list, such as 1 3 5-7, or all.")
            out += [n for n in range(int(first), int(last or first) + 1) if n not in out]
        return out
    return check


def yes_or_no(answer):
    if answer.lower() not in ("yes", "y", "no", "n"):
        raise ValueError("Please type yes or no.")
    return answer.lower() in ("yes", "y")


def longest_run(answer):
    if answer.lower() == "none":
        return None
    if not answer.isdigit() or not 1 <= int(answer) <= 86400:
        raise ValueError("Whole seconds, 1 to 86400, or none.")
    return int(answer)


def server_from(answer):
    """The MQTT settings for an address that was typed."""
    host, colon, port = answer.rpartition(":")
    if not colon or ":" in host.strip("[]") and host[:1] != "[":
        host, port = answer, ""
    if port and not port.isdigit():
        raise ValueError("An address such as 192.168.1.10 or 192.168.1.10:1883.")
    server = {"host": host.strip("[]")}
    if port:
        server["port"] = int(port)
    check_settings(server)
    return server


def key_for(label, taken):
    """A channel key or an id from a label: "Kitchen Temperature" is kitchen_temperature."""
    key = "_".join("".join(c if c in "abcdefghijklmnopqrstuvwxyz0123456789" else " " for c in label.lower()).split())[:34].strip("_")
    key, n = key if key[:1].isalpha() else ("x_" + key).strip("_"), 1
    while (key if n == 1 else "%s_%d" % (key, n)) in taken:
        n += 1
    taken.add(key if n == 1 else "%s_%d" % (key, n))
    return key if n == 1 else "%s_%d" % (key, n)


def command_find(args):
    problem = find(args)
    if not problem:
        print("\nNext: python3 devices.py approve %s" % args.out)
    return problem


def find(args):
    if os.path.lexists(args.out):
        raise DeviceError("%s is already there. Choose another name with --out" % args.out)
    if args.ca_file and not os.path.isfile(os.path.join(os.path.dirname(os.path.abspath(args.out)), args.ca_file)):
        raise DeviceError("there is no file %s in %s, where devices.json goes" % (args.ca_file, os.path.dirname(os.path.abspath(args.out))))
    if args.server == "wifi":
        try:
            found = eg_wifi_find.offers(eg_wifi_find.search(os.path.dirname(os.path.abspath(args.out)), ask) or [])
        except (OSError, ValueError) as e:
            raise DeviceError(str(e))
        return choose(found, {}, args.out, "Is the device on, and in the same network as this computer?")
    if args.token_file:
        return find_in_home_assistant(args)
    try:
        server = server_from(args.server)
    except ValueError as e:
        raise DeviceError(str(e))
    for key, value in (("tls", args.tls), ("username", args.user), ("password_file", args.password_file), ("ca_file", args.ca_file)):
        if value:
            server[key] = value
    check_server({"mqtt": server})
    finder = Finder()
    try:
        client = Mqtt(server, os.path.dirname(os.path.abspath(args.out)), print, finder.feed)
    except (OSError, ValueError) as e:
        raise DeviceError(str(e))
    for topic in TOPICS:
        client.subscribe(topic)
    if not client.wait(8):
        client.close()
        raise DeviceError("cannot reach the MQTT server: %s" % client.problem)
    print("Listening for %d seconds ..." % args.seconds, flush=True)
    time.sleep(args.seconds)
    client.close()
    return choose(finder.results(), {"mqtt": server}, args.out, "In Zigbee2MQTT, turn on its Home Assistant integration; ESPHome needs its mqtt part.")


def find_in_home_assistant(args):
    """Its switches only: home.py passes on the sensors that are picked in the app, without devices.json."""
    try:
        server = {"url": eg_homeassistant.address_from(args.server), "token_file": args.token_file, **({"ca_file": args.ca_file} if args.ca_file else {})}
        found = eg_homeassistant.look(server, os.path.dirname(os.path.abspath(args.out)))
    except (OSError, ValueError) as e:
        raise DeviceError(str(e))
    return choose([f for f in found if f["output"]], {"homeassistant": server}, args.out, "Home Assistant knows no switch, light or fan.")


def choose(found, io, out, hint):
    """Ask which of them to use, and write devices.json."""
    text, chosen = pick(found, io, hint)
    if not chosen:
        return 1
    try:
        with open(out, "x", encoding="utf-8", newline="\n") as fh:
            fh.write(text)
    except OSError as e:
        raise DeviceError("cannot write %s: %s" % (out, e.strerror))
    print("\nWritten: %s" % out)
    tell(chosen)
    return 0


def pick(found, io, hint, old=None):
    """Ask which of them to use. Returns the text of devices.json with them, and [(what was found, its entry there)], which is
    empty if there is nothing to choose. `old` is what devices.json holds now, if they are to be added to that."""
    kept, servers = (old["devices"], old.get("io", {})) if old else ([], {})
    good = [f for f in found if "problem" not in f]
    several = len({source_of(x["driver"]) for x in good + kept} - {None}) > 1
    names = [same_name(f["label"]) for f in good if f["output"]]
    for n, f in enumerate(good, 1):
        way = [source_of(f["driver"])] if several else []
        if f["output"] and names.count(same_name(f["label"])) > 1:
            way = [source_of(f["driver"])] + [clean(str(one)[:80]) for one in switch_of(f["driver"], f["settings"])[1:]]
        print("%4d  %s %s%s%s" % (n, "SWITCH " if f["output"] else "reading", f["label"], " (%s)" % f["unit"] if f["unit"] else "", "  [%s]" % ", ".join(way) if way else ""))
    others = [f for f in found if "problem" in f]
    if others:
        print("\nNot usable:")
        for f in others:
            print("      %s: %s" % (f["label"], f["problem"]))
    if not good:
        print("Nothing found that can be used. %s See DEVICES.md." % hint)
        return "", []
    switches = [d for d in kept if switch_of(d["driver"], d.get("settings", {}))]
    if len(names) + len(switches) > 1:
        print("\nOne device can be found more than once, such as by MQTT and by Home Assistant, or there as a switch and as a light. Choose it\n"
              "only once: two ways to the same switch work against each other, and then other outputs are switched off too.")
    chosen = [good[n - 1] for n in ask("\nWhich ones? Numbers, or all: ", numbers(len(good)))]
    if not 0 < len(chosen) <= 40 - len(kept):
        raise DeviceError("choose 1 to %d, so nothing was written" % (40 - len(kept)))
    ids, before = {d["id"]: source_of(d["driver"]) for d in switches}, {}
    for f in [f for f in chosen if f["output"]]:
        name, way = same_name(f["label"]), source_of(f["driver"])
        # Of those that are there already, only the id is known. It says something only about a name with letters from a to z.
        other = before.get(name) or (ids.get(key_for(f["label"], set())) if any("a" <= c <= "z" for c in name) else None)
        if other and not ask("Two are called %s (%s, %s). Are these really two devices? (yes or no): " % (f["label"], other, way), yes_or_no):
            raise DeviceError("choose it only once, so nothing was written")
        before[name] = way
    for kind in [k for k in io if any(f["driver"].startswith(k) for f in chosen)]:
        if kind in servers and not same_server(servers[kind], io[kind]):
            raise DeviceError("devices.json has another address or other settings for \"%s\". Put that right there by hand first, so nothing was written" % kind)
        servers = dict({kind: io[kind]}, **servers)
    devices, taken = [], {name for d in kept for name in [d["id"], *d["channels"].values()]}
    for f in chosen:
        key = key_for(f["label"], taken)
        entry = {"id": key, "driver": f["driver"], "settings": f["settings"], "channels": {f["point"]: key}}
        if f["output"]:
            entry["limits"] = {f["point"]: {"maxOnSec": ask("%s: the longest it may stay on, in seconds, or none for no limit: " % f["label"], longest_run)}}
        devices.append(entry)
    return json.dumps({"interface": INTERFACE, "devices": kept + devices, "io": servers}, indent=2, ensure_ascii=False) + "\n", list(zip(chosen, devices))


def tell(chosen):
    print("Your project needs these channels, with exactly these keys:")
    for f, entry in chosen:
        print("  %-36s %s, %s%s" % (entry["id"], "output" if f["output"] else "sensor", "on/off" if f["type"] == "boolean" else "number", ", " + f["unit"] if f["unit"] else ""))


def same_name(label):
    return " ".join(label.casefold().split())


def source_of(driver):
    """How a device on the network is reached, or None for one on pins."""
    return {"mqtt": "MQTT", "homeassistant": "Home Assistant", "wifi": "Wi-Fi"}.get(driver.split("_")[0])


def switch_of(driver, settings):
    """What tells a switch on the network from every other one. The rest of its settings can differ for the same switch."""
    names = {"mqtt_switch": ("command",), "homeassistant_switch": ("entity",), "wifi_switch": ("device", "number")}.get(driver)
    return names and [driver] + [settings.get(name, 0) for name in names]


def same_server(a, b):
    """Leaves out what counts anyway if it is not written down."""
    def shown(server):
        return {k: v for k, v in server.items() if v is not False and not (k == "port" and v == (8883 if server.get("tls") else 1883))}
    return shown(a) == shown(b)


def look_at(config_raw, where, drivers):
    """Everything the owner has to see before approving: the devices, their "io", the drivers' declarations with the
    bytes they came from, and the fingerprints for approved.json."""
    shown, fakes, files, is_local = {}, {}, {}, local_modules(drivers)

    def declaration_of(name):
        if name not in shown:
            declared, source = read_files(folder_of(drivers, name), "driver.json", "driver.py")
            d = check_declaration(parse(declared, name + "/driver.json"), name)
            check_imports(d, is_local)
            code = {"driver.py": source}
            if os.path.exists(os.path.join(folder_of(drivers, name), "fake.py")):
                code["fake.py"] = read_files(folder_of(drivers, name), "fake.py")[0]
            for file, content in code.items():
                problems = code_problems(content, d.get("imports", ()))
                if problems:
                    raise DeviceError("%s/%s does things a driver has no need for: %s" % (name, file, "; ".join(problems)))
            shown[name] = (d, fingerprint(declared, source))
            files[name] = {"driver.json": declared, "driver.py": source}
            if "fake.py" in code:
                fakes[name] = fingerprint(code["fake.py"])
        return shown[name][0]

    config = parse(config_raw, where)
    items = check_devices(config, declaration_of)
    switches = []
    for item in items:
        one = switch_of(item["declaration"]["name"], item["settings"])
        for other, name in switches:
            if one == other:
                raise DeviceError("%s and %s are the same switch, so they would block each other. Keep only one of them in %s" % (name, item["id"], where))
        if one:
            switches.append((one, item["id"]))
    check_server(config.get("io", {}))
    # Fingerprints of the bytes that are shown, not of what the files may hold by the time of the answer.
    record = {"interface": INTERFACE, "devices": fingerprint(config_raw), "drivers": {n: f for n, (_, f) in sorted(shown.items())}, "fakes": fakes}
    return items, config.get("io"), files, record


def command_approve(args):
    settle(args.config)
    return approve(read_file(args.config), args.config, args.drivers)


def approve(config_raw, config, drivers):
    """Show the owner everything in `config_raw`, which is in the file `config` or will be, and write approved.json after a yes."""
    items, io, shown, record = look_at(config_raw, config, drivers)
    print(summary(items, io))
    print("\nThese drivers will run with your user's rights on this computer. Read them first:")
    for name in sorted(shown):
        print("  " + os.path.join(folder_of(drivers, name), "driver.py"))
    print("With --fake, the fake.py beside each of them runs too.")
    print("\nType yes to approve exactly this: ", end="", flush=True)
    if sys.stdin.readline().strip().lower() != "yes":
        print("Not approved. Nothing was changed.")
        return 1
    path = approval_path(config)
    try:
        if os.path.lexists(path + ".new"):
            os.unlink(path + ".new")  # left by an approval that was cut off
        # A new file, never one or a link that somebody put there meanwhile.
        with open(os.open(path + ".new", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8", newline="\n") as fh:
            fh.write(json.dumps(record, indent=2) + "\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(path + ".new", path)
    except OSError as e:
        raise DeviceError("cannot write %s: %s" % (e.filename2 or e.filename or path + ".new", e.strerror))
    print("Approved: " + path)
    return 0


def connect(config, drivers, fake=False, server=None):
    """The approved devices in this file, ready to use. `server` is a connection to its MQTT server, if there is one already."""
    approved_raw, folder = read_file(approval_path(config)), os.path.dirname(os.path.abspath(config))
    items, io = load(read_file(config), approved_raw, lambda name, file: read_files(folder_of(drivers, name), file)[0], local_modules(drivers))
    if fake:
        hardware, sources = FakeIO(real_time=True), {}
        fakes = parse(approved_raw, "approved.json").get("fakes")
        for item in items:  # all of them are checked before any of them runs
            name = item["declaration"]["name"]
            sources[name] = read_files(folder_of(drivers, name), "fake.py")[0]
            if not isinstance(fakes, dict) or fakes.get(name) != fingerprint(sources[name]):
                raise DeviceError("%s/fake.py is not approved, or has changed since: approve again" % name)
        for item in items:
            name = item["declaration"]["name"]
            item["fake"] = load_fake(sources[name], name, item["declaration"].get("imports", ()))(hardware, dict(item["settings"]))
        print("[devices] FAKE devices: every reading is made up and nothing is switched", flush=True)
    else:
        check_server(io)
        uses = {name for item in items for name in item["declaration"]["uses"]}
        try:
            if not server and "mqtt" in uses and "mqtt" in io:
                server = Mqtt(io["mqtt"], folder, eg_node.log)
            web = Wifi(folder, eg_node.log) if "wifi" in uses else None
            switches = eg_homeassistant.Switches(io["homeassistant"], folder) if "homeassistant" in uses and "homeassistant" in io else None
            hardware = LinuxIO(**dict(io, mqtt=server, homeassistant=switches, web=web)) if uses - NETWORK else NetworkIO(server, switches, web)
            if server:
                server.wait(5)  # or the first look at every device would fail
        except (OSError, ValueError) as e:
            raise DeviceError(str(e))
    devices = ThreadedDevices(items, hardware, eg_node.CommandRefused, io)
    if not fake and uses & {"mqtt", "wifi"}:
        for device in devices.devices:  # so that what the server has kept is here before the first look
            if not device.outputs:
                try:
                    device.open()
                except (OSError, ValueError, DeviceError):
                    pass  # reading it will say why
        if "mqtt" in uses:
            time.sleep(0.5)
        if web:
            web.wait(3)
    return devices


def command_run(args):
    settle(args.config)  # home.py may have been cut off right after a yes
    devices = connect(args.config, args.drivers, args.fake)
    # The controller program does the rest: the signed link, run times, faults and a safe stop.
    eg_node.read_sensors, eg_node.apply_command, eg_node.fail_safe = devices.read, devices.apply, devices.safe
    eg_node.NOT_IN_LIMITS = "this controller has no output with this key. devices.json lists those it has"
    eg_node.LIMITS.clear()
    eg_node.LIMITS.update(devices.limits())
    sys.argv = [sys.argv[0], "--interval", str(args.interval)] + (["--env", args.env] if args.env else []) + (["--once"] if args.once else [])
    return eg_node.main()


def main():
    ap = argparse.ArgumentParser(description="Devices for an Enriched Gravity controller (see DEVICES.md)")
    ap.add_argument("--drivers", default=os.path.join(HERE, "drivers"), help="folder with the drivers")
    commands = ap.add_subparsers(dest="command", metavar="find | list | test | approve | run")
    commands.required = True
    p = commands.add_parser("find", help="find devices through an MQTT server or Home Assistant or in your Wi-Fi, and write devices.json")
    p.add_argument("server", help="its address, such as 192.168.1.10 or 192.168.1.10:1883, or the word wifi")
    p.add_argument("--user", help="user name for the server")
    p.add_argument("--password-file", help="a file that holds only the password, beside devices.json")
    p.add_argument("--token-file", help="for the switches of Home Assistant: the server is its address, and this file, beside devices.json, holds only the access token")
    p.add_argument("--ca-file", help="with --tls, or https and --token-file: the certificate (PEM) of your own certificate authority, beside devices.json")
    p.add_argument("--tls", action="store_true", help="use an encrypted connection")
    p.add_argument("--seconds", type=int, default=6, help="how long to listen (default 6)")
    p.add_argument("--out", default="devices.json", help="the file to write (default devices.json)")
    p.set_defaults(run=command_find)
    commands.add_parser("list", help="show the drivers").set_defaults(run=command_list)
    p = commands.add_parser("test", help="run the compatibility test on fake devices")
    p.add_argument("names", nargs="*", help="drivers to test (default: all)")
    p.add_argument("--settings", help="settings as JSON, instead of the driver's example")
    p.set_defaults(run=command_test)
    p = commands.add_parser("approve", help="show what the devices do, and approve it")
    p.add_argument("config", help="your devices.json")
    p.set_defaults(run=command_approve)
    p = commands.add_parser("run", help="connect the approved devices to the hub")
    p.add_argument("config", help="your devices.json")
    p.add_argument("--env", help="file with EG_URL, EG_NODE_ID, EG_NODE_KEY (chmod 600)")
    p.add_argument("--interval", type=float, default=2.0, help="seconds between syncs (default 2)")
    p.add_argument("--fake", action="store_true", help="use pretend devices")
    p.add_argument("--once", action="store_true", help="sync once and exit")
    p.set_defaults(run=command_run)
    args = ap.parse_args()
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(errors="replace")  # a console may not know a sign such as µ
    try:
        return args.run(args)
    except DeviceError as e:
        print("Stopped: %s" % e, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
