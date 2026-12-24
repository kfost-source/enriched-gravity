# SPDX-License-Identifier: AGPL-3.0-or-later
"""Solar inverters, batteries, power meters and controllers with Modbus TCP, as a source for home.py (see eg_sources.py).

It only reads. SunSpec devices describe themselves; for others the owner picks a type or enters the registers.
Each address has one thread and one connection, because many devices accept no second one. Nothing is asked of a device
more often than needed: only what was picked, and now and then the rest, to see what it has.
"""
import concurrent.futures
import ipaddress
import re
import socket
import threading
import time

import eg_sunspec
from devices import key_for, numbers
from eg_devices import clean, hidden
from eg_modbus import FORMATS, HOLDING, INPUT, Modbus, Refused, clock, number, shifted
from eg_modbus_types import TYPES
from eg_mqtt import at_home

KEY, TITLE = "modbus", "solar inverters, batteries, power meters and controllers with Modbus"
PORTS = (502, 1502)                        # where devices listen
UNITS = (1, 126, 200, 201, 2, 3, 71, 240)  # usual device numbers: 126 is SMA's, 71 Kostal's, 200 and 240 Fronius' meters
EVERY = 5            # seconds between two readings
LOOK_EVERY = 600     # seconds between two looks at all that a device has
WANTED = 300         # seconds for which a reading is fetched after it was last asked for
TOO_OLD = 60         # seconds: an older reading does not count
LONGEST_PAUSE = 60   # seconds between two tries to reach a device
MOST_DEVICES = 50
MOST_POINTS = 100    # for one device
MOST_LINE = 60       # registers in one request, except for SunSpec


# --------------------------------------------------------------------------- #
# Settings
# --------------------------------------------------------------------------- #

def plain(value, longest, empty=False):
    return isinstance(value, str) and len(value) <= longest and (empty or bool(value)) and not any(hidden(c) for c in value)


def whole(value, least, most):
    return isinstance(value, int) and not isinstance(value, bool) and least <= value <= most


def must(good, what):
    if not good:
        raise ValueError("home.json, \"modbus\": %s is not in order" % what)


def check_settings(settings):
    must(isinstance(settings, dict) and isinstance(settings.get("devices"), list) and len(settings["devices"]) <= MOST_DEVICES, "\"devices\"")
    seen = set()
    for d in settings["devices"]:
        must(isinstance(d, dict) and isinstance(d.get("id"), str) and re.fullmatch(r"[a-z][a-z0-9_]{0,39}", d["id"]) and d["id"] not in seen, "an \"id\"")
        seen.add(d["id"])
        must(plain(d.get("name"), 40) and plain(d.get("host"), 300) and whole(d.get("port"), 1, 65535) and whole(d.get("unit"), 0, 255), d["id"])
        if d.get("type") == "sunspec":
            must(isinstance(d.get("parts"), list) and 0 < len(d["parts"]) <= 40 and all(isinstance(p, dict) and all(plain(p.get(k), 40, True) for k in ("maker", "model", "serial")) for p in d["parts"]), "\"parts\" of " + d["id"])
            must(isinstance(d.get("points"), list) and len(d["points"]) <= 1000 and all(isinstance(p, list) and len(p) == 3 and re.fullmatch(r"[0-9]+\.[a-z0-9_.]{1,40}", str(p[0])) and plain(p[1], 80) and plain(p[2], 12, True) for p in d["points"]), "\"points\" of " + d["id"])
        elif d.get("type") == "own":
            must(isinstance(d.get("points"), list) and 0 < len(d["points"]) <= MOST_POINTS and all(own_point(p) for p in d["points"]) and len({p["key"] for p in d["points"]}) == len(d["points"]), "\"points\" of " + d["id"])
        else:
            must(isinstance(d.get("type"), str) and d["type"] in TYPES, "the \"type\" of " + d["id"])


