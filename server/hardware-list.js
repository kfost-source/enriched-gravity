// SPDX-License-Identifier: AGPL-3.0-or-later
const drivers = ['analog', 'bme280', 'ds18b20', 'ezo_ec', 'ezo_ph', 'flow_pulse', 'homeassistant_switch', 'ina219', 'level_switch', 'mqtt_contact',
  'mqtt_sensor', 'mqtt_switch', 'relay', 'scd4x', 'sht31', 'simulated', 'template', 'wifi_contact', 'wifi_sensor', 'wifi_switch'];
/**
 * Every file by name. The folder is never listed instead: on somebody's hub it also holds their node.env,
 * devices.json or drivers of their own. test/hardware-files.test.js fails when a new file is missing here.
 */
export const HARDWARE_FILES = [
  'DEVICES.md', 'README.md', 'board.py', 'devices.py', 'eg_check.py', 'eg_devices.py', 'eg_esphome.py', 'eg_fake.py', 'eg_find.py', 'eg_homeassistant.py', 'eg_io.py', 'eg_json_home.py', 'eg_modbus.py',
  'eg_modbus_home.py', 'eg_modbus_types.py', 'eg_mqtt.py',
  'eg_node.py', 'eg_serial.py', 'eg_sources.py', 'eg_sunspec.py', 'eg_topics.py', 'eg_wifi.py', 'eg_wifi_find.py', 'eg_wifi_home.py', 'eg_wifi_kinds.py', 'eg_wired.py', 'home.py',
  'micropython/README.md', 'micropython/eg_board.py', 'micropython/eg_limits.py', 'micropython/main.py',
  ...drivers.flatMap((d) => ['driver.json', 'driver.py', 'fake.py'].map((f) => `drivers/${d}/${f}`)),
];
