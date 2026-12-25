# SPDX-License-Identifier: AGPL-3.0-or-later
"""A pretend switch in the pretend Home Assistant."""


class Fake:
    def __init__(self, io, settings):
        self.io, self.entity = io, settings["entity"]
        self.set("on", settings["safe_on"])

    def set(self, point, value):
        self.io.entities[self.entity] = "on" if value else "off"

    def get(self, point):
        return self.io.entities[self.entity] == "on"
