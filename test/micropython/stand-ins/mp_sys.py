# SPDX-License-Identifier: AGPL-3.0-or-later
"""What the tests change in `sys` must not reach MicroPython's own."""
from sys import exit, modules  # noqa: F401

import mp_io

argv, path = ["test"], []
stdin, stdout, stderr = mp_io.StringIO(), mp_io.StringIO(), mp_io.StringIO()
stderr.reconfigure = lambda **_: None
