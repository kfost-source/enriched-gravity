# SPDX-License-Identifier: AGPL-3.0-or-later
"""Solar inverters, batteries, power meters and controllers with Modbus TCP, as a source for home.py (see eg_sources.py).

It only reads. SunSpec devices describe themselves; for others the owner picks a type or enters the registers.
Each address has one thread and one connection, because many devices accept no second one. Nothing is asked of a device
more often than needed: only what was picked, and now and then the rest, to see what it has.
"""
import concurrent.futures
import ipaddress
import re
import secrets
import socket
import threading
import time

import eg_sunspec
from devices import key_for, numbers
from eg_devices import clean, hidden
from eg_modbus import FORMATS, HOLDING, INPUT, Late, Modbus, Refused, number, shifted
from eg_modbus_types import TYPES
from eg_mqtt import at_home

KEY, TITLE = "modbus", "solar inverters, batteries, power meters and controllers with Modbus"
MORE = "To make room, start this program once with --add modbus and forget devices that you don't need. Or read some of them with a second program: it needs a new code from the Hardware tab and a --folder of its own"
PORTS = (502, 1502)                        # where devices listen
UNITS = (1, 126, 200, 201, 2, 3, 71, 240, 255)  # usual device numbers: 126 is SMA's, 71 Kostal's, 200 the first of Fronius' meters, 255 KEBA's
EVERY = 5            # seconds between two readings
LOOK_EVERY = 600     # seconds between two looks at all that a device has
WANTED = 300         # seconds for which a reading is fetched after it was last asked for
TOO_OLD = 60         # seconds: an older reading does not count
LONGEST_PAUSE = 60   # seconds between two tries to reach a device
MOST_DEVICES = 50
MOST_POINTS = 100    # for one device
MOST_READINGS = 1000  # of one device that describes itself
FIND_AGAIN = 60      # seconds between two searches for a part that is missing
LOOK_SECONDS = 30    # for a first look at one address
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
            must(isinstance(d.get("points"), list) and len(d["points"]) <= MOST_READINGS and all(isinstance(p, list) and len(p) == 3 and isinstance(p[0], str) and re.fullmatch(r"[0-9]+\.[a-z0-9_.]{1,40}", p[0]) and plain(p[1], 80) and plain(p[2], 12, True) for p in d["points"])
                 and len({p[0] for p in d["points"]}) == len(d["points"]), "\"points\" of " + d["id"])
        elif d.get("type") == "own":
            must(isinstance(d.get("points"), list) and 0 < len(d["points"]) <= MOST_POINTS and all(own_point(p) for p in d["points"]) and len({p["key"] for p in d["points"]}) == len(d["points"]), "\"points\" of " + d["id"])
        else:
            must(isinstance(d.get("type"), str) and d["type"] in TYPES, "the \"type\" of " + d["id"])


def repair(settings):
    """What is in order in damaged settings."""
    devices = []
    for d in settings["devices"]:
        try:
            check_settings({"devices": devices + [d]})
            devices.append(d)
        except (ValueError, TypeError):
            pass
    return {"devices": devices} if devices else None


def own_point(p):
    return isinstance(p, dict) and isinstance(p.get("key"), str) and bool(re.fullmatch(r"[a-z][a-z0-9_]{0,39}", p["key"])) and plain(p.get("label"), 40) and plain(p.get("unit"), 12, True) \
        and p.get("function") in (HOLDING, INPUT) and isinstance(p.get("format"), str) and p["format"] in FORMATS and whole(p.get("register"), 0, 65536 - FORMATS[p["format"]][0]) and isinstance(p.get("swapped"), bool) \
        and isinstance(p.get("factor"), (int, float)) and not isinstance(p["factor"], bool) and 0 < abs(p["factor"]) <= 1e9


# --------------------------------------------------------------------------- #
# Devices: each knows how to fetch its readings over a connection that is open.
# fetch(bus, wanted, first) returns {key: (label, unit, value, when it was asked)}; wanted=None means everything, beginning with `first`.
# --------------------------------------------------------------------------- #

