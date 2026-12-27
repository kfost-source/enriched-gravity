# SPDX-License-Identifier: AGPL-3.0-or-later
"""A pretend circuit that speaks the protocol in the maker's datasheet."""


class Fake:
    samples = {"ec": [84, 1413, 12880]}

    def __init__(self, io, settings):
        self.reading, self.answer = "1413", b"\xff"
        io.parts[settings["address"]] = self

    def set(self, point, value):
        self.reading = "%d" % value

    def write(self, data):
        words = data.decode()
        if words == "I":
            self.answer = b"\x01?I,EC, 2.10"
            return
        if words == "O,?":
            self.answer = b"\x01?,O,EC"
            return
        if words[:3] == "RT," and 0 <= float(words[3:]) <= 60:
            self.answer = b"\x01" + self.reading.encode()
        else:
            self.answer = b"\x02"

    def read(self, length):
        data, self.answer = self.answer, b"\xff"
        return data + bytes(length - len(data))
