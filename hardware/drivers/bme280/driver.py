# SPDX-License-Identifier: AGPL-3.0-or-later
"""Bosch BME280 and BMP280 over I2C, from their datasheets: one measurement for each reading. The sensor has no checksum,
so its name and its state are looked at each time."""
import struct


class Driver:
    def __init__(self, settings, io):
        self.io = io
        self.chip = io.i2c(settings["address"])
        self.kept = None

    def registers(self, first, length):
        self.chip.write(bytes([first]))
        return self.chip.read(length)

    def factory(self, name):
        """The values that the maker measured for this one sensor: for temperature, pressure and humidity."""
        dry = struct.unpack("<HhhHhhhhhhhh", self.registers(0x88, 24))
        if not dry[0] or not dry[3]:
            raise OSError("garbled answer")
        if name == 0x58:
            return dry[:3], dry[3:], None
        h1 = self.registers(0xA1, 1)[0]
        h2, h3, high4, shared, high5, h6 = struct.unpack("<hBbBbb", self.registers(0xE1, 7))
        return dry[:3], dry[3:], (h1, h2, h3, high4 * 16 + (shared & 15), high5 * 16 + (shared >> 4), h6)

    def read(self):
        name = self.registers(0xD0, 1)[0]
        if name not in (0x60, 0x58):
            raise OSError("this is no BME280 or BMP280 (it says %d)" % name)
        kept, self.kept = self.kept, None  # after an error it may have lost its settings
        found = name, self.factory(name)
        if found != kept:  # the first reading, or another sensor
            kept = found
            if kept[1] != self.factory(name):  # they have no checksum either
                raise OSError("garbled answer")
            self.chip.write(b"\xf4\x00")  # it may ignore the next line unless it sleeps
            self.chip.write(b"\xf5\x00")  # no filter, which another program may have left on
        t, p, h = kept[1]
        if h:
            self.chip.write(b"\xf2\x01")
        self.chip.write(b"\xf4\x25")  # measure each once, then sleep
        self.io.sleep(0.015)          # at most 9.3 ms
        state = self.registers(0xF2, 3)
        if (h and state[0] & 7 != 1) or state[1] & 8 or state[2] != 0x24:
            raise OSError("the sensor has not finished, or was reset")
        data = self.registers(0xF7, 8 if h else 6)
        raw_p = data[0] << 12 | data[1] << 4 | data[2] >> 4
        raw_t = data[3] << 12 | data[4] << 4 | data[5] >> 4
        if raw_t == raw_p == 0x80000:  # one alone may be a proper value
            raise OSError("nothing was measured")

        a = raw_t / 16384 - t[0] / 1024
        fine = a * t[1] + (a / 8) ** 2 * t[2]
        out = {"temperature": fine / 5120}

        a = fine / 2 - 64000
        b = (a * a * p[5] / 32768 + a * p[4] * 2) / 4 + p[3] * 65536
        a = (1 + (p[2] * a * a / 524288 + p[1] * a) / 524288 / 32768) * p[0]
        if a <= 0:
            raise OSError("garbled answer")
        pa = (1048576 - raw_p - b / 4096) * 6250 / a
        out["pressure"] = (pa + (p[8] * pa * pa / 2147483648 + pa * p[7] / 32768 + p[6]) / 16) / 100

        if h:
            raw_h = data[6] << 8 | data[7]
            a = fine - 76800
            wet = (raw_h - (h[3] * 64 + h[4] / 16384 * a)) * h[1] / 65536 * (1 + h[5] / 67108864 * a * (1 + h[2] / 67108864 * a))
            out["humidity"] = max(0, min(100, wet * (1 - h[0] * wet / 524288)))
        self.kept = kept
        return out
