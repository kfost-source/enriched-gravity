# SPDX-License-Identifier: AGPL-3.0-or-later
"""A pretend converter with a pretend sensor on one input."""


class Fake:
    samples = {"value": [0, 40, 100]}

    def __init__(self, io, settings):
        self.s, self.registers, self.pointer = settings, {0: 0, 1: 0x8583}, 0
        self.set("value", 40)
        io.parts[settings["address"]] = self

    def set(self, point, value):
        s = self.s
        self.volts = s["low_volts"] + (value - s["low_value"]) / (s["high_value"] - s["low_value"]) * (s["high_volts"] - s["low_volts"])

    def write(self, data):
        self.pointer = data[0]
        if len(data) == 3:
            self.registers[data[0]] = data[1] << 8 | data[2]
            mine = data[1] >> 4 & 7 == 4 + self.s["input"] and data[1] >> 1 & 7 == 1
            self.registers[0] = round((self.volts if mine else 0) / 4.096 * 32768) & 0xFFFF

    def read(self, length):
        value = self.registers[self.pointer]
        return bytes([value >> 8, value & 255])
