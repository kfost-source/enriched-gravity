# SPDX-License-Identifier: AGPL-3.0-or-later
"""A number from MQTT. It counts only while the device says that it is there, or while it is recent."""


class Driver:
    def __init__(self, settings, io):
        self.settings = settings
        self.reading = io.mqtt().reading(settings["value"], [settings["online"], settings["online_too"]], settings["stale_after"])

    def read(self):
        return {"value": self.reading.number() * self.settings["factor"] + self.settings["offset"]}
