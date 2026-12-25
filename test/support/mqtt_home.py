# SPDX-License-Identifier: AGPL-3.0-or-later
"""A pretend home for devices.test.js: an MQTT server, a thermometer and a plug that describe themselves.
Prints the port, then every command the plug gets. With "quiet", there is also a thermometer of which the server
only has an old message."""
import os
import sys
import time

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from mqtt_test import Broker  # noqa: E402

online = [{"topic": "zigbee2mqtt/bridge/state", "value_template": "{{ value_json.state }}"}]
broker = Broker()
broker.send("zigbee2mqtt/bridge/state", {"state": "online"}, True)
broker.send("homeassistant/sensor/1/temperature/config", {"name": "temp", "unit_of_measurement": "°C", "state_topic": "zigbee2mqtt/water", "value_template": "{{ value_json.temperature }}",
                                                          "availability": online, "device": {"name": "Water"}}, True)
broker.send("homeassistant/switch/2/switch/config", {"name": None, "state_topic": "zigbee2mqtt/refill", "value_template": "{{ value_json.state }}", "command_topic": "zigbee2mqtt/refill/set",
                                                     "availability": online, "device": {"name": "Refill"}}, True)
if "quiet" in sys.argv:
    broker.send("homeassistant/sensor/3/temperature/config", {"name": "temp", "unit_of_measurement": "°C", "state_topic": "zigbee2mqtt/cellar", "value_template": "{{ value_json.temperature }}",
                                                              "availability": online, "device": {"name": "Cellar"}}, True)
    broker.send("zigbee2mqtt/cellar", {"temperature": 8}, True)
print(broker.port, flush=True)
while True:
    time.sleep(0.05)
    while broker.got:
        topic, payload, _ = broker.got.pop(0)
        print(topic, payload.decode(), flush=True)
        broker.send("zigbee2mqtt/refill", {"state": payload.decode()}, True)
    broker.send("zigbee2mqtt/water", {"temperature": 19.5}, True)
