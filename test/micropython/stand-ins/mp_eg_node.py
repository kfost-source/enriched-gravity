# SPDX-License-Identifier: AGPL-3.0-or-later
"""The Python client does not run on a board. The rig builds one and then replaces it."""
import mp_hashlib
import mp_hmac


class CommandRefused(Exception):
    pass


class LOGGER:
    @staticmethod
    def flush(*_):
        return True


class Controller:
    def __init__(self, *_, **__):
        self.outputs, self.faults = {}, {}

    def make_safe(self, reason):
        pass

    def cycle(self):
        pass


class Node:
    """Only its signature, worked out by itself."""

    def __init__(self, url, node_id, key):
        self.key = key.encode()

    def _sign(self, text):
        return mp_hmac.new(self.key, text.encode(), mp_hashlib.sha256).hexdigest()
