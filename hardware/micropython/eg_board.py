# SPDX-License-Identifier: AGPL-3.0-or-later
"""Enriched Gravity controller for ESP32 and Raspberry Pi Pico W, in MicroPython.

NEVER RUN ON A REAL BOARD by this project. It was written from MicroPython's documentation and
tested on a computer with pretend pins. See README.md in this folder.

It follows hardware/eg_node.py: the same signed link, the same drivers and approvals, and the same
rule: whatever goes wrong, outputs end up in their safe state, and nothing undone is reported as done.
A board has no second thread to fall back on, so the hardware watchdog takes that part: if anything
hangs, the board restarts, and starting puts every output in its safe state.
"""
import binascii
import gc
import hashlib
import json
import os
import socket
import ssl
import time

import eg_devices
import eg_limits
from eg_devices import DeviceError, Refused
from eg_limits import same_text, sha256_hex

COMMAND_MAX_AGE_MS = 30000
FAIL_SAFE_AFTER = 5       # failed syncs in a row
RETRY_MS = 1000           # pause between attempts to reach the safe state
RESTART_AFTER_MS = 15000  # how long the safe state may stay out of reach before the board restarts
WATCHDOG_MS = 8000        # a Pico W allows 8388 at most
SOCKET_SECONDS = 5
SYNC_MS = 20000           # longest a whole sync may take
JOIN_MS = 30000           # how long joining the Wi-Fi may take before it is tried afresh
LARGEST_REPLY = 36 * 1024  # what the hub may send, on a board with room for it
SMALL_REPLY = 10 * 1024    # on one without, such as a Pico W. Enough for a stop with 15 outputs, each with limits and a condition
ROOM = 320 * 1024          # with less memory than this in all, it is one without
SAVE_ANYWAY_MS = 5000
CALM_MS = 30000
RESEND_MS = 10000         # how long before an output that must be off is told again


class LinkError(Exception):
    pass


class TooLarge(LinkError):
    """More than fits into the memory of a board."""


LINES = []  # what is still to be printed


def log(message):
    """Only remember it: printing can block while a computer is connected that does not read."""
    if len(LINES) >= 40:
        LINES.pop(0)
    LINES.append(message)


def show(lines=1):
    """Print some of it, at a moment when nothing waits to be switched off."""
    while LINES and lines:
        lines -= 1
        try:
            print(LINES.pop(0))
        except Exception:
            pass


# --------------------------------------------------------------------------- #
# The signed link (hardware/README.md, protocol v1)
# --------------------------------------------------------------------------- #

def hmac_hex(key, message):
    if len(key) > 64:
        key = hashlib.sha256(key).digest()
    key = key + bytes(64 - len(key))
    inner = hashlib.sha256(bytes(b ^ 0x36 for b in key))
    inner.update(message)
    outer = hashlib.sha256(bytes(b ^ 0x5C for b in key))
    outer.update(inner.digest())
    return binascii.hexlify(outer.digest()).decode()