class Parted:
    """What a device has is read in pieces. One that fails doesn't take the others with it: it is read last the next time."""

    def __init__(self):
        self.limit = None               # seconds for the pieces of one round, and twice as many to recognise it
        self.missing = False            # is a part of it not seen?
        self.failed, self.turn = {}, 0  # when each piece failed the last time, counted in tries
        self.tried, self.late = {}, set()  # the same for each try, and whether the last look (True) or the last other round (False) had too little time
        self.unread = []                # the pieces of the last round that gave no answer

    def pieces(self, bus, pieces, read, first, look):
        """pieces: [(its mark, its keys or how they begin, ...)]. `first` are the keys that somebody waits for."""
        out, problem = {}, None
        # After a round with too little time, those go first that waited longest.
        self.unread = sorted(pieces, key=lambda p: self.tried.get(p[0], 0) if look in self.late else (self.failed.get(p[0], 0), not self.has(p, first)))
        self.late.discard(look)
        for i, piece in enumerate(list(self.unread)):
            if i and self.pause:
                time.sleep(self.pause)
            self.turn += 1
            before, self.tried[piece[0]] = self.tried.get(piece[0], 0), self.turn
            try:
                out.update(read(bus, piece))
                self.failed.pop(piece[0], None)
                self.unread.remove(piece)
            except Late as e:
                self.late.add(look)
                if i:  # else it alone takes too long, and the others go first the next time
                    self.tried[piece[0]] = before
                problem = e
                break
            except OSError as e:
                problem = e
                self.failed[piece[0]] = self.turn
                if isinstance(e, Refused) and (out or not e.later):
                    if e.no_such:
                        self.unread.remove(piece)  # an answer: it has no such thing
                    if e.gone:
                        break  # another device may answer next
                    continue
                if not out:
                    raise
                break  # without the connection, the rest waits for the next round
        if problem and not out:
            raise problem
        return out

    def give(self, bus, times=1):
        if self.limit:
            bus.limit(times * self.limit)

    def waits(self, key):
        """Was this one not answered in the last round? Then what was read before may still count, with its age."""
        return any(self.has(p, (key,)) for p in self.unread)


def same_part(a, b):
    return all(a[k] == b[k] for k in ("maker", "model", "serial"))


class SunSpec(Parted):
    pause = 0

    def __init__(self, settings):
        super().__init__()
        self.settings, self.unit, self.count, self.blocks, self.when = settings, settings["unit"], None, [], 0
        self.again = FIND_AGAIN / 2  # seconds until the next search for a part that is missing: longer and longer
        self.points = {key: (label, unit) for key, label, unit in settings["points"]}
        # Equal parts without a serial number: only their order tells them apart, so it is looked at in each round.
        parts = settings["parts"]
        self.twins = any(same_part(a, b) for i, a in enumerate(parts) for b in parts[:i])

    def recognise(self, bus):
        """Find each model again: an update may have moved them, and another device may have this address now."""
        found, complete = eg_sunspec.parts(bus, self.unit)
        if not complete and self.blocks and bus.count == self.count and not self.twins:
            self.missing, self.when = True, time.monotonic()
            return  # what was found over this connection still holds: read() checks whose it is
        found, blocks, wanted = found or [], [], self.settings["parts"]
        if not complete:  # one of the twins may be the part that is not seen
            found = [f for f in found if sum(same_part(f, p) for p in wanted) < 2]
        self.missing = not complete
        for i, part in enumerate(wanted, 1):
            same = [f for f in found if same_part(f, part)]
            # Of several that look the same, nobody knows which one is gone or new.
            if len(same) != sum(same_part(p, part) for p in wanted):
                self.missing = True
                continue
            it = same[sum(same_part(p, part) for p in wanted[:i - 1])]
            blocks += [("%d.%s." % (i, block[0]), block, i, it["at"]) for block in it["blocks"]]
        if not blocks:
            raise OSError("another device is at this address. If it was replaced, start the program with --add modbus" if complete else "it does not say what it has now")
        bus.open()  # one that is silent after its last model has ended the connection. read() checks whose the readings are
        self.blocks, self.count, self.when = blocks, bus.count, time.monotonic()

    @staticmethod
    def has(piece, keys):
        return any(key.startswith(piece[0]) for key in keys)

    def number(self, mark):
        """1 for the first meter of this device, 2 for the second, also while one of them is away."""
        def kind(m):
            return m.split(".")[1].rstrip("0123456789")
        marks = {"%s.%s." % tuple(key.split(".")[:2]) for key in self.points} | {b[0] for b in self.blocks}
        return sorted((m for m in marks if kind(m) == kind(mark)), key=lambda m: (int(m.split(".")[0]), len(m), m)).index(mark) + 1

    def read(self, bus, piece):
        mark, block, i, at = piece
        asked = time.monotonic()
        try:
            got = eg_sunspec.read_block(bus, self.unit, block)
            # Another part may have come to this place since, such as the next meter when one is switched off, or behind a gateway another device.
            if not same_part(eg_sunspec.who(bus, self.unit, at), self.settings["parts"][i - 1]):
                raise OSError("its parts have moved")
        except OSError as e:
            if not isinstance(e, (Late, Refused)) or getattr(e, "no_such", False):
                self.count = None  # look for the models again
            raise
        kind, number_ = block[0].rstrip("0123456789"), self.number(mark)
        return {"%d.%s" % (i, key): (eg_sunspec.titled(kind, number_, label), unit, value, asked) for key, (label, unit, value) in got.items()}

    def fetch(self, bus, wanted=None, first=()):
        bus.open()
        self.give(bus, 2)
        if bus.count != self.count or wanted is None or self.twins or (self.missing and time.monotonic() - self.when > self.again):
            try:
                self.recognise(bus)
                self.again = min(LOOK_EVERY, 2 * self.again) if self.missing else FIND_AGAIN / 2
            except Refused:  # busy, perhaps
                if bus.count != self.count or self.twins:
                    raise  # else what was found over this connection still holds
        self.give(bus)
        return self.pieces(bus, [p for p in self.blocks if wanted is None or self.has(p, wanted)], self.read, first, wanted is None)


