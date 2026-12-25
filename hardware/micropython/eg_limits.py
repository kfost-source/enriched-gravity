# SPDX-License-Identifier: AGPL-3.0-or-later
"""The limits and the emergency stop set in the hub, enforced by the board itself.

docs/automation.md is the specification. This decides like HubLimits in hardware/eg_node.py, and
must pass the same cases (test/limits-cases.json). Times are whole milliseconds, because many boards
calculate fractions with only about seven digits.
"""
import binascii
import hashlib
import json
import os

FOREVER = 1000000000      # longer than any limit, and still a small number for a board
SETTLE = 30000            # a sensor must be good for this long after a fault
TRUST_SENT = 30000        # how long a command counts as running although the hardware says otherwise
REPORT = 60000            # how long an output's own report counts
SAVE_MS = 60000           # how often the time used today is saved while an output runs
RETRY_SAVE_MS = 20000     # when to try again if that failed
DAY = 86400000
UNCERTAIN_MS = 600000     # how often it is saved while the date may be wrong
VERSION = 1
NO_FILE = 2               # ENOENT


def sha256_hex(data):
    return binascii.hexlify(hashlib.sha256(data).digest()).decode()


def same_text(a, b):
    """Compare without telling, by the time it takes, where the difference is."""
    a, b = a.encode(), b.encode()
    different = len(a) ^ len(b)
    for i in range(min(len(a), len(b))):
        different |= a[i] ^ b[i]
    return different == 0


class NotUnderstood(Exception):
    """Signed by the hub, but not something this board can keep."""


class Ignored(Exception):
    """Not signed by the hub, or not newer than what this board has: it goes on with that."""


def number(v, low=None, high=None):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or v - v != 0 or low is not None and v < low or high is not None and v > high:
        raise NotUnderstood("not a number in range")
    return v


def whole(rules, name, low, high):
    if name in rules and number(rules[name], low, high) != int(rules[name]):
        raise NotUnderstood(name + " is not a whole number")


def fields(value, allowed, needed=()):
    if not isinstance(value, dict) or any(k not in allowed for k in value) or any(k not in value for k in needed):
        raise NotUnderstood("unexpected or missing settings")
    return value


def items(value):
    if not isinstance(value, list):
        raise NotUnderstood("not a list")
    return value


def check_set(data):
    """Refuse a set unless every part of it is understood. Returns its channels by key."""
    parts = ("version", "project", "revision", "stop", "timeZone", "channels", "sensors", "limits")
    fields(data, parts, parts)
    if type(data["version"]) is not int or data["version"] != VERSION:
        raise NotUnderstood("a newer version of the limits. Update the program on this board")
    if not isinstance(data["project"], str) or type(data["stop"]) is not bool or type(data["revision"]) is not int or not 1 <= data["revision"] <= 1 << 52:
        raise NotUnderstood("project, stop or revision is not valid")
    channels = {}
    names = ("key", "kind", "type", "min", "max")
    for c in items(data["channels"]):
        fields(c, names, names)
        if not isinstance(c["key"], str) or c["key"] in channels or c["kind"] not in ("sensor", "actuator") or c["type"] not in ("number", "boolean") or number(c["min"]) >= number(c["max"]):
            raise NotUnderstood("a channel is not valid")
        channels[c["key"]] = c
    for rules in fields(data["sensors"], channels).values():
        for name in fields(rules, ("maxAgeSec", "min", "max")):
            number(rules[name])
    for key, rules in fields(data["limits"], [k for k in channels if channels[k]["kind"] == "actuator"]).items():
        fields(rules, ("safe", "maxOnSec", "restSec", "maxDailySec", "minOnSec", "minOffSec", "interlocks"))
        if "safe" in rules:
            number(rules["safe"], channels[key]["min"], channels[key]["max"])
        for name in ("maxOnSec", "restSec", "maxDailySec"):
            whole(rules, name, 1, 86400)
        for name in ("minOnSec", "minOffSec"):
            whole(rules, name, 0, 3600)
        for lock in items(rules.get("interlocks", [])):
            bands = isinstance(lock, dict) and lock.get("block") in ("below", "above")
            names_ = ("sensor", "block", "at", "clear") if bands else ("sensor", "block")
            fields(lock, names_, names_)
            if lock["sensor"] not in channels or lock["sensor"] == key or not (bands or lock["block"] in ("on", "off")):
                raise NotUnderstood("a condition of %s is not valid" % key)
            if bands and (number(lock["clear"]) <= number(lock["at"])) == (lock["block"] == "below"):
                raise NotUnderstood("a condition of %s has no dead band" % key)
    return channels