class Link:
    def __init__(self, url, node_id, key, ca, clock_ms, step=lambda: None):
        if url[:8] == "https://":
            self.host, self.tls = url[8:], self.trust(ca)
        elif url[:17] == "http://localhost:" or url[:17] == "http://127.0.0.1:":
            self.host, self.tls = url[7:], None  # only for tests on a computer
        else:
            raise LinkError("EG_URL must start with https://")
        self.host = self.host.split("/")[0]
        self.name, _, port = self.host.partition(":")
        self.port = int(port or 443)
        self.node_id, self.key = node_id, key.encode()
        self.clock_ms, self.step = clock_ms, step
        self.offset = None  # hub time minus clock_ms()
        small = hasattr(gc, "mem_free") and gc.mem_free() + gc.mem_alloc() < ROOM
        self.largest = SMALL_REPLY if small else LARGEST_REPLY

    @staticmethod
    def trust(ca):
        """Accept only a server with a valid certificate from this authority."""
        if not ca:
            raise LinkError("ca.der is missing")
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.verify_mode = ssl.CERT_REQUIRED
        context.load_verify_locations(cadata=ca)
        return context

    def request(self, head, body):
        """One HTTP exchange: (status, headers, body)."""
        end = self.clock_ms() + SYNC_MS
        gc.collect()  # encryption needs long pieces of free memory
        address = socket.getaddrinfo(self.name, self.port, 0, socket.SOCK_STREAM)[0][-1]
        self.step()
        plain = stream = socket.socket()
        try:
            plain.settimeout(SOCKET_SECONDS)
            plain.connect(address)
            self.step()
            if self.tls:
                stream = self.tls.wrap_socket(plain, server_hostname=self.name)
                self.step()
            data = head.encode() + body
            while data:
                sent = stream.write(data)
                if not sent:
                    raise LinkError("the connection was lost")
                data = data[sent:]
            parts, size = [], 0  # joined once at the end: adding to it each time would copy it each time
            while True:
                part = stream.read(1024)
                if not part:
                    break
                parts.append(part)
                size += len(part)
                self.step()
                if size > self.largest:
                    raise TooLarge("the answer is too long")
                if self.clock_ms() > end:
                    raise LinkError("the answer is too slow")
        finally:
            stream.close()
            if stream is not plain:
                plain.close()
        plain = stream = data = None  # the connection takes most of the memory, and unpacking needs some
        gc.collect()
        data = b"".join(parts)
        parts = part = None
        top, found, content = data.partition(b"\r\n\r\n")
        data = None
        lines = top.decode().split("\r\n")
        words = lines[0].split(" ")
        if not found or len(words) < 2 or words[0][:5] != "HTTP/":
            raise LinkError("not a proper answer")
        headers = {}
        for line in lines[1:]:
            name, _, value = line.partition(":")
            headers[name.strip().lower()] = value.strip()
        return int(words[1]), headers, content

    def sync(self, values, acks, limits=None, refused=None, retry=True):
        message = {"values": values, "acks": acks}
        if limits is not None:
            message["limits"] = limits  # the revision of the limits this board keeps, 0 for none
        if refused:
            message["refusedLimits"] = refused
        body = json.dumps(message).encode()
        stamp = str(self.clock_ms() + (self.offset or 0))
        nonce = binascii.hexlify(os.urandom(12)).decode()
        signature = hmac_hex(self.key, ("v1:%s:%s:%s:%s" % (self.node_id, stamp, nonce, sha256_hex(body))).encode())
        # HTTP/1.0, so that the answer comes in one piece and the connection ends after it.
        head = "\r\n".join((
            "POST /api/node/v1/sync HTTP/1.0", "Host: " + self.host, "Content-Type: application/json",
            "Content-Length: %d" % len(body), "X-EG-Node: " + self.node_id, "X-EG-Timestamp: " + stamp,
            "X-EG-Nonce: " + nonce, "X-EG-Signature: " + signature, "Connection: close", "", ""))
        try:
            status, headers, content = self.request(head, body)
        except (OSError, ValueError, IndexError) as e:
            raise LinkError("cannot reach the hub: %r" % e)
        expected = hmac_hex(self.key, ("v1:reply:%s:%s" % (nonce, sha256_hex(content))).encode())
        signed = same_text(headers.get("x-eg-signature", ""), expected)
        try:
            content = content.decode()  # the bytes are not needed any more, and memory is short
            data = json.loads(content)
        except ValueError:
            data = None
        if not isinstance(data, dict):
            data = {}
        if status == 401 and signed and retry and data.get("error") == "clock_skew":
            self.offset = int(data["serverTime"]) - self.clock_ms()
            return self.sync(values, acks, limits, refused, False)
        if status != 200:
            raise LinkError("the hub refused: HTTP %d %s" % (status, data.get("error", "")))
        if not signed:
            raise LinkError("the answer is not signed by the hub: ignored")
        return data


# --------------------------------------------------------------------------- #
# Limits and the loop
# --------------------------------------------------------------------------- #

