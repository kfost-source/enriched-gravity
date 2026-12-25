# SPDX-License-Identifier: AGPL-3.0-or-later
"""A pretend sensor. It calculates with whole numbers, the other way that the datasheet describes, and looks for the raw
values that give what is wanted. The factory values for temperature and pressure are the datasheet's example."""
import struct

T = (27504, 26435, -1000)
P = (36477, -10685, 3024, 2855, 140, -7, 15500, -14600, 6000)
H = (75, 370, 100, 313, 50, 30)  # the third is mostly 0 in real ones. Here it shows a mistake with it


def fine(raw):
    a = ((raw >> 3) - (T[0] << 1)) * T[1] >> 11
    b = (raw >> 4) - T[0]
    return a + ((b * b >> 12) * T[2] >> 14)


def celsius(raw):
    return (fine(raw) * 5 + 128 >> 8) / 100


def hectopascal(raw, heat):
    a = heat - 128000
    b = a * a * P[5] + (a * P[4] << 17) + (P[3] << 35)
    a = (a * a * P[2] >> 8) + (a * P[1] << 12)
    a = ((1 << 47) + a) * P[0] >> 33
    p = ((1048576 - raw << 31) - b) * 3125 // a
    return ((p + (P[8] * (p >> 13) * (p >> 13) >> 25) + (P[7] * p >> 19) >> 8) + (P[6] << 4)) / 25600


def percent(raw, heat):
    a = heat - 76800
    b = (raw << 14) - (H[3] << 20) - H[4] * a + 16384 >> 15
    c = ((a * H[5] >> 10) * ((a * H[2] >> 11) + 32768) >> 10) + 2097152
    b *= c * H[1] + 8192 >> 14
    b -= ((b >> 15) * (b >> 15) >> 7) * H[0] >> 4
    return max(0, min(419430400, b)) / 4194304


def search(function, wanted, bits):
    """The raw value that gives this. The function goes up, or down, all the way."""
    raw, up = 0, function((1 << bits) - 1) > function(0)
    for bit in range(bits - 1, -1, -1):
        if (function(raw | 1 << bit) <= wanted) == up:
            raw |= 1 << bit
    return raw


class Fake:
    samples = {"temperature": [-10, 25.08, 60], "humidity": [15, 50, 90], "pressure": [850, 1006.53, 1050]}

    def __init__(self, io, settings):
        self.now = {"temperature": 25.08, "humidity": 50, "pressure": 1006.53}
        self.io, self.done = io, None  # when the measurement ends
        self.registers, self.pointer = {0xD0: 0x60, 0xF2: 0, 0xF3: 0, 0xF4: 0}, 0
        self.keep(0x88, struct.pack("<HhhHhhhhhhhh", *(T + P)))
        self.keep(0xA1, bytes([H[0]]))
        self.keep(0xE1, struct.pack("<hBbBbb", H[1], H[2], H[3] >> 4, H[3] & 15 | (H[4] & 15) << 4, H[4] >> 4, H[5]))
        self.keep(0xF7, b"\x80\x00\x00\x80\x00\x00\x80\x00")
        io.parts[settings["address"]] = self

    def keep(self, first, data):
        for n, byte in enumerate(data):
            self.registers[first + n] = byte

    def set(self, point, value):
        self.now[point] = value

    def write(self, data):
        self.pointer = data[0]
        if len(data) == 2:
            self.registers[data[0]] = data[1]
            if data[0] == 0xF4 and data[1] & 3 == 1:
                self.registers[0xF3], self.done = 8, self.io.clock_ms() + 10

    def measure(self):
        raw_t = search(celsius, self.now["temperature"], 20)
        heat = fine(raw_t)
        raw_p = search(lambda raw: hectopascal(raw, heat), self.now["pressure"], 20)
        raw_h = search(lambda raw: percent(raw, heat), self.now["humidity"], 16) if self.registers[0xF2] == 1 else 0x8000
        self.keep(0xF7, bytes([raw_p >> 12, raw_p >> 4 & 255, (raw_p & 15) << 4, raw_t >> 12, raw_t >> 4 & 255, (raw_t & 15) << 4, raw_h >> 8, raw_h & 255]))

    def read(self, length):
        if self.done is not None and self.io.clock_ms() >= self.done:
            self.done, self.registers[0xF3] = None, 0
            self.registers[0xF4] &= 0xFC
            self.measure()
        return bytes([self.registers.get(self.pointer + n, 0) for n in range(length)])
