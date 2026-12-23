# SPDX-License-Identifier: AGPL-3.0-or-later
"""For the tests with pretend certificates. board.js uses MicroPython's own ssl and real ones."""
from ssl import CERT_REQUIRED, PROTOCOL_TLS_CLIENT  # noqa: F401


class SSLContext:
    check_hostname = True  # MicroPython has no such switch: it checks whenever it is given a name

    def __init__(self, protocol):
        self.verify_mode = None

    def load_verify_locations(self, cadata):
        raise ValueError("a pretend certificate")
