# SPDX-License-Identifier: AGPL-3.0-or-later
"""A pretend float switch."""


class Fake:
    samples = {"wet": [True, False]}

    def __init__(self, io, settings):
        self.io, self.settings = io, settings
        self.set("wet", True)

    def set(self, point, value):
        self.io.levels[self.settings["pin"]] = value != self.settings["wet_when_low"]
