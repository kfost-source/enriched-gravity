# SPDX-License-Identifier: AGPL-3.0-or-later
"""Approving is done on a computer, so here ordinary Python does it."""
import os

import eg_devices
import mp_sys


def ThreadedDevices(items, io, refused):
    return eg_devices.Devices(items, io, refused)


def main():
    words = " ".join("'%s'" % a for a in mp_sys.argv[1:])
    command = "%s hardware/devices.py %s > '%s/approve.txt' 2>&1" % (os.getenv("PYTHON"), words, os.getenv("EG_TEST_TEMP"))
    return os.system("echo yes | " + command)
