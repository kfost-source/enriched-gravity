# SPDX-License-Identifier: AGPL-3.0-or-later
"""DS18B20 thermometer. The bus code checks the checksum."""


class Driver:
    def __init__(self, settings, io):
        self.probe = io.onewire(settings["serial"])

    def read(self):
        celsius = self.probe.celsius()
        if celsius == 85:
            raise OSError("85 degrees is what the probe says after a loss of power, before it has measured")
        return {"temperature": celsius}
