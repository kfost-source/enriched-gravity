# SPDX-License-Identifier: AGPL-3.0-or-later
"""Sensirion SCD4x over I2C, from its datasheet: it measures by itself every 5 seconds, checked with CRC-8.
Between two measurements it has nothing new to say. The last one then counts on, also if its power is gone: for up to 8 seconds, or
13 if the next one arrives garbled. age() says how old it is."""


def crc8(data):
    crc = 0xFF
    for byte in data:
        crc ^= byte
        for _ in range(8):
            crc = (crc << 1 ^ 0x31 if crc & 0x80 else crc << 1) & 0xFF
    return crc


class Driver:
    def __init__(self, settings, io):
        self.io, self.altitude = io, settings["altitude"]
        self.sensor = io.i2c(98)
        self.alive = None   # when it last began or measured
        self.empty = 0      # when it last had nothing new: what it has later was measured after that
        self.last, self.taken, self.measured = None, 0, 0  # a measurement, when it was fetched, and the earliest time it can be from

    def ask(self, command, words):
        self.sensor.write(command)
        self.io.sleep(0.002)
        data = self.sensor.read(words * 3)
        if any(crc8(data[i:i + 2]) != data[i + 2] for i in range(0, words * 3, 3)):
            raise OSError("garbled answer")
        return [data[i] << 8 | data[i + 1] for i in range(0, words * 3, 3)]

    def ready(self):
        return self.ask(b"\xe4\xb8", 1)[0] & 0x7FF

    def begin(self):
        """While it measures, it only takes the command to stop. Without power it forgets the altitude."""
        self.alive = self.last = None
        self.sensor.write(b"\x3f\x86")
        self.io.sleep(0.5)
        try:
            self.ask(b"\xec\x05", 3)  # a measurement that nobody fetched must not count as a new one later
        except OSError:
            pass  # mostly there is none
        height = bytes([self.altitude >> 8, self.altitude & 255])
        self.sensor.write(b"\x24\x27" + height + bytes([crc8(height)]))
        self.io.sleep(0.002)
        if self.ask(b"\x23\x22", 1)[0] != self.altitude:
            raise OSError("the sensor did not take the altitude")
        self.empty = self.io.clock_ms()  # before the start, which may take a while on a slow bus
        self.sensor.write(b"\x21\xb1")
        self.alive = self.io.clock_ms()

    def read(self):
        if self.alive is None:  # what it may have from before is of an unknown age
            self.begin()
        now = self.io.clock_ms()
        ready = self.ready()
        if not ready and now - self.alive > 8000:  # its power was gone
            self.begin()
            now = self.io.clock_ms()
            ready = self.ready()
        if ready:
            self.alive = self.io.clock_ms()  # also if the answer is garbled
            co2, celsius, wet = self.ask(b"\xec\x05", 3)
            if not co2:
                raise OSError("nothing was measured")
            self.last = {"co2": co2, "temperature": -45 + 175 * celsius / 65535, "humidity": 100 * wet / 65535}
            self.taken, self.measured = now, max(self.empty, now - 5000)
        self.empty = now
        if self.last is None:
            raise OSError("no measurement yet: the first one takes 5 seconds")
        if now - self.taken > 13000:
            self.last = None
            raise OSError("no new measurement")
        return self.last

    def age(self):
        return (self.io.clock_ms() - self.measured) / 1000
