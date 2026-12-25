# SPDX-License-Identifier: AGPL-3.0-or-later
"""An on/off reading from a Wi-Fi device. It counts only while the device answers, and only if it is known to be recent."""


class Driver:
    def __init__(self, settings, io):
        self.reading = io.wifi().reading(settings["kind"], settings["address"], settings["device"], settings["point"], settings["stale_after"])

    def read(self):
        value = self.reading.recent()
        if not isinstance(value, bool):
            raise ValueError("the device says neither on nor off")
        return {"on": value}