class Listed(Parted):
    """A device whose registers are known from TYPES or from the owner."""

    def __init__(self, settings):
        super().__init__()
        self.unit, self.count = settings["unit"], None
        kind = TYPES.get(settings["type"], {})
        self.is_it, self.pause, self.single = kind.get("is_it"), kind.get("pause", 0), kind.get("single", not kind)  # the owner has tried each register alone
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

    @staticmethod
    def has(piece, keys):
        return any(p["key"] in keys for p in piece[1]["points"])

    def read(self, bus, piece):
        run, out, asked = piece[1], {}, time.monotonic()
        try:
            data = bus.read(self.unit, run["function"], run["start"], run["end"] - run["start"])
        except Refused as e:
            if e.gone:
                self.count = None  # another device may answer there the next time
            raise
        for p in run["points"]:
            place = 2 * (p["register"] - run["start"])
            value = self.value(p, data[place:place + 2 * FORMATS[p["format"]][0]])
            if value is not None:
                out[p["key"]] = (p["label"], p["unit"], value, asked)
        return out

    def fetch(self, bus, wanted=None, first=()):
        bus.open()
        self.give(bus, 2)
        if bus.count != self.count or wanted is None:
            self.recognise(bus)
        self.give(bus)
        return self.pieces(bus, [((run["function"], run["start"]), run) for run in self.runs(wanted)], self.read, first, wanted is None)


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
        self.again = FIND_AGAIN / 2  # seconds until the next look, if something is missing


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
        now = time.monotonic()
        for key, when in list(w.wanted.items()):
            if now - when >= WANTED:
                w.wanted.pop(key)
        wanted = set(w.wanted)
        look = w.looked is None or now - w.looked >= LOOK_EVERY
        w.next = now + EVERY
        if not wanted and not look:
            w.values = {}
            if isinstance(w.device, Listed):
                w.device.count = None  # nobody watches whether another one comes to its place
            return False
        w.device.limit = LOOK_SECONDS if len(self.watched) > 1 else None  # the others behind this address wait
        try:
            got = w.device.fetch(self.bus, None if look else wanted, wanted)
        except Exception as e:  # whatever a device sends, the others go on
            if not isinstance(e, (Late, Refused)):
                self.bus.close()
            w.fails, problem = w.fails + 1, str(e) or type(e).__name__
            w.next = time.monotonic() + min(LONGEST_PAUSE, EVERY * 2 ** min(w.fails, 10))
            if problem != w.problem:
                self.say("%s: %s" % (w.name, problem))
            w.problem = problem
            return bool(wanted)
        if w.problem:
            self.say("%s answers" % w.name)
        # Somebody may have begun to want a reading while the others were being read: it was not asked for yet.
        late = set() if look else set(list(w.wanted)) - wanted
        kept = {key: old for key, old in w.values.items() if key not in got and (key in late or w.device.waits(key))}
        w.fails, w.problem, w.values = 0, None, dict(kept, **got)
        if look:
            more = {key: (label, unit) for key, (label, unit, *_) in got.items() if key not in w.offered}
            if len(w.offered) + len(more) > MOST_READINGS:
                more = {}
            if more:
                w.offered.update(more)
                self.news = True
            # If something gave no answer, the next look comes soon, and later and later while that brings nothing.
            w.again = min(LOOK_EVERY, FIND_AGAIN if more else 2 * w.again) if w.device.unread or w.device.missing else FIND_AGAIN / 2
            w.looked = now - LOOK_EVERY + w.again if w.device.unread or w.device.missing else now
        return bool(wanted)

    def run(self):
        while not self.closing:
            self.wake.clear()
            busy = False
            for w in self.watched:
                if not self.closing and time.monotonic() >= w.next:
                    busy = self.visit(w) or busy
                else:
                    busy = busy or bool(w.wanted)
            if not busy:
                self.bus.close()  # leaves the device to others
            self.wake.wait(max(0.05, min(1, min(w.next for w in self.watched) - time.monotonic())))
        self.bus.close()


