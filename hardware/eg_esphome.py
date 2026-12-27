# SPDX-License-Identifier: AGPL-3.0-or-later
"""ESPHome devices that are asked directly, for home.py: a source as eg_sources.py describes it. It only reads.

It uses the event stream of ESPHome's own web server (`web_server:` in the device's file): GET /events, the only address that is
opened here. A device first says all it knows, and nobody can tell from when that is. After that it says each reading as it is
made, so from the second one on the age is known. See https://esphome.io/web-api/ and DEVICES.md, "ESPHome, asked directly".
NEVER RUN WITH REAL DEVICES by this project.
"""
import base64
import getpass
import hashlib
import http.client
import json
import os
import re
import secrets
import socket
import threading
import time

from devices import DeviceError, numbers
from eg_devices import clean, hidden
from eg_wifi import Locked, Timed, clock, load_passwords, place, save_passwords

KEY = "esphome"
TITLE = "ESPHome devices, asked directly"
MORE = "Choose fewer readings of a device: start this program once with --add esphome"
PASSWORDS = "esphome-passwords.json"

ASK_SECONDS = 5        # to connect and get the first answer
QUIET_SECONDS = 30     # a device says something every 10 seconds, so after this long it is gone
LATE_SECONDS = 12      # after a longer silence, what comes may have been under way for as long
LIST_SECONDS = 12      # for everything it knows, when it is added
STILL_SECONDS = 2      # nothing new for so long: that was everything
WANTED_SECONDS = 900   # nobody wants its readings after that, so it is left in peace
MOST_WAIT = 60         # between tries with a device that does not answer
REFUSED_SECONDS = 3600 # before a password is tried again
LONGEST = 16 * 1024    # letters of one line
MOST_BYTES = 1024 * 1024  # in QUIET_SECONDS
MOST_DEVICES = 20
MOST_POINTS = 60       # of one device
MOST_ENTITIES = 400
KINDS = {"sensor": "number", "binary_sensor": "boolean", "switch": "boolean"}
STATE = re.compile(r"\s*[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?\s*(.*?)\s*", re.I | re.S)


class Stranger(OSError):
    """Another device has the address."""


# --------------------------------------------------------------------------- #
# The stream
# --------------------------------------------------------------------------- #

def digest(challenge, user, password, path):
    """The answer to a digest question. ESPHome's has no algorithm in it, and that means MD5."""
    found = {k.lower(): a or b for k, a, b in re.findall(r'(\w+)=(?:"([^"]*)"|([^\s,"]+))', challenge[:1000])}
    kind = {"": hashlib.md5, "MD5": hashlib.md5, "SHA-256": hashlib.sha256}.get(found.get("algorithm", "").upper())
    if not kind or not found.get("nonce") or "realm" not in found or "auth" not in re.split(r"[\s,]+", found.get("qop", "")):
        raise OSError("it asks for the password in a way this program does not know")

    def h(*parts):
        return kind(":".join(parts).encode()).hexdigest()
    own = secrets.token_hex(8)
    answer = h(h(user, found["realm"], password), found["nonce"], "00000001", own, "auth", h("GET", path))
    more = "".join(', %s="%s"' % (k, found[k]) for k in ("opaque",) if k in found) + (", algorithm=" + found["algorithm"] if "algorithm" in found else "")
    return 'Digest username="%s", realm="%s", nonce="%s", uri="%s", qop=auth, nc=00000001, cnonce="%s", response="%s"%s' % (user, found["realm"], found["nonce"], path, own, answer, more)


class Awake(Timed):
    """Notices when this computer slept or stood still: what waited in the meantime would look new."""

    def __init__(self, sock, seconds, clock):
        super().__init__(sock, 0)
        self.clock, self.last, self.bytes = clock, clock(), 0
        self.more(seconds)

    def more(self, seconds):
        """So long for what comes next."""
        self.end, self.bytes = time.monotonic() + seconds, 0

    def readinto(self, buffer):
        try:
            got = super().readinto(buffer)
        except socket.timeout:
            raise OSError("it does not say anything any more")
        now, self.last = self.clock(), self.last
        if now - self.last > QUIET_SECONDS + 5:
            raise OSError("this computer stood still for a while")
        self.last, self.bytes = now, self.bytes + (got or 0)
        if self.bytes > MOST_BYTES:
            raise OSError("it sends too much")
        return got


