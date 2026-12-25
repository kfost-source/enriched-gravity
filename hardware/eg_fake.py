# SPDX-License-Identifier: AGPL-3.0-or-later
"""Pretend pins and buses, for testing drivers without hardware. A driver's fake.py puts
pretend devices on them. The tests can break them, garble them, or let one call get stuck."""
import json
import threading
import time

from eg_topics import Claimed, Topics


class FakeIO:
    def __init__(self, real_time=False):
        self.levels = {}     # pin -> level; the fake world reads outputs and sets inputs here
        self.history = []    # (pin, level) for every change of an output
        self.counts = {}     # pin -> pulses so far
        self.parts = {}      # I2C address -> object with write(data) and read(length)
        self.celsius = {}    # 1-Wire serial -> degrees, or None for a failed checksum
        self.topics = FakeTopics(self)
        self.listeners = {}  # MQTT topic -> function(text) of the pretend device that takes commands there
        self.web = {}        # address -> function(method, path, body) of a pretend Wi-Fi device: its answer, or None if it knows no such path
        self._wifis = None
        self.entities = {}   # Home Assistant entity -> its state, "on" or "off"
        self.broken = False  # nothing answers
        self.garbled = None  # or a byte: answers from I2C and MQTT hold nothing else, as from a floating or shorted bus
        self.real_time, self.waited = real_time, 0
        self.stuck, self.release = threading.Event(), threading.Event()
        self.stick_next = False

    def touch(self):
        """Every access to the pretend hardware passes here."""
        if self.stick_next:
            self.stick_next = False
            self.stuck.set()
            self.release.wait(30)
        if self.broken:
            raise OSError("pretend fault: no answer")

    def sleep(self, seconds):
        if self.real_time:
            time.sleep(seconds)
        else:
            self.waited += int(seconds * 1000)

    def clock_ms(self):
        return self.waited + (int(time.monotonic() * 1000) if self.real_time else 0)

    def output(self, pin, level):
        return FakePin(self, pin, level)

    def input(self, pin, pull=None):
        assert pull in ("up", "down", None), "pull is \"up\", \"down\" or None"
        self.touch()
        self.levels.setdefault(pin, pull == "up")
        return FakePin(self, pin)

    def pulses(self, pin, pull=None):
        assert pull in ("up", "down", None), "pull is \"up\", \"down\" or None"
        self.touch()
        self.counts.setdefault(pin, 0)
        return FakePulses(self, pin)

    def i2c(self, address):
        return FakeI2C(self, address)

    def mqtt(self, claim):
        return Claimed(self.topics, claim)

    @property
    def wifis(self):
        """The connection to pretend Wi-Fi devices."""
        import eg_wifi  # only when it is needed, because a board cannot load it
        if self._wifis is None:
            self._wifis = eg_wifi.Wifi(background=False, fetch=self.fetch, clock=lambda: self.clock_ms() / 1000)
            self._wifis.logins = {}
        return self._wifis

    def wifi(self, claim):
        import eg_wifi
        return eg_wifi.Claimed(self.wifis, claim)

    def fetch(self, address, method, path, headers, body, seconds):
        self.touch()
        if address not in self.web:
            raise OSError("pretend network: nothing at %s" % address)
        answer = self.web[address](method, path, body)
        if self.garbled is not None:
            return 200, {}, bytes([self.garbled]) * 8
        return 404 if answer is None else 200, {}, json.dumps(answer).encode()

    def homeassistant(self, entity):
        return FakeEntity(self, entity)

    def onewire(self, serial):
        return FakeThermometer(self, serial)


class FakeTopics(Topics):
    """A pretend MQTT server. A fake device sends with deliver(topic, bytes, kept)."""

    def __init__(self, io):
        super().__init__(io.clock_ms)
        self.io = io

    def last(self, topic):
        self.io.touch()
        message = super().last(topic)
        return message if message is None or self.io.garbled is None else (bytes([self.io.garbled]) * 8,) + message[1:]

    def publish(self, topic, payload):
        self.io.touch()
        if topic in self.io.listeners:
            self.io.listeners[topic](payload)


class FakeEntity:
    """One thing in a pretend Home Assistant."""

    def __init__(self, io, entity):
        self.io, self.entity, self.reports = io, entity, 0

    def state(self, seconds):
        self.io.touch()
        return self.io.entities.get(self.entity, "unavailable"), self.reports

    def turn(self, on, seconds):
        self.io.touch()
        if self.entity in self.io.entities:
            self.io.entities[self.entity], self.reports = "on" if on else "off", self.reports + 1


class FakePin:
    def __init__(self, io, pin, level=None):
        self.io, self.pin, self.is_output = io, pin, level is not None
        if self.is_output:
            self.set(level)

    def set(self, level):
        assert self.is_output, "this pin is an input"
        self.io.touch()
        self.io.levels[self.pin] = bool(level)
        self.io.history.append((self.pin, bool(level)))

    def get(self):
        self.io.touch()
        return self.io.levels[self.pin]


class FakePulses:
    def __init__(self, io, pin):
        self.io, self.pin, self.start = io, pin, io.counts[pin]

    def count(self):
        self.io.touch()
        return self.io.counts[self.pin] - self.start


class FakeI2C:
    def __init__(self, io, address):
        self.io, self.address = io, address

    def part(self):
        self.io.touch()
        if self.address not in self.io.parts:
            raise OSError("pretend bus: nothing at address %d" % self.address)
        return self.io.parts[self.address]

    def write(self, data):
        self.part().write(bytes(data))

    def read(self, length):
        data = self.part().read(length)
        assert len(data) == length, "the fake device must send exactly what is asked"
        return data if self.io.garbled is None else bytes([self.io.garbled]) * length


class FakeThermometer:
    def __init__(self, io, serial):
        self.io, self.serial = io, serial

    def celsius(self):
        self.io.touch()
        value = self.io.celsius.get(self.serial)
        if value is None or self.io.garbled is not None:
            raise OSError("pretend bus: no proper reading")
        return value