def shorter(name, most):
    """Cut in the middle, because a number at the end tells two of a kind apart."""
    last = name.rpartition(" ")[2]
    return name if len(name) <= most else name[:most - len(last) - 1].strip() + " " + last if last.isdigit() and len(last) < 4 else name[:most].strip()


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
        try:
            return self.listed()
        except Exception:
            for line in self.lines.values():
                line.news = True
            raise

    def listed(self):
        out = []
        for id_, (line, w) in self.devices.items():
            for key, (label, unit) in list(w.offered.items()):
                name = "%s:%s/%s" % (KEY, id_, key)
                self.names[name] = (line, w, key)
                out.append({"name": name, "label": "%s %s" % (shorter(w.name, 59 - len(label)), label), "unit": unit, "type": "number", "output": False, "device": w.name})
        return out

    def value(self, name):
        line, w, key = self.names[name]
        new = key not in w.wanted
        w.wanted[key] = time.monotonic()
        if new and not w.fails:
            w.next = 0
            line.wake.set()
        got = w.values.get(key)
        if got is None:
            raise OSError(w.problem or "it has no such reading now")
        age = max(0, time.monotonic() - got[3])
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
    bus, out, seen = Modbus(host, port, 1.5, LOOK_SECONDS), [], []
    try:
        bus.open()
    except ValueError:
        return [], False  # not even a name
    except OSError:
        time.sleep(1)  # it may take one connection only, and not have noticed yet that the last one has ended
    for number_ in unit or UNITS:
        try:
            found, complete = eg_sunspec.parts(bus, number_)
            if not complete:
                time.sleep(1)  # busy, perhaps
                try:
                    found = max(found, eg_sunspec.parts(bus, number_)[0] or [], key=lambda f: sum(len(p["blocks"]) for p in f))
                except (OSError, ValueError):
                    pass  # then what was seen first has to do
        except Refused:
            continue  # a gateway without a device of this number, for one
        except (OSError, ValueError):
            if not bus.count:
                break  # nothing takes a connection there
            continue
        if not found:
            continue
        found = [p for p in found if p["blocks"]]
        who = [(p["maker"], p["model"], p["serial"], [b[1:] for b in p["blocks"]]) for p in found]
        if found and who not in seen:  # some answer to every number
            seen.append(who)
            out.append({"name": (" ".join(x for x in (found[0]["maker"], found[0]["model"]) if x) or "Device")[:40].strip(), "host": host, "port": port, "unit": number_, "type": "sunspec",
                        "parts": [{k: p[k] for k in ("maker", "model", "serial")} for p in found[:40]], "points": []})
    for key, kind in TYPES.items() if not out and bus.count else ():
        if "is_it" in kind:
            d = {"name": kind["title"].split(",")[0][:40], "host": host, "port": port, "unit": unit[0] if unit else kind["unit"], "type": key}
            try:
                Listed(d).recognise(bus)
                out.append(d)
                break
            except (OSError, ValueError):
                pass
    bus.close()
    return out, bus.answered


