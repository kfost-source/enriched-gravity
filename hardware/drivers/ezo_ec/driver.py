# SPDX-License-Identifier: AGPL-3.0-or-later
"""Atlas Scientific EZO-EC circuit over I2C, from its datasheet: send a text command, wait, read one
status byte and a text that ends with a zero byte."""


class Driver:
    def __init__(self, settings, io):
        self.io = io
        self.circuit = io.i2c(settings["address"])
        self.command = "RT,%.1f" % settings["water_celsius"]  # set the temperature and take a reading
        self.known = False

    def ask(self, command, wait):
        self.circuit.write(command.encode())
        self.io.sleep(wait)
        answer = self.circuit.read(40)
        if answer[0] != 1:
            raise OSError({2: "the circuit did not understand", 254: "not ready", 255: "no data"}.get(answer[0], "no proper answer"))
        words, _, rest = answer[1:].partition(b"\0")
        if rest.strip(b"\0") or any(not 32 <= c < 127 for c in words):
            raise OSError("garbled answer")
        return words.decode()

    def is_it(self):
        """Circuits for pH, EC, oxygen and others answer alike, and any of them can have any address."""
        kind = (self.ask("I", 0.3).split(",") + ["", ""])[1].strip()
        if kind.lower() != "ec":
            raise OSError("this is no EC circuit (it says \"%s\"). Check the address" % kind[:12])
        # It can also send TDS, salinity and gravity. Then the first number might not be EC.
        if self.ask("O,?", 0.3).replace(",", "") != "?OEC":
            raise OSError("set the circuit to send only EC (commands O,EC,1 O,TDS,0 O,S,0 O,SG,0)")

    def read(self):
        known, self.known = self.known, False  # after an error it may be another one
        if not known:
            self.is_it()
        reading = self.ask(self.command, 0.9)
        if not reading or any(c not in "0123456789." for c in reading):
            raise OSError("not a single number: " + reading)
        self.known = True
        return {"ec": float(reading)}
