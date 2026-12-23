# SPDX-License-Identifier: AGPL-3.0-or-later
"""A float switch on one pin."""


class Driver:
    def __init__(self, settings, io):
        self.wet_when_low = settings["wet_when_low"]
        self.pin = io.input(settings["pin"], {"up": "up", "down": "down", "none": None}[settings["pull"]])

    def read(self):
        return {"wet": self.pin.get() != self.wet_when_low}
