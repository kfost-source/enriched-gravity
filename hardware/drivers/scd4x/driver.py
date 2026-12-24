# SPDX-License-Identifier: AGPL-3.0-or-later
"""Sensirion SCD4x over I2C, from its datasheet: it measures by itself every 5 seconds, checked with CRC-8.
Between two measurements it has nothing new to say. The last one then counts for up to 8 seconds, also if its power is gone."""


def crc8(data):
    crc = 0xFF
    for byte in data:
        crc ^= byte
        for _ in range(8):
            crc = (crc << 1 ^ 0x31 if crc & 0x80 else crc << 1) & 0xFF
    return crc


class Driver:
    def __init__(self, settings, io):
        self.io = io
        self.sensor = io.i2c(98)
        self.since = self.last = None  # when it last began or measured, and what

    def ask(self, command, words):
        self.sensor.write(command)
        self.io.sleep(0.002)
        data = self.sensor.read(words * 3)
        if any(crc8(data[i:i + 2]) != data[i + 2] for i in range(0, words * 3, 3)):
            raise OSError("garbled answer")
        return [data[i] << 8 | data[i + 1] for i in range(0, words * 3, 3)]

    def read(self):
        ready = self.ask(b"\xe4\xb8", 1)[0] & 0x7FF
        if not ready and (self.since is None or self.io.clock_ms() - self.since > 8000):
            # Not begun yet, or its power was gone. While it measures, it only takes the command to stop.
            self.since = self.last = None
            self.sensor.write(b"\x3f\x86")
            self.io.sleep(0.5)
            self.sensor.write(b"\x21\xb1")
            self.since = self.io.clock_ms()
            ready = self.ask(b"\xe4\xb8", 1)[0] & 0x7FF
        if ready:
            co2, celsius, wet = self.ask(b"\xec\x05", 3)
            if not co2:
                raise OSError("nothing was measured")
            self.last = {"co2": co2, "temperature": -45 + 175 * celsius / 65535, "humidity": 100 * wet / 65535}
            self.since = self.io.clock_ms()
        if self.last is None:
            raise OSError("no measurement yet: the first one takes 5 seconds")
        return self.last
