# SPDX-License-Identifier: AGPL-3.0-or-later
"""A pretend device that sends to the pretend MQTT server."""
import json


class Fake:
    samples = {"value": [-4.5, 0, 21.5, 1200]}

    def __init__(self, io, settings):
        self.io, self.settings = io, settings
        for key in ("online", "online_too"):
            if settings[key]:
                where, _, word = settings[key].rpartition("=")
                self.send(where, word)
        self.set("value", 21.5)

    def send(self, where, value):
        topic, _, path = where.partition("#")
        for part in reversed(path.split(".") if path else []):
            value = {part: value}
        self.io.topics.deliver(topic, (json.dumps(value) if path else str(value)).encode(), True)

    def set(self, point, value):
        self.send(self.settings["value"], (value - self.settings["offset"]) / self.settings["factor"])