class Output:
    """How much of its run time an output has used: the rules of LIMITS in hardware/eg_node.py."""

    def __init__(self, rules, now):
        self.safe, self.min, self.max = rules["safe"], rules["min"], rules["max"]
        self.max_on = None if rules["maxOnSec"] is None else rules["maxOnSec"] * 1000
        self.min_off = rules.get("minOffSec", 0) * 1000
        self.rest = rules.get("restSec", max(60, rules.get("minOffSec", 0))) * 1000
        self.used = self.max_on or 0  # an earlier run may have used it all, so begin with the break
        self.on_since, self.off_since = None, now
        self.safe_at = now    # when a limit last switched it off
        self.unsure = True  # it may still be on, although it should not be: at the start, or when switching off failed

    def overdue(self, now):
        return self.on_since is not None and self.max_on is not None and self.used + now - self.on_since >= self.max_on

    def start(self, now):
        """Begin to run, or raise Refused."""
        if self.on_since is not None:
            return
        off = now - self.off_since
        if off < self.min_off:
            raise Refused("it must stay off for longer")
        if off >= self.rest:
            self.used = 0
        elif self.max_on is not None and self.used >= self.max_on:
            raise Refused("its run time is used up, it must rest")
        self.on_since = now

    def stop(self, now):
        if self.on_since is not None:
            self.used += now - self.on_since
            self.on_since, self.off_since = None, now
        if self.unsure:
            self.off_since, self.unsure = now, False  # the break begins only now


