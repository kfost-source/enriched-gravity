# SPDX-License-Identifier: AGPL-3.0-or-later
"""TI INA219 over I2C, from its datasheet: one measurement of both voltages for each reading, each the average of 16."""


class Driver:
    CONFIG = 0x3E63  # up to 32 V and 0.32 V, 16 samples each, both once

    def __init__(self, settings, io):
        self.io, self.ohms = io, settings["shunt_ohms"]
        self.chip = io.i2c(settings["address"])

    def register(self, number):
        self.chip.write(bytes([number]))
        data = self.chip.read(2)
        return data[0] << 8 | data[1]

    def read(self):
        self.register(3)  # looking at the power takes the sign "finished" of the last measurement away
        self.chip.write(bytes([0, self.CONFIG >> 8, self.CONFIG & 255]))
        self.io.sleep(0.03)  # 17 ms
        bus = self.register(2)
        if not bus & 2:
            raise OSError("the chip has not finished")
        across = self.register(1)
        if self.register(0) != self.CONFIG:  # last, so that it holds for both
            raise OSError("the chip is missing or was reset")
        across = (across - 65536 if across & 0x8000 else across) / 100000
        if abs(across) >= 0.32:
            raise OSError("more current than this board can measure")
        volts, amps = (bus >> 3) * 0.004, across / self.ohms
        return {"voltage": volts, "current": amps, "power": volts * amps}