def why_not(host, ports):
    """(The reason, the port that it is about)"""
    problems = []
    for port in ports:
        bus = Modbus(host, port)
        try:
            bus.open()
            return "Port %d takes a connection, but does not answer like a Modbus device" % port, port
        except (OSError, ValueError) as e:
            problems.append("No connection on port %d: %s" % (port, clean(str(e))))
        finally:
            bus.close()
    return problems[0], ports[0]


def try_out(d):
    """Read everything once and show it. Returns whether there was anything."""
    bus = Modbus(d["host"], d["port"], total=2 * LOOK_SECONDS)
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
        d["points"] = [[key, label, unit] for key, (label, unit, *_) in got.items()][:MOST_READINGS]
    return bool(got)


def place_from(answer):
    """HOST, HOST:PORT, and perhaps a device number: 192.168.1.20:502/3"""
    m = re.fullmatch(r"(\[[0-9A-Fa-f:.%\w]+\]|[^\s:/\[\]]{1,200})(?::(\d{1,5}))?(?:/(\d{1,3}))?", answer)
    if not m or not plain(answer, 300) or (m[2] and not 0 < int(m[2]) < 65536) or (m[3] and int(m[3]) > 255):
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
    print("The list of registers is in the device's manual. Addresses count from 0 here. If the manual counts from 1, take 1 less. If it writes 40001 or 30001 for the first one, take away 40001 or 30001.")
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


def is_same(old, d):
    """Is this a device that is in the list already?"""
    here = all(old[k] == d[k] for k in ("host", "port", "unit"))
    if old["type"] != d["type"] or d["type"] == "own":
        return False
    if d["type"] != "sunspec":
        return here
    return any(p in old["parts"] for p in d["parts"]) if here else bool(d["parts"][0]["serial"]) and old["parts"][0] == d["parts"][0]


def new_id(name):
    """With a random part: the hub may still have readings of a forgotten device picked, and no other one may get its id."""
    return "%s_%s" % (key_for(name, set())[:30].strip("_"), secrets.token_hex(4))


def add(devices, d):
    """Put it in the list. A SunSpec device that was known already keeps its id, so that its readings go on under their names."""
    same = [o for o in devices if is_same(o, d)]
    if same:
        old = same[0]
        if d["type"] == "sunspec":  # the numbers of its parts must stay, because names begin with them
            parts, new = list(old["parts"]), list(d["parts"])
            for p in parts:
                if p in new:
                    new.remove(p)
            if parts + new != d["parts"]:
                d["parts"], d["points"] = (parts + new)[:40], old["points"]
                try_out(d)
            known = {p[0] for p in old["points"]}
            d["points"] = (old["points"] + [p for p in d["points"] if p[0] not in known])[:MOST_READINGS]
        devices[devices.index(old)] = dict(d, id=old["id"], name=old["name"])
        return
    names = {o["name"] for o in devices}
    name, n = d["name"], 2
    while d["name"] in names:
        d["name"], n = "%s %d" % (name[:36], n), n + 1
    devices.append(dict(d, id=new_id(d["name"])))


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
                if found or (modbus and not any((d["host"], d["port"]) == (host, port) for d in devices)):
                    offer(ask, devices, found, host, port)
                elif not modbus:
                    print("  Something listens at %s, port %d, but it does not answer like a Modbus device." % (host, port))
        if not places:
            print("Nothing answers on port %s." % " or ".join(map(str, PORTS)))
        place = ask("\nAddress of another device (empty if that is all): ", lambda a: place_from(a) if a else None)
    while place and len(devices) < MOST_DEVICES:
        host, port, *unit = place
        print("Asking %s ..." % host, flush=True)
        ports = (port,) if port else PORTS
        for port in ports:
            found, modbus = look((host, port, *unit))
            if found or modbus:
                break
        if found or modbus:
            offer(ask, devices, found, host, port, *unit)
        else:
            reason, port = why_not(host, ports)
            print("  %s. Is Modbus TCP switched on in the device?" % reason)
            if ask("  Say what it is anyway? (yes or no): ", yes):
                offer(ask, devices, [], host, port, *unit)
        place = ask("\nAddress of another device (empty if that is all): ", lambda a: place_from(a) if a else None)
    return {"devices": devices[:MOST_DEVICES]} if devices else None


def offer(ask, devices, found, host, port, unit=None):
    """Add what was found. If it doesn't say what it is, the owner does."""
    for d in found:
        try_out(d)
        add(devices, d)
    if not found:
        d = ask_type(ask, host, port, unit)
        if d:
            add(devices, d)
