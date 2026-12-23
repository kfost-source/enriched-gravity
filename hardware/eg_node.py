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
RETRY_SECONDS = 1             # wait before fail_safe() is tried again, a little longer each time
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
#              where this is not stated only accepts its safe value.
#   restSec    the run time only starts over after a break this long (default 60, or minOffSec if
#              that is longer). A shorter break does not reset it, and a restart counts as used up.
#   minOffSec  after any stop, and after a restart, it stays off at least this long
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

    def sync(self, values, acks=(), describe=False, _retry=True):
        message = {"values": values, "acks": list(acks)}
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
            return self.sync(values, acks, describe, _retry=False)
        if status != 200:
            raise NodeError(f"hub refused the request: HTTP {status} {data.get('error', '')}".strip())
        if not signed:
            raise NodeError("reply signature mismatch: ignoring the reply")
        return data


def load_env(path):
    mode = os.stat(path).st_mode
    if mode & (stat.S_IRGRP | stat.S_IROTH):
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
        log(f"[demo] simulating {len(self.channels)} channels: {', '.join(self.channels)}", "stdout")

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
        log(f"[demo] {channel} -> {value}", "stdout")

    def fail_safe(self):
        for key, c in (self.channels or {}).items():
            if c.get("kind") == "actuator":
                self.state[key] = False if c.get("type") == "boolean" else c.get("min", 0)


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
        self.safe = limits.get("safe", 0)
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
        if not self.stated:
            return "LIMITS does not say how long it may run (maxOnSec, or None for no limit)"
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

    def __init__(self, node, read, apply, safe, demo=None, limits=None):
        self.node, self.read, self.apply, self.safe, self.demo = node, read, apply, safe, demo
        self.acks = []          # commands applied since the last successful sync
        self.faults = {}        # sensor -> error, for faults that are still present
        self.failed_syncs = 0
        self.simulation = False  # the hub shows a simulation: nobody is watching these outputs
        self.is_safe = True     # False while fail_safe() is owed and has not succeeded yet
        self.stopping = False
        self.finishing = False  # on the way out: a stop signal has nothing left to interrupt
        now = time.monotonic()  # a clock that nobody can set
        self.outputs = {channel: Output(rules, now) for channel, rules in (limits or {}).items()}
        self.interventions = 0  # how often outputs were switched by this program itself
        self.known = 0          # the same, when the hub was last asked for commands
        self.hardware, self.network = Helper(), Helper()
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

    def check_stop(self):
        """The signal handler only sets a flag: an exception out of nowhere could break a lock."""
        if self.stopping and not self.finishing:
            raise Stop

    def safe_value(self, channel):
        output = self.outputs.get(channel)
        return output.safe if output else 0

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
        for job in [job for job in self.commands if job.done.is_set() and job is not self.current]:
            self.commands.remove(job)
            self.undo(job.channel, "a command that had hung came through after all")
        self.watch_offs()
        self.watch_fail_safe()

    def switch_off(self, channel, value, reason):
        self.interventions += 1
        log(f"[limits] switching {channel} to its safe value: {reason}")
        self.note(channel, value, sure=False)  # before it happens: it may not go on even if switching it off fails
        self.offs[channel] = SwitchOff(value, time.monotonic(), alone=True)

    def undo(self, channel, reason):
        """This output may have just gone on. fail_safe() alone will not do: it could hang."""
        self.offs[channel] = SwitchOff(self.safe_value(channel), time.monotonic(), alone=True)
        if channel in self.outputs:
            self.outputs[channel].unsure = True
        self.want_safe(reason)

    def note(self, channel, value, sure=True):
        """Remember what an output was set to."""
        output = self.outputs.get(channel)
        if output and value == output.safe:
            output.stop(time.monotonic(), sure)
        elif output:
            output.start(time.monotonic())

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
                if not problem:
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
        self.acks = []  # the safe state overrides these commands, so do not report them as done
        now = time.monotonic()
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
                for channel in self.outputs:
                    self.note(channel, self.safe_value(channel))
                self.is_safe, self.safe_failed, self.failures = True, False, 0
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
        for channel in self.outputs:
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
        job.channel = channel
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
            fault("read_sensors()", e)
            return values, faults
        for key, value in readings.items():
            try:
                if callable(value):
                    value = self.read_one(key, value)
                if not isinstance(key, str) or not usable(value):
                    raise ValueError("the reading is not a finite number or True/False")
                values[key] = value
            except Exception as e:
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
        job = Job(self.node.sync, values, list(self.acks), describe)
        self.network.submit(job)
        if not self.wait(job, SYNC_SECONDS):
            raise NodeError(f"the hub did not answer within {SYNC_SECONDS} s")
        return job.answer()

    def cycle(self):
        """One round: read, sync, apply. Returns True if all of it worked."""
        values, faults = self.read_all()
        for key in self.faults:
            if key not in faults:
                log(f"[node] sensor working again: {key}")
        self.faults = faults
        self.settle()
        interventions, self.synced = self.interventions, time.monotonic()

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
        was, self.simulation = self.simulation, reply.get("mode") == "simulation"
        if self.simulation and not was:
            log("[node] the project is in Simulation mode: readings are ignored until you switch it to Live hardware")
            self.make_safe("the project was switched to Simulation")
        # These commands may be from before anything that happened since the last sync.
        known, self.known = self.known, interventions
        return self.apply_all(reply, known) and not faults

    def check_command(self, channel, value):
        if not usable(value):
            raise CommandRefused("the value is not a finite number or True/False")
        output = self.outputs.get(channel)
        if output and not output.min <= value <= output.max:
            raise CommandRefused(f"{value} is outside this controller's own limits")
        if value == self.safe_value(channel):
            return  # always allowed
        if channel in self.offs:
            raise CommandRefused("it is still being switched off")
        if self.faults:
            raise CommandRefused(f"no output may run while a sensor is broken ({', '.join(self.faults)})")
        if self.demo and not output:
            return  # nothing real to protect
        reason = (output or Output({}, 0)).refuse_to_run(time.monotonic())
        if reason:
            raise CommandRefused(reason)

    def carry_out(self, channel, value):
        """Apply one command within the limits. False if something else had to step in."""
        self.check_command(channel, value)
        output, interventions = self.outputs.get(channel), self.interventions
        starts = output and output.on_since is None and value != output.safe
        if starts:
            before = (output.used, output.off_since)
            output.start(time.monotonic())  # from before the switch, so a slow one counts too
        try:
            self.drive(channel, value)
        except CommandRefused:
            if starts and output.on_since is not None:
                output.on_since, (output.used, output.off_since) = None, before
            raise
        if value == self.safe_value(channel):
            self.note(channel, value)
        elif self.interventions != interventions:
            self.undo(channel, "a command was still going on when outputs were switched off")
            self.settle()
            return False
        return True

    def apply_all(self, reply, known):
        """`known`: how many interventions whoever sent these commands could know of."""
        for cmd in reply.get("commands", []):
            self.check_stop()
            try:
                cid, channel, value = cmd["id"], cmd["channel"], cmd["value"]
                if usable(value) and value == self.safe_value(channel):
                    pass  # nothing may hold up an "off"
                elif self.interventions != known or not self.is_safe:
                    log(f"[node] ignored command for {channel}: outputs were just put in their safe state")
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
            self.breathe(end, tick, done)
            if len(self.commands) < before:
                end = time.monotonic() + patience
        safe = self.is_safe and not self.unfinished()
        if not safe:
            log("[fail-safe] OUTPUTS MAY STILL BE ON. Check the hardware now.")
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
    ap.add_argument("--demo", action="store_true", help="send made-up readings for the project's channels, to test the link")
    ap.add_argument("--once", action="store_true", help="sync once and exit (for testing)")
    args = ap.parse_args()
    demo = Demo() if args.demo else None
    hardware = (demo.read, demo.apply, demo.fail_safe) if demo else (read_sensors, apply_command, fail_safe)
    try:
        if args.env:
            load_env(args.env)
        limits = check_limits(LIMITS)
        node = Node(os.environ["EG_URL"], os.environ["EG_NODE_ID"], os.environ["EG_NODE_KEY"])
    except Exception as e:
        # An earlier run may have been killed with outputs on, so make them safe even now.
        Controller(None, *hardware).finish()
        if isinstance(e, KeyError):
            sys.exit(f"Missing setting {e}. Provide EG_URL, EG_NODE_ID and EG_NODE_KEY (see --env).")
        sys.exit(f"Cannot start: {why(e)}")

    log(f"[node] {node.node_id} -> {node.endpoint} every {args.interval:g} s" + (" (demo data)" if demo else ""), "stdout")
    code = Controller(node, *hardware, demo=demo, limits=limits).run(args.interval, args.once)
    if not LOGGER.flush():
        os._exit(code)  # nobody reads the log, and an ordinary exit would wait for that
    return code


if __name__ == "__main__":
    sys.exit(main())
