# SPDX-License-Identifier: AGPL-3.0-or-later
"""A reservoir that exists only in this file. It is also an example of a driver with several points."""


class Driver:
    def __init__(self, settings, io):
        self.io, self.level, self.at = io, settings["start_level"], io.clock_ms()
        self.outputs = {"pump": False, "light": 0}

    def flow(self):
        now = self.io.clock_ms()
        self.level += (now - self.at) / 1000 * (0.5 if self.outputs["pump"] else -0.02)
        self.level, self.at = max(0, min(100, self.level)), now

    def read(self):
        self.flow()
        return {"level": self.level}

    def write(self, point, value):
        if point not in self.outputs:
            raise ValueError("there is no output " + point)
        self.flow()
        self.outputs[point] = value

    def state(self):
        return dict(self.outputs)

    def safe(self):
        self.flow()
        self.outputs = {"pump": False, "light": 0}
