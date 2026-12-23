#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Enriched Gravity reference node.

Runs on anything with Python 3.8+ (Raspberry Pi, any Linux box) and uses only the
standard library. It is also the reference to port from for MicroPython / ESP32.

What it does, every few seconds:
  1. reads your sensors            -> read_sensors()      (edit this)
  2. POSTs them to the hub, signed with the node key (HMAC-SHA256)
  3. verifies the hub's signed reply and applies any commands in it
                                   -> apply_command()     (edit this)
  4. puts outputs in a safe state  -> fail_safe()         (edit this)
     on start, on stop (Ctrl+C, service stop), when a sensor or a command fails or hangs,
     and when the hub cannot be reached for a while
  5. keeps your outputs within    -> LIMITS               (edit this)
     by itself, also while the hub or the network is down

The node only ever makes outbound HTTPS requests. Nothing listens on your network.

    python3 eg_node.py --env node.env --demo     # made-up readings, to test the link
    python3 eg_node.py --env node.env            # your real hardware
"""
import argparse
import datetime
import hashlib
import hmac
import json
import math
import os
import queue
import secrets
import signal
import ssl
import stat
import sys
import threading
import time
import urllib.error
import urllib.request
from urllib.parse import urlparse

COMMAND_MAX_AGE_MS = 30_000   # never act on a stale command
FAIL_SAFE_AFTER = 5           # consecutive failed syncs before fail_safe() runs
HANG_SECONDS = 10             # a hardware function that takes longer counts as hung
SWITCH_OFF_SECONDS = 3        # the same, when an output's time is up: then fail_safe() takes over
RESEND_SECONDS = 10           # how often an output that does not follow is told again
SAVE_SECONDS = 60             # how often the running time of the day is saved
GRACE_SECONDS = 1             # how long an urgent call waits for the hardware call before it
SYNC_SECONDS = 25             # longest wait for the hub, however slowly it answers


class CommandRefused(Exception):
    """Raise this in apply_command() to decline a command without touching the output."""


# --------------------------------------------------------------------------- #
# Your hardware goes here.
# --------------------------------------------------------------------------- #

# What each output may do, whatever the hub says. Enforced here, with or without a network.
#
#   safe       the output's safe value, always allowed (default 0). Any other value is "running".
#   min, max   a command outside this range is refused
#   maxOnSec   longest run. Sending "on" again does not extend it. None means no limit. An output
#              where neither this nor the hub's limits state it only accepts its safe value.
#   restSec    the run time only starts over after a break this long (default 60, or minOffSec if
#              that is longer). A shorter break does not reset it, and a restart counts as used up.
#   minOffSec  after any stop, and after a restart, it stays off at least this long
#
# Limits set in the hub are kept here too. Where both have one, the stricter one holds, and the
# safe value given here is the one that counts.
#
# Example:  LIMITS = {"pump": {"maxOnSec": 900, "restSec": 300}, "vent": {"safe": 100, "maxOnSec": None}}
LIMITS = {}


# These three functions run in a helper thread, normally always the same one. If a call hangs,
# it is left behind and a new thread takes over, so fail_safe() can run while another call is still
# stuck. Never wait without a time limit in here, neither for a lock nor for a device.

def read_sensors():
    """Return {channel_key: number_or_bool} for every channel this node measures.

    Keys must match the project's channels (Dashboard tab shows each key on hover).
    Also report the current state of your actuators so the dashboard shows reality,
    not just what was requested.

    A value can also be a function that takes the reading. Prefer that: each function is
    called on its own, so one broken sensor does not hide the others. Raspberry Pi example:

        return {"tank_level": read_ultrasonic_percent, "valve_open": lambda: valve.position}

    A sensor that raises an error or hangs is logged and left out, and fail_safe() runs once
    when the fault appears. While any sensor is broken, outputs only accept their safe value.
    """
    return {}


def apply_command(channel, value):
    """Drive an actuator. The value is within the hub's range and your LIMITS, but check
    anything else that matters here: this is the last line of defence.

    Returning means "done", and the hub is told so. To decline a command, raise
    CommandRefused. Any other error counts as a hardware fault: fail_safe() runs.
    """
    raise CommandRefused("edit apply_command() to drive real hardware")


def fail_safe():
    """Close valves, stop pumps, or hold a known-good schedule. Called on start, on stop,
    when a sensor or a command fails, and when the hub has been unreachable for a while.
    Design it to be safe with no network, and to be called at any time, more than once:
    if it raises an error it is tried again, and commands are ignored until it works.
    Switch the outputs first and print last: print() can fail once a terminal is closed."""
    log("[fail-safe] put outputs in their safe state here")


# --------------------------------------------------------------------------- #
# Protocol (see hardware/README.md). You should not need to edit below here.
# --------------------------------------------------------------------------- #

class NodeError(Exception):
    pass


class Node:
    def __init__(self, url, node_id, key, timeout=10):
        parsed = urlparse(url)
        local = parsed.hostname in ("localhost", "127.0.0.1", "::1")
        if parsed.scheme != "https" and not (parsed.scheme == "http" and local):
            raise NodeError("EG_URL must be https:// (plain http is accepted for localhost only)")
        self.endpoint = url.rstrip("/") + "/api/node/v1/sync"
        self.node_id = node_id
        self.key = key.encode()
        self.timeout = timeout
        self.clock_offset_ms = 0
        # Default context = system CA store, hostname checking and certificate validation ON.
        self.tls = ssl.create_default_context() if parsed.scheme == "https" else None

    def _sign(self, message):
        return hmac.new(self.key, message.encode(), hashlib.sha256).hexdigest()

    def signed_limits(self, text, signature):
        """Did the hub sign this set of limits for this node?"""
        expected = self._sign(f"v1:limits:{self.node_id}:{hashlib.sha256(text.encode()).hexdigest()}")
        return hmac.compare_digest(str(signature).encode(), expected.encode())

    def sync(self, values, acks=(), describe=False, limits=None, _retry=True):
        message = {"values": values, "acks": list(acks)}
        if limits is not None:
            message["limits"] = limits  # the revision of the limits we have, 0 for none
        if describe:
            message["describe"] = True  # ask the hub for the project's channel list
        body = json.dumps(message, separators=(",", ":")).encode()
        ts = str(int(time.time() * 1000) + self.clock_offset_ms)
        nonce = secrets.token_urlsafe(12)
        request = urllib.request.Request(self.endpoint, data=body, method="POST", headers={
            "Content-Type": "application/json",
            "X-EG-Node": self.node_id,
            "X-EG-Timestamp": ts,
            "X-EG-Nonce": nonce,
            "X-EG-Signature": self._sign(f"v1:{self.node_id}:{ts}:{nonce}:{hashlib.sha256(body).hexdigest()}"),
        })
        try:
            with urllib.request.urlopen(request, timeout=self.timeout, context=self.tls) as response:
                status, raw, reply_sig = response.status, response.read(), response.headers.get("X-EG-Signature", "")
        except urllib.error.HTTPError as e:
            status, raw, reply_sig = e.code, e.read(), e.headers.get("X-EG-Signature", "")
        except (urllib.error.URLError, OSError) as e:
            raise NodeError(f"cannot reach the hub: {e}") from e

        signed = hmac.compare_digest(reply_sig, self._sign(f"v1:reply:{nonce}:{hashlib.sha256(raw).hexdigest()}"))
        try:
            data = json.loads(raw or b"{}")
        except ValueError:
            data = {}
        if status == 401 and data.get("error") == "clock_skew" and signed and _retry:
            # No battery-backed clock? Adopt the hub's time (the correction is signed) and retry once.
            self.clock_offset_ms = int(data["serverTime"]) - int(time.time() * 1000)
            return self.sync(values, acks, describe, limits, _retry=False)
        if status != 200:
            raise NodeError(f"hub refused the request: HTTP {status} {data.get('error', '')}".strip())
        if not signed:
            raise NodeError("reply signature mismatch: ignoring the reply")
        return data


def load_env(path):
    mode = os.stat(path).st_mode
    if mode & (stat.S_IRGRP | stat.S_IROTH):
        print(f"[warning] {path} is readable by other users. Run: chmod 600 {path}", file=sys.stderr)
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


class Demo:
    """Made-up but plausible readings for whatever channels the project defines, so you
    can prove the whole link end to end (readings up, commands down) before wiring anything.
    The channel list comes from the hub in the signed reply to the first sync."""

    def __init__(self):
        self.channels = None
        self.state = {}

    def describe(self, channels):
        self.channels = {c["key"]: c for c in channels}
        for key, c in self.channels.items():
            lo, hi = c.get("min", 0), c.get("max", 100)
            start = c.get("initial")
            if c.get("type") == "boolean":
                self.state[key] = bool(start) if start is not None else False
            else:
                # Start inside the channel's healthy band, so a first test does not open on warnings.
                ok_lo = lo if c.get("warnLow") is None else c["warnLow"]
                ok_hi = hi if c.get("warnHigh") is None else c["warnHigh"]
                self.state[key] = float(start) if start is not None else (ok_lo + ok_hi) / 2
        print(f"[demo] simulating {len(self.channels)} channels: {', '.join(self.channels)}")

    def read(self):
        for key, c in (self.channels or {}).items():
            if c.get("kind") != "sensor":
                continue  # actuators hold whatever was last commanded
            if c.get("type") == "boolean":
                if secrets.randbelow(40) == 0:
                    self.state[key] = not self.state[key]
            else:
                lo, hi = c.get("min", 0), c.get("max", 100)
                step = (hi - lo) * (secrets.randbelow(201) - 100) / 20000  # +/- 0.5 % of range
                self.state[key] = round(max(lo, min(hi, self.state[key] + step)), 3)
        return dict(self.state)

    def apply(self, channel, value):
        c = (self.channels or {}).get(channel)
        if not c or c.get("kind") != "actuator":
            raise CommandRefused("unknown actuator")
        if c.get("type") == "boolean":
            value = bool(value)
        elif not (c.get("min", 0) <= value <= c.get("max", 100)):
            raise CommandRefused(f"value {value} is out of range")
        self.state[channel] = value
        print(f"[demo] {channel} -> {value}")

    def fail_safe(self):
        for key, c in (self.channels or {}).items():
            if c.get("kind") == "actuator":
                self.state[key] = False if c.get("type") == "boolean" else c.get("min", 0)


class Stop(BaseException):
    """A stop signal arrived. Not an Exception, so ordinary error handling cannot swallow it."""


def log(message):
    """Print, but never let a closed or full log get in the way of a safe state."""
    try:
        print(message, file=sys.stderr, flush=True)
    except Exception:
        pass


def why(error):
    return str(error) if isinstance(error, NodeError) else f"{type(error).__name__}: {error}"


def usable(value):
    """A finite number or True/False."""
    try:
        return isinstance(value, (bool, int, float)) and math.isfinite(value)
    except OverflowError:
        return False


class Hung(Exception):
    """A call did not come back in time. It may still be going on."""


class Job:
    """One call made by a helper thread."""

    def __init__(self, function, *args):
        self.function, self.args = function, args
        self.result = self.error = None
        self.queued = False
        self.done = threading.Event()

    @property
    def running(self):
        return self.queued and not self.done.is_set()

    def run(self):
        try:
            self.result = self.function(*self.args)
        except BaseException as e:
            self.error = e
        self.done.set()

    def answer(self):
        if self.error is not None:
            raise self.error
        return self.result


class Helper:
    """A thread that makes calls which may hang, one after the other."""

    def __init__(self):
        self.jobs = queue.SimpleQueue()
        self.last = None
        threading.Thread(target=self.work, daemon=True).start()

    def work(self):
        while True:
            job = self.jobs.get()
            if job is None:
                return
            job.run()

    @property
    def busy(self):
        return self.last is not None and self.last.running

    def submit(self, job):
        self.last = job
        job.queued = True
        self.jobs.put(job)

    def retire(self):
        """End the thread once its current call returns, if it ever does."""
        self.jobs.put(None)


class Output:
    """The limits of one output, and how much of its run time is used."""

    def __init__(self, limits, now):
        self.own_safe = limits.get("safe")
        self.safe = 0 if self.own_safe is None else self.own_safe
        self.min, self.max = limits.get("min", -math.inf), limits.get("max", math.inf)
        self.stated = "maxOnSec" in limits
        self.max_on = math.inf if limits.get("maxOnSec") is None else limits["maxOnSec"]
        self.min_off = limits.get("minOffSec", 0)
        self.rest = limits.get("restSec", max(60, self.min_off))
        # An earlier run of this program may have used it all, so begin with the break.
        self.used = 0 if self.max_on == math.inf else self.max_on
        self.on_since, self.off_since = None, now

    @property
    def deadline(self):
        return math.inf if self.on_since is None else self.on_since + self.max_on - self.used

    def refuse_to_run(self, now):
        """Why it may not start now, or None."""
        if self.on_since is not None:
            return None
        off = now - self.off_since
        if off < self.min_off:
            return f"it must stay off for {math.ceil(self.min_off - off)} s more"
        if self.used >= self.max_on and off < self.rest:
            return f"its run time is used up, it must rest for {math.ceil(self.rest - off)} s more"
        return None

    def start(self, now):
        if self.on_since is None:
            if now - self.off_since >= self.rest:
                self.used = 0
            self.on_since = now

    def stop(self, now):
        if self.on_since is not None:
            self.used += now - self.on_since
            self.on_since, self.off_since = None, now


def check_limits(limits):
    """Refuse a mistyped limit: it must not go unnoticed."""
    seconds = {"maxOnSec": 1, "restSec": 1, "minOffSec": 0}
    for channel, rules in limits.items():
        def bad(problem):
            raise ValueError(f"LIMITS for {channel}: {problem}")

        for name, value in rules.items():
            if name == "maxOnSec" and value is None:
                continue
            if name in seconds:
                if type(value) is not int or not seconds[name] <= value <= 86_400:
                    bad(f"{name} must be a whole number of seconds, {seconds[name]} to 86400")
            elif name not in ("safe", "min", "max"):
                bad(f"there is no setting called {name}")
            elif not usable(value):
                bad(f"{name} must be a number")
        if not rules.get("min", -math.inf) <= rules.get("safe", 0) <= rules.get("max", math.inf):
            bad("the safe value must lie within min and max")
        if "restSec" in rules and rules.get("maxOnSec") is None:
            bad("restSec has no effect without maxOnSec")
        if rules.get("restSec", math.inf) < rules.get("minOffSec", 0):
            bad("restSec must not be shorter than minOffSec")
    return limits


def check_set(data):
    """Refuse a set of limits from the hub unless every part of it is understood."""
    def fields(value, allowed, needed=()):
        if not isinstance(value, dict) or not set(needed) <= set(value) <= set(allowed):
            raise ValueError(f"unexpected or missing settings: {str(value)[:80]}")
        return value

    def number(value, low=-math.inf, high=math.inf):
        if isinstance(value, bool) or not usable(value) or not low <= value <= high:
            raise ValueError(f"not a number in range: {str(value)[:40]}")
        return value

    def seconds(rules, name, low, high):
        if name in rules and number(rules[name], low, high) != int(rules[name]):
            raise ValueError(f"{name} is not a whole number")

    parts = ("version", "project", "revision", "stop", "timeZone", "channels", "sensors", "limits")
    fields(data, parts, parts)
    if type(data["version"]) is not int or data["version"] != 1:
        raise ValueError(f"unknown version {str(data['version'])[:20]}")
    if not isinstance(data["project"], str) or type(data["stop"]) is not bool or type(data["revision"]) is not int or not 1 <= data["revision"] <= 2 ** 52:
        raise ValueError("project, stop or revision is not valid")
    channels = {}
    for c in data["channels"]:
        names = ("key", "kind", "type", "min", "max")
        fields(c, names, names)
        if number(c["min"]) >= number(c["max"]) or c["key"] in channels or c["kind"] not in ("sensor", "actuator") or c["type"] not in ("number", "boolean"):
            raise ValueError(f"channel {str(c['key'])[:40]} is not valid")
        channels[c["key"]] = c
    for key, rules in fields(data["sensors"], channels).items():
        fields(rules, ("maxAgeSec", "min", "max"))
        for name in rules:
            number(rules[name])
    for key, rules in fields(data["limits"], [k for k, c in channels.items() if c["kind"] == "actuator"]).items():
        fields(rules, ("safe", "maxOnSec", "restSec", "maxDailySec", "minOnSec", "minOffSec", "interlocks"))
        if "safe" in rules:
            number(rules["safe"], channels[key]["min"], channels[key]["max"])
        for name in ("maxOnSec", "restSec", "maxDailySec"):
            seconds(rules, name, 1, 86_400)
        for name in ("minOnSec", "minOffSec"):
            seconds(rules, name, 0, 3_600)
        for lock in rules.get("interlocks", []):
            bands = lock.get("block") in ("below", "above")
            names = ("sensor", "block", "at", "clear") if bands else ("sensor", "block")
            fields(lock, names, names)
            if lock["sensor"] not in channels or lock["sensor"] == key or not (bands or lock["block"] in ("on", "off")):
                raise ValueError(f"a condition of {key} is not valid")
            if bands and (number(lock["clear"]) <= number(lock["at"])) == (lock["block"] == "below"):
                raise ValueError(f"a condition of {key} has no dead band")
    return data


class HubLimits:
    """The limits set in the hub, enforced here. Specification: docs/automation.md. This decides
    exactly like server/limits.js (without its programs): both must pass test/limits-cases.json."""

    SETTLE = 30      # seconds a sensor must be good for after a fault
    TRUST_SENT = 30  # how long a command counts as running although the hardware says otherwise

    def __init__(self, data, before=None, after_restart=False, own_safe=None):
        self.data, self.limits, self.stop = data, data["limits"], data["stop"]
        self.channels = {c["key"]: c for c in data["channels"]}
        self.outputs = {k: c for k, c in self.channels.items() if c["kind"] == "actuator"}
        self.safe = {k: self.limits.get(k, {}).get("safe", 0 if c["type"] == "boolean" else c["min"]) for k, c in self.outputs.items()}
        self.safe.update({k: v for k, v in (own_safe or {}).items() if k in self.outputs})
        self.sensors, self.locks = (before.sensors if before else {}), {}
        self.state = {}
        for key in self.outputs:
            fresh = {"sent": None, "sent_age": 0, "running": False, "run": 0, "off": None, "date": "", "daily": 0, "blocked": None, "ending": False}
            if after_restart:
                fresh.update(run=math.inf, off=0)  # it may have run until just now, so begin with the break
            self.state[key] = before.state.get(key, fresh) if before else fresh

    def same(self, key, a, b):
        c = self.outputs[key]
        return bool(a) == bool(b) if c["type"] == "boolean" else abs(a - b) <= (c["max"] - c["min"]) / 100

    def max_age(self, key):
        return self.data["sensors"].get(key, {}).get("maxAgeSec", 60)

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
                self.sensors[key] = {"bad": True, "wait": self.SETTLE}
            elif known is None:
                self.sensors[key] = {"bad": False, "wait": 0}
            elif known["bad"]:
                known["bad"] = False  # good again from now on, not since the last look
            else:
                known["wait"] = max(0, known["wait"] - elapsed)
            trouble[key] = why or ("has only just come back" if self.sensors[key]["wait"] else None)
        return trouble

    def interlocked(self, key, readings, trouble):
        reason = None
        for i, lock in enumerate(self.limits.get(key, {}).get("interlocks", [])):
            sensor, block, name = lock["sensor"], lock["block"], (key, i)
            if trouble[sensor]:
                self.locks[name] = True
                reason = reason or f"{sensor} {trouble[sensor]}"
                continue
            value = readings[sensor][0]
            if block in ("on", "off"):
                locked = bool(value) == (block == "on")
            else:
                past = (lambda a, b: a <= b) if block == "below" else (lambda a, b: a >= b)
                if past(value, lock["at"]):
                    locked = True
                elif past(lock["clear"], value):
                    locked = False
                else:
                    locked = self.locks.get(name, True)
            self.locks[name] = locked
            if locked:
                reason = reason or f"{sensor} is " + {"on": "on", "off": "off", "below": "too low", "above": "too high"}[block]
        return reason

    def step(self, elapsed, date, readings):
        """One moment. `elapsed` is in seconds, `date` the local date as text, `readings` is
        {channel: (value, age)}. Returns {output: reason} for each that must be at its safe value."""
        trouble, result = self.look_at_sensors(readings, elapsed), {}
        for key, o in self.state.items():
            rules, safe, reading = self.limits.get(key, {}), self.safe[key], readings.get(key)
            fresh = reading is not None and 0 <= reading[1] <= self.max_age(key)
            o["sent_age"] += elapsed
            sent_on = o["sent"] is not None and o["sent"] != safe
            said_on = reading is not None and not self.same(key, reading[0], safe)
            running = said_on or (sent_on and (not fresh or reading[1] >= o["sent_age"] or o["sent_age"] < self.TRUST_SENT))
            if date > o["date"]:
                o.update(date=date, daily=0)
            # The time since the last look belongs to what the output was doing then.
            if o["running"]:
                o["run"] += elapsed
                o["daily"] += elapsed
            elif o["off"] is not None:
                o["off"] += elapsed
            if o["off"] is not None and o["off"] >= max(rules.get("restSec", 60), rules.get("minOffSec", 0)):
                o["run"] = 0
            if running != o["running"]:
                o["off"] = 0
            o["running"] = running

            blocked = self.interlocked(key, readings, trouble)  # always, to keep its memory up to date
            if self.stop:
                blocked = "emergency stop"
            elif blocked:
                pass
            elif o["daily"] >= rules.get("maxDailySec", math.inf):
                blocked = "its running time for today is used up"
            elif "maxOnSec" in rules and o["run"] >= rules["maxOnSec"]:
                blocked = "it has run for as long as it may and takes a break"
            elif not running and o["off"] is not None and o["off"] < rules.get("minOffSec", 0):
                blocked = "it has only just stopped"
            o["blocked"] = blocked
            if blocked and (self.stop or running):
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
        if not c["min"] <= value <= c["max"] or (c["type"] == "boolean" and value not in (0, 1)):
            return f"{value} is outside its range in the hub"
        return None if value == self.safe[key] else self.state[key]["blocked"]

    @property
    def watching(self):
        """Could a limit step in at any moment?"""
        return self.stop or any(o["running"] or o["ending"] for o in self.state.values())


class Calendar:
    """The local date, from the hub's signed time and a clock that nobody can set."""

    def __init__(self):
        self.date, self.midnight = "", math.inf

    def set(self, day):
        date, left = day["date"], day["left"]
        datetime.datetime.strptime(date, "%Y-%m-%d")
        if not usable(left):
            raise ValueError("the time until midnight is not a number")
        self.date, self.midnight = date, time.monotonic() + left

    def today(self):
        while time.monotonic() >= self.midnight:
            self.date = (datetime.datetime.strptime(self.date, "%Y-%m-%d") + datetime.timedelta(days=1)).strftime("%Y-%m-%d")
            self.midnight += 86_400
        return self.date