class Stream:
    """One connection to /events. Iterate over it for (event, data)."""

    PATH = "/events"

    def __init__(self, host, login=None, only_digest=False, clock=clock):
        self.host, self.clock, self.sock, self.how, self.quiet = host, clock, None, None, QUIET_SECONDS
        status, wants = self.open({})
        if status == 401 and login:
            offered = wants.strip().lower()
            if offered.startswith("digest"):
                self.how, header = "digest", digest(wants, login[0], login[1], self.PATH)
            elif offered.startswith("basic") and not only_digest:
                self.how, header = "basic", "Basic " + base64.b64encode(("%s:%s" % login).encode()).decode()
            else:
                self.close()  # whoever is there now would get to see the password itself
                raise Locked("it asks for the password in another way than before, so it was not sent. If that is right, add the device again")
            self.close()
            status, wants = self.open({"Authorization": header})
        if status != 200:
            self.close()
            if status == 401:
                raise Locked("it did not accept the password" if login else "it wants a password")
            raise OSError("it has no event stream. Is web_server: in its file?" if status == 404 else "it refused (HTTP %d)" % status)

    def open(self, headers):
        self.sock = socket.create_connection(place(self.host), timeout=ASK_SECONDS)
        try:
            lines = ["GET %s HTTP/1.1" % self.PATH, "Host: " + self.host, "Accept: text/event-stream", "Cache-Control: no-cache"] + ["%s: %s" % item for item in headers.items()]
            self.sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode())
            self.raw = Awake(self.sock, ASK_SECONDS, self.clock)
            self.answer = http.client.HTTPResponse(self.raw, method="GET")
            self.answer.begin()
        except http.client.HTTPException:
            self.close()
            raise OSError("it gives no proper answer")
        except BaseException:
            self.close()
            raise
        return self.answer.status, self.answer.headers.get("WWW-Authenticate") or ""

    def close(self):
        try:
            self.sock.shutdown(socket.SHUT_RDWR)  # wakes up who is reading
        except OSError:
            pass
        self.sock.close()

    def line(self):
        try:
            got = self.answer.readline(LONGEST + 1)
        except (http.client.HTTPException, ValueError):  # ValueError: closed meanwhile
            raise OSError("the connection broke off")
        if len(got) > LONGEST:
            raise OSError("it gives no proper answer")
        if not got.endswith(b"\n"):
            raise OSError("it ended the connection")
        return got.decode("utf-8", "replace").rstrip("\r\n")

    def __iter__(self):
        event, data = "message", []
        self.raw.more(self.quiet)
        while True:
            line = self.line()
            if line:
                field, _, text = line.partition(":")
                text = text[1:] if text.startswith(" ") else text
                if field == "event":
                    event = text
                elif field == "data" and len(data) < 200:
                    data.append(text)
                continue
            if data:
                yield event, "\n".join(data)
                self.raw.more(self.quiet)  # each must be complete in this time
            event, data = "message", []


def parsed(text):
    try:
        data = json.loads(text)
    except (ValueError, RecursionError):
        return None
    return data if isinstance(data, dict) else None


def title_of(event, text):
    """The first thing a device says is who it is."""
    about = parsed(text) if event == "ping" else None
    if about is None or not isinstance(about.get("title"), str) or not about["title"].strip():
        raise OSError("it does not say its name, so it is no ESPHome device or an old version")
    return clean(about["title"].strip()[:80])


def entity_of(event, text):
    """(its name there, the state) or None. Versions from 2026.1.3 to 2026.8.0 give the new form in name_id, later ones in id."""
    data = parsed(text) if event in ("state", "state_detail_all") else None
    name = (data.get("name_id") or data.get("id")) if data else None
    return (name, data) if isinstance(name, str) and 0 < len(name) <= 250 and not any(hidden(c) for c in name) and domain(name) in KINDS else None


def domain(name):
    return re.split("[/-]", name, maxsplit=1)[0]


def old_form(name):
    """How versions before 2026.8.0 called the same entity: "sensor/Outside Temperature" was sensor-outside_temperature."""
    if "/" not in name:
        return name
    return domain(name) + "-" + re.sub(rb"[^a-z0-9_-]", b"_", name.split("/")[-1].lower().encode()).decode()


def same(names, name):
    """Which of these is the entity `name`? After an update of ESPHome it may be called in the other way, but only if it can be no other."""
    if name in names:
        return name
    there = [k for k in list(names) if ("/" in k) != ("/" in name) and old_form(k) == old_form(name)]
    return there[0] if len(there) == 1 else None


def unit_in(data):
    """The unit of a number, or None if it does not say one now."""
    if isinstance(data.get("uom"), str):
        return clean(data["uom"].strip()[:12])
    m = STATE.fullmatch(data["state"]) if isinstance(data.get("state"), str) and len(data["state"]) <= 80 else None
    return clean(m[1][:12]) if m else None


