# SPDX-License-Identifier: AGPL-3.0-or-later
"""A pretend version of the device, so that anyone can test the driver without owning one."""


class Fake:
    samples = {"temperature": [5, 21.5, 60]}  # a few values for each sensor

    def __init__(self, io, settings):
        self.io, self.pin = io, settings["pin"]
        self.set("temperature", 21.5)
        io.parts[settings["address"]] = self  # answers at this address, with write() and read()

    def set(self, point, value):  # make the pretend world so
        self.celsius = value

    def get(self, point):  # what the pretend load is doing
        return self.io.levels[self.pin]

    def write(self, data):
        pass

    def read(self, length):
        return bytes([0x5A, int(self.celsius), int(self.celsius % 1 * 256)])
