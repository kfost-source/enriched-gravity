# SPDX-License-Identifier: AGPL-3.0-or-later
import time


class Event:
    def __init__(self):
        self.on = False

    def set(self):
        self.on = True

    def is_set(self):
        return self.on

    def wait(self, seconds=30):
        end = time.time() + seconds
        while not self.on and time.time() < end:
            time.sleep(0.01)
        return self.on
