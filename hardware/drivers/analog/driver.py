# SPDX-License-Identifier: AGPL-3.0-or-later
"""TI ADS1115 converter over I2C, from its datasheet: one reading of one input, up to 4.096 V."""


class Driver:
    def __init__(self, settings, io):
        self.io, self.s = io, settings
        self.span = settings["high_volts"] - settings["low_volts"]
        if not self.span:
            raise ValueError("the two points need different voltages")
        self.chip = io.i2c(settings["address"])
        # Start; this input against ground; 4.096 V; single reading; 128 a second; no comparator.
        self.config = 0x8000 | (4 + settings["input"]) << 12 | 1 << 9 | 1 << 8 | 4 << 5 | 3

    def register(self, number):
        self.chip.write(bytes([number]))
        data = self.chip.read(2)
        return data[0] << 8 | data[1]

    def read(self):
        self.chip.write(bytes([1, self.config >> 8, self.config & 255]))
        self.io.sleep(0.02)
        # The top bit is set again once the reading is done. The rest shows that it was our reading.
        if self.register(1) != self.config:
            raise OSError("the converter is missing, busy or was reset")
        raw = self.register(0)
        if raw in (0x7FFF, 0x8000):
            raise OSError("the voltage is beyond the converter's range")
        volts = (raw - 65536 if raw & 0x8000 else raw) * 4.096 / 32768
        if not self.s["min_volts"] <= volts <= self.s["max_volts"]:
            raise OSError("%.3f V: the sensor is broken or not connected" % volts)
        part = (volts - self.s["low_volts"]) / self.span
        return {"value": self.s["low_value"] + part * (self.s["high_value"] - self.s["low_value"])}
