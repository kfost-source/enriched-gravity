# SPDX-License-Identifier: AGPL-3.0-or-later
"""A switch in the home network. It counts as switched only when the device itself reports so.

Where the device can do that, each command away from the safe state carries a time after which the device goes back by itself.
It is repeated for as long as this program runs, so such a plug does not stay on when the program or the network is gone."""


class Driver:
    def __init__(self, settings, io):
        self.io, self.settings = io, settings
        self.plug = io.wifi().output(settings["kind"], settings["address"], settings["device"], settings["number"])
        # `turns` tells a look that began before a command from one after it.
        self.wanted, self.switching, self.turns, self.timed, self.renewed = settings["safe_on"], [], 0, False, 0
        self.confirmed = None
        self.safe()

    def switch(self, on):
        safe, ask = on == self.settings["safe_on"], self.plug.device.asking()
        self.wanted, self.confirmed = on, None
        self.turns += 1
        turn = self.turns
        self.switching.append(on)  # a list, because two threads can be here after a hang
        try:
            self.plug.look(ask)  # is it still this device?
            now = self.io.clock_ms()
            self.timed = self.plug.switch(on, 0 if safe else self.settings["back_after"], ask)
            self.renewed = now
            for _ in range(20):
                looked = self.io.clock_ms()
                is_on, timer = self.plug.look(ask)
                if is_on == on:
                    break
                self.io.sleep(0.1)
            else:
                raise OSError("the device did not switch")
            if safe and (timer or (on and self.plug.ends(on, ask))):
                raise OSError("a timer in the device will switch it %s again. Turn that off in the device (auto on, auto off, PulseTime or PowerOnState 5)" % ("off" if on else "on"))
        finally:
            self.switching.pop()
            self.turns += 1
        if self.turns == turn + 1:  # no other command in the meantime
            self.confirmed = (turn + 1, on, looked)

    def write(self, point, value):
        if point != "on":
            raise ValueError("there is no output " + point)
        self.switch(value)

    def now(self):
        """Is it on? Never from a look that a command has overtaken."""
        confirmed, self.confirmed = self.confirmed, None
        if confirmed and confirmed[0] == self.turns and not self.switching and self.io.clock_ms() - confirmed[2] < 2000:
            return confirmed[1]  # the look that confirmed a command also answers the question right after it, once
        for _ in range(3):
            before = self.turns
            on = self.plug.look()[0]
            if before == self.turns:
                return on
        raise OSError("it is being switched")

    def state(self):
        on, safe = self.now(), self.settings["safe_on"]
        if self.switching:
            return {"on": on}
        if on == safe:
            self.wanted = safe  # its own timer, its button, or another program: from here on, it is not to run
        elif self.wanted == safe:
            # Nobody here counts how long it runs, so it goes back.
            self.switch(safe)
            self.confirmed = None
            raise OSError("something else switched the device, so it was switched back")
        elif self.timed and self.io.clock_ms() - self.renewed > self.settings["back_after"] * 250:
            self.renew(on)
        return {"on": on}

    def renew(self, on):
        now = self.io.clock_ms()
        try:
            timed = self.plug.again(on, self.settings["back_after"], self.plug.device.asking())
            if timed is not None:
                self.timed, self.renewed = timed, now
        except OSError:
            pass  # tried again at the next look, and until then the device keeps its time
        if self.wanted != on:  # safe() came in between, and must have the last word
            self.safe()

    def safe(self):
        self.switch(self.settings["safe_on"])
