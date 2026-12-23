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

    def read(self):
        self.sensor.write(b"\x24\x00")
        self.io.sleep(0.02)  # at most 15.5 ms
        data = self.sensor.read(6)
        if crc8(data[0:2]) != data[2] or crc8(data[3:5]) != data[5]:
            raise OSError("garbled answer")
        return {
            "temperature": -45 + 175 * (data[0] << 8 | data[1]) / 65535,
            "humidity": 100 * (data[3] << 8 | data[4]) / 65535,
        }
