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
     on start, on stop (Ctrl+C, service stop), when a sensor or a command fails,
     and when the hub cannot be reached for a while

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
import secrets
import signal
import ssl
import stat
import sys
import time
import urllib.error
import urllib.request
from urllib.parse import urlparse

COMMAND_MAX_AGE_MS = 30_000   # never act on a stale command
FAIL_SAFE_AFTER = 5           # consecutive failed syncs before fail_safe() runs


class CommandRefused(Exception):
    """Raise this in apply_command() to decline a command without touching the output."""


# --------------------------------------------------------------------------- #
# Your hardware goes here.
# --------------------------------------------------------------------------- #

def read_sensors():
    """Return {channel_key: number_or_bool} for every channel this node measures.

    Keys must match the project's channels (Dashboard tab shows each key on hover).
    Also report the current state of your actuators so the dashboard shows reality,
    not just what was requested.

    A value can also be a function that takes the reading. Prefer that: each function is
    called on its own, so one broken sensor does not hide the others. Raspberry Pi example:

        return {"tank_level": read_ultrasonic_percent, "valve_open": lambda: valve.position}

    A sensor that raises an error is logged and left out, and fail_safe() runs once when
    the fault appears.
    """
    return {}


def apply_command(channel, value):
    """Drive an actuator. The hub has already checked the value against the
    channel's min/max, but check again here: this is the last line of defence.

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


class Controller:
    """The loop between the hardware functions and the hub. Its one rule: whatever goes
    wrong, outputs end up in their safe state, and nothing undone is reported as done."""

    def __init__(self, node, read, apply, safe, demo=None):
        self.node, self.read, self.apply, self.safe, self.demo = node, read, apply, safe, demo
        self.acks = []          # commands applied since the last successful sync
        self.faults = {}        # sensor -> error, for faults that are still present
        self.failed_syncs = 0
        self.is_safe = True     # False while fail_safe() is owed and has not succeeded yet
        self.stopping = False
        self.finishing = False  # on the way out: a stop signal has nothing left to interrupt

    def check_stop(self):
        """Stop now, even if a bare `except:` in sensor or driver code swallowed the Stop."""
        if self.stopping:
            raise Stop

    def make_safe(self, reason):
        self.acks = []  # the safe state overrides these commands, so do not report them as done
        self.is_safe = False
        try:
            self.safe()
            self.is_safe = True
        except Exception as e:
            log(f"[fail-safe] FAILED, will try again: {why(e)}")
        log(f"[fail-safe] {reason}")
        return self.is_safe

    def read_all(self):
        """Every usable reading, and the sensors that failed (sensor -> error)."""
        values, faults = {}, {}
        try:
            readings = dict(self.read())
        except Exception as e:
            return {}, {"read_sensors()": why(e)}
        for key, value in readings.items():
            try:
                if callable(value):
                    value = value()
                if not isinstance(key, str) or not isinstance(value, (bool, int, float)) or not math.isfinite(value):
                    raise ValueError("the reading is not a finite number or True/False")
                values[key] = value
            except Exception as e:
                faults[str(key)] = why(e)
            self.check_stop()
        return values, faults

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
        hold = bool(new) or not self.is_safe  # do not act on commands sent before the fault was known

        want_channels = bool(self.demo and self.demo.channels is None)
        try:
            reply = self.node.sync(values, self.acks, describe=want_channels)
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
        return self.apply_all(reply, hold) and not faults

    def apply_all(self, reply, hold):
        for cmd in reply.get("commands", []):
            self.check_stop()
            try:
                cid, channel, value = cmd["id"], cmd["channel"], cmd["value"]
                if hold:
                    log(f"[node] ignored command for {channel}: outputs were just put in their safe state")
                    continue
                if reply["serverTime"] - cmd["issued"] > COMMAND_MAX_AGE_MS:
                    log(f"[node] dropped stale command for {channel}")
                    continue
                self.apply(channel, value)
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
                time.sleep(max(0.5, interval))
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
                return any(self.make_safe("stopping") for _ in range(3))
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
    args = ap.parse_args()
    demo = Demo() if args.demo else None
    hardware = (demo.read, demo.apply, demo.fail_safe) if demo else (read_sensors, apply_command, fail_safe)
    try:
        if args.env:
            load_env(args.env)
        node = Node(os.environ["EG_URL"], os.environ["EG_NODE_ID"], os.environ["EG_NODE_KEY"])
    except Exception as e:
        # An earlier run may have been killed with outputs on, so make them safe even now.
        Controller(None, *hardware).finish()
        if isinstance(e, KeyError):
            sys.exit(f"Missing setting {e}. Provide EG_URL, EG_NODE_ID and EG_NODE_KEY (see --env).")
        sys.exit(f"Cannot start: {why(e)}")

    print(f"[node] {node.node_id} -> {node.endpoint} every {args.interval:g} s" + (" (demo data)" if demo else ""), flush=True)
    return Controller(node, *hardware, demo=demo).run(args.interval, args.once)


if __name__ == "__main__":
    sys.exit(main())
