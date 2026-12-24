# SPDX-License-Identifier: AGPL-3.0-or-later
"""A pretend device that sends to the pretend MQTT server."""
import json


class Fake:
    def __init__(self, io, settings):
        self.io, self.settings = io, settings
        for key in ("online", "online_too"):
            if settings[key]:
                where, _, word = settings[key].rpartition("=")
                self.send(where, word)
        io.listeners[settings["command"]] = self.obey
        self.set("on", settings["safe_on"])

    def send(self, where, value):
        topic, _, path = where.partition("#")
        for part in reversed(path.split(".") if path else []):
            value = {part: value}
        self.io.topics.deliver(topic, (json.dumps(value) if path else str(value)).encode(), True)

    def set(self, point, value):
        self.on = value
        self.send(self.settings["state"], self.settings["state_on" if value else "state_off"])

    def get(self, point):
        return self.on

    def obey(self, text):
        if text in (self.settings["command_on"], self.settings["command_off"]):
            self.set("on", text == self.settings["command_on"])
