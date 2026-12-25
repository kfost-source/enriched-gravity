# SPDX-License-Identifier: AGPL-3.0-or-later
"""A pretend Home Assistant with a thermometer and a pump, for home-program.test.js. Prints its port."""
import os
import sys
import time

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from homeassistant_test import Pretend  # noqa: E402

there = Pretend()
there.set("switch.refill", "off", friendly_name="Refill")
print(there.server.server_port, flush=True)
while True:
    there.set("sensor.water", "19.5", unit_of_measurement="°C", device_class="temperature", friendly_name="Water temp")
    if there.calls:
        print("switched", there.calls.pop(), flush=True)
    time.sleep(0.2)
