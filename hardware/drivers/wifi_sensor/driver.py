# SPDX-License-Identifier: AGPL-3.0-or-later
"""A number from a Wi-Fi device. It counts only while the device answers, and only if it is known to be recent."""


class Driver:
    def __init__(self, settings, io):
        self.settings = settings
        self.reading = io.wifi().reading(settings["kind"], settings["address"], settings["device"], settings["point"], settings["stale_after"])

    def read(self):
        value = self.reading.recent()
        if isinstance(value, bool):
            raise ValueError("the device says on or off there, not a number")
        return {"value": value * self.settings["factor"] + self.settings["offset"]}