def own_point(p):
    return isinstance(p, dict) and isinstance(p.get("key"), str) and bool(re.fullmatch(r"[a-z][a-z0-9_]{0,39}", p["key"])) and plain(p.get("label"), 40) and plain(p.get("unit"), 12, True) \
        and p.get("function") in (HOLDING, INPUT) and p.get("format") in FORMATS and whole(p.get("register"), 0, 65536 - FORMATS[p["format"]][0]) and isinstance(p.get("swapped"), bool) \
        and isinstance(p.get("factor"), (int, float)) and not isinstance(p["factor"], bool) and 0 < abs(p["factor"]) <= 1e9


# --------------------------------------------------------------------------- #
# Devices: each knows how to fetch its readings over a connection that is open.
# fetch(bus, wanted) returns {key: (label, unit, value, when it was asked)}; wanted=None means everything.
# --------------------------------------------------------------------------- #

class SunSpec:
    def __init__(self, settings):
        self.settings, self.unit, self.count, self.blocks = settings, settings["unit"], None, []
        self.points = {key: (label, unit) for key, label, unit in settings["points"]}

    def recognise(self, bus):
        """Find each model again: an update may have moved them, and another device may have this address now."""
        found, blocks = eg_sunspec.parts(bus, self.unit), []
        for i, part in enumerate(self.settings["parts"], 1):
            same = next((f for f in found or [] if all(f[k] == part[k] for k in ("maker", "model", "serial"))), None)
            if same:
                found.remove(same)
                blocks += [("%d." % i, block) for block in same["blocks"]]
        if not blocks:
            raise OSError("another device is at this address. If it was replaced, start the program with --add modbus")
        self.blocks, self.count = blocks, bus.count

    def fetch(self, bus, wanted=None):
        bus.open()
        if bus.count != self.count:
            self.recognise(bus)
        out = {}
        for front, block in self.blocks:
            if wanted is None or any(key.startswith(front + block[0] + ".") for key in wanted):
                asked = clock()
                try:
                    got = eg_sunspec.read_block(bus, self.unit, block)
                except Refused as e:
                    if not e.no_such:
                        raise
                    self.count = None  # look for the models again
                    continue
                except OSError:
                    self.count = None
                    raise
                out.update((front + key, (label, unit, value, asked)) for key, (label, unit, value) in got.items())
        return out


class Listed:
    """A device whose registers are known from TYPES or from the owner."""

    def __init__(self, settings):
        self.unit, self.count = settings["unit"], None
        kind = TYPES.get(settings["type"], {})
        self.is_it, self.pause, self.single = kind.get("is_it"), kind.get("pause", 0), kind.get("single", False)
        if kind:
            self.list = [{"key": key, "label": label, "unit": unit, "register": register, "format": form, "tens": tens, "function": kind["function"], "swapped": kind.get("swapped", False)}
                         for key, label, unit, register, form, tens in kind["points"]]
        else:
            self.list = settings["points"]
        self.points = {p["key"]: (p["label"], p["unit"]) for p in self.list}

    def recognise(self, bus):
        if self.is_it:
            function, register, values = self.is_it
            if number(bus.read(self.unit, function, register, 1), "uint16") not in values:
                raise OSError("another kind of device is at this address")
        self.count = bus.count

    @staticmethod
    def value(p, raw):
        """None if there is no reading."""
        value = number(raw, p["format"], p["swapped"])
        if "tens" not in p:
            return None if value is None else value * p["factor"]
        most = 8 * len(raw)
        empty = {"u": ((1 << most) - 1,), "i": ((1 << most - 1) - 1, -1 << most - 1), "f": ()}[p["format"][0]]  # how these devices say "nothing"
        return None if value is None or value in empty else shifted(value, p["tens"])

    def runs(self, wanted):
        """Registers that stand next to each other go into one request. Gaps are not read: some devices refuse them."""
        out = []
        for p in sorted((p for p in self.list if wanted is None or p["key"] in wanted), key=lambda p: (p["function"], p["register"])):
            size = FORMATS[p["format"]][0]
            last = out[-1] if out else None
            if last and not self.single and last["function"] == p["function"] and last["end"] == p["register"] and p["register"] + size - last["start"] <= MOST_LINE:
                last["end"] += size
                last["points"].append(p)
            else:
                out.append({"function": p["function"], "start": p["register"], "end": p["register"] + size, "points": [p]})
        return out

    def fetch(self, bus, wanted=None):
        bus.open()
        if bus.count != self.count:
            self.recognise(bus)
        out, refused = {}, None
        for i, run in enumerate(self.runs(wanted)):
            if i and self.pause:
                time.sleep(self.pause)
            asked = clock()
            try:
                data = bus.read(self.unit, run["function"], run["start"], run["end"] - run["start"])
            except Refused as e:
                if not e.no_such:
                    raise
                refused = e  # an older or smaller model may not have all
                continue
            for p in run["points"]:
                place = 2 * (p["register"] - run["start"])
                value = self.value(p, data[place:place + 2 * FORMATS[p["format"]][0]])
                if value is not None:
                    out[p["key"]] = (p["label"], p["unit"], value, asked)
        if refused and not out:
            raise refused
        return out


