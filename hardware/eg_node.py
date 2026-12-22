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
  4. if the hub cannot be reached for a while, puts outputs in a safe state
                                   -> fail_safe()         (edit this)

The node only ever makes outbound HTTPS requests. Nothing listens on your network.

    python3 eg_node.py --env node.env --demo     # made-up readings, to test the link
    python3 eg_node.py --env node.env            # your real hardware
"""
import argparse
import hashlib
import hmac
import json
import os
import secrets
import ssl
import stat
import sys
import time
import urllib.error
import urllib.request
from urllib.parse import urlparse

COMMAND_MAX_AGE_MS = 30_000   # never act on a stale command
FAIL_SAFE_AFTER = 5           # consecutive failed syncs before fail_safe() runs


# --------------------------------------------------------------------------- #
# Your hardware goes here.
# --------------------------------------------------------------------------- #

def read_sensors():
    """Return {channel_key: number_or_bool} for every channel this node measures.

    Keys must match the project's channels (Dashboard tab shows each key on hover).
    Also report the current state of your actuators so the dashboard shows reality,
    not just what was requested. Example for a Raspberry Pi:

        return {"tank_level": read_ultrasonic_percent(), "valve_open": valve.position}
    """
    return {}


def apply_command(channel, value):
    """Drive an actuator. The hub has already checked the value against the
    channel's min/max, but check again here: this is the last line of defence."""
    print(f"[command] {channel} = {value}  (edit apply_command() to drive real hardware)")


def fail_safe():
    """Called when the hub has been unreachable for a while: close valves, stop
    pumps, or hold a known-good schedule. Design this to be safe with no network."""
    print("[fail-safe] hub unreachable: put outputs in their safe state here")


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
            print(f"[demo] ignoring command for unknown actuator {channel!r}")
            return
        if c.get("type") == "boolean":
            value = bool(value)
        elif not (c.get("min", 0) <= value <= c.get("max", 100)):
            print(f"[demo] refused out-of-range value for {channel}: {value}")
            return
        self.state[channel] = value
        print(f"[demo] {channel} -> {value}")


def main():
    ap = argparse.ArgumentParser(description="Enriched Gravity hardware node")
    ap.add_argument("--env", help="file with EG_URL, EG_NODE_ID, EG_NODE_KEY (chmod 600)")
    ap.add_argument("--interval", type=float, default=2.0, help="seconds between syncs (default 2)")
    ap.add_argument("--demo", action="store_true", help="send made-up readings for the project's channels, to test the link")
    ap.add_argument("--once", action="store_true", help="sync once and exit (for testing)")
    args = ap.parse_args()
    if args.env:
        load_env(args.env)
    try:
        node = Node(os.environ["EG_URL"], os.environ["EG_NODE_ID"], os.environ["EG_NODE_KEY"])
    except KeyError as missing:
        sys.exit(f"Missing setting {missing}. Provide EG_URL, EG_NODE_ID and EG_NODE_KEY (see --env).")
    except NodeError as e:
        sys.exit(str(e))

    demo = Demo() if args.demo else None
    read, apply = (demo.read, demo.apply) if demo else (read_sensors, apply_command)
    acks, failures = [], 0
    print(f"[node] {node.node_id} -> {node.endpoint} every {args.interval:g} s" + (" (demo data)" if demo else ""))
    while True:
        try:
            reply = node.sync(read(), acks, describe=bool(demo and demo.channels is None))
            acks = []
            if demo and demo.channels is None and "channels" in reply:
                demo.describe(reply["channels"])
            if failures:
                print("[node] hub reachable again")
            failures = 0
            if reply.get("mode") == "simulation":
                print("[node] the project is in Simulation mode: readings are ignored until you switch it to Live hardware")
            for cmd in reply.get("commands", []):
                if reply["serverTime"] - cmd["issued"] > COMMAND_MAX_AGE_MS:
                    print(f"[node] dropped stale command for {cmd['channel']}")
                    continue
                apply(cmd["channel"], cmd["value"])
                acks.append(cmd["id"])
        except NodeError as e:
            failures += 1
            print(f"[node] {e}", file=sys.stderr)
            if failures == FAIL_SAFE_AFTER:
                fail_safe()
        if args.once:
            return 0 if not failures else 1
        time.sleep(max(0.5, args.interval))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        pass