def reading_in(name, data):
    """(value, unit), or None if there is no reading now."""
    value = data.get("value")
    if KINDS[domain(name)] == "boolean":
        return (value, "") if isinstance(value, bool) and not data.get("assumed_state") else None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value - value != 0 or abs(value) > 1e9:
        return None
    unit = unit_in(data)
    return None if unit is None else (float("%.7g" % value), unit)


# --------------------------------------------------------------------------- #
# The settings in home.json
# --------------------------------------------------------------------------- #

def fair(text, longest, empty=False):
    return isinstance(text, str) and len(text) <= longest and (empty or bool(text.strip())) and not any(hidden(c) for c in text)


def must(good):
    if not good:
        raise ValueError("the part \"esphome\" of home.json is not in order")


def check_settings(settings):
    must(isinstance(settings, dict) and isinstance(settings.get("devices"), list) and len(settings["devices"]) <= MOST_DEVICES)
    for d in settings["devices"]:
        must(isinstance(d, dict) and isinstance(d.get("id"), str) and re.fullmatch(r"[a-z0-9_]{1,50}", d["id"]) and fair(d.get("name"), 40) and fair(d.get("title"), 80))
        must(d.get("login") in (None, "basic", "digest") and isinstance(d.get("host"), str))
        try:
            place(d["host"])
        except ValueError:
            must(False)
        must(isinstance(d.get("points"), list) and 0 < len(d["points"]) <= MOST_POINTS)
        for p in d["points"]:
            must(isinstance(p, dict) and isinstance(p.get("key"), str) and re.fullmatch(r"[a-z0-9_]{1,40}", p["key"]) and fair(p.get("label"), 40) and fair(p.get("unit"), 12, True))
            must(fair(p.get("entity"), 250) and domain(p["entity"]) in KINDS)
        must(len({p["key"] for p in d["points"]}) == len(d["points"]))
    must(len({d["id"] for d in settings["devices"]}) == len(settings["devices"]))


def repair(settings):
    """The devices that are in order in damaged settings."""
    devices = []
    for d in settings["devices"]:
        try:
            check_settings({"devices": devices + [d]})
            devices.append(d)
        except ValueError:
            pass
    return {"devices": devices} if devices else None


# --------------------------------------------------------------------------- #
# Reading
# --------------------------------------------------------------------------- #

class Listener:
    """Listens to one device for as long as somebody wants its readings."""

    def __init__(self, d, logins, log, closing, clock=clock):
        self.d, self.logins, self.log, self.closing, self.clock = d, logins, log, closing, clock
        self.states, self.heard, self.problem, self.wanted, self.thread, self.stream = {}, None, "not asked yet", 0, None, None
        self.told, self.up = None, False

    def value(self, p):
        now = self.wanted = self.clock()
        if not self.thread:  # only the loop of home.py asks
            self.thread = threading.Thread(target=self.run, name=KEY, daemon=True)
            self.thread.start()
        states, heard = self.states, self.heard
        if heard is None or now - heard > QUIET_SECONDS:
            raise OSError(self.problem)
        name = same(states, p["entity"])
        if name is None:
            raise OSError("the device has no \"%s\"" % clean(p["entity"]))
        data, at = states[name]
        got = reading_in(p["entity"], data)
        if got is None:
            raise ValueError("the device has no reading there")
        if got[1] != p["unit"]:
            raise ValueError("it has another unit now")
        return got[0], None if at is None else max(0, self.clock() - at)

    def listen(self):
        d = self.d
        login = self.logins.get(d["id"])
        if d["login"] and not login:
            raise Locked("its password is missing. Add the device again")
        self.stream = stream = Stream(d["host"], login, d["login"] == "digest", self.clock)
        try:
            before, states, last = self.states, {}, None
            for event, text in stream:
                now = self.clock()
                if last is None:
                    if title_of(event, text) != d["title"]:
                        raise Stranger("another device has this address now, or it has a new name. If that is right, forget it with --add esphome and add it again")
                    self.states, self.up = states, True  # what it doesn't say again is gone
                    if self.told:
                        self.told = None
                        self.say("answers again")
                elif now - self.wanted > WANTED_SECONDS or self.closing.is_set():
                    return
                got = entity_of(event, text)
                if got and (got[0] in states or len(states) < MOST_ENTITIES):
                    name, data = got
                    if name in states and event == "state":
                        at = now if now - last <= LATE_SECONDS else last
                    else:  # from its memory: as old as before if it is the same, or else nobody knows
                        old = before.get(name)
                        at = old[1] if old and all(old[0].get(k) == data.get(k) for k in ("value", "state")) else None
                    states[name] = (data, at)
                self.heard = last = now
        finally:
            stream.close()

    def run(self):
        pause = 5
        while not self.closing.is_set():
            if self.clock() - self.wanted > WANTED_SECONDS:
                self.closing.wait(1)
                continue
            self.up = False
            try:
                self.listen()
                continue
            except Exception as e:  # whatever it sent, the next time may be better
                problem, refused = str(e) or type(e).__name__, isinstance(e, (Locked, Stranger))
            if self.closing.is_set():
                return
            if refused:
                self.heard = None
            hold = refused and self.d["login"]  # a password is not sent again and again to where it is not wanted
            self.problem = problem + (". This is tried again after an hour, or when this program is started again" if hold else "")
            if self.problem != self.told:
                self.told = self.problem
                self.say(self.problem)
            pause = 5 if self.up else pause
            self.closing.wait(REFUSED_SECONDS if hold else pause)
            pause = min(MOST_WAIT, pause * 2)

    def say(self, what):
        self.log("[%s] %s: %s" % (KEY, self.d["host"], what))