def made(settings):
    return SunSpec(settings) if settings["type"] == "sunspec" else Listed(settings)


# --------------------------------------------------------------------------- #
# Running
# --------------------------------------------------------------------------- #

class Watched:
    """One device, what is wanted from it and what it last said."""

    def __init__(self, settings):
        self.device, self.name = made(settings), settings["name"]
        self.wanted, self.values, self.offered = {}, {}, dict(self.device.points)
        self.next, self.looked, self.fails, self.problem = 0, None, 0, "not asked yet"


class Line(threading.Thread):
    """Everything behind one address."""

    def __init__(self, host, port, log):
        super().__init__(name="modbus", daemon=True)
        self.bus, self.log, self.watched = Modbus(host, port), log, []
        self.wake, self.closing, self.news = threading.Event(), False, True

    def say(self, line):
        try:
            self.log("[modbus] " + clean(line))
        except Exception:
            pass  # nobody is reading

    def visit(self, w):
        now = clock()
        for key, when in list(w.wanted.items()):
            if now - when >= WANTED:
                w.wanted.pop(key)
        wanted = set(w.wanted)
        look = w.looked is None or now - w.looked >= LOOK_EVERY
        w.next = now + EVERY
        if not wanted and not look:
            w.values = {}
            return False
        try:
            got = w.device.fetch(self.bus, None if look else wanted)
        except Exception as e:  # whatever a device sends, the others go on
            if not isinstance(e, Refused):
                self.bus.close()
            w.fails, problem = w.fails + 1, str(e) or type(e).__name__
            w.next = clock() + min(LONGEST_PAUSE, EVERY * 2 ** min(w.fails, 10))
            if problem != w.problem:
                self.say("%s: %s" % (w.name, problem))
            w.problem = problem
            return bool(wanted)
        if w.problem:
            self.say("%s answers" % w.name)
        w.fails, w.problem, w.values = 0, None, got
        if look:
            w.looked = now
            more = {key: (label, unit) for key, (label, unit, *_) in got.items() if key not in w.offered}
            if more:
                w.offered.update(more)
                self.news = True
        return bool(wanted)

    def run(self):
        while not self.closing:
            self.wake.clear()
            busy = False
            for w in self.watched:
                if not self.closing and clock() >= w.next:
                    busy = self.visit(w) or busy
                else:
                    busy = busy or bool(w.wanted)
            if not busy:
                self.bus.close()  # leaves the device to others
            self.wake.wait(max(0.05, min(1, min(w.next for w in self.watched) - clock())))
        self.bus.close()


