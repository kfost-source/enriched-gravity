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

    python3 eg_node.py --env node.env --simulate # simulated readings, to test the link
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
CALM_SECONDS = 30             # how long nothing may run after an error in enforcing the hub's limits
SAVE_SECONDS = 60             # how often the running time of the day is saved
UNCERTAIN_SECONDS = 600       # how often it is saved while the date may be wrong
RETRY_SECONDS = 1             # wait before fail_safe() is tried again, a little longer each time
GRACE_SECONDS = 1             # how long an urgent call waits for the hardware call before it
SYNC_SECONDS = 25             # longest wait for the hub, however slowly it answers


# A driver may put anything into its reason, such as a path or an address. That stays in the log here.
DRIVER_REFUSED = "its driver refused, and the log of the controller says why"
# For an output without a stated time. home.py and devices.py, which take LIMITS from devices.json, say it their way.
NOT_IN_LIMITS = "LIMITS does not say how long it may run (maxOnSec, or None for no limit)"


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

    If a reading is not from now, give its age in seconds with it, as (value, age). (value, None)
    means that nobody knows how old it is.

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

MAX_AGE = 30 * 86400  # seconds. The hub takes no larger age, so an older reading has an unknown one
AGENT = "enriched-gravity-node/1"  # some web hosts turn away Python's own name
HUB_CERTIFICATE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "hub-certificate.pem")


class NodeError(Exception):
    pass


def since_start():
    """Seconds by a clock that nobody can set and that goes on while the computer sleeps. 0 where there is none."""
    name = "CLOCK_BOOTTIME" if sys.platform.startswith("linux") else "CLOCK_MONOTONIC" if sys.platform == "darwin" else None
    try:
        return time.clock_gettime(getattr(time, name)) if name else 0
    except (AttributeError, OSError):
        return 0


def ahead():
    """How far the clocks that go on during a sleep are ahead of time.monotonic(), which stands still on Linux and macOS."""
    now, other = time.monotonic(), since_start()
    return time.time() - now, other and other - now


def jumped(before, after):
    """Has one of them gained time? The time of day alone can miss a sleep: it may be set back when the computer wakes up."""
    return any(b - a > 2 for a, b in zip(before, after))


class Sleeps:
    """Notices that the computer was asleep. A reading from hours ago would look new otherwise."""

    def __init__(self):
        self.ahead, self.woke = ahead(), None

    def true_age(self, age):
        """The age, or None if the computer may have slept since: then nobody knows how old the reading is.
        Setting the clock forward looks the same."""
        now, before, self.ahead = time.monotonic(), self.ahead, ahead()
        if jumped(before, self.ahead):
            self.woke = now
        if age is None:
            return None
        if not usable(age) or age < 0:
            raise ValueError("the age of the reading is not a number of seconds")
        return None if age > MAX_AGE or (self.woke is not None and now - age < self.woke) else age


SLEEPS = Sleeps()


def with_age(value, age):
    """How a reading goes to the hub: alone while it is new, otherwise [value, whole seconds], or [value, null]
    if nobody knows how old it is."""
    age = SLEEPS.true_age(age)
    return [value, None] if age is None else value if age < 2 else [value, int(age)]