def only(data, channels, own):
    """The part of a set that concerns this board: its outputs, and what their conditions depend on."""
    limits = {k: v for k, v in data["limits"].items() if k in own}
    needed = {lock["sensor"] for rules in limits.values() for lock in rules.get("interlocks", [])}
    return {"project": data["project"], "revision": data["revision"], "stop": data["stop"], "limits": limits,
            "sensors": {k: v for k, v in data["sensors"].items() if k in needed or k in own},
            "channels": [c for c in channels.values() if c["key"] in needed or c["key"] in own and c["kind"] == "actuator"]}


class Rules:
    """One set, and how much of each limit is used."""

    def __init__(self, data, before=None, safe=None, own=None):
        """`own` are the outputs of this board; `safe` holds their safe values, which the hub cannot change."""
        self.data, self.limits, self.stop = data, data["limits"], data["stop"]
        self.channels = {c["key"]: c for c in data["channels"]}
        self.outputs = {k: c for k, c in self.channels.items() if c["kind"] == "actuator" and (own is None or k in own)}
        self.safe = {}
        for key, c in self.outputs.items():
            # Without one, the value closest to 0. For a motor that turns both ways the lowest is full speed.
            self.safe[key] = self.limits.get(key, {}).get("safe", min(c["max"], max(c["min"], 0)))
            if safe and key in safe:
                self.safe[key] = safe[key]
        self.sensors, self.locks = (before.sensors if before else {}), {}
        # An output that is missing from a set may come back in a later one: its times still count.
        self.gone = dict(before.gone) if before else {}
        if before:
            self.gone.update(before.state)
        self.state = {key: self.gone.pop(key, None) or self.fresh() for key in self.outputs}

    @staticmethod
    def fresh():
        """It may have run until just now, so begin with the break."""
        return {"sent": None, "sent_age": 0, "ordered": False, "told": 0, "still": 0, "running": False,
                "run": FOREVER, "off": 0, "date": "", "daily": 0, "back": "", "since": 0, "blocked": None, "ending": False}

    def same(self, key, a, b):
        c = self.outputs[key]
        return bool(a) == bool(b) if c["type"] == "boolean" else abs(a - b) <= (c["max"] - c["min"]) / 100

    def max_age(self, key):
        return int(self.data["sensors"].get(key, {}).get("maxAgeSec", 60) * 1000)

    def rest(self, key):
        rules = self.limits.get(key, {})
        return int(max(rules.get("restSec", 60), rules.get("minOffSec", 0)) * 1000)

    def look_at_sensors(self, readings, elapsed):
        """What is wrong with each sensor, or None."""
        trouble = {}
        for key, c in self.channels.items():
            rules, reading = self.data["sensors"].get(key, {}), readings.get(key)
            why = None
            if reading is None:
                why = "has not sent a reading"
            elif not 0 <= reading[1] <= self.max_age(key):
                why = "has stopped sending readings"
            elif not rules.get("min", c["min"]) <= reading[0] <= rules.get("max", c["max"]):
                why = "sends readings that cannot be right"
            known = self.sensors.get(key)
            if why:
                self.sensors[key] = [True, SETTLE]
            elif known is None:
                self.sensors[key] = [False, 0]
            elif known[0]:
                known[0] = False  # good again from now on, not since the last look
            else:
                known[1] = max(0, known[1] - elapsed)
            trouble[key] = why or ("has only just come back" if self.sensors[key][1] else None)
        return trouble

    def interlocked(self, key, readings, trouble):
        reason = None
        for i, lock in enumerate(self.limits.get(key, {}).get("interlocks", [])):
            sensor, block, name = lock["sensor"], lock["block"], (key, i)
            if trouble[sensor]:
                self.locks[name] = True
                reason = reason or "%s %s" % (sensor, trouble[sensor])
                continue
            if (self.channels[sensor]["type"] == "boolean") != (block in ("on", "off")):
                self.locks[name] = True
                reason = reason or "%s was changed, so its condition no longer fits" % sensor
                continue
            value = readings[sensor][0]
            if block in ("on", "off"):
                locked = bool(value) == (block == "on")
            else:
                sign = 1 if block == "below" else -1
                if value * sign <= lock["at"] * sign:
                    locked = True
                elif value * sign >= lock["clear"] * sign:
                    locked = False
                else:
                    locked = self.locks.get(name, True)
            self.locks[name] = locked
            if locked:
                reason = reason or "%s is %s" % (sensor, {"on": "on", "off": "off", "below": "too low", "above": "too high"}[block])
        return reason

    @staticmethod
    def count_day(o, date, elapsed):
        """Does the time used belong to today? As in the hub's limits.js. "back" is the day that it was counted for, before
        the hub's date went back by more than two days. Until the date is there again, only the very next day or 24 hours
        of this program running ("since") begin a new one, however the date is corrected. Without a date, nothing does."""
        if not date:
            return
        if o["back"]:
            o["since"] += elapsed
        elif not o["date"]:
            o["date"] = date  # the time so far was used without a date. In doubt it was today
        later = date > o["date"]
        if o["since"] >= DAY or later and date != o["back"] and (date > o["back"] or date == next_day(o["date"])):
            o["date"], o["daily"], o["back"], o["since"] = date, 0, "", 0
        elif later:
            o["date"] = date
            if date == o["back"]:
                o["back"], o["since"] = "", 0
        elif o["date"] > next_day(next_day(date)):
            o["back"], o["date"] = max(o["back"], o["date"]), date

    def step(self, elapsed, date, readings):
        """One moment. `elapsed` in ms, `date` the local date as text, `readings` {channel: (value, age in ms)}.
        Returns {output: reason} for each that must be at its safe value."""
        trouble, result = self.look_at_sensors(readings, elapsed), {}
        for key, o in self.state.items():
            rules, safe, reading, rest = self.limits.get(key, {}), self.safe[key], readings.get(key), self.rest(key)
            max_on = rules.get("maxOnSec")
            fresh = reading is not None and 0 <= reading[1] <= REPORT
            o["sent_age"] += elapsed
            sent_on = o["sent"] is not None and o["sent"] != safe
            slow = sent_on and self.same(key, o["sent"], safe)  # told to run close to "off", so only "off" itself is off
            said_on = reading is not None and (reading[0] != safe if slow else not self.same(key, reading[0], safe))
            running = said_on or sent_on and (not fresh or reading[1] >= o["sent_age"] or o["sent_age"] < TRUST_SENT)
            self.count_day(o, date, elapsed)
            # The time since the last look belongs to what the output was doing then.
            if o["running"]:
                o["run"] += elapsed
                o["daily"] += elapsed
            elif o["off"] is not None:
                o["off"] += elapsed
            if o["off"] is not None and o["off"] >= rest:
                o["run"] = 0
            if running != o["running"]:
                o["off"] = 0
            o["running"] = running
            # The reading may be wrong, so the time since it was told to run has a say, too.
            if o["ordered"]:
                o["told"] += elapsed
                o["still"] = 0
            else:
                o["still"] += elapsed
                if o["still"] >= rest:
                    o["told"] = 0
            o["ordered"] = sent_on
            overdue = sent_on and max_on is not None and o["told"] >= max_on * 1000
            if overdue:
                o["run"], o["off"] = FOREVER, 0

            blocked = self.interlocked(key, readings, trouble)  # always, to keep its memory up to date
            if self.stop:
                blocked = "emergency stop"
            elif blocked:
                pass
            elif "maxDailySec" in rules and o["daily"] >= rules["maxDailySec"] * 1000:
                blocked = "its running time for today is used up"
            elif max_on is not None and o["run"] >= max_on * 1000:
                blocked = "it has run for as long as it may and takes a break"
            elif not running and o["off"] is not None and o["off"] < rules.get("minOffSec", 0) * 1000:
                blocked = "it has only just stopped"
            o["blocked"] = blocked
            if blocked and (self.stop or running or overdue):
                o["ending"] = not self.stop
                result[key] = blocked
            elif o["ending"]:
                result[key] = "it was stopped, and nobody has set it since"
        return result

    def sent(self, key, value):
        o = self.state.get(key)
        if o:
            if o["sent"] != value:
                o["sent_age"] = 0
            o["sent"] = value

    def refusal(self, key, value):
        """Why this output may not be set to this value now, or None. Goes by the last step."""
        c = self.outputs.get(key)
        if not c:
            return "it is not an output of this project"
        if value == self.safe[key]:
            return None
        if not c["min"] <= value <= c["max"] or c["type"] == "boolean" and value not in (0, 1):
            return "%s is outside its range in the hub" % value
        o = self.state[key]
        # Switched off a moment ago, and the hardware has not even reported it yet.
        if not self.stop and self.limits.get(key, {}).get("minOffSec") and o["running"] and o["sent"] == self.safe[key] and o["sent_age"] < TRUST_SENT:
            return "it has only just stopped"
        return o["blocked"]


