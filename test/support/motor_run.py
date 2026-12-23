# SPDX-License-Identifier: AGPL-3.0-or-later
"""Runs eg_node.py against the hub in EG_URL with a pretend motor that rests at MOTOR_REST. It says whenever it is set."""
import os
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "hardware"))
import eg_node  # noqa: E402

REST = float(os.environ.get("MOTOR_REST", 0))
motor = [REST]


def switch(value):
    if value != motor[0]:
        motor[0] = value
        print("motor is at %g\n" % value, end="", flush=True)


def apply(channel, value):
    if channel != "motor":
        raise eg_node.CommandRefused("there is no such output here")
    switch(value)


eg_node.LIMITS = {}
eg_node.read_sensors = lambda: {"motor": motor[0]}
eg_node.apply_command = apply
eg_node.fail_safe = lambda: switch(REST)
sys.argv[1:] = ["--interval", "0.5", "--limits-file", os.environ["LIMITS_FILE"]]
sys.exit(eg_node.main())
