# SPDX-License-Identifier: AGPL-3.0-or-later
"""A pretend Shelly with a thermometer, on the pretend network."""


class Fake:
    samples = {"value": [-4.5, 0, 21.5, 1200]}

    def __init__(self, io, settings):
        self.settings = settings
        self.set("value", 21.5)
        io.web[settings["address"]] = self.answer

    def set(self, point, value):
        self.value = (value - self.settings["offset"]) / self.settings["factor"]

    def answer(self, method, path, body):
        if path == "/rpc/Shelly.GetStatus":
            return {"sys": {"mac": self.settings["device"].upper()}, "temperature:0": {"id": 0, "tC": self.value}}
        return None