class Source:
    def __init__(self, settings, log):
        self.lines, self.names, self.devices = {}, {}, {}
        for d in settings["devices"]:
            at = (d["host"].lower(), d["port"])
            line = self.lines.setdefault(at, None) or Line(d["host"], d["port"], log)
            self.lines[at] = line
            line.watched.append(Watched(d))
            self.devices[d["id"]] = (line, line.watched[-1])
        for line in self.lines.values():
            line.start()

    def results(self):
        if not any(line.news for line in self.lines.values()) and (self.names or not self.devices):
            return None
        for line in self.lines.values():
            line.news = False
        out = []
        for id_, (line, w) in self.devices.items():
            for key, (label, unit) in list(w.offered.items()):
                name = "%s:%s/%s" % (KEY, id_, key)
                self.names[name] = (line, w, key)
                out.append({"name": name, "label": "%s %s" % (w.name, label), "unit": unit, "type": "number", "output": False})
        return out

    def value(self, name):
        line, w, key = self.names[name]
        new = key not in w.wanted
        w.wanted[key] = clock()
        if new and not w.fails:
            w.next = 0
            line.wake.set()
        got = w.values.get(key)
        if got is None:
            raise OSError(w.problem or "it has no such reading now")
        age = max(0, clock() - got[3])
        if age > TOO_OLD:
            raise OSError(w.problem or "its last reading is too old")
        return got[2], age

    def close(self):
        for line in self.lines.values():
            line.closing = True
            line.wake.set()


def start(settings, folder, log):
    return Source(settings, log)


# --------------------------------------------------------------------------- #
# Finding and the questions
# --------------------------------------------------------------------------- #