class Source:
    def __init__(self, settings, folder, log, clock=clock):
        self.closing, self.told, self.found, self.readings, self.listeners = threading.Event(), False, [], {}, []
        logins = {}
        if any(d["login"] for d in settings["devices"]):
            try:
                logins = load_passwords(folder, PASSWORDS)
            except (OSError, ValueError) as e:  # the devices without a password go on
                log("[%s] No device with a password is read: %s" % (KEY, e))
        for d in settings["devices"]:
            listener = Listener(d, logins, log, self.closing, clock)
            self.listeners.append(listener)
            for p in d["points"]:
                name = "%s:%s/%s" % (KEY, d["id"], p["key"])
                self.found.append({"name": name, "label": ("%s %s" % (d["name"][:max(10, 59 - len(p["label"]))].strip(), p["label"]))[:60].strip(), "unit": p["unit"], "type": KINDS[domain(p["entity"])], "output": False})
                self.readings[name] = (listener, p)

    def results(self):
        told, self.told = self.told, True
        return None if told else self.found

    def value(self, name):
        listener, p = self.readings[name]
        return listener.value(p)

    def close(self):
        self.closing.set()
        for listener in self.listeners:
            if listener.stream:
                listener.stream.close()


def start(settings, folder, log):
    return Source(settings, folder, log)


# --------------------------------------------------------------------------- #
# The questions
# --------------------------------------------------------------------------- #

def address_from(answer):
    """"192.168.1.60" or "192.168.1.60:8080" from what the owner typed."""
    m = re.fullmatch(r"(?:http://)?([^/?#@]+)/?", answer.strip(), re.I)
    if not m:
        raise ValueError("Only the address of the device, such as 192.168.1.60.")
    place(m[1])
    return m[1]


def ask_all(host, login=None):
    """(its title, {entity: state} of all it says it has, how it asked for the password)."""
    stream = Stream(host, login)
    try:
        title, there, end = None, {}, clock() + LIST_SECONDS
        try:
            for event, text in stream:
                if title is None:
                    title = title_of(event, text)
                got = entity_of(event, text)
                if got and len(there) < MOST_ENTITIES:
                    there.setdefault(*got)
                left = end - clock()
                if left <= 0:
                    break
                stream.quiet = min(left, STILL_SECONDS if there else ASK_SECONDS)
        except OSError:
            if title is None:  # else it only has no more to say
                raise
        if title is None:
            raise OSError("it does not say its name")
        return title, there, stream.how
    finally:
        stream.close()


def a_login():
    try:
        user = input("  It wants a user name, as in its file (empty for admin): ").strip() or "admin"
        password = getpass.getpass("  Password (it is not shown, empty to leave this device out): ")
    except EOFError:
        raise DeviceError("no answer")
    if not password:
        return None
    if any(hidden(c) or c in '":' for c in user) or any(hidden(c) for c in password):
        raise OSError("that name or password has letters that can't be used here")
    return user, password


def label_of(name):
    words = name.split("/")[1:] if "/" in name else [name.partition("-")[2].replace("_", " ")]
    return clean(" ".join(words)).strip()[:40].strip() or "Value"


def key_for(label, taken):
    key = first = re.sub(r"[^a-z0-9]+", "_", label.lower()).strip("_")[:34].strip("_") or "value"
    n = 1
    while key in taken:
        n += 1
        key = "%s_%d" % (first, n)
    taken.add(key)
    return key


