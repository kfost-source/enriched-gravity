# SPDX-License-Identifier: AGPL-3.0-or-later
"""A pretend sensor that speaks the protocol in the maker's datasheet. Its measurements take no time, unless `ready` says no,
or `every` gives the milliseconds from one to the next, as in a real one."""


def crc8(data):
    crc = 0xFF
    for bit in range(len(data) * 8):
        top = (crc >> 7) ^ (data[bit // 8] >> (7 - bit % 8) & 1)
        crc = (crc << 1 & 0xFF) ^ (0x31 if top else 0)
    return crc


class Fake:
    samples = {"co2": [420, 900, 5000], "temperature": [5, 21.5, 40], "humidity": [15, 60, 95]}
    every = 0

    def __init__(self, io, settings):
        self.io, self.now = io, {"co2": 900, "temperature": 21.5, "humidity": 60}
        self.left = False  # a measurement from before it was stopped that nobody fetched
        self.running, self.ready, self.answer, self.starts, self.altitude = False, True, None, 0, 0
        self.begun = self.fetched = self.silent = 0  # the start, the number of the last measurement that was fetched, and until when it does not answer
        io.parts[98] = self

    def set(self, point, value):
        self.now[point] = value

    def power_off_and_on(self):
        self.running, self.left, self.altitude = False, False, 0

    def new(self):
        """Is there a measurement that was not fetched yet?"""
        return self.left or self.running and self.ready and (not self.every or (self.io.clock_ms() - self.begun) // self.every > self.fetched)

    def write(self, data):
        if self.io.clock_ms() < self.silent:
            raise OSError("pretend sensor: it is still stopping")
        self.answer = None
        if data == b"\x3f\x86":
            self.left = bool(self.every) and self.new()
            self.running, self.silent = False, self.io.clock_ms() + 500
        elif data == b"\xe4\xb8":
            self.answer = [0x8006 if self.new() else 0x8000]
        elif data == b"\xec\x05":
            if self.new():
                self.answer = [self.now["co2"], round((self.now["temperature"] + 45) / 175 * 65535), round(self.now["humidity"] / 100 * 65535)]
                self.left = False
                if self.every and self.running:
                    self.fetched = (self.io.clock_ms() - self.begun) // self.every
        elif self.running:
            raise OSError("pretend sensor: it is measuring and takes no such command")
        elif data == b"\x21\xb1":
            self.running, self.begun, self.fetched, self.starts = True, self.io.clock_ms(), 0, self.starts + 1
        elif data[:2] == b"\x24\x27" and data[4] == crc8(data[2:4]):
            self.altitude = data[2] << 8 | data[3]
        elif data == b"\x23\x22":
            self.answer = [self.altitude]

    def read(self, length):
        if self.answer is None:
            raise OSError("pretend sensor: nothing to send")
        return b"".join([bytes([n >> 8, n & 255, crc8(bytes([n >> 8, n & 255]))]) for n in self.answer])[:length]
