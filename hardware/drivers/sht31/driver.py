# SPDX-License-Identifier: AGPL-3.0-or-later
"""Sensirion SHT3x over I2C, from its datasheet: single reading, high repeatability, checked with CRC-8."""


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
        self.sensor = io.i2c(settings["address"])
        self.known = False

    def is_it(self):
        """The newer SHT4x can have the same address, and there the command to measure switches a heater on. It has no such register."""
        self.sensor.write(b"\xf3\x2d")
        self.io.sleep(0.002)
        state = self.sensor.read(3)
        if crc8(state[0:2]) != state[2]:
            raise OSError("this is no SHT30, SHT31 or SHT35")

    def read(self):
        known, self.known = self.known, False  # after an error it may be another one
        if not known:
            self.is_it()
        self.sensor.write(b"\x24\x00")
        self.io.sleep(0.02)  # at most 15.5 ms
        data = self.sensor.read(6)
        if crc8(data[0:2]) != data[2] or crc8(data[3:5]) != data[5]:
            raise OSError("garbled answer")
        self.known = True
        return {
            "temperature": -45 + 175 * (data[0] << 8 | data[1]) / 65535,
            "humidity": 100 * (data[3] << 8 | data[4]) / 65535,
        }
