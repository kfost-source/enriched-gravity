# SPDX-License-Identifier: AGPL-3.0-or-later
"""The pretend load behind the relay."""


class Fake:
    def __init__(self, io, settings):
        self.io, self.pin, self.active_low = io, settings["pin"], settings["active_low"]

    def get(self, point):
        return self.io.levels[self.pin] != self.active_low
