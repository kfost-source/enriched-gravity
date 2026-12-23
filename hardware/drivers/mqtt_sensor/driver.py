# SPDX-License-Identifier: AGPL-3.0-or-later
"""A number from MQTT. It counts only while the device says that it is there, or while it is recent."""


class Driver:
    def __init__(self, settings, io):
        if not settings["online"] and not settings["stale_after"]:
            raise ValueError("fill in \"online\" or \"stale_after\", or an old reading could pass for a new one")
        mqtt = io.mqtt()
        self.settings = settings
        self.source = mqtt.source(settings["value"])
        self.checks = [mqtt.online(settings[k]) for k in ("online", "online_too") if settings[k]]

    def fresh(self):
        for check in self.checks:
            check()
        value, age, kept = self.source.get()
        if kept and not self.checks:
            raise OSError("only an old message so far, and nobody knows how old")
        if self.settings["stale_after"] and age > self.settings["stale_after"]:
            raise OSError("no new message for %d seconds" % age)
        return value

    def read(self):
        value = self.fresh()
        if isinstance(value, str) and value.strip() and all(c in "0123456789+-.eE" for c in value.strip()):
            value = float(value)
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError("the message has no number there")
        return {"value": value * self.settings["factor"] + self.settings["offset"]}
