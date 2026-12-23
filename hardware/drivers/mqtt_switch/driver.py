# SPDX-License-Identifier: AGPL-3.0-or-later
"""A switch on the network. It counts as switched only when the device itself reports so."""


class Driver:
    def __init__(self, settings, io):
        self.io, self.mqtt, self.settings = io, io.mqtt(), settings
        if settings["state_on"] == settings["state_off"] or settings["command_on"] == settings["command_off"]:
            raise ValueError("on and off must be different words")
        self.reported = self.mqtt.source(settings["state"])
        self.checks = [self.mqtt.online(settings[k]) for k in ("online", "online_too") if settings[k]]
        if not self.checks:
            raise ValueError("fill in \"online\", or a switch without power could pass for one that is off")
        self.safe()

    def switch(self, on):
        before = self.reported.count()
        self.mqtt.publish(self.settings["command"], self.settings["command_on" if on else "command_off"])
        for _ in range(40):  # 2 seconds
            if self.reported.count() != before and self.state()["on"] == on:
                return
            self.io.sleep(0.05)
        # Some devices do not report a state that has not changed.
        if self.state()["on"] != on:
            raise OSError("the device did not switch")

    def write(self, point, value):
        if point != "on":
            raise ValueError("there is no output " + point)
        self.switch(value)

    def state(self):
        for check in self.checks:
            check()
        word = self.reported.text()
        if word not in (self.settings["state_on"], self.settings["state_off"]):
            raise OSError("the device reports neither on nor off")
        return {"on": word == self.settings["state_on"]}

    def safe(self):
        self.switch(self.settings["safe_on"])
