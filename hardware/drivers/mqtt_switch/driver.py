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
        self.wanted, self.switching, self.doubt = settings["safe_on"], [], None
        self.safe()

    def switch(self, on):
        self.wanted = on
        self.switching.append(on)  # a list, because two threads can be here after a hang
        try:
            self.confirm(on)
        finally:
            self.switching.pop()

    def confirm(self, on):
        before, now = self.reported.count(), self.io.clock_ms()
        # An opposite command that was never confirmed may still be on its way. For a minute, an old report proves nothing.
        doubt = self.doubt
        doubted = doubt and doubt[0] != on and now - doubt[1] < 60000
        if not doubted:
            self.doubt = (on, now)
        self.send(on)
        for _ in range(40):  # 2 seconds
            if self.reported.count() != before and self.now() == on:
                self.doubt = None
                return
            self.io.sleep(0.05)
        # Some devices do not report a state that has not changed.
        if self.now() != on:
            raise OSError("the device did not switch")
        if doubted:
            raise OSError("the device has not confirmed that it is %s" % ("on" if on else "off"))
        self.doubt = None

    def send(self, on):
        self.mqtt.publish(self.settings["command"], self.settings["command_on" if on else "command_off"])

    def write(self, point, value):
        if point != "on":
            raise ValueError("there is no output " + point)
        self.switch(value)

    def now(self):
        for check in self.checks:
            check()
        word = self.reported.text()
        if word not in (self.settings["state_on"], self.settings["state_off"]):
            raise OSError("the device reports neither on nor off")
        return word == self.settings["state_on"]

    def state(self):
        on = self.now()
        safe = self.settings["safe_on"]
        if on != safe and self.wanted == safe and not self.switching:
            # A late command, its own button, or another program. Nobody here counts how long it runs, so it goes back.
            self.send(safe)
            raise OSError("something else switched the device, so it is being switched back")
        return {"on": on}

    def safe(self):
        self.switch(self.settings["safe_on"])
