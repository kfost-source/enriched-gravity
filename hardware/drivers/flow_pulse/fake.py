# SPDX-License-Identifier: AGPL-3.0-or-later
"""A pretend meter: water flows while the driver waits."""


class Fake:
    samples = {"flow": [0, 2, 12]}

    def __init__(self, io, settings):
        self.io, self.pin, self.per_litre = io, settings["pin"], settings["pulses_per_litre"]
        self.flow, self.at, self.counted = 0, io.clock_ms(), 0.0
        io.counts = Counts(io.counts, self)

    def set(self, point, value):
        self.pulses()
        self.flow = value

    def pulses(self):
        now = self.io.clock_ms()
        self.counted += (now - self.at) / 60000 * self.flow * self.per_litre
        self.at = now
        return int(self.counted)


class Counts(dict):
    def __init__(self, others, meter):
        super().__init__(others)
        self.meter = meter
        self[meter.pin] = 0

    def __getitem__(self, pin):
        return self.meter.pulses() if pin == self.meter.pin else super().__getitem__(pin)