class Board:
    def __init__(self, link, devices, clock_ms, feed, restart, hub=None):
        self.link, self.devices, self.clock_ms, self.feed, self.restart = link, devices, clock_ms, feed, restart
        self.outputs = {c: Output(rules, clock_ms()) for c, rules in devices.limits().items()}
        # The limits set in the hub. Those of devices.json hold as well.
        self.hub = hub or eg_limits.Limits({c: o.safe for c, o in self.outputs.items()}, clock_ms, log=log)
        self.hub.reads = tuple(devices.by_channel)
        self.readings = {}      # channel -> (value, when)
        self.last = {}          # output -> the value it was last set to
        self.asked = {}         # output -> when it was last told to go off because of a limit from the hub
        self.acks, self.faults = [], {}
        self.failed_syncs = self.interventions = 0
        self.switched = {}  # output -> the number of the last intervention. None: the last one for all
        self.short = 0  # syncs in a row that ran out of memory
        self.is_safe = False
        self.alarm = False        # that has just happened, so outputs must be made safe
        self.broken = None        # when enforcing the hub's limits last raised an error. Nothing may run for a while then
        self.tried = None         # when the last attempt to make safe ended
        self.unsafe_since = None  # since when that has been failing
        # When outputs were last made safe. A command that was given before that must not undo it.
        self.safe_at = clock_ms()
        self.synced = 0
        self.met = False        # was the last sync good?
        self.told = False       # was it said that the hub is too old for them?
        self.older = ()         # channels whose reading was not from now already when the device gave it
        self.ages = False       # has the hub said that it takes readings with their age?
        self.known = 0          # interventions the hub knew of when it sent its last good reply
        self.simulation = False
        devices.between = feed  # each device gets its own time before the watchdog bites

    def keep_limits(self, node_id, key, path):
        """Take up the limits this board has saved, and save them from now on."""
        def sign(text):
            return hmac_hex(key.encode(), text.encode())

        store = eg_limits.Store(lambda text: sign("v1:kept:%s:%s" % (node_id, sha256_hex(text.encode()))), path, self.feed)
        self.hub = eg_limits.Limits(self.hub.own, self.clock_ms, node_id, sign, store, log)
        self.hub.reads = tuple(self.devices.by_channel)
        self.tell_limits()

    def tell_limits(self):
        """A new set begins with what the outputs are doing already."""
        for channel, value in self.last.items():
            self.tell(channel, value)

    def tell(self, channel, value):
        """The hub's limits need to know what an output was set to. That must not hold up switching it."""
        try:
            self.hub.sent(channel, value)
        except Exception as e:
            self.limits_failed(e)

    def limits_failed(self, error):
        if self.broken is None:  # not at every error, or making safe would never come to an end
            self.alarm = True
            log("[limits] the hub's limits cannot be enforced, so nothing may run: %r" % error)
        self.broken = self.clock_ms()

    def step(self, save=True):
        """Between any two things that may take a while: all is well, and is any time up?"""
        self.feed()
        if not self.is_safe and self.tried is not None and self.clock_ms() - self.tried >= RETRY_MS:
            self.make_safe("retried")  # an output may be on that should not be: do not wait for the next round
        failed = False
        for channel, output in self.outputs.items():
            if output.overdue(self.clock_ms()):
                log("[limits] %s reached its longest run time" % channel)
                self.interventions += 1
                self.switched[channel] = self.interventions
                switched = self.switch_off(channel, output)
                output.safe_at = self.clock_ms()
                if not switched:
                    failed = True  # and go on with the others
                    output.stop(self.clock_ms())
                    output.unsure = True
        try:
            due = self.hub.step(self.readings, self.last)
            if self.broken is not None and self.clock_ms() - self.broken >= CALM_MS:
                self.broken = None
                self.tell_limits()  # they may have missed something
        except Exception as e:  # whatever goes wrong in there, outputs must end up safe
            due = {}
            self.limits_failed(e)
        for channel, reason in due.items():
            now, output, reading = self.clock_ms(), self.outputs[channel], self.readings.get(channel)
            if self.last.get(channel) == output.safe and self.hub.is_there(channel, reading, output.safe):
                continue
            if now - self.asked.get(channel, -RESEND_MS) < RESEND_MS:
                continue
            self.asked[channel] = now
            log("[limits] switching %s to its safe value: %s" % (channel, reason))
            self.interventions += 1
            self.switched[channel] = self.interventions
            if not self.switch_off(channel, output):
                failed = True
            output.safe_at = self.clock_ms()
        if self.alarm:
            self.alarm = False
            self.make_safe("an error in the limits")
        elif failed:
            self.make_safe("an output did not switch off")
        # Switching off comes first. If that goes on failing, save anyway: a restart is near.
        ready = self.is_safe or self.unsafe_since is not None and self.clock_ms() - self.unsafe_since >= SAVE_ANYWAY_MS
        if save and ready and self.hub.save_due():
            self.feed()
            self.hub.save()  # only now: writing takes a moment
            self.feed()

    def switch_off(self, channel, output):
        self.feed()
        try:
            self.devices.apply(channel, output.safe)
        except Exception as e:
            log("[limits] could not switch %s off: %r" % (channel, e))
            return False
        self.is_off(channel, output)
        return True

    def is_off(self, channel, output):
        output.stop(self.clock_ms())
        self.last[channel] = output.safe
        self.tell(channel, output.safe)

    def make_safe(self, reason):
        self.interventions += 1
        self.switched = {None: self.interventions}
        self.safe_at = self.clock_ms()
        self.acks = []
        self.is_safe = False
        try:
            self.devices.safe()
            for channel, output in self.outputs.items():
                self.is_off(channel, output)
            self.is_safe, self.unsafe_since = True, None
        except Exception as e:
            if self.unsafe_since is None:
                self.unsafe_since = self.clock_ms()
            log("[fail-safe] FAILED, will try again: %r" % e)
            for channel, output in self.outputs.items():
                self.switch_off(channel, output)  # each by itself: some may still work
            if self.clock_ms() - self.unsafe_since >= RESTART_AFTER_MS:
                self.restart()  # a fresh start may reach the hardware again
        self.tried = self.safe_at = self.clock_ms()
        log("[fail-safe] " + reason)

    def read_all(self):
        values, faults, self.older = {}, {}, []
        for channel, read in self.devices.read().items():
            self.step()
            try:
                value, when = read(), self.clock_ms()
                if isinstance(value, tuple):  # (value, seconds): it was measured a while ago
                    if value[1] is None:
                        raise OSError("nobody knows how old this reading is")
                    value, when = value[0], when - int(value[1] * 1000)
                    self.older.append(channel)
                values[channel], self.readings[channel] = value, (value, when)
            except Exception as e:
                first = channel not in self.faults and not any(c not in self.faults for c in faults)
                faults[channel] = repr(e)
                self.readings.pop(channel, None)
                if first:
                    self.make_safe("a sensor failed")  # now: reading the others can take a while
        self.step()
        return values, faults

    def cycle(self):
        """One round: read, sync, apply. Returns True if all of it worked."""
        if not self.is_safe:
            self.make_safe("retried")
        values, faults = self.read_all()
        new = [c for c in faults if c not in self.faults]
        self.faults = faults
        for channel in new:
            log("[board] sensor fault: %s: %s" % (channel, faults[channel]))
        before, self.synced, revision = self.interventions, self.clock_ms(), self.hub.revision
        try:
            for channel, (value, when) in self.readings.items():
                age = (self.synced - when) // 1000
                if age >= 2 and channel in values and channel not in self.outputs:
                    if self.ages:  # an older hub would leave such readings out
                        values[channel] = [value, age]
                    elif channel in self.older:  # it would take this one for new
                        del values[channel]
            reply = self.link.sync(values, list(self.acks), revision, self.hub.refused)
            commands = [(c["id"], c["channel"], c["value"], c.get("safe") is True, reply["serverTime"] - c["issued"]) for c in reply["commands"]]
        except Exception as e:
            self.failed_syncs += 1
            self.met = False
            log("[board] sync failed: %r" % e)
            # Memory can be short for a moment. Twice in a row means that the answer does not fit.
            self.short = self.short + 1 if isinstance(e, MemoryError) else 0
            if isinstance(e, TooLarge) or self.short > 1:
                self.hub.refuse("too_large", "the hub's limits are too large for this board")  # for now, sync without them
            if self.failed_syncs == FAIL_SAFE_AFTER:
                self.make_safe("the hub is unreachable")
            return False
        self.failed_syncs, self.short, self.acks, self.ages = 0, 0, [], reply.get("ages") is True
        if self.older and not self.ages and not self.told:
            self.told = True
            log("[board] the hub takes no readings with an age, so it does not get these: %s. Update the hub" % ", ".join(self.older))
        if not self.met:
            self.met = True
            log("[board] connected to the hub")  # hardware/board.py waits for these words
        was, self.simulation = self.simulation, reply.get("mode") == "simulation"
        if self.simulation and not was:
            self.make_safe("the project is in Simulation mode now")
        self.feed()
        taken = self.hub.take(reply, revision is not None)
        if taken is None:
            self.make_safe("the hub's limits could not be used")
        elif taken:
            self.tell_limits()
            if self.hub.rules.stop:
                self.make_safe("emergency stop")
        known, self.known = self.known, before
        for number, channel, value, own_safe, age in commands:
            self.step(False)  # an "off" may be among them, so nothing is saved before the last one
            output = self.outputs.get(channel)
            if own_safe and output is not None:
                value = output.safe  # the hub has lost its settings, and does not know what is safe
            try:
                if output is None or value != output.safe:  # nothing may hold up an "off"
                    if self.simulation:
                        raise Refused("the project is in Simulation mode")
                    if max(self.switched.get(None, 0), self.switched.get(channel, 0)) > known or not self.is_safe:
                        raise Refused("it was sent before the hub could know that outputs were made safe")
                    # A slow reply grows old on its way, too.
                    if age + self.clock_ms() - self.synced > COMMAND_MAX_AGE_MS:
                        raise Refused("too old")
                    if output is not None and self.synced - age < max(self.safe_at, output.safe_at):
                        raise Refused("it was given before the output was made safe")
                self.carry_out(channel, value)
            except Refused as e:
                log("[board] refused command for %s: %s" % (channel, e))
                continue
            except Exception as e:
                log("[board] command failed: %r" % e)
                if output is not None:
                    self.switch_off(channel, output)  # it may have come through after all
                self.make_safe("a command failed")
                return False
            self.acks.append(number)
        self.step()
        return not faults and self.interventions == before

    def carry_out(self, channel, value):
        output = self.outputs.get(channel)
        if output is None or not eg_devices.is_number(value) and not isinstance(value, bool) or not output.min <= value <= output.max:
            raise Refused("not an output of this board, or not a value it accepts")
        if value == output.safe:
            self.devices.apply(channel, value)
            self.is_off(channel, output)
            self.hub.sent(channel, value, True)
            return
        why = "the hub's limits cannot be enforced" if self.broken is not None else self.hub.refusal(channel, value, bool(self.faults))
        if why:
            raise Refused(why)
        before = (output.used, output.on_since)
        output.start(self.clock_ms())
        state = self.hub.rules and dict(self.hub.rules.state[channel])
        last, self.last[channel] = self.last.get(channel, output.safe), value
        self.hub.sent(channel, value, True)
        self.asked.pop(channel, None)
        try:
            self.devices.apply(channel, value)
        except Refused:
            output.used, output.on_since = before
            self.last[channel] = last
            if state:
                self.hub.rules.state[channel] = state
            raise