class Node:
    extra = None  # home.py: something that adds to each message, and sees each signed reply
    measuring = None  # when the program began to read what it now sends, how far the other clocks were ahead then, and when it had read all of it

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
        self.declined = {}      # command -> why it was not carried out, for the next message
        # Default context = system CA store, hostname checking and certificate validation ON.
        self.tls = ssl.create_default_context() if parsed.scheme == "https" else None
        # A hub in the same house puts the certificate of its address there into the download. It counts for this program only.
        if self.tls and os.path.exists(HUB_CERTIFICATE):
            try:
                self.tls.load_verify_locations(HUB_CERTIFICATE)
            except (OSError, ValueError) as e:
                raise NodeError(f"{HUB_CERTIFICATE} is damaged. Download the programs again from the hub's Hardware tab") from e

    def _sign(self, message):
        return hmac.new(self.key, message.encode(), hashlib.sha256).hexdigest()

    def signed_limits(self, text, signature):
        """Did the hub sign this set of limits for this node?"""
        expected = self._sign(f"v1:limits:{self.node_id}:{hashlib.sha256(text.encode()).hexdigest()}")
        return hmac.compare_digest(str(signature).encode(), expected.encode())

    def sign_kept(self, text, signature):
        """For what this program saves next to a set of limits. The hub never sees it."""
        return self._sign(f"v1:kept:{signature}:{hashlib.sha256(text.encode()).hexdigest()}")

    def ask_extra(self, what, *args):
        """Whatever goes wrong in there, the link to the hub goes on."""
        try:
            return getattr(self.extra, what)(*args) if self.extra else None
        except Exception as e:
            log(f"[node] {what}: {type(e).__name__}")

    def sync(self, values, acks=(), describe=False, limits=None, refused=None, _retry=True):
        message = {"values": values, "acks": list(acks)}
        if limits is not None:
            message["limits"] = limits  # the revision of the limits we have, 0 for none
        if refused:
            message["refusedLimits"] = refused
        if self.declined:
            message["refused"] = self.declined  # why a command was not carried out, for the owner
        if LIMITS:
            message["outputs"] = sorted(LIMITS)  # so that the hub can offer them, if the project does not have them yet
        if describe:
            message["describe"] = True  # ask the hub for the project's channel list
        more = self.ask_extra("outgoing") or {}
        message.update(more)
        body = json.dumps(message, separators=(",", ":")).encode()
        if self.measuring:
            now, (began, before, ended) = time.monotonic(), self.measuring
            if now - ended > 60 or now - began > 600 or jumped(before, ahead()):
                raise NodeError("the computer was asleep or paused, so these readings are old: measuring again")
        ts = str(int(time.time() * 1000) + self.clock_offset_ms)
        nonce = secrets.token_urlsafe(12)
        request = urllib.request.Request(self.endpoint, data=body, method="POST", headers={
            "Content-Type": "application/json",
            "User-Agent": AGENT,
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
            return self.sync(values, acks, describe, limits, refused, _retry=False)
        if status != 200:
            raise NodeError(f"hub refused the request: HTTP {status} {data.get('error', '')}".strip())
        if not signed:
            raise NodeError("reply signature mismatch: ignoring the reply")
        self.ask_extra("incoming", data, more)
        return data


def load_env(path):
    mode = os.stat(path).st_mode
    if os.name == "posix" and mode & (stat.S_IRGRP | stat.S_IROTH):
        log(f"[warning] {path} is readable by other users. Run: chmod 600 {path}")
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
        log(f"[simulated] simulating {len(self.channels)} channels: {', '.join(self.channels)}", "stdout")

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
        log(f"[simulated] {channel} -> {value}", "stdout")

    def fail_safe(self):
        for key, c in (self.channels or {}).items():
            if c.get("kind") == "actuator":
                self.state[key] = False if c.get("type") == "boolean" else rest_value(c)


class Stop(BaseException):
    """Leave the loop. Not an Exception, so ordinary error handling cannot swallow it."""


class Logger:
    """Writes from a thread of its own: a full disk or a stopped terminal must not hold up a safe state."""

    def __init__(self):
        self.lines, self.thread = queue.Queue(1000), None

    def write(self, message, stream):
        if self.thread is None:
            self.thread = threading.Thread(target=self.work, daemon=True)
            self.thread.start()
        try:
            self.lines.put_nowait((message, stream))
        except queue.Full:
            pass  # nobody is reading

    def work(self):
        while True:
            message, stream = self.lines.get()
            if stream is None:
                message.set()
                continue
            try:
                # In one piece with its line end, or a print() in another thread can land in the same line.
                print(f"{message}\n", end="", file=getattr(sys, stream), flush=True)
            except Exception:
                pass

    def flush(self, seconds=1):
        written = threading.Event()
        self.write(written, None)
        return written.wait(seconds)


LOGGER = Logger()


def log(message, stream="stderr"):
    LOGGER.write(message, stream)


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
        self.unsure = False     # told to stop, but not confirmed: it may still be running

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

    def stop(self, now, sure):
        """The break begins once it is sure. Until then, the time still counts as run time."""
        if self.on_since is not None:
            self.used += now - self.on_since
            self.on_since, self.off_since, self.unsure = None, now, True
        if self.unsure:
            self.used += now - self.off_since
            self.off_since, self.unsure = now, not sure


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


def rest_value(channel):
    """"Off" when no safe value is given: the value closest to 0. The lowest one could run a motor backwards."""
    return 0 if channel.get("type") == "boolean" else min(channel.get("max", 100), max(channel.get("min", 0), 0))


def day_after(date):
    return (datetime.datetime.strptime(date, "%Y-%m-%d") + datetime.timedelta(days=1)).strftime("%Y-%m-%d")


class NotUnderstood(ValueError):
    """Signed by the hub, but not something this program can keep."""


class HubLimits:
    """The limits set in the hub, enforced here. Specification: docs/automation.md. This decides
    like server/limits.js (without its programs): both must pass test/limits-cases.json. It is
    stricter in one way: maxOnSec also holds if the hardware always reports that the output is off."""

    SETTLE = 30      # seconds a sensor must be good for after a fault
    TRUST_SENT = 30  # how long a command counts as running although the hardware says otherwise
    REPORT = 60      # how long an output's own report counts
    DAY = 86_400

    def __init__(self, data, before=None, after_restart=False, own_safe=None):
        self.data, self.limits, self.stop = data, data["limits"], data["stop"]
        self.channels = {c["key"]: c for c in data["channels"]}
        self.outputs = {k: c for k, c in self.channels.items() if c["kind"] == "actuator"}
        self.safe = {k: self.limits.get(k, {}).get("safe", rest_value(c)) for k, c in self.outputs.items()}
        self.safe.update({k: v for k, v in (own_safe or {}).items() if k in self.outputs})
        self.sensors, self.locks = (before.sensors if before else {}), {}
        # An output that is missing from a set may come back in a later one: its times still count.
        self.gone = {**before.gone, **before.state} if before else {}
        self.state = {key: self.gone.pop(key, None) or self.fresh(after_restart) for key in self.outputs}

    @staticmethod
    def fresh(after_restart):
        o = {"sent": None, "sent_age": 0, "ordered": False, "told": 0, "still": 0, "running": False, "run": 0, "off": None, "date": "", "daily": 0, "back": "", "since": 0, "blocked": None, "ending": False}
        if after_restart:
            o.update(run=math.inf, off=0)  # it may have run until just now, so begin with the break
        return o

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
            if (self.channels[sensor]["type"] == "boolean") != (block in ("on", "off")):
                self.locks[name] = True
                reason = reason or f"{sensor} was changed, so its condition no longer fits"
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

    @classmethod
    def count_day(cls, o, date, elapsed):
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
        if o["since"] >= cls.DAY or later and date != o["back"] and (date > o["back"] or date == day_after(o["date"])):
            o["date"], o["daily"], o["back"], o["since"] = date, 0, "", 0
        elif later:
            o["date"] = date
            if date == o["back"]:
                o["back"], o["since"] = "", 0
        elif o["date"] > day_after(day_after(date)):
            o["back"], o["date"] = max(o["back"], o["date"]), date

    def step(self, elapsed, date, readings):
        """One moment. `elapsed` is in seconds, `date` the local date as text, `readings` is
        {channel: (value, age)}. Returns {output: reason} for each that must be at its safe value."""
        trouble, result = self.look_at_sensors(readings, elapsed), {}
        for key, o in self.state.items():
            rules, safe, reading = self.limits.get(key, {}), self.safe[key], readings.get(key)
            fresh = reading is not None and 0 <= reading[1] <= self.REPORT
            o["sent_age"] += elapsed
            sent_on = o["sent"] is not None and o["sent"] != safe
            # Close to "off" counts as off, unless it was told to do just that.
            slow = sent_on and self.same(key, o["sent"], safe)
            said_on = reading is not None and (reading[0] != safe if slow else not self.same(key, reading[0], safe))
            running = said_on or (sent_on and (not fresh or reading[1] >= o["sent_age"] or o["sent_age"] < self.TRUST_SENT))
            self.count_day(o, date, elapsed)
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
            # The reading may be wrong, so the time since it was told to run has a say, too.
            if o["ordered"]:
                o.update(told=o["told"] + elapsed, still=0)
            else:
                o["still"] += elapsed
                if o["still"] >= max(rules.get("restSec", 60), rules.get("minOffSec", 0)):
                    o["told"] = 0
            o["ordered"] = sent_on
            overdue = sent_on and o["told"] >= rules.get("maxOnSec", math.inf)
            if overdue:
                o.update(run=math.inf, off=0)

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
        if not c["min"] <= value <= c["max"] or (c["type"] == "boolean" and value not in (0, 1)):
            return f"{value} is outside its range in the hub"
        o = self.state[key]
        # Switched off a moment ago, and the hardware has not even reported it yet.
        if not self.stop and self.limits.get(key, {}).get("minOffSec") and o["running"] and o["sent"] == self.safe[key] and o["sent_age"] < self.TRUST_SENT:
            return "it has only just stopped"
        return o["blocked"]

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
        if not 2000 <= datetime.datetime.strptime(date, "%Y-%m-%d").year < 3000:
            raise ValueError("the year cannot be right")
        if isinstance(left, bool) or not usable(left) or not 0 <= left <= 25 * 3600:  # a day can have 25 hours
            raise ValueError("the time until midnight cannot be right")
        self.date, self.midnight = date, time.monotonic() + left

    def today(self):
        while time.monotonic() >= self.midnight:
            self.date = day_after(self.date)
            self.midnight += 86_400
        return self.date


class SwitchOff:
    """An output on its way to its safe value."""

    def __init__(self, value, now, alone, tries=1):
        self.value, self.asked, self.tries = value, now, tries
        self.alone = alone      # False: one of all outputs, because fail_safe() did not work
        self.job = self.started = None
        self.late = False       # it hangs


class Controller:
    """The loop between the hardware functions and the hub. Its one rule: whatever goes
    wrong, outputs end up in their safe state, and nothing undone is reported as done.

    Only the main thread decides anything. Calls that may hang (hardware, network) are made by
    helper threads. Wherever the main thread waits, it goes round in breathe(): there it starts
    whatever must be switched off, looks after what it started, and never waits for any of it."""

    def __init__(self, node, read, apply, safe, demo=None, limits=None, limits_file=None):
        self.node, self.read, self.apply, self.safe, self.demo = node, read, apply, safe, demo
        self.acks = []          # commands applied since the last successful sync
        self.declined = {}      # command -> why it was refused, since then
        self.driver_refused = None  # the last refusal that came from the owner's own code
        self.faults = {}        # sensor -> error, for faults that are still present
        self.failed_syncs = 0
        self.simulation = False  # the hub shows a simulation: nobody is watching these outputs
        self.is_safe = True     # False while fail_safe() is owed and has not succeeded yet
        self.stopping = False
        self.finishing = False  # on the way out: a stop signal has nothing left to interrupt
        now = time.monotonic()  # a clock that nobody can set
        self.outputs = {channel: Output(rules, now) for channel, rules in (limits or {}).items()}
        self.interventions = 0  # how often outputs were switched by this program itself
        self.switched = {}      # channel -> the number of the last one. None: the last one for all outputs
        self.known = 0          # the same, when the hub was last asked for commands
        self.all_safe = now     # when all outputs were last put in their safe state
        self.overruled = {}     # channel -> when it alone was
        self.hardware, self.network, self.disk = Helper(), Helper(), Helper()
        self.lost = []          # syncs that never came back
        self.commands = []      # apply_command() calls that have not come back
        self.current = None     # the one that is being waited for
        self.offs = {}          # channel -> SwitchOff
        self.safe_job = None
        self.safe_asked = self.safe_next = now  # when it was asked for, and when to look at it again
        self.safe_again = False   # asked for again while it was running
        self.safe_failed = False  # it did not work the last time
        self.failures = 0
        self.hung = {}          # sensor -> its call that has not come back
        self.readings = {}      # channel -> (value, when), as last read
        self.last = {}          # channel -> the value it was last set to
        self.mine = set()       # channels that this controller has reported or carried out a command for
        self.ages = False       # has the hub said that it takes readings with their age?
        self.others = set()     # outputs of the project that apply_command() does not know
        self.hub, self.hub_text, self.hub_signature = None, "", ""  # the limits set in the hub
        self.distrust = False   # the saved limits were altered or damaged
        self.refused = None     # why the hub's newest limits are not kept here, for the hub
        self.taking = False     # a new set is being taken up
        self.broken = -math.inf  # until when nothing may run, because the code that enforces them raised an error
        self.calendar = Calendar()
        self.looked, self.asked, self.saved = now, {}, now
        self.limits_file, self.unsaved, self.save_failed = limits_file, False, False
        self.days = []          # which day the time of each output with a daily limit is counted for, as last saved
        self.load_limits()

    def check_stop(self):
        """The signal handler only sets a flag: an exception out of nowhere could break a lock."""
        if self.stopping and not self.finishing:
            raise Stop

    def safe_value(self, channel):
        output = self.outputs.get(channel)
        if output:
            return output.safe
        return self.hub.safe.get(channel, 0) if self.hub else 0

    def known_outputs(self):
        return {*self.outputs, *(self.hub.outputs if self.hub else ())}

    # -- limits set in the hub ----------------------------------------------- #

    def accept_limits(self, text, signature, after_restart=False, held_safe=None):
        """Use this set if the hub signed it for this node, it is newer, and all of it is understood."""
        if not isinstance(text, str) or not self.node.signed_limits(text, signature):
            raise ValueError("the signature is not the hub's")
        try:
            data = check_set(json.loads(text))
        except Exception as e:
            raise NotUnderstood(why(e)) from e
        if self.hub and data["project"] != self.hub.data["project"]:
            raise ValueError("they are for another project")
        if self.hub and data["revision"] <= self.hub.data["revision"]:
            raise ValueError("they are older than the ones in use")
        self.taking = True  # it is the hub's newest set: from here on, "ignored" would not do
        old, was_safe = self.hub, {channel: self.safe_value(channel) for channel in self.last}
        # The set that begins a stop says what is safe. Until the stop is over, nothing may change that.
        held = (old.safe if old and old.stop else held_safe) if data["stop"] else None
        self.hub = HubLimits(data, old, after_restart or old is None, held)
        for channel in old.outputs if old else ():
            if channel not in self.hub.outputs and old.state[channel]["sent"] not in (None, old.safe[channel]):
                self.switch_off(channel, old.safe[channel], "the hub no longer knows this output")
        self.hub_text, self.hub_signature, self.distrust, self.refused = text, signature, False, None
        for channel, output in self.outputs.items():
            safe = self.hub.safe.get(channel, output.safe) if output.own_safe is None else output.own_safe
            if output.own_safe is None and output.max_on < math.inf and channel in self.hub.outputs:
                off = rest_value(self.hub.outputs[channel])
                if safe != off:
                    # At its safe value an output may stay for ever, so this would switch off its longest run.
                    log(f"[limits] {channel}: the safe value from the hub, {safe}, is not used but {off}, because it has a maxOnSec in LIMITS and no safe value there")
                    safe = off
            if not output.min <= safe <= output.max:
                log(f"[limits] {channel}: the safe value from the hub, {safe}, is outside this controller's own limits, so 0 is used")
                safe = 0
            if channel in self.hub.safe:
                self.hub.safe[channel] = safe
            if safe != output.safe:
                output.safe = safe
                # What was off may count as running now, and the other way round.
                if self.last.get(channel, safe) == safe:
                    output.stop(time.monotonic(), True)
                else:
                    output.start(time.monotonic())
        for channel, safe in self.hub.safe.items():
            if channel in self.last:
                self.hub.sent(channel, self.last[channel])
                stated = "maxOnSec" in self.hub.limits.get(channel, {}) or (channel in self.outputs and self.outputs[channel].stated)
                # A run that lost its limit. A new safe value alone is no reason to switch something on.
                was_off = self.last[channel] == was_safe[channel]
                nearer = safe == 0 or (safe * self.last[channel] > 0 and abs(safe) < abs(self.last[channel]))  # to 0 than now
                lost = (safe == rest_value(self.hub.outputs[channel]) and (nearer or not was_off)) or (
                    old and "maxOnSec" in old.limits.get(channel, {}) and not was_off)
                if self.last[channel] != safe and lost and not stated and not self.demo and channel not in self.offs:
                    self.switch_off(channel, safe, "nothing says any more how long it may run")

    def load_limits(self):
        if not self.limits_file:
            return
        try:
            with open(self.limits_file, encoding="utf-8") as fh:
                saved = json.load(fh)
            if not hmac.compare_digest(str(saved["keptSignature"]).encode(), self.node.sign_kept(saved["kept"], saved["signature"]).encode()):
                raise ValueError("the running times were altered")
            kept = json.loads(saved["kept"])
            self.accept_limits(saved["limits"], saved["signature"], after_restart=True, held_safe=kept["safe"])
            for key, (date, daily) in kept["used"].items():
                state = self.hub.state.get(key) or self.hub.gone.setdefault(key, self.hub.fresh(True))
                state.update(date=date, daily=daily)
                state["back"], state["since"] = kept.get("back", {}).get(key, ("", 0))  # older versions do not save it
        except FileNotFoundError:
            pass  # none yet
        except Exception as e:
            self.hub, self.distrust = None, True
            log(f"[limits] the saved limits cannot be used, so nothing may run until the hub sends them again: {why(e)}")

    def save_limits(self):
        """In a thread of its own: a slow memory card must not hold up a limit."""
        if not self.limits_file or not self.hub or self.disk.busy:
            return  # enforce_hub_limits() comes back to it
        self.saved, self.unsaved = time.monotonic(), False
        states = {**self.hub.gone, **self.hub.state}
        used = {k: [o["date"], o["daily"]] for k, o in states.items() if o["daily"] or o["back"] or "maxDailySec" in self.hub.limits.get(k, {})}
        back = {k: [o["back"], o["since"]] for k, o in states.items() if k in used and o["back"]}
        kept = json.dumps({"used": used, "back": back, "safe": self.hub.safe if self.hub.stop else {}})
        self.disk.submit(Job(self.write_limits, {"limits": self.hub_text, "signature": self.hub_signature,
                                                 "kept": kept, "keptSignature": self.node.sign_kept(kept, self.hub_signature)}))

    def write_limits(self, content):
        new = self.limits_file + ".new"
        try:
            with open(os.open(new, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="utf-8") as fh:
                json.dump(content, fh)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(new, self.limits_file)  # all or nothing, even if the power fails
            self.save_failed = False
        except OSError as e:
            if not self.save_failed:
                log(f"[limits] could not save the limits, will try again: {why(e)}")
            self.save_failed = True

    def take_limits(self, reply):
        """What the hub's signed reply says about limits. Comes before any command in it."""
        try:
            if "day" in reply:
                self.calendar.set(reply["day"])
        except Exception as e:
            log(f"[limits] ignored the date from the hub: {why(e)}")
        self.taking, old, safe = False, self.hub, {channel: output.safe for channel, output in self.outputs.items()}
        try:
            sent = reply.get("limits")
            if not sent:
                if "day" in reply:
                    self.refused = None  # the hub has nothing newer
                return
            self.accept_limits(sent["set"], sent["signature"])
        except NotUnderstood as e:
            if not self.refused:  # it comes again with every sync
                log(f"[limits] nothing may be switched on: the hub's limits are not understood: {e}")
            self.refused = "not_understood"
            return
        except Exception as e:
            log(f"[limits] ignored limits from the hub: {why(e)}")
            if self.taking:  # it went wrong half way
                self.hub, self.distrust = old, True
                for channel, output in self.outputs.items():
                    output.safe = safe[channel]
                self.make_safe("the hub's limits could not be used")
            return
        log(f"[limits] the hub's limits are in force ({len(self.hub.outputs)} outputs)")
        self.unsaved = True
        self.save_limits()
        if self.hub.stop:
            self.make_safe("emergency stop")

    def enforce_hub_limits(self):
        """Whatever goes wrong in here, everything else must go on, and outputs must end up safe."""
        try:
            self.look_at_hub_limits()
        except Exception as e:
            self.limits_failed(e)

    def limits_failed(self, error):
        now = time.monotonic()
        first, self.broken = now >= self.broken, now + CALM_SECONDS
        if first:  # not at every error, or fail_safe() would never come to an end
            log(f"[limits] the hub's limits cannot be enforced, so nothing may run: {why(error)}")
            self.want_safe("an error in the limits")

    def tell_limits(self, channel, value):
        """The hub's limits need to know what an output was set to. That must not hold up switching it."""
        try:
            if self.hub:
                self.hub.sent(channel, value)
        except Exception as e:
            self.limits_failed(e)

    def look_at_hub_limits(self):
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
            if channel in self.offs:
                continue  # on its way
            if (first or missing) and now - self.asked.get(channel, -math.inf) >= RESEND_SECONDS:
                self.asked[channel] = now
                self.switch_off(channel, safe, reason)
        stopped = any(not self.hub.state[k]["running"] for k in ran)
        counted = any("maxDailySec" in rules for rules in self.hub.limits.values())
        if counted and (stopped or (ran and now - self.saved >= SAVE_SECONDS)):
            self.unsaved = True
        days = [(k, o["date"], o["back"]) for k, o in self.hub.state.items() if o["date"] and "maxDailySec" in self.hub.limits.get(k, {})]
        # Also before anything has run: after a power cut the date may be wrong. And with "since", or many restarts would hold the time for ever.
        if days != self.days or (now - self.saved >= UNCERTAIN_SECONDS and any(back for _, _, back in days)):
            self.days, self.unsaved = days, True
        if self.unsaved or (self.save_failed and now - self.saved >= SAVE_SECONDS):
            self.save_limits()

    # -- waiting, and what must go on meanwhile ------------------------------ #

    def breathe(self, end=math.inf, event=None, until=None):
        """One short step of any wait. Never blocks for long, whatever the hardware does."""
        self.enforce()
        self.check_stop()
        if until and until():
            return
        now = time.monotonic()
        step = 0.02 if self.offs or not self.is_safe else 0.2
        step = max(0, min(step, end - now, self.next_deadline() - now))
        if event:
            event.wait(step)
        else:
            time.sleep(step)

    def wait(self, job, seconds):
        """Wait for a call without neglecting the outputs. False if it takes too long."""
        end = time.monotonic() + seconds
        while not job.done.is_set() and time.monotonic() < end:
            self.breathe(end, job.done)
        self.check_stop()
        return job.done.is_set()

    def pause(self, seconds):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            self.breathe(end)

    def next_deadline(self):
        return min((o.deadline for o in self.outputs.values()), default=math.inf)

    def enforce(self):
        """Switch off outputs whose time is up, and undo commands that came through late."""
        for channel, output in self.outputs.items():
            if time.monotonic() >= output.deadline:
                self.switch_off(channel, output.safe, "it reached its longest run time")
        self.enforce_hub_limits()
        for job in [job for job in self.commands if job.done.is_set() and job is not self.current]:
            self.commands.remove(job)
            self.undo(job.channel, job.value, "a command that had hung came through after all")
        self.watch_offs()
        self.watch_fail_safe()

    def switch_off(self, channel, value, reason):
        self.interventions += 1
        self.overruled[channel] = time.monotonic()
        self.switched[channel] = self.interventions
        if channel not in self.others:
            log(f"[limits] switching {channel} to its safe value: {reason}")
        self.note(channel, value, sure=False)  # before it happens: it may not go on even if switching it off fails
        self.offs[channel] = SwitchOff(value, time.monotonic(), alone=True)

    def undo(self, channel, value, reason):
        """This output may have just gone on. fail_safe() alone will not do: it could hang."""
        self.offs[channel] = SwitchOff(self.safe_value(channel), time.monotonic(), alone=True)
        if channel in self.outputs:
            self.outputs[channel].unsure = True
        self.last[channel] = value
        self.tell_limits(channel, value)
        self.want_safe(reason)

    def note(self, channel, value, sure=True):
        """Remember what an output was set to."""
        output = self.outputs.get(channel)
        if output and value == output.safe:
            output.stop(time.monotonic(), sure)
        elif output:
            output.start(time.monotonic())
        if value != self.safe_value(channel):
            self.asked.pop(channel, None)
        if sure:  # until then, it goes on counting as running
            self.last[channel] = value
            self.tell_limits(channel, value)

    def watch_offs(self):
        for channel, off in list(self.offs.items()):
            now, problem = time.monotonic(), None
            if off.job is None:
                job = Job(self.apply, channel, off.value)
                if self.begin(job, off.asked):
                    off.job, off.started = job, now
            elif off.job.done.is_set():
                del self.offs[channel]
                problem = off.job.error and why(off.job.error)
                if isinstance(off.job.error, CommandRefused) and channel not in self.mine and channel not in self.outputs:
                    problem = None  # it is still told again, but this is no reason for fail_safe()
                    if channel not in self.others:
                        self.others.add(channel)
                        log(f"[limits] apply_command() does not know {channel}: it must belong to another controller")
                elif not problem:
                    self.note(channel, off.value)
            elif now - off.started >= SWITCH_OFF_SECONDS and not off.late:
                off.late, problem = True, "it does not answer"
            if problem:
                log(f"[limits] could not switch {channel}: {problem}")
                if off.alone:
                    self.want_safe("an output did not switch off")

    def want_safe(self, reason):
        """Have fail_safe() run as soon as possible, and again until it works."""
        log(f"[fail-safe] {reason}")
        self.interventions += 1
        self.switched = {None: self.interventions}
        self.acks = []  # the safe state overrides these commands, so do not report them as done
        now = self.all_safe = time.monotonic()
        if self.safe_job:
            self.safe_again = True  # it may already be past the output that matters now
        elif self.is_safe or self.safe_next > now:
            self.safe_asked = self.safe_next = now
        if not self.safe_job:
            self.safe_failed = False
        self.is_safe = False

    def watch_fail_safe(self):
        if self.is_safe:
            return
        job, now, problem = self.safe_job, time.monotonic(), None
        if job is None:
            job = Job(self.safe)
            if now >= self.safe_next and self.begin(job, self.safe_asked):
                self.safe_job, self.safe_again, self.safe_next = job, False, now + HANG_SECONDS
        elif job.done.is_set():
            self.safe_job, again = None, self.safe_again
            if job.error is not None:
                problem = why(job.error)
            elif again:
                self.safe_asked = self.safe_next = now
                self.safe_failed = False
            else:
                for channel in self.known_outputs():
                    self.note(channel, self.safe_value(channel))
                self.is_safe, self.safe_failed, self.failures = True, False, 0
                self.all_safe = now
        elif now >= self.safe_next:
            problem = "it does not answer"
            self.safe_again = True  # it may finish later, but then it proves nothing
            self.retire(job)
        if problem:
            self.safe_failed = True
            self.failures += 1
            self.safe_asked = self.safe_next = now + min(10, RETRY_SECONDS * self.failures)
            log(f"[fail-safe] FAILED, will try again: {problem}")
            self.switch_all_off()

    def unfinished(self):
        return any(job.queued for job in self.commands)

    def switch_all_off(self):
        """fail_safe() does not work, so try every output by itself. Repeated for as long as that lasts."""
        for channel in self.known_outputs():
            old = self.offs.get(channel)
            if not old or (old.late and old.tries < 5):  # each one that hangs keeps a thread
                self.offs[channel] = SwitchOff(self.safe_value(channel), time.monotonic(), alone=False, tries=old.tries + 1 if old else 1)

    def settled(self):
        """Everything has been tried: outputs are safe, or it is clear that this did not work."""
        return (self.is_safe or self.safe_failed) and all(off.late for off in self.offs.values())

    def make_safe(self, reason):
        """want_safe(), and wait for the result."""
        self.want_safe(reason)
        return self.settle()

    def settle(self):
        tick = threading.Event()
        while not self.settled():
            self.breathe(event=tick, until=self.settled)
        return self.is_safe

    # -- calls to the hardware ----------------------------------------------- #

    def begin(self, job, asked):
        """Start a call. If another one is still going on, only after giving it a moment."""
        if self.hardware.busy:
            if time.monotonic() - asked < GRACE_SECONDS:
                return False
            self.retire(self.hardware.last)
        self.hardware.submit(job)
        return True

    def retire(self, job):
        """Leave a call behind in its thread, and go on in a new one."""
        if self.hardware.last is job:
            old, self.hardware = self.hardware, Helper()
            old.retire()

    def call(self, job, seconds):
        asked, tick = time.monotonic(), threading.Event()
        self.enforce()  # what must be switched off goes first
        while not self.begin(job, asked):
            self.breathe(event=tick)
        if not self.wait(job, seconds):
            self.retire(job)
            raise Hung(f"no answer within {seconds} s")
        return job.answer()

    def drive(self, channel, value):
        job = self.current = Job(self.apply, channel, value)
        job.channel, job.value = channel, value
        self.commands.append(job)
        try:
            self.call(job, HANG_SECONDS)
        finally:
            self.current = None
            if not job.running:
                self.commands.remove(job)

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

        def fault(key, error):
            if key not in self.faults:
                log(f"[node] sensor fault: {key}: {why(error)}")
                if not any(k not in self.faults for k in faults):
                    self.want_safe("a sensor failed")  # now: reading the others can take a while
            faults[key] = why(error)

        try:
            readings = self.read_one("read_sensors()", lambda: dict(self.read()))
        except Exception as e:
            self.readings = {}
            fault("read_sensors()", e)
            return values, faults
        for key, value in readings.items():
            try:
                if callable(value):
                    value = self.read_one(key, value)
                value, age = value if isinstance(value, tuple) else (value, 0)
                age = SLEEPS.true_age(age)
                if not isinstance(key, str) or not usable(value):
                    raise ValueError("the reading is not a finite number or True/False")
                values[key] = with_age(value, age)
                self.mine.add(key)
                self.others.discard(key)
                self.readings[key] = (value, time.monotonic() - (math.inf if age is None else age))  # counts as too old
            except Exception as e:
                self.readings.pop(key, None)
                fault(str(key), e)
            self.check_stop()
        return values, faults

    # -- the loop ------------------------------------------------------------ #

    def sync(self, values, describe):
        if self.network.busy:
            self.lost = [job for job in self.lost if job.running]
            if len(self.lost) >= 5:
                raise NodeError("the hub has still not answered earlier syncs")
            self.lost.append(self.network.last)
            self.network.retire()
            self.network = Helper()
        self.node.declined = dict(self.declined)
        job = Job(self.node.sync, values, list(self.acks), describe, self.hub.data["revision"] if self.hub else 0, self.refused)
        self.network.submit(job)
        if not self.wait(job, SYNC_SECONDS):
            raise NodeError(f"the hub did not answer within {SYNC_SECONDS} s")
        return job.answer()

    def aged(self, values):
        """A round can take a while: a reading from its beginning is not from now when it is sent. An older hub would leave
        out a reading with an age, so only one that has said that it takes them gets it here. Outputs always go as they are."""
        now, outputs = time.monotonic(), self.known_outputs()
        return {k: with_age(self.readings[k][0], now - self.readings[k][1] if self.readings[k][1] > -math.inf else None)
                if k in self.readings and k not in outputs else v for k, v in values.items()}

    def cycle(self):
        """One round: read, sync, apply. Returns True if all of it worked."""
        clocks = time.monotonic(), ahead()
        values, faults = self.read_all()
        self.node.measuring = clocks + (time.monotonic(),)
        for key in self.faults:
            if key not in faults:
                log(f"[node] sensor working again: {key}")
        self.faults = faults
        self.settle()
        interventions, self.synced = self.interventions, time.monotonic()

        want_channels = bool(self.demo and self.demo.channels is None)
        try:
            reply = self.sync(self.aged(values) if self.ages else values, want_channels)
        except Exception as e:
            self.declined = {}  # only information: it must never be what makes a message too long, again and again
            self.failed_syncs += 1
            log(f"[node] sync failed: {why(e)}")
            if self.failed_syncs == FAIL_SAFE_AFTER:
                self.make_safe("the hub is unreachable")
            return False
        self.acks, self.declined, self.ages = [], {}, reply.get("ages") is True
        if self.failed_syncs:
            log("[node] hub reachable again")
        self.failed_syncs = 0
        if want_channels and "channels" in reply:
            self.demo.describe(reply["channels"])
        was, self.simulation = self.simulation, reply.get("mode") == "simulation"
        if self.simulation and not was:
            log("[node] the project is in Simulation mode: readings are ignored until you switch it to Live hardware")
            self.make_safe("the project was switched to Simulation")
        self.take_limits(reply)
        # These commands may be from before anything that happened since the last sync.
        known, self.known = self.known, interventions
        return self.apply_all(reply, known) and not faults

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
        if value == self.safe_value(channel):
            return  # always allowed
        if channel in self.offs:
            raise CommandRefused("it is still being switched off")
        if self.refused:
            raise CommandRefused("the hub's limits are not understood")
        if self.distrust:
            raise CommandRefused("the saved limits were damaged and the hub has not sent them again")
        if time.monotonic() < self.broken:
            raise CommandRefused("the hub's limits cannot be enforced")
        rules = self.hub.limits.get(channel, {}) if self.hub else {}
        if self.faults and not rules.get("interlocks"):  # these say which sensors it depends on
            raise CommandRefused(f"no output may run while a sensor is broken ({', '.join(self.faults)})")
        if output and output.stated:
            reason = output.refuse_to_run(time.monotonic())
            if reason:
                raise CommandRefused(reason)
        elif not self.demo and "maxOnSec" not in rules:
            raise CommandRefused(NOT_IN_LIMITS)

    def carry_out(self, channel, value):
        """Apply one command within the limits. False if something else had to step in."""
        self.check_command(channel, value)
        output, interventions = self.outputs.get(channel), self.interventions
        state = self.hub.state[channel] if self.hub else {}
        before, last = (dict(vars(output)) if output else {}, dict(state)), self.last.get(channel)
        safe = self.safe_value(channel)
        if value != safe:
            self.note(channel, value)  # from before the switch, so that a slow one counts too
        if state:
            state["ending"] = False
        try:
            self.drive(channel, value)
            self.mine.add(channel)
            self.others.discard(channel)
        except CommandRefused as e:
            self.driver_refused = e
            if self.interventions == interventions:  # nothing happened, so it does not count
                if output:
                    vars(output).update(before[0])
                state.update({k: before[1][k] for k in ("sent", "sent_age", "ending") if state})
                self.last.pop(channel, None)
                if last is not None:
                    self.last[channel] = last
            raise
        if value == safe:
            self.note(channel, value)
        elif self.interventions != interventions:
            self.undo(channel, value, "a command was still going on when outputs were switched off")
            self.settle()
            return False
        return True

    def apply_all(self, reply, known):
        """`known`: how many interventions whoever sent these commands could know of."""
        for cmd in reply.get("commands", []):
            self.check_stop()
            try:
                cid, channel, value = cmd["id"], cmd["channel"], cmd["value"]
                if cmd.get("safe") is True:
                    value = self.safe_value(channel)  # the hub has lost its settings, and does not know what is safe
                if usable(value) and value == self.safe_value(channel):
                    pass  # nothing may hold up an "off"
                elif self.simulation:
                    raise CommandRefused("the project is in Simulation mode")
                elif max(self.switched.get(None, 0), self.switched.get(channel, 0)) > known or not self.is_safe:
                    log(f"[node] ignored command for {channel}: it was just put in its safe state")
                    continue
                # The hub sends a command again until it is confirmed. One from before a safe state (also the one at the
                # start) must not undo it: "off" can be the dangerous value, for example for an air pump. Time spent on
                # the way makes it look older, never newer.
                elif self.synced - (reply["serverTime"] - cmd["issued"]) / 1000 < max(self.all_safe, self.overruled.get(channel, self.all_safe)):
                    log(f"[node] ignored command for {channel}: it is from before the output was put in its safe state")
                    continue
                elif any(job.running for job in self.commands):
                    log(f"[node] ignored command for {channel}: an earlier command still hangs. Restart this program if that lasts.")
                    continue
                # A slow reply ages on its way, too.
                elif reply["serverTime"] - cmd["issued"] + (time.monotonic() - self.synced) * 1000 > COMMAND_MAX_AGE_MS:
                    log(f"[node] dropped stale command for {channel}")
                    continue
                if not self.carry_out(channel, value):
                    return False
            except CommandRefused as e:
                log(f"[node] refused command for {channel}: {e}")
                if len(self.declined) < 20:
                    self.declined[cid] = DRIVER_REFUSED if self.driver_refused is e else str(e)[:160]
                continue
            except Exception as e:
                log(f"[node] command failed: {why(e)}")
                self.make_safe("a command failed")
                return False  # the rest of the batch was meant for a system that is no longer in that state
            self.acks.append(cid)
        self.check_stop()
        return True

    def stop(self, *_signal):
        """Signal handler. breathe() notices within a fraction of a second."""
        self.stopping = True

    def run(self, interval, once=False):
        code = 1
        try:
            for number in stop_signals():
                signal.signal(number, self.stop)
            self.make_safe("starting")
            self.known = self.interventions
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
        except SystemExit as e:  # called in one of the hardware functions
            code = e.code if isinstance(e.code, int) else int(e.code is not None)
        finally:
            self.finishing = True
            if not self.finish():
                code = 1
        return code

    def finish(self):
        """The safe state on the way out. Further stop signals are ignored: they cannot cut it short."""
        for number in stop_signals():
            signal.signal(number, signal.SIG_IGN)
        self.finishing, self.current = True, None
        self.want_safe("stopping")
        patience, tick = HANG_SECONDS + SWITCH_OFF_SECONDS, threading.Event()
        end = time.monotonic() + patience

        def done():
            # (Not job.running: one that has just come back has yet to be undone, by enforce().)
            return self.settled() and not self.unfinished() and (self.is_safe or self.failures >= 3)

        # A command that is still going on could switch something on: outlast it, then undo it.
        while not done() and (time.monotonic() < end or any(job.done.is_set() for job in self.commands)):
            before = len(self.commands)
            try:
                self.breathe(end, tick, done)
            except Exception as e:  # a fault in this program: the last thing it can do is what matters most
                log(f"[node] error while stopping: {why(e)}")
                last = Job(self.safe)
                Helper().submit(last)
                self.is_safe = last.done.wait(HANG_SECONDS) and last.error is None
                break
            if len(self.commands) < before:
                end = time.monotonic() + patience
        safe = self.is_safe and not self.unfinished()
        if not safe:
            log("[fail-safe] OUTPUTS MAY STILL BE ON. Check the hardware now.")
        self.enforce_hub_limits()  # count up to this moment
        try:
            if self.disk.busy:
                self.disk.last.done.wait(2)
            if self.unsaved or self.save_failed or (self.hub and any(o["daily"] for o in self.hub.state.values())):
                self.save_limits()
                self.disk.last and self.disk.last.done.wait(2)
        except Exception as e:
            log(f"[limits] could not save the limits: {why(e)}")
        LOGGER.flush()
        return safe


def stop_signals():
    """Ctrl+C, service stop, closed terminal. One the parent process chose to ignore (nohup) stays ignored."""
    numbers = [getattr(signal, name) for name in ("SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK") if hasattr(signal, name)]
    return [n for n in numbers if signal.getsignal(n) != signal.SIG_IGN]


def main():
    ap = argparse.ArgumentParser(description="Enriched Gravity hardware node")
    ap.add_argument("--env", help="file with EG_URL, EG_NODE_ID, EG_NODE_KEY (chmod 600)")
    ap.add_argument("--interval", type=float, default=2.0, help="seconds between syncs (default 2)")
    ap.add_argument("--simulate", "--demo", dest="demo", action="store_true", help="send simulated readings for the project's channels, to test the link")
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

    log(f"[node] {node.node_id} -> {node.endpoint} every {args.interval:g} s" + (" (simulated readings)" if demo else ""), "stdout")
    code = Controller(node, *hardware, demo=demo, limits=limits, limits_file=limits_file).run(args.interval, args.once)
    if not LOGGER.flush():
        os._exit(code)  # nobody reads the log, and an ordinary exit would wait for that
    return code


if __name__ == "__main__":
    sys.exit(main())
