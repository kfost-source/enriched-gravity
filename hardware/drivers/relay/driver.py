# SPDX-License-Identifier: AGPL-3.0-or-later
"""One relay or transistor on one pin. `state()` reads the pin back; it cannot see a welded contact."""


class Driver:
    def __init__(self, settings, io):
        self.active_low = settings["active_low"]
        self.safe_on = settings["safe_on"]
        self.pin = io.output(settings["pin"], self.safe_on != self.active_low)

    def write(self, point, value):
        if point != "on":
            raise ValueError("there is no output " + point)
        self.pin.set(value != self.active_low)
        if self.state()["on"] != value:
            raise OSError("the pin did not change")

    def state(self):
        return {"on": self.pin.get() != self.active_low}

    def safe(self):
        self.pin.set(self.safe_on != self.active_low)
