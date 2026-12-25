# SPDX-License-Identifier: AGPL-3.0-or-later
"""Runs the loop of the MicroPython client against the hub in EG_URL, with ordinary Python and pretend parts."""
import os
import sys
import time

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
from board_test import SOCKETS, BoardRig, eg_board  # noqa: E402

eg_board.socket = SOCKETS
# With CO2, there is also a sensor that measures by itself every 5 seconds, and the rounds take as long as on a real board.
co2 = [{"id": "air", "driver": "scd4x", "settings": {}, "channels": {"co2": "co2"}}] if "CO2" in os.environ else []
rig = BoardRig(
    {"id": "water", "driver": "ds18b20", "settings": {"serial": "28-0123456789ab"}, "channels": {"temperature": "water_temp"}},
    {"id": "refill", "driver": "relay", "settings": {"pin": 17, "safe_on": "SAFE_ON" in os.environ}, "channels": {"on": "refill"}, "limits": {"on": {"maxOnSec": None}}}, *co2)
if co2:
    rig.io.real_time = True
    rig.io.parts[98].every = 5000
clock = lambda: int(time.monotonic() * 1000)
# localhost can also mean IPv6, where the hub of the test does not listen. The clock starts out wrong on purpose.
link = eg_board.Link(os.environ["EG_URL"].replace("localhost", "127.0.0.1"), os.environ["EG_NODE_ID"], os.environ["EG_NODE_KEY"], None, clock)
board = eg_board.Board(link, rig.devices, clock, lambda: None, lambda: sys.exit("restart"))
board.make_safe("starting")
if "LIMITS_FILE" in os.environ:
    board.keep_limits(os.environ["EG_NODE_ID"], os.environ["EG_NODE_KEY"], os.environ["LIMITS_FILE"])
eg_board.FAIL_SAFE_AFTER = int(os.environ.get("FAIL_SAFE_AFTER", eg_board.FAIL_SAFE_AFTER))
print("signed link to", link.host, flush=True)
# With SAFE_ON, the output is safe when it is on, and the sensor breaks once, right after the first "off".
read, broken = rig.devices.read, ["no" if "SAFE_ON" in os.environ else "was"]


def read_once_broken():
    readings = read()
    if broken[0] == "now":
        broken[0] = "was"

        def fail():
            raise OSError(5, "simulated I/O error")
        readings["water_temp"] = fail
    return readings


rig.devices.read = read_once_broken
level = None
while True:
    board.cycle()
    if level != rig.io.levels[17]:
        level = rig.io.levels[17]
        print("refill is", "on" if level else "off", flush=True)
        if not level and broken[0] == "no":
            broken[0] = "now"
    eg_board.show(40)
    print(end="", flush=True)
    time.sleep(2.2 if co2 else 0.3)