# --------------------------------------------------------------------------- #
# The board
# --------------------------------------------------------------------------- #

class BoardIO:
    """Hardware access for drivers: the calls described in hardware/DEVICES.md."""

    def __init__(self, i2c_bus=0, scl=None, sda=None, onewire_pin=None, **other):
        import machine
        self.machine = machine
        self.bus_id, self.scl, self.sda, self.onewire_pin = i2c_bus, scl, sda, onewire_pin
        self.bus = self.wire = None
        self.last, self.total = time.ticks_ms(), 0
        self.sleep = time.sleep

    def clock_ms(self):
        """ticks_ms() starts over every 12 days. This does not."""
        now = time.ticks_ms()
        self.total += time.ticks_diff(now, self.last)
        self.last = now
        return self.total

    def pull(self, pull):
        return {"up": self.machine.Pin.PULL_UP, "down": self.machine.Pin.PULL_DOWN, None: None}[pull]

    def output(self, pin, level):
        return Pin(self.machine.Pin(pin, self.machine.Pin.OUT, value=int(level)))

    def input(self, pin, pull=None):
        return Pin(self.machine.Pin(pin, self.machine.Pin.IN, self.pull(pull)))

    def pulses(self, pin, pull=None):
        return Pulses(self.machine.Pin(pin, self.machine.Pin.IN, self.pull(pull)), self.machine.Pin.IRQ_RISING)

    def i2c(self, address):
        if self.bus is None:
            if self.scl is None or self.sda is None:
                raise DeviceError("devices.json: io.scl and io.sda are missing")
            self.bus = self.machine.I2C(self.bus_id, scl=self.machine.Pin(self.scl), sda=self.machine.Pin(self.sda), freq=100000)
        return I2CDevice(self.bus, address)

    def onewire(self, serial):
        if self.wire is None:
            if self.onewire_pin is None:
                raise DeviceError("devices.json: io.onewire_pin is missing")
            import ds18x20
            import onewire
            self.wire = ds18x20.DS18X20(onewire.OneWire(self.machine.Pin(self.onewire_pin)))
        return Thermometer(self.wire, serial, self.sleep)