def own_network():
    """The first three numbers of this computer's address at home, such as 192.168.1, or None."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        try:
            s.connect(("192.0.2.1", 9))  # sends nothing: it only picks the way out
            address = s.getsockname()[0]
        except OSError:
            return None
    return address.rpartition(".")[0] if at_home(address) and not ipaddress.ip_address(address).is_loopback else None


def answers(place):
    try:
        socket.create_connection(place, timeout=1).close()
        return True
    except OSError:
        return False


def scan(network):
    """The addresses in this network where something listens."""
    places = [("%s.%d" % (network, n), port) for n in range(1, 255) for port in PORTS]
    with concurrent.futures.ThreadPoolExecutor(64) as pool:
        return [place for place, there in zip(places, pool.map(answers, places)) if there]


def look(place):
    """What describes itself there: ([settings without an id, ...], did anything answer in Modbus?)"""
    host, port, *unit = place
    bus, out, seen, modbus = Modbus(host, port, 1.5), [], set(), False
    for unit in unit or UNITS:
        try:
            found = eg_sunspec.parts(bus, unit)
            modbus = True
        except Refused:
            modbus = True  # a gateway without a device of this number, for one
            continue
        except (OSError, ValueError):
            if not bus.count:
                break  # nothing takes a connection there
            continue
        found = [p for p in found or [] if p["blocks"]]
        who = str([(p["maker"], p["model"], p["serial"], [b[1:] for b in p["blocks"]]) for p in found])
        if found and who not in seen:  # some answer to every number
            seen.add(who)
            out.append({"name": (" ".join(x for x in (found[0]["maker"], found[0]["model"]) if x) or "Device")[:40].strip(), "host": host, "port": port, "unit": unit, "type": "sunspec",
                        "parts": [{k: p[k] for k in ("maker", "model", "serial")} for p in found], "points": []})
    if not out:
        for key, kind in TYPES.items():
            if "is_it" in kind:
                d = {"name": kind["title"].split(",")[0][:40], "host": host, "port": port, "unit": kind["unit"], "type": key}
                try:
                    Listed(d).recognise(bus)
                    out.append(d)
                    break
                except (OSError, ValueError):
                    pass
    bus.close()
    return out, modbus


def try_out(d):
    """Read everything once and show it. Returns whether there was anything."""
    bus = Modbus(d["host"], d["port"])
    try:
        got = made(d).fetch(bus)
    except (OSError, ValueError) as e:
        print("  %s: %s" % (d["name"], clean(str(e))))
        return False
    finally:
        bus.close()
    print("  %s at %s:" % (d["name"], d["host"]))
    for label, unit, value, _ in got.values():
        print("    %s: %s" % (label, clean(("%.6g %s" % (value, unit)).strip())))
    if not got:
        print("    no readings now")
    if d["type"] == "sunspec":
        d["points"] = [[key, label, unit] for key, (label, unit, *_) in got.items()]
    return bool(got)


def place_from(answer):
    """HOST, HOST:PORT, and perhaps a device number: 192.168.1.20:502/3"""
    m = re.fullmatch(r"(\[[0-9A-Fa-f:.%\w]+\]|[^\s:/\[\]]{1,200})(?::(\d{1,5}))?(?:/(\d{1,3}))?", answer)
    if not m or (m[2] and not 0 < int(m[2]) < 65536) or (m[3] and int(m[3]) > 255):
        raise ValueError("An address such as 192.168.1.20 or 192.168.1.20:502.")
    return (m[1].strip("[]"), int(m[2]) if m[2] else None) + ((int(m[3]),) if m[3] else ())


def between(least, most, otherwise=None):
    def check(answer):
        if not answer and otherwise is not None:
            return otherwise
        if not answer.isdigit() or len(answer) > 9 or not least <= int(answer) <= most:
            raise ValueError("A whole number from %d to %d." % (least, most))
        return int(answer)
    return check


def yes(answer):
    if answer.lower() not in ("yes", "y", "no", "n"):
        raise ValueError("Please type yes or no.")
    return answer.lower() in ("yes", "y")


def short_text(longest, empty=False):
    def check(answer):
        if not plain(answer, longest, empty):
            raise ValueError("Plain text, up to %d letters." % longest)
        return answer
    return check


def ask_registers(ask, d):
    """The owner enters where the readings are, and sees at once what is there."""
    print("The list of registers is in the device's manual. Addresses count from 0 here: if the manual counts from 1, or writes 40001 or 30001 for the first one, take 1 less.")
    d.update(type="own", points=[])
    forms, taken = ", ".join(FORMATS), set()

    def form(answer):
        name, _, order = answer.lower().partition(" ")
        if name not in FORMATS or order not in ("", "swapped"):
            raise ValueError("One of: %s. Add \"swapped\" if the lowest register comes first." % forms)
        return name, bool(order)

    def factor(answer):
        try:
            value = float(answer or "1")
        except ValueError:
            value = 0
        if not 0 < abs(value) <= 1e9:
            raise ValueError("A number, such as 0.1.")
        return value
    while len(d["points"]) < MOST_POINTS:
        label = ask("\nName of a reading, such as Power (empty if that is all): ", short_text(40, True))
        if not label:
            break
        p = {"label": label, "function": INPUT if ask("Kind of register, holding or input: ", choice("holding", "input")) == "input" else HOLDING}
        p["format"], p["swapped"] = ask("How it is stored (%s): " % forms, form)
        p["register"] = ask("Its address: ", between(0, 65536 - FORMATS[p["format"]][0]))
        p["factor"] = ask("Multiply it by (empty for 1): ", factor)
        p["unit"] = ask("Unit, such as W (may be empty): ", short_text(12, True))
        p["key"] = key_for(label, set(taken))
        if try_out(dict(d, points=[p])) and ask("Is that right? (yes or no): ", yes):
            taken.add(p["key"])
            d["points"].append(p)
    return bool(d["points"])


def choice(*words):
    def check(answer):
        if answer.lower() not in words:
            raise ValueError("Please type %s." % " or ".join(words))
        return answer.lower()
    return check


def ask_type(ask, host, port, unit=None):
    """For a device that does not describe itself. Returns its settings, or None."""
    kinds = list(TYPES)
    print("\nThe device at %s does not say what it is. Which one is it?" % host)
    for i, key in enumerate(kinds, 1):
        print("  %d  %s" % (i, TYPES[key]["title"]))
    print("  %d  Another one: I enter its registers" % (len(kinds) + 1))
    while True:
        picked = ask("Number (empty to leave it out): ", lambda a: None if not a else between(1, len(kinds) + 1)(a))
        if picked is None:
            return None
        kind = TYPES[kinds[picked - 1]] if picked <= len(kinds) else None
        d = {"host": host, "port": port}
        usual = kind["unit"] if kind else 1
        d["unit"] = unit if unit is not None else ask("Its device number, also called unit or slave ID (empty for %d): " % usual, between(0, 255, usual))
        if not kind:
            d["name"] = ask("What do you call it? ", short_text(40))
            if ask_registers(ask, d):
                return d
        else:
            d.update(name=kind["title"].split(",")[0][:40], type=kinds[picked - 1])
            if try_out(d) and ask("Do these readings look right? (yes or no): ", yes):
                return d
        print("Nothing was added. Try another one, or leave it out.")


def add(devices, d):
    """Put it in the list. A SunSpec device that was known already keeps its id, so that its readings go on under their names."""
    same = [o for o in devices if (d["type"] == "sunspec" and o["type"] == "sunspec" and any(p["serial"] and p in o["parts"] for p in d["parts"]))
            or all(o[k] == d[k] for k in ("host", "port", "unit", "type")) and d["type"] != "sunspec"]
    if same:
        old = same[0]
        if d["type"] == "sunspec":  # the numbers of its parts must stay, because names begin with them
            parts = old["parts"] + [p for p in d["parts"] if p not in old["parts"]]
            if parts != d["parts"]:
                d["parts"], d["points"] = parts, []
                try_out(d)
            known = {p[0] for p in d["points"]}
            d["points"] += [p for p in old["points"] if p[0] not in known]
        devices[devices.index(old)] = dict(d, id=old["id"], name=old["name"])
        return
    names = {o["name"] for o in devices}
    name, n = d["name"], 2
    while d["name"] in names:
        d["name"], n = "%s %d" % (name[:36], n), n + 1
    devices.append(dict(d, id=key_for(d["name"], {o["id"] for o in devices})))


def set_up(folder, ask, old):
    devices = list(old["devices"]) if old else []
    if devices:
        print("\nThese are read with Modbus:")
        for i, d in enumerate(devices, 1):
            print("  %d  %s at %s" % (i, d["name"], d["host"]))
        gone = ask("Numbers of those to forget (empty to keep all): ", lambda a: numbers(len(devices))(a) if a else [])
        devices = [d for i, d in enumerate(devices, 1) if i not in gone]
    network = own_network()

    def first(answer):
        if answer.lower() in ("", "n", "no"):
            return None
        if answer.lower() in ("y", "yes"):
            if not network:
                raise ValueError("This computer's network is not known. Type the address of a device.")
            return True
        return place_from(answer)
    print("\nSolar inverters, batteries, power meters and controllers can be read with Modbus. It often has to be switched on in the device first.")
    place = ask("Look for them%s? (yes, no, or the address of a device): " % (" at all addresses from %s.1 to %s.254" % (network, network) if network else ""), first)
    if place is True:
        print("Looking for devices ...", flush=True)
        places = scan(network)
        with concurrent.futures.ThreadPoolExecutor(16) as pool:
            for (host, port), (found, modbus) in zip(places, pool.map(look, places)):
                offer(ask, devices, found, modbus, host, port)
        if not places:
            print("Nothing answers on port %s." % " or ".join(map(str, PORTS)))
        place = ask("\nAddress of another device (empty if that is all): ", lambda a: place_from(a) if a else None)
    while place and len(devices) < MOST_DEVICES:
        host, port, *unit = place
        print("Asking %s ..." % host, flush=True)
        for port in (port,) if port else PORTS:
            found, modbus = look((host, port, *unit))
            if found or modbus:
                break
        if found or modbus:
            offer(ask, devices, found, True, host, port, *unit)
        elif ask("  It does not answer like a Modbus device. Is Modbus TCP switched on in it? Enter its kind yourself? (yes or no): ", yes):
            offer(ask, devices, [], True, host, place[1] or PORTS[0], *unit)
        place = ask("\nAddress of another device (empty if that is all): ", lambda a: place_from(a) if a else None)
    return {"devices": devices[:MOST_DEVICES]} if devices else None


def offer(ask, devices, found, modbus, host, port, unit=None):
    for d in found:
        try_out(d)
        add(devices, d)
    if not found and modbus and not any((d["host"], d["port"]) == (host, port) for d in devices):
        d = ask_type(ask, host, port, unit)
        if d:
            add(devices, d)
