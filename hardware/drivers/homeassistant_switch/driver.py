# SPDX-License-Identifier: AGPL-3.0-or-later
"""A switch behind Home Assistant. It counts as switched only when Home Assistant reports so."""


class Driver:
    def __init__(self, settings, io):
        self.io, self.home, self.settings = io, io.homeassistant(settings["entity"]), settings
        self.wanted, self.switching, self.doubt, self.reported = settings["safe_on"], [], None, None
        self.safe()

    def switch(self, on):
        self.wanted = on
        self.switching.append(on)  # a list, because two threads can be here after a hang
        try:
            self.confirm(on)
        finally:
            self.switching.pop()

    def confirm(self, on):
        now = self.io.clock_ms()
        # An opposite command that was never confirmed may still be on its way. For a minute, an old report proves nothing.
        doubt = self.doubt
        doubted = doubt and doubt[0] != on and now - doubt[1] < 60000
        if not doubted:
            self.doubt = (on, now)
        before = self.reported
        left = lambda: max(0.1, 4 - (self.io.clock_ms() - now) / 1000)  # seconds, for all of it
        self.home.turn(on, 2.5)
        while True:
            is_on = self.look(left())
            if is_on == on and (not doubted or self.reported != before):
                self.doubt = None
                return
            if self.io.clock_ms() - now >= 3000:
                break
            self.io.sleep(0.2)
        raise OSError("the device did not switch" if is_on != on else "the device has not confirmed that it is %s" % ("on" if on else "off"))

    def look(self, seconds):
        word, self.reported = self.home.state(seconds)
        if word not in ("on", "off"):
            raise OSError("Home Assistant says \"%s\", neither on nor off" % word[:40])
        return word == "on"

    def write(self, point, value):
        if point != "on":
            raise ValueError("there is no output " + point)
        self.switch(value)

    def state(self):
        on = self.look(3)
        safe = self.settings["safe_on"]
        if on != safe and self.wanted == safe and not self.switching:
            # A late command, its own button, or something in Home Assistant. Nobody here counts how long it runs, so it goes back.
            self.home.turn(safe, 1)
            raise OSError("something else switched the device, so it is being switched back")
        return {"on": on}

    def safe(self):
        self.switch(self.settings["safe_on"])