class Pin:
    def __init__(self, pin):
        self.pin = pin

    def set(self, level):
        self.pin.value(int(level))

    def get(self):
        return bool(self.pin.value())


class Pulses:
    def __init__(self, pin, rising):
        self.pin, self.total = pin, 0
        pin.irq(handler=self.tick, trigger=rising)

    def tick(self, _pin):
        self.total += 1

    def count(self):
        return self.total


class I2CDevice:
    def __init__(self, bus, address):
        self.bus, self.address = bus, address

    def write(self, data):
        if self.bus.writeto(self.address, data) != len(data):
            raise OSError("the I2C device did not take all of the data")

    def read(self, length):
        return self.bus.readfrom(self.address, length)


class Thermometer:
    def __init__(self, wire, serial, sleep):
        self.wire, self.serial, self.sleep = wire, serial, sleep

    def celsius(self):
        for rom in self.wire.scan():
            # The same name as on Linux: the family, then the number with its last byte first.
            number = binascii.hexlify(bytes(rom[i] for i in range(6, 0, -1))).decode()
            if "%02x-%s" % (rom[0], number) == self.serial:
                self.wire.convert_temp()
                self.sleep(0.75)
                data = self.wire.read_scratch(rom)  # checks the checksum
                if rom[0] != 0x28 or not data or not any(data):
                    raise OSError("not a DS18B20, or its wire is shorted")  # zeros have a valid checksum
                raw = data[1] << 8 | data[0]
                return (raw - 65536 if raw & 0x8000 else raw) / 16
        raise OSError("there is no thermometer " + self.serial)


