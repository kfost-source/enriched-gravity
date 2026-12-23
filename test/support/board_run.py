# SPDX-License-Identifier: AGPL-3.0-or-later
"""Runs the loop of the MicroPython client against the hub in EG_URL, with ordinary Python and pretend parts."""
import os
import sys
import time

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
from board_test import SOCKETS, BoardRig, eg_board  # noqa: E402

eg_board.socket = SOCKETS
rig = BoardRig(
    {"id": "water", "driver": "ds18b20", "settings": {"serial": "28-0123456789ab"}, "channels": {"temperature": "water_temp"}},
    {"id": "refill", "driver": "relay", "settings": {"pin": 17}, "channels": {"on": "refill"}, "limits": {"on": {"maxOnSec": None}}})
clock = lambda: int(time.monotonic() * 1000)
# localhost can also mean IPv6, where the hub of the test does not listen. The clock starts out wrong on purpose.
link = eg_board.Link(os.environ["EG_URL"].replace("localhost", "127.0.0.1"), os.environ["EG_NODE_ID"], os.environ["EG_NODE_KEY"], None, clock)
board = eg_board.Board(link, rig.devices, clock, lambda: None, lambda: sys.exit("restart"))
board.make_safe("starting")
print("signed link to", link.host, flush=True)
while True:
    board.cycle()
    eg_board.show(40)
    print(end="", flush=True)
    time.sleep(0.3)