class Calendar:
    """The local date, from the hub's signed time and a clock that nobody can set."""

    def __init__(self, clock_ms):
        self.clock_ms, self.date, self.midnight = clock_ms, "", None

    def set(self, day):
        date, left = day["date"], number(day["left"], 0, 100000)
        parts = date.split("-")
        if not "2000" <= date < "3000" or [len(p) for p in parts] != [4, 2, 2] or not all(c in "0123456789" for p in parts for c in p) or not ("01" <= parts[1] <= "12" and "01" <= parts[2] <= "31"):
            raise NotUnderstood("the date is not valid")
        self.date, self.midnight = date, self.clock_ms() + int(left * 1000)

    def today(self):
        while self.midnight is not None and self.clock_ms() >= self.midnight:
            self.date = next_day(self.date)
            self.midnight += 86400000
        return self.date


def next_day(date):
    year, month, day = [int(p) for p in date.split("-")]
    leap = year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)
    day += 1
    if day > (31, 29 if leap else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)[month - 1]:
        month, day = month + 1, 1
    if month > 12:
        year, month = year + 1, 1
    return "%04d-%02d-%02d" % (year, month, day)


class Store:
    """Two files, written in turn. A power cut during a write can only damage the older one, on any
    kind of file system. Each carries a number that goes up, and a signature made with the node key."""

    def __init__(self, sign, path="limits", feed=lambda: None):
        self.sign, self.paths, self.feed = sign, (path + ".a", path + ".b"), feed
        self.count, self.slot = 0, 1  # what the last good file has, and which one it is
        self.damaged = False          # is one of them not whole?

    def load(self):
        """The newest content that is whole, or None. Raises ValueError if there are only damaged files."""
        best, newest = None, None
        for slot, path in enumerate(self.paths):
            try:
                try:
                    data = self.read(path)
                except Exception as e:
                    if isinstance(e, OSError) and e.args and e.args[0] == NO_FILE:
                        continue
                    data = self.read(path)  # once more: it may only have been a moment without memory
                age = (data["set"]["revision"], data["count"])  # a newer set wins, whatever its number is
                if newest is None or age > newest:
                    best, newest, self.count, self.slot = data, age, data["count"], slot
            except Exception:
                self.damaged = True
        if best is None and self.damaged:
            raise ValueError("the saved limits are damaged")
        return best

    def read(self, path):
        with open(path, "rb") as fh:
            text, _, signature = fh.read().decode().partition("\n")
        data = json.loads(text)
        if not same_text(self.sign(text), signature) or type(data["count"]) is not int:
            raise ValueError
        return data

    def save(self, data):
        """Raises OSError if it did not work. The other file is still there then."""
        self.write(data)
        self.feed()
        if self.damaged:  # the other file is not usable, or could not be read and may be older with a higher number
            self.write(data)
            self.damaged = False

    def write(self, data):
        slot = 1 - self.slot
        data["count"] = self.count + 1
        text = json.dumps(data)
        raw = (text + "\n" + self.sign(text)).encode()
        with open(self.paths[slot], "wb") as fh:
            fh.write(raw)
        if hasattr(os, "sync"):
            os.sync()
        with open(self.paths[slot], "rb") as fh:
            if fh.read() != raw:
                raise OSError("it does not read back what was written")
        self.count, self.slot = data["count"], slot


