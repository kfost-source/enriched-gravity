# SPDX-License-Identifier: AGPL-3.0-or-later
"""A pretend sensor that speaks the protocol in the maker's datasheet. Its measurements take no time, unless `ready` says no."""


def crc8(data):
    crc = 0xFF
    for bit in range(len(data) * 8):
        top = (crc >> 7) ^ (data[bit // 8] >> (7 - bit % 8) & 1)
        crc = (crc << 1 & 0xFF) ^ (0x31 if top else 0)
    return crc


class Fake:
    samples = {"co2": [420, 900, 5000], "temperature": [5, 21.5, 40], "humidity": [15, 60, 95]}

    def __init__(self, io, settings):
        self.now = {"co2": 900, "temperature": 21.5, "humidity": 60}
        self.running, self.ready, self.answer, self.starts = False, True, None, 0
        io.parts[98] = self

    def set(self, point, value):
        self.now[point] = value

    def write(self, data):
        self.answer = None
        if data == b"\x3f\x86":
            self.running = False
        elif data == b"\x21\xb1":
            if self.running:
                raise OSError("pretend sensor: it is measuring and takes no such command")
            self.running, self.starts = True, self.starts + 1
        elif data == b"\xe4\xb8":
            self.answer = [0x8006 if self.running and self.ready else 0x8000]
        elif data == b"\xec\x05" and self.running and self.ready:
            self.answer = [self.now["co2"], round((self.now["temperature"] + 45) / 175 * 65535), round(self.now["humidity"] / 100 * 65535)]

    def read(self, length):
        if self.answer is None:
            raise OSError("pretend sensor: nothing to send")
        return b"".join([bytes([n >> 8, n & 255, crc8(bytes([n >> 8, n & 255]))]) for n in self.answer])[:length]
