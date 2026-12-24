# SPDX-License-Identifier: AGPL-3.0-or-later
"""A pretend chip between a pretend supply and its load. Setting the power changes the current."""


class Fake:
    samples = {"voltage": [0, 5, 12], "current": [-1.5, 0, 2.5], "power": [-6, 0, 18]}

    def __init__(self, io, settings):
        self.ohms, self.volts, self.amps = settings["shunt_ohms"], 12, 0.5
        self.registers, self.pointer = {0: 0x399F, 1: 0, 2: 0}, 0
        io.parts[settings["address"]] = self

    def set(self, point, value):
        if point == "voltage":
            self.volts = value
        else:
            self.amps = value if point == "current" else value / self.volts

    def write(self, data):
        self.pointer = data[0]
        if len(data) == 3 and data[0] == 0:
            self.registers[0] = data[1] << 8 | data[2]
            if data[2] & 3 == 3:
                self.registers[1] = max(-32000, min(32000, round(self.amps * self.ohms * 100000))) & 0xFFFF
                self.registers[2] = round(self.volts / 0.004) << 3 | 2

    def read(self, length):
        value = self.registers[self.pointer]
        return bytes([value >> 8, value & 255])
