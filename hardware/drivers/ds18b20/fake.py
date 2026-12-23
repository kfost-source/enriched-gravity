# SPDX-License-Identifier: AGPL-3.0-or-later
"""A pretend probe."""


class Fake:
    samples = {"temperature": [4.0, 19.5, 30.0]}

    def __init__(self, io, settings):
        self.io, self.serial = io, settings["serial"]
        self.set("temperature", 19.5)

    def set(self, point, value):
        self.io.celsius[self.serial] = value
