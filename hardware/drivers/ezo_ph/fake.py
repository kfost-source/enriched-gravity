# SPDX-License-Identifier: AGPL-3.0-or-later
"""A pretend circuit that speaks the protocol in the maker's datasheet."""


class Fake:
    samples = {"ph": [4.0, 7.0, 9.18]}

    def __init__(self, io, settings):
        self.reading, self.answer = "7.000", b"\xff"
        io.parts[settings["address"]] = self

    def set(self, point, value):
        self.reading = "%.3f" % value

    def write(self, data):
        words = data.decode()
        if words == "I":
            self.answer = b"\x01?I,pH,1.98"
        elif words[:3] == "RT," and 0 <= float(words[3:]) <= 60:
            self.answer = b"\x01" + self.reading.encode()
        else:
            self.answer = b"\x02"

    def read(self, length):
        data, self.answer = self.answer, b"\xff"
        return data + bytes(length - len(data))
