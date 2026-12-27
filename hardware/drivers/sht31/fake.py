# SPDX-License-Identifier: AGPL-3.0-or-later
"""A pretend sensor that speaks the protocol in the maker's datasheet."""


def crc8(data):
    crc = 0xFF
    for bit in range(len(data) * 8):
        top = (crc >> 7) ^ (data[bit // 8] >> (7 - bit % 8) & 1)
        crc = (crc << 1 & 0xFF) ^ (0x31 if top else 0)
    return crc


class Fake:
    samples = {"temperature": [-10, 21.5, 40], "humidity": [15, 60, 95]}

    def __init__(self, io, settings):
        self.now, self.answer = {"temperature": 21.5, "humidity": 60}, None
        io.parts[settings["address"]] = self

    def set(self, point, value):
        self.now[point] = value

    def write(self, data):
        if data == b"\xf3\x2d":
            self.answer = b"\x80\x10" + bytes([crc8(b"\x80\x10")])
        if data == b"\x24\x00":
            pairs = [round((self.now["temperature"] + 45) / 175 * 65535), round(self.now["humidity"] / 100 * 65535)]
            self.answer = b"".join(bytes([n >> 8, n & 255, crc8(bytes([n >> 8, n & 255]))]) for n in pairs)

    def read(self, length):
        data, self.answer = self.answer, None
        if data is None:
            raise OSError("pretend sensor: nothing measured")
        return data[:length]
