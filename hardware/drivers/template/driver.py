# SPDX-License-Identifier: AGPL-3.0-or-later
"""Say which device this is for, and which document you wrote it from. The rules are in DEVICES.md."""


class Driver:
    def __init__(self, settings, io):
        # Connect. Outputs start in their safe state: io.output() sets the first level at once.
        self.thermometer = io.i2c(settings["address"])
        self.heater = io.output(settings["pin"], False)

    # Sensors. Raise an error if there is no proper answer. Never return a guess.
    def read(self):
        self.thermometer.write(b"\x00")
        mark, high, low = self.thermometer.read(3)
        if mark != 0x5A:  # use whatever your device offers to tell an answer from noise, best a checksum
            raise OSError("no proper answer")
        return {"temperature": high + low / 256}

    # Outputs. A driver with only sensors leaves out the rest.
    def write(self, point, value):
        if point != "heater":
            raise ValueError("there is no output " + point)
        self.heater.set(value)

    def state(self):
        return {"heater": self.heater.get()}

    def safe(self):
        self.heater.set(False)