class Controller:
    """The loop between the hardware functions and the hub. Its one rule: whatever goes
    wrong, outputs end up in their safe state, and nothing undone is reported as done.

    Only the main thread decides anything. Calls that may hang (hardware, network) are made by
    helper threads, while the main thread waits for them in wait(), and there keeps enforcing
    run times and can always be stopped."""

    def __init__(self, node, read, apply, safe, demo=None, limits=None, limits_file=None):
        self.node, self.read, self.apply, self.safe, self.demo = node, read, apply, safe, demo
        self.acks = []          # commands applied since the last successful sync
        self.faults = {}        # sensor -> error, for faults that are still present
        self.failed_syncs = 0
        self.is_safe = True     # False while fail_safe() is owed and has not succeeded yet
        self.stopping = False
        self.finishing = False  # on the way out: a stop signal has nothing left to interrupt
        now = time.monotonic()  # a clock that nobody can set
        self.outputs = {channel: Output(rules, now) for channel, rules in (limits or {}).items()}
        self.interventions = 0  # how often outputs were switched by this program itself
        self.enforcing = False
        self.hardware, self.network = Helper(), Helper()
        self.commands = []      # apply_command() calls that have not come back
        self.safe_job = None
        self.hung = {}          # sensor -> its call that has not come back
        self.readings = {}      # channel -> (value, when), as last read
        self.hub, self.hub_text, self.hub_signature = None, "", ""  # the limits set in the hub
        self.distrust = False   # the saved limits were altered or damaged
        self.calendar = Calendar()
        self.looked, self.asked, self.saved = now, {}, now
        self.limits_file = limits_file
        self.load_limits()

    def check_stop(self):
        """Stop now, even if something swallowed the Stop."""
        if self.stopping:
            raise Stop

    # -- limits set in the hub ----------------------------------------------- #

    def accept_limits(self, text, signature, after_restart=False):
        """Use this set if the hub signed it for this node, it is newer, and all of it is understood."""
        if not isinstance(text, str) or not self.node.signed_limits(text, signature):
            raise ValueError("the signature is not the hub's")
        data = check_set(json.loads(text))
        if self.hub and data["project"] != self.hub.data["project"]:
            raise ValueError("they are for another project")
        if self.hub and data["revision"] <= self.hub.data["revision"]:
            raise ValueError("they are older than the ones in use")
        own_safe = {k: o.own_safe for k, o in self.outputs.items() if o.own_safe is not None}
        self.hub = HubLimits(data, self.hub, after_restart or self.hub is None, own_safe)
        self.hub_text, self.hub_signature, self.distrust = text, signature, False
        for channel, output in self.outputs.items():
            if output.own_safe is None:
                output.safe = self.hub.safe.get(channel, 0)

    def load_limits(self):
        if not self.limits_file:
            return
        try:
            with open(self.limits_file, encoding="utf-8") as fh:
                saved = json.load(fh)
            self.accept_limits(saved["limits"], saved["signature"], after_restart=True)
            for key, (date, daily) in saved["used"].items():
                if key in self.hub.state:
                    self.hub.state[key].update(date=str(date), daily=float(daily))
        except FileNotFoundError:
            pass  # none yet
        except Exception as e:
            self.hub, self.distrust = None, True
            log(f"[limits] the saved limits cannot be used, so nothing may run until the hub sends them again: {why(e)}")

    def save_limits(self):
        self.saved = time.monotonic()
        if not self.limits_file or not self.hub:
            return
        used = {k: [o["date"], o["daily"]] for k, o in self.hub.state.items() if o["daily"]}
        new = self.limits_file + ".new"
        try:
            with open(os.open(new, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as fh:
                json.dump({"limits": self.hub_text, "signature": self.hub_signature, "used": used}, fh)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(new, self.limits_file)  # all or nothing, even if the power fails
        except OSError as e:
            log(f"[limits] could not save the limits: {why(e)}")

    def take_limits(self, reply):
        """What the hub's signed reply says about limits. Comes before any command in it."""
        try:
            if "day" in reply:
                self.calendar.set(reply["day"])
            sent = reply.get("limits")
            if not sent:
                return
            self.accept_limits(sent["set"], sent["signature"])
        except Exception as e:
            log(f"[limits] ignored limits from the hub: {why(e)}")
            return
        log(f"[limits] the hub's limits are in force ({len(self.hub.limits)} outputs)")
        self.save_limits()
        if self.hub.stop:
            self.make_safe("emergency stop")

    def enforce_hub_limits(self):
        now = time.monotonic()
        elapsed, self.looked = now - self.looked, now
        if not self.hub:
            return
        ran = {k for k, o in self.hub.state.items() if o["running"]}
        due = self.hub.step(elapsed, self.calendar.today(), {k: (v, now - t) for k, (v, t) in self.readings.items()})
        for channel, reason in due.items():
            safe, reading = self.hub.safe[channel], self.readings.get(channel)
            first = self.hub.state[channel]["sent"] != safe
            # Once sent, only again if the hardware does not report it: a relay may stick.
            missing = self.hub.stop if reading is None else not self.hub.same(channel, reading[0], safe)
            if first or (missing and now - self.asked.get(channel, -math.inf) >= RESEND_SECONDS):
                self.asked[channel] = now
                self.switch_off(channel, safe, reason)
        stopped = any(not self.hub.state[k]["running"] for k in ran)
        counted = any("maxDailySec" in rules for rules in self.hub.limits.values())
        if counted and (stopped or (ran and now - self.saved >= SAVE_SECONDS)):
            self.save_limits()

    # -- waiting, and what must go on meanwhile ------------------------------ #

    def wait(self, job, seconds):
        """Wait for a call without neglecting the outputs. False if it takes too long."""
        end = time.monotonic() + seconds
        while not job.done.is_set():
            self.enforce()
            now = time.monotonic()
            if now >= end:
                break
            # In short steps: Windows handles Ctrl+C only between them.
            job.done.wait(max(0, min(0.2, end - now, self.next_deadline() - now)))
        return job.done.is_set()

    def pause(self, seconds):
        end = time.monotonic() + seconds
        while True:
            self.enforce()
            now = time.monotonic()
            if now >= end:
                return
            limit = 0.2 if any(job.running for job in self.commands) or (self.hub and self.hub.watching) else math.inf
            time.sleep(max(0, min(limit, end - now, self.next_deadline() - now)))

    def next_deadline(self):
        if self.enforcing or self.finishing:
            return math.inf
        return min((o.deadline for o in self.outputs.values()), default=math.inf)

    def enforce(self):
        """Switch off outputs whose time is up, and undo commands that came through late."""
        if self.enforcing or self.finishing:
            return
        self.enforcing = True
        try:
            for channel, output in self.outputs.items():
                if time.monotonic() >= output.deadline:
                    self.switch_off(channel, output.safe, "it reached its longest run time")
            self.enforce_hub_limits()
            if any(job.done.is_set() for job in self.commands if job is not self.current):
                self.commands = [job for job in self.commands if not job.done.is_set() or job is self.current]
                self.make_safe("a command that had hung came through after all")
        finally:
            self.enforcing = False

    def switch_off(self, channel, safe, reason):
        self.interventions += 1
        log(f"[limits] switching {channel} to its safe value: {reason}")
        self.note(channel, safe)  # before trying: it may not go on even if switching it off fails
        if any(job.running for job in self.commands):
            self.make_safe("another command was still going on")  # which could undo a single switch
            return
        try:
            self.drive(channel, safe, SWITCH_OFF_SECONDS)
        except Exception as e:
            log(f"[limits] could not switch {channel}: {why(e)}")
            self.make_safe("an output did not switch off")

    def note(self, channel, value):
        """Remember what an output was set to."""
        output = self.outputs.get(channel)
        if output:
            if value == output.safe:
                output.stop(time.monotonic())
            else:
                output.start(time.monotonic())
        if self.hub:
            self.hub.sent(channel, value)

    # -- calls to the hardware ----------------------------------------------- #

    def call(self, job, seconds):
        if self.hardware.busy:
            self.wait(self.hardware.last, GRACE_SECONDS)
        if self.hardware.busy:
            self.replace_helper()
        self.hardware.submit(job)
        if not self.wait(job, seconds):
            self.replace_helper()
            raise Hung(f"no answer within {seconds} s")
        return job.answer()

    def replace_helper(self):
        old, self.hardware = self.hardware, Helper()
        old.retire()

    current = None  # the command that drive() is waiting for

    def drive(self, channel, value, seconds):
        job, before = Job(self.apply, channel, value), self.current
        self.commands.append(job)
        self.current = job
        try:
            self.call(job, seconds)
        finally:
            self.current = before
            if not job.running and job in self.commands:
                self.commands.remove(job)

    def make_safe(self, reason):
        self.interventions += 1
        self.acks = []  # the safe state overrides these commands, so do not report them as done
        self.is_safe = False
        try:
            if self.safe_job and self.safe_job.running and not self.wait(self.safe_job, HANG_SECONDS):
                raise Hung("fail_safe() is still hanging")
            job = self.safe_job = Job(self.safe)
            self.call(job, HANG_SECONDS)
            for channel, output in self.outputs.items():
                self.note(channel, output.safe)
            for channel, safe in (self.hub.safe if self.hub else {}).items():
                self.hub.sent(channel, safe)
            self.is_safe = True
        except Exception as e:
            log(f"[fail-safe] FAILED, will try again: {why(e)}")
        log(f"[fail-safe] {reason}")
        return self.is_safe

    def read_one(self, key, function):
        job = self.hung.get(key)
        if job and job.running:
            raise Hung("still no answer")  # do not pile up calls
        self.hung.pop(key, None)
        job = Job(function)
        try:
            return self.call(job, HANG_SECONDS)
        except Hung:
            self.hung[key] = job
            raise

    def read_all(self):
        """Every usable reading, and the sensors that failed (sensor -> error)."""
        values, faults = {}, {}
        try:
            readings = self.read_one("read_sensors()", lambda: dict(self.read()))
        except Exception as e:
            self.readings = {}
            return {}, {"read_sensors()": why(e)}
        for key, value in readings.items():
            try:
                if callable(value):
                    value = self.read_one(key, value)
                if not isinstance(key, str) or not usable(value):
                    raise ValueError("the reading is not a finite number or True/False")
                values[key] = value
                self.readings[key] = (value, time.monotonic())
            except Exception as e:
                faults[str(key)] = why(e)
                self.readings.pop(key, None)
            self.check_stop()
        return values, faults

    # -- the loop ------------------------------------------------------------ #

    def sync(self, values, describe):
        if self.network.busy:
            raise NodeError("the hub has still not answered the last sync")
        job = Job(self.node.sync, values, list(self.acks), describe, self.hub.data["revision"] if self.hub else 0)
        self.network.submit(job)
        if not self.wait(job, SYNC_SECONDS):
            raise NodeError(f"the hub did not answer within {SYNC_SECONDS} s")
        return job.answer()

    def cycle(self):
        """One round: read, sync, apply. Returns True if all of it worked."""
        if not self.is_safe:
            self.make_safe("retried")
        values, faults = self.read_all()
        self.check_stop()
        new = [k for k in faults if k not in self.faults]
        for key in new:
            log(f"[node] sensor fault: {key}: {faults[key]}")
        for key in self.faults:
            if key not in faults:
                log(f"[node] sensor working again: {key}")
        self.faults = faults
        if new:
            self.make_safe("a sensor failed")
        interventions = self.interventions

        want_channels = bool(self.demo and self.demo.channels is None)
        try:
            reply = self.sync(values, want_channels)
        except Exception as e:
            self.failed_syncs += 1
            log(f"[node] sync failed: {why(e)}")
            if self.failed_syncs == FAIL_SAFE_AFTER:
                self.make_safe("the hub is unreachable")
            return False
        self.acks = []
        if self.failed_syncs:
            log("[node] hub reachable again")
        self.failed_syncs = 0
        if want_channels and "channels" in reply:
            self.demo.describe(reply["channels"])
        if reply.get("mode") == "simulation":
            log("[node] the project is in Simulation mode: readings are ignored until you switch it to Live hardware")
        self.take_limits(reply)
        # Do not act on commands sent before the hub could know of a fault or an intervention.
        hold = bool(new) or self.interventions != interventions
        return self.apply_all(reply, hold) and not faults

    def check_command(self, channel, value):
        if not usable(value):
            raise CommandRefused("the value is not a finite number or True/False")
        output = self.outputs.get(channel)
        if output and not output.min <= value <= output.max:
            raise CommandRefused(f"{value} is outside this controller's own limits")
        self.enforce()  # bring the limits up to date
        refused = self.hub and self.hub.refusal(channel, value)
        if refused:
            raise CommandRefused(refused)
        if value == (output.safe if output else self.hub.safe[channel] if self.hub else 0):
            return  # always allowed
        if self.distrust:
            raise CommandRefused("the saved limits were damaged and the hub has not sent them again")
        rules = self.hub.limits.get(channel) if self.hub else None
        if self.faults and rules is None:  # with limits in the hub, its interlocks say what it depends on
            raise CommandRefused(f"no output may run while a sensor is broken ({', '.join(self.faults)})")
        if output and output.stated:
            reason = output.refuse_to_run(time.monotonic())
            if reason:
                raise CommandRefused(reason)
        elif not self.demo and "maxOnSec" not in (rules or {}):
            raise CommandRefused("LIMITS does not say how long it may run (maxOnSec, or None for no limit)")

    def carry_out(self, channel, value):
        """Apply one command within the limits. False if something else had to step in."""
        self.check_command(channel, value)
        output, interventions = self.outputs.get(channel), self.interventions
        state = self.hub.state[channel] if self.hub else {}
        before = (dict(vars(output)) if output else {}, dict(state))
        safe = output.safe if output else self.hub.safe[channel] if self.hub else 0
        if value != safe:
            self.note(channel, value)  # from before the switch, so that a slow one counts too
        if state:
            state["ending"] = False
        try:
            self.drive(channel, value, HANG_SECONDS)
        except CommandRefused:
            if self.interventions == interventions:  # nothing happened, so it does not count
                if output:
                    vars(output).update(before[0])
                state.update({k: before[1][k] for k in ("sent", "sent_age", "ending") if state})
            raise
        if self.interventions != interventions:
            self.make_safe("a command was still going on when outputs were switched off")
            return False
        if value == safe:
            self.note(channel, value)
        return True

    def apply_all(self, reply, hold):
        for cmd in reply.get("commands", []):
            self.check_stop()
            try:
                cid, channel, value = cmd["id"], cmd["channel"], cmd["value"]
                if hold or not self.is_safe:
                    log(f"[node] ignored command for {channel}: outputs were just put in their safe state")
                    continue
                if any(job.running for job in self.commands):
                    log(f"[node] ignored command for {channel}: an earlier command still hangs. Restart this program if that lasts.")
                    continue
                if reply["serverTime"] - cmd["issued"] > COMMAND_MAX_AGE_MS:
                    log(f"[node] dropped stale command for {channel}")
                    continue
                if not self.carry_out(channel, value):
                    return False
            except CommandRefused as e:
                log(f"[node] refused command for {channel}: {e}")
                continue
            except Exception as e:
                log(f"[node] command failed: {why(e)}")
                self.make_safe("a command failed")
                return False  # the rest of the batch was meant for a system that is no longer in that state
            self.acks.append(cid)
        self.check_stop()
        return True

    def stop(self, *_signal):
        """Signal handler. Later stop signals are ignored, so that an impatient second
        Ctrl+C cannot cut the safe state short."""
        self.stopping = True
        for number in stop_signals():
            signal.signal(number, signal.SIG_IGN)
        if not self.finishing:
            raise Stop

    def run(self, interval, once=False):
        code = 1
        try:
            for number in stop_signals():
                signal.signal(number, self.stop)
            self.make_safe("starting")
            while not self.stopping:
                try:
                    ok = self.cycle()
                except Exception as e:
                    ok = False
                    log(f"[node] unexpected error: {why(e)}")
                    self.make_safe("unexpected error")
                self.check_stop()
                if once:
                    self.finishing = True
                    code = 0 if ok else 1
                    break
                self.pause(max(0.5, interval))
            else:
                code = 0
        except (Stop, KeyboardInterrupt):
            code = 0
        finally:
            self.finishing = True
            if not self.finish():
                log("[fail-safe] OUTPUTS MAY STILL BE ON. Check the hardware now.")
                code = 1
        return code

    def finish(self):
        """The safe state on the way out, complete even if a stop signal arrives during it."""
        while True:
            try:
                self.finishing = True
                unfinished = [job for job in self.commands if job.running]
                safe = any(self.make_safe("stopping") for _ in range(3))
                for job in unfinished:  # it could still switch something on: outlast it, then once more
                    if not self.wait(job, HANG_SECONDS):
                        log("[fail-safe] a command still hangs")
                        return False
                return safe and (not unfinished or self.make_safe("a command had still been going on"))
            except (Stop, KeyboardInterrupt):
                pass  # the handler has now switched further signals off: start over


def stop_signals():
    """Ctrl+C, service stop, closed terminal. One the parent process chose to ignore (nohup) stays ignored."""
    numbers = [getattr(signal, name) for name in ("SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK") if hasattr(signal, name)]
    return [n for n in numbers if signal.getsignal(n) != signal.SIG_IGN]


def main():
    ap = argparse.ArgumentParser(description="Enriched Gravity hardware node")
    ap.add_argument("--env", help="file with EG_URL, EG_NODE_ID, EG_NODE_KEY (chmod 600)")
    ap.add_argument("--interval", type=float, default=2.0, help="seconds between syncs (default 2)")
    ap.add_argument("--demo", action="store_true", help="send made-up readings for the project's channels, to test the link")
    ap.add_argument("--once", action="store_true", help="sync once and exit (for testing)")
    ap.add_argument("--limits-file", help="where to keep the hub's limits (default: NODE_ID.limits.json next to the --env file)")
    args = ap.parse_args()
    demo = Demo() if args.demo else None
    hardware = (demo.read, demo.apply, demo.fail_safe) if demo else (read_sensors, apply_command, fail_safe)
    try:
        if args.env:
            load_env(args.env)
        limits = check_limits(LIMITS)
        node = Node(os.environ["EG_URL"], os.environ["EG_NODE_ID"], os.environ["EG_NODE_KEY"])
        name = "".join(c for c in node.node_id if c.isalnum() or c in "_-") + ".limits.json"
        limits_file = args.limits_file or os.path.join(os.path.dirname(args.env or ""), name)
    except Exception as e:
        # An earlier run may have been killed with outputs on, so make them safe even now.
        Controller(None, *hardware).finish()
        if isinstance(e, KeyError):
            sys.exit(f"Missing setting {e}. Provide EG_URL, EG_NODE_ID and EG_NODE_KEY (see --env).")
        sys.exit(f"Cannot start: {why(e)}")

    print(f"[node] {node.node_id} -> {node.endpoint} every {args.interval:g} s" + (" (demo data)" if demo else ""), flush=True)
    return Controller(node, *hardware, demo=demo, limits=limits, limits_file=limits_file).run(args.interval, args.once)


if __name__ == "__main__":
    sys.exit(main())