def read_file(path):
    try:
        with open(path, "rb") as fh:
            return fh.read()
    except OSError:
        raise DeviceError("cannot read " + path)


def local_modules(folder):
    """For eg_devices.check_imports(): is this module a file beside the controller? Those in /lib are not."""
    def is_local(module):
        for name in (module, module + ".py", module + ".mpy"):
            try:
                os.stat(folder + name)
                return True
            except OSError:
                pass
        return False

    return is_local


def read_env(raw):
    out = {}
    for line in raw.decode().split("\n"):
        name, found, value = line.strip().partition("=")
        if found and name[:1] != "#":
            value = value.strip()
            if len(value) > 1 and value[0] == value[-1] and value[0] in "\"'":
                value = value[1:-1]
            out[name.strip()] = value
    return out


def unix_ms():
    """The date and time, from the board's clock."""
    return (time.time() + (946684800 if time.gmtime(0)[0] == 2000 else 0)) * 1000


class Network:
    """Wi-Fi, and the date, which is needed to check a certificate."""

    def __init__(self, ssid, password):
        import network
        self.wlan = network.WLAN(network.IF_STA if hasattr(network, "IF_STA") else network.STA_IF)
        self.ssid, self.password = ssid, password
        self.dated, self.asked_at = False, None

    def ready(self, link):
        if not self.wlan.isconnected():
            now = link.clock_ms()
            if self.asked_at is None or now - self.asked_at >= JOIN_MS:  # asking again starts it over
                self.asked_at = now
                self.wlan.active(True)
                self.wlan.connect(self.ssid, self.password)
            raise LinkError("no Wi-Fi yet")
        self.asked_at = None
        if not self.dated:
            import ntptime
            ntptime.settime()
            self.dated = True
            link.offset = unix_ms() - link.clock_ms()


class NetworkLink:
    def __init__(self, network, link):
        self.network, self.link = network, link

    def sync(self, values, acks, limits=None, refused=None):
        self.network.ready(self.link)
        self.link.step()
        return self.link.sync(values, acks, limits, refused)


def main(folder="", rounds=None):
    import machine
    try:
        items, io = eg_devices.load(read_file(folder + "devices.json"), read_file(folder + "approved.json"),
                                    lambda name, file: read_file("%sdrivers/%s/%s" % (folder, name, file)), local_modules(folder))
        hardware = BoardIO(**io)
        devices = eg_devices.Devices(items, hardware, buses=io)
    except Exception as e:
        # No driver has run, so no pin has been touched since the board started.
        log("[board] not started: %s" % e)
        show(-1)
        return
    # From here on, anything that hangs restarts the board. It cannot be switched off again.
    board = Board(None, devices, hardware.clock_ms, machine.WDT(timeout=WATCHDOG_MS).feed, machine.reset)
    board.make_safe("starting")  # before anything else can go wrong or take time
    try:
        env = read_env(read_file(folder + "node.env"))
        board.keep_limits(env["EG_NODE_ID"], env["EG_NODE_KEY"], folder + "limits")
        link = Link(env["EG_URL"], env["EG_NODE_ID"], env["EG_NODE_KEY"], read_file(folder + "ca.der"), hardware.clock_ms, board.step)
        board.link = NetworkLink(Network(env["WIFI_SSID"], env["WIFI_PASSWORD"]), link)
    except Exception as e:
        log("[board] no connection to a hub: %r" % e)
    try:
        while rounds is None or rounds > 0:
            rounds = None if rounds is None else rounds - 1
            if board.link:
                board.cycle()
            elif not board.is_safe:
                board.make_safe("retried")
            for _ in range(8):
                board.step()
                show(5)
                time.sleep(0.25)
    except BaseException as e:  # also Ctrl+C in a terminal
        log("[board] stopped: %r" % e)
        raise
    finally:
        board.make_safe("stopping")
        board.step()  # save the time used today
        show(-1)
