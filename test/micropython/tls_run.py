# SPDX-License-Identifier: AGPL-3.0-or-later
"""Runs under the real MicroPython: one signed message over HTTPS, trusting one certificate file."""
import os
import sys

import eg_board

url, ca = sys.argv[1:]
with open(ca, "rb") as fh:
    link = eg_board.Link(url, os.getenv("EG_NODE_ID"), os.getenv("EG_NODE_KEY"), fh.read(), lambda: 1000)
try:
    print("the hub answered:", sorted(link.sync({}, [])))
except eg_board.LinkError as e:
    print("refused:", e)