def show(got):
    return "no reading now" if got is None else ("on" if got[0] else "off") if isinstance(got[0], bool) else ("%g %s" % got).strip()


def add(ask, folder, devices, logins, host):
    old = next((d for d in devices if d["host"] == host), None)
    print("Asking %s ..." % host, flush=True)
    login = None
    try:
        try:
            title, there, how = ask_all(host)
        except Locked:
            login = a_login()
            if not login:
                print("  Nothing was %s." % ("changed" if old else "added"))
                return
            title, there, how = ask_all(host, login)
    except (OSError, ValueError) as e:
        print("  Nothing was %s: %s." % ("changed" if old else "added", clean(str(e))))
        return
    if old and old["title"] != title:
        print("  This is no longer \"%s\" but \"%s\", so it counts as a new device." % (clean(old["title"]), title))
    before = {p["entity"]: p for p in old["points"]} if old and old["title"] == title else {}
    rows = []
    for name, data in there.items():
        got = reading_in(name, data)
        unit = got[1] if got else unit_in(data) if KINDS[domain(name)] == "number" else ""
        if unit is not None and not data.get("assumed_state"):
            rows.append((name, label_of(name), unit, got))
    if not rows:
        print("  Nothing was %s: it has no sensor with a reading now." % ("changed" if old else "added"))
        return
    print("  This is \"%s\". It has:" % title)
    for i, (name, label, unit, got) in enumerate(rows, 1):
        print("  %d  %s: %s" % (i, label, show(got)))
    if len(rows) < len(there):
        print("  Left out, because they have no reading now: %d" % (len(there) - len(rows)))

    def some(answer):
        picked = numbers(len(rows))(answer)
        if len(picked) > MOST_POINTS:
            raise ValueError("Up to %d of one device." % MOST_POINTS)
        return picked
    picked = [rows[n - 1] for n in ask("Which of these do you want? (numbers such as 1 3 5-7, all, or empty for none): ", some)]
    if not picked:
        print("  Nothing was %s." % ("changed" if old else "added"))
        return
    points, taken = [], {p["key"] for p in before.values()}  # the name of a reading never goes to another one
    for name, label, unit, _ in picked:
        p = before.pop(same(before, name), None)
        points.append({"key": p["key"] if p and p["unit"] == unit and domain(p["entity"]) == domain(name) else key_for(label, taken), "entity": name, "label": label, "unit": unit})
    d = {"id": old["id"] if old and old["title"] == title else "%s_%s" % (key_for(title, set())[:30].strip("_"), secrets.token_hex(4)), "name": title[:40].strip(), "title": title, "host": host, "login": how, "points": points}
    logins.pop(old["id"] if old else None, None)
    if login and how:
        logins[d["id"]] = login
    if old:
        devices[devices.index(old)] = d
    else:
        devices.append(d)
    print("  %s: %d %s" % (title, len(points), "reading" if len(points) == 1 else "readings"))
    if how == "basic":
        print("  It gets its password without encryption each time. Better: \"type: digest\" under auth: in its file, then add it again.")


def set_up(folder, ask, old):
    devices = list(old["devices"]) if old else []
    try:
        logins = load_passwords(folder, PASSWORDS)
    except (OSError, ValueError) as e:
        print("ESPHome devices are left out: %s. Put that right, and start this program once with --add esphome" % clean(str(e)))
        return old
    had = dict(logins)
    if devices:
        print("\nThese ESPHome devices are read:")
        for i, d in enumerate(devices, 1):
            print("  %d  %s at %s" % (i, clean(d["name"]), d["host"]))
        gone = ask("Numbers of those to forget (empty to keep all): ", numbers(len(devices)))
        devices = [d for i, d in enumerate(devices, 1) if i not in gone]
    print("\nESPHome devices can be read without a server if their file has the part web_server: in it.")
    while len(devices) < MOST_DEVICES:
        host = ask("Address of an ESPHome device, like 192.168.1.60 (empty if %s): " % ("that is all" if devices else "you have none"), lambda a: address_from(a) if a else None)
        if not host:
            break
        add(ask, folder, devices, logins, host)
    logins = {d["id"]: logins[d["id"]] for d in devices if d["id"] in logins}
    if logins != had:
        save_passwords(folder, logins, PASSWORDS)
        if logins:
            print("The passwords stay on this computer, in %s in %s" % (PASSWORDS, os.path.abspath(folder)))
    return {"devices": devices} if devices else None
