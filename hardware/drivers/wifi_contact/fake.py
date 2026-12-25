# SPDX-License-Identifier: AGPL-3.0-or-later
"""A pretend Shelly with an input, on the pretend network."""


class Fake:
    samples = {"on": [True, False, True]}

    def __init__(self, io, settings):
        self.settings, self.on = settings, False
        io.web[settings["address"]] = self.answer

    def set(self, point, value):
        self.on = value

    def answer(self, method, path, body):
        if path == "/rpc/Shelly.GetStatus":
            return {"sys": {"mac": self.settings["device"].upper()}, "input:0": {"id": 0, "state": self.on}}
        return None