class Limits:
    """What the board keeps from the hub: the set, how much of it is used, and whether to trust it."""

    def __init__(self, own, clock_ms, node_id="", sign=None, store=None, log=print):
        self.own, self.clock_ms, self.node_id, self.sign, self.store, self.log = own, clock_ms, node_id, sign, store, log
        self.rules = None
        self.problem = None     # why nothing may run, although no limit says so
        self.refused = None     # the same for the hub, if it is about the set it sent
        self.ask_at = 0         # when to ask again for a set that was too large
        self.made_for = sorted(own)  # the outputs this board had when it got the set
        self.calendar = Calendar(clock_ms)
        self.looked = self.saved = clock_ms()
        self.unsaved = False
        self.unconfirmed = False  # a copy was damaged: the other may not be the newest set
        self.retry_at = None    # when to try to save again, if it failed the last time
        self.running = []       # outputs with a daily limit that were running at the last look
        self.days = []          # which day the time of each output with a daily limit is counted for, as last saved
        if store:
            self.load()

    @property
    def revision(self):
        """For the hub. None: do not send a set now."""
        if self.problem and self.clock_ms() < self.ask_at:
            return None
        return self.rules.data["revision"] if self.rules and self.made_for == sorted(self.own) else 0

    # -- the file ------------------------------------------------------------- #

    def load(self):
        try:
            kept = self.store.load()
            if kept is None:
                return
            self.rules = Rules(kept["set"], None, self.own, self.own)
            self.made_for = kept["own"]
            for key, (date, daily) in kept["used"].items():
                o = self.rules.state.get(key)
                if o is None:
                    o = self.rules.gone[key] = Rules.fresh()
                o["date"], o["daily"] = date, daily
                o["back"], o["since"] = kept.get("back", {}).get(key, ("", 0))  # older versions do not save it
            if self.store.damaged:  # perhaps the power failed during a write, or this is not the newest set
                self.unconfirmed = True
                self.problem = "one copy of the saved limits is damaged, and the hub has not confirmed the other yet"
                self.log("[limits] " + self.problem)
            self.unsaved = True  # a first try, to know in time if it does not work
        except Exception as e:
            self.rules = None
            self.problem = "the saved limits are damaged, and the hub has not sent them again"
            self.log("[limits] %s: %r" % (self.problem, e))

    def save_due(self):
        # Unconfirmed, it would make the damage unnoticeable after the next restart.
        return self.unsaved and not self.unconfirmed and (self.retry_at is None or self.clock_ms() >= self.retry_at)

    def save(self):
        self.unsaved = False
        if not self.store or not self.rules:
            return
        self.saved = self.clock_ms()
        try:
            used, back = {}, {}
            for states in (self.rules.gone, self.rules.state):
                for key, o in states.items():
                    if o["daily"] or o["back"] or "maxDailySec" in self.rules.limits.get(key, ()):
                        # If the power fails now, nobody knows how long it went on, so count until the next time.
                        used[key] = [o["date"], o["daily"] + (SAVE_MS if key in self.running else 0)]
                        if o["back"]:
                            back[key] = [o["back"], o["since"]]
            self.store.save({"set": self.rules.data, "own": self.made_for, "used": used, "back": back})
            self.retry_at = None
        except Exception as e:
            self.unsaved, self.retry_at = True, self.clock_ms() + RETRY_SAVE_MS
            self.log("[limits] could not save the limits, will try again: %r" % e)

    # -- from the hub --------------------------------------------------------- #

    def refuse(self, code, why):
        """The hub has limits that this board cannot keep. It must not switch anything on without them."""
        if self.problem != why:
            self.log("[limits] nothing may run: " + why)
        self.refused, self.problem, self.ask_at = code, why, self.clock_ms() + SAVE_MS

    def take(self, reply, asked=True):
        """What the hub's signed reply says about limits. Comes before any command in it.
        `asked`: did the request name a revision? True if there is a new set, None if taking it went wrong."""
        old = self.rules
        try:
            if "day" in reply:
                self.calendar.set(reply["day"])
        except Exception as e:
            self.log("[limits] ignored the date from the hub: %r" % e)
        try:
            sent = reply.pop("limits", None)
            if sent:
                self.accept(sent)
                return True
        except Ignored as e:
            self.log("[limits] ignored limits from the hub: %s" % e)
            return False
        except NotUnderstood as e:
            self.refuse("not_understood", "the hub's limits are not understood: %s" % e)
            return False
        except MemoryError:
            self.rules = old
            self.refuse("too_large", "the hub's limits are too large for this board")
            return False
        except Exception as e:  # an error in this program. The set may hold an emergency stop
            self.rules = old
            self.refuse("not_understood", "an error while taking up the hub's limits: %r" % e)
            return None
        if asked and self.rules and "day" in reply:  # in Simulation the hub says nothing about limits
            self.problem, self.refused, self.unconfirmed = None, None, False  # what it has is the newest
        return False

    def accept(self, sent):
        try:
            text, signature = sent["set"], sent["signature"]
            genuine = same_text(self.sign("v1:limits:%s:%s" % (self.node_id, sha256_hex(text.encode()))), signature)
        except (ValueError, TypeError, KeyError, AttributeError):
            genuine = False
        if not genuine:
            raise Ignored("the signature is not the hub's")
        try:
            data = json.loads(text)
            channels = check_set(data)
        except (ValueError, TypeError, KeyError, AttributeError) as e:
            raise NotUnderstood(repr(e))
        if self.rules and data["project"] != self.rules.data["project"]:
            raise Ignored("they are for another project")
        if self.rules and data["revision"] <= (self.revision or 0):
            raise Ignored("they are older than the ones in use")
        if self.rules and data["revision"] <= self.rules.data["revision"]:
            self.store.damaged = True  # a restored hub: no older file with a higher number may win after a restart
        self.rules = Rules(only(data, channels, self.own), self.rules, self.own, self.own)
        self.problem, self.refused, self.unconfirmed = None, None, False
        self.made_for, self.unsaved = sorted(self.own), True
        self.log("[limits] the hub's limits are in force (for %d of %d outputs here)" % (sum(any(k != "safe" for k in r) for r in self.rules.limits.values()), len(self.own)))
        for key, rules in self.rules.limits.items():
            for lock in rules.get("interlocks", []):
                if lock["sensor"] not in self.reads:
                    self.log("[limits] %s stays off: it depends on %s, which this board does not read" % (key, lock["sensor"]))

    reads = ()  # the channels this board reports

    # -- while it runs -------------------------------------------------------- #

    def step(self, readings, last):
        """{output: reason} for each that must be at its safe value now. `readings` is {channel: (value, when)},
        `last` is {output: the value it was last set to}."""
        now = self.clock_ms()
        elapsed, self.looked = now - self.looked, now
        if not self.rules:
            return {}
        due = self.rules.step(elapsed, self.calendar.today(), {k: (r[0], now - r[1]) for k, r in readings.items()})
        for key, value in last.items():
            if key not in self.rules.state and value != self.own[key]:
                due[key] = "the hub no longer knows this output"  # so nobody else can switch it off
        running = sorted(k for k, o in self.rules.state.items() if o["running"] and "maxDailySec" in self.rules.limits.get(k, ()))
        if running != self.running or running and now - self.saved >= SAVE_MS:
            self.running, self.unsaved = running, True  # save(), once nothing waits to be switched off
        days = sorted((k, o["date"], o["back"]) for k, o in self.rules.state.items() if o["date"] and "maxDailySec" in self.rules.limits.get(k, ()))
        # Also before anything has run: after a power cut the date may be wrong. And with "since", or many restarts would hold the time for ever.
        if days != self.days or now - self.saved >= UNCERTAIN_MS and any(back for _, _, back in days):
            self.days, self.unsaved = days, True
        return due

    def is_there(self, key, reading, safe):
        """Is an output that was told to go off really off, as far as anyone can tell?"""
        if reading is None:
            return not self.rules.stop
        return key not in self.rules.state or self.rules.same(key, reading[0], safe)

    def refusal(self, channel, value, broken):
        """Why this output may not run at this value, or None. `broken`: is any sensor of this board broken?"""
        if self.problem:
            return self.problem
        if self.rules:
            why = self.rules.refusal(channel, value)
            if not why and self.retry_at is not None and "maxDailySec" in self.rules.limits.get(channel, ()):
                why = "this board cannot save how long it ran today"
            if why or self.rules.limits.get(channel, {}).get("interlocks"):  # these say which sensors it depends on
                return why
        return "nothing may run while a sensor is broken" if broken else None

    def sent(self, channel, value, new=False):
        if self.rules:
            self.rules.sent(channel, value)
            if new and channel in self.rules.state:
                self.rules.state[channel]["ending"] = False
