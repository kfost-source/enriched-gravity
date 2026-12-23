# SPDX-License-Identifier: AGPL-3.0-or-later
"""Runs eg_node.py against the hub in EG_URL with pretend parts: an air pump that is safe when it runs, and a
sensor that breaks once, right after the pump was switched off for the first time."""
import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "hardware"))
import eg_node  # noqa: E402

pump, broken = [1], ["no"]


def switch(value):
    if value != pump[0]:
        pump[0] = value
        print("refill is %s\n" % ("on" if value else "off"), end="", flush=True)  # in one piece: another thread prints, too


def level():
    if broken[0] == "now":
        broken[0] = "was"
        raise OSError("simulated I/O error")
    return 50


def apply(channel, value):
    if channel != "refill":
        raise eg_node.CommandRefused("there is no such output here")
    switch(value)
    if not value and broken[0] == "no":
        broken[0] = "now"


eg_node.LIMITS = {"refill": {"safe": 1, "maxOnSec": None}}
eg_node.read_sensors = lambda: {"refill": pump[0], "tank_level": level}
eg_node.apply_command = apply
eg_node.fail_safe = lambda: switch(1)
sys.argv[1:] = ["--interval", "0.5", "--limits-file", os.environ["LIMITS_FILE"]]
sys.exit(eg_node.main())
