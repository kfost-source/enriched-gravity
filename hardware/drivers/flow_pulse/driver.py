# SPDX-License-Identifier: AGPL-3.0-or-later
"""A flow meter that gives pulses. No pulses means no flow, so it cannot tell a cut wire from a standstill."""


class Driver:
    def __init__(self, settings, io):
        self.io, self.per_litre = io, settings["pulses_per_litre"]
        self.counter = io.pulses(settings["pin"], {"up": "up", "down": "down", "none": None}[settings["pull"]])
        self.count, self.at = self.counter.count(), io.clock_ms()

    def read(self):
        passed = self.io.clock_ms() - self.at
        if passed < 1000:
            self.io.sleep((1000 - passed) / 1000)
        count, at = self.counter.count(), self.io.clock_ms()
        litres, minutes = (count - self.count) / self.per_litre, (at - self.at) / 60000
        self.count, self.at = count, at
        return {"flow": litres / minutes}
