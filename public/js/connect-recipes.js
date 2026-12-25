// SPDX-License-Identifier: AGPL-3.0-or-later
// How to make equipment send its readings to a secret address of the hub (server/links.js). `steps(url)` gives
// the steps in order; one that is a list has the text first and then what to copy. Nothing here is sent anywhere.

// An old "all is well" that arrives late would end the alert of a leak.
const LATEST = 'If a message could not be delivered, send what holds at that moment, not the old message again.';
const RHYTHM = 'Send at least every few minutes. The dashboard learns the rhythm and shows when readings stay away.';

export const RECIPES = [
  {
    id: 'homeassistant', name: 'Home Assistant', about: 'Anything it already knows',
    steps: (url) => [
      ['Add this to configuration.yaml, with your own sensors in place of the two shown. Then restart Home Assistant.', `rest_command:
  send_to_hub:
    url: "${url}"
    method: post
    content_type: "application/json"
    payload: >-
      {"tank_temperature": "{{ states('sensor.tank_temperature') }}",
       "pump_running": "{{ states('binary_sensor.pump') }}"}`],
      ['Add this to automations.yaml. It sends the readings every minute.', `- alias: Send readings to the hub
  triggers:
    - trigger: time_pattern
      minutes: "/1"
  actions:
    - action: rest_command.send_to_hub`],
    ],
  },
  {
    id: 'shelly', name: 'Shelly', about: 'Plus, Pro and newer models',
    steps: (url) => [
      'Open the device’s own page in a browser, or the Shelly app, and go to Actions.',
      ['Add an action for a change of temperature that opens this address:', `${url}?temperature=\${ev.tC}`],
      ['For humidity, add another action with this one:', `${url}?humidity=\${ev.rh}`],
    ],
    note: 'Older models cannot fill in readings like this. Connect those through Home Assistant or Node-RED.',
  },
  {
    id: 'esphome', name: 'ESPHome', about: 'ESP32 boards',
    steps: (url) => [
      ['Add this to the device’s configuration, with the id of your own sensor in place of my_sensor.', `http_request:
  verify_ssl: true

interval:
  - interval: 60s
    then:
      - http_request.post:
          url: "${url}"
          request_headers:
            Content-Type: application/json
          json:
            temperature: !lambda 'return to_string(id(my_sensor).state);'`],
      'Install it on the device.',
    ],
    note: 'An ESP8266 cannot check the hub’s certificate, so use an ESP32 for this.',
  },
  {
    id: 'lorawan', name: 'LoRaWAN', about: 'The Things Stack, ChirpStack',
    steps: (url) => [
      ['The Things Stack: open your application, add a custom webhook with the format JSON, paste this as the base URL, and switch on “Uplink message”. ChirpStack: open your application, add the HTTP integration with JSON, and paste this as the event endpoint URL.', url],
      'Give the device a payload formatter (codec), so that its messages hold readings and not only raw bytes.',
      'For several devices, make an application and an address here for each, or their readings get mixed in one sensor.',
    ],
    note: `Messages also carry technical values such as signal strength. Pick only what you want to see. For leak sensors and doors, switch off sending old messages again, if your service does that: ${LATEST[0].toLowerCase()}${LATEST.slice(1)}`,
  },
  {
    id: 'nodered', name: 'Node-RED', about: 'Flows from almost any source',
    steps: (url) => [
      ['Put this into a function node after your reading:', `msg.headers = { 'Content-Type': 'application/json' };
msg.payload = { temperature: msg.payload };
return msg;`],
      ['Connect it to an “http request” node with the method POST and this address:', url],
    ],
  },
  {
    id: 'python', name: 'Python', about: 'Raspberry Pi or any computer',
    steps: (url) => [
      ['Save this as send.py, with your own readings in place of the two shown. It needs nothing but Python.', `import json, time, urllib.request

URL = "${url}"

while True:
    readings = {"temperature": 21.5, "pump_running": True}
    request = urllib.request.Request(URL, json.dumps(readings).encode(), {"Content-Type": "application/json"})
    try:
        urllib.request.urlopen(request, timeout=10).close()
    except OSError as e:
        print("Not sent:", e)
    time.sleep(60)`],
      ['Start it:', 'python3 send.py'],
    ],
    note: RHYTHM,
  },
  {
    id: 'terminal', name: 'Command line', about: 'Scripts, routers, servers',
    steps: (url) => [['Run this in a terminal to try it. Then use it in your own script, with your own readings.', `curl "${url}?temperature=21.5&humidity=40"`]],
    note: RHYTHM,
  },
  {
    id: 'other', name: 'Anything else', about: 'Whatever can call a web address',
    steps: (url) => [
      ['Look for “webhook”, “HTTP push” or “web request” in the settings of your equipment or its service. Paste this address. JSON and forms are both understood.', url],
      ['If it can only open an address, put the readings at the end:', `${url}?temperature=21.5&humidity=40`],
      'Make an address of its own for each device.',
    ],
    note: `${RHYTHM} ${LATEST}`,
  },
];

/** For an on/off reading of an address that many devices can share: whose it is. `from` comes from the hub. */
export const whose = ({ from, unnamed }) => [from.length ? `Sent by ${from.slice(0, 5).join(', ')}${from.length > 5 ? ` and ${from.length - 5} more` : ''}.` : '',
  unnamed ? `${from.length ? 'Other messages did not name their device.' : 'No message has named the device that sent this.'} If several devices use this address, give each its own. Otherwise one of them can end the alert of another.` : ''].filter(Boolean).join(' ');

// How far a scale goes for a unit, as long as no value is known yet. Wide enough for a whole house or workshop, because
// a reading at the end of its scale raises an alert. Counters (kWh, L) have no end, so they are not here.
const USUAL = {
  W: 10_000, kW: 100, VA: 10_000, V: 500, mV: 5000, A: 100, mA: 5000, Hz: 1000, bar: 16, mbar: 2000, psi: 300, kPa: 1000, 'L/min': 1000, 'L/h': 10_000, 'm³/h': 100,
  'm/s': 75, 'km/h': 250, mph: 160, lx: 150_000, 'W/m²': 1500, 'µg/m³': 1000, 'mS/cm': 20, 'µS/cm': 20_000, rpm: 30_000, dB: 150, cm: 1000, mm: 10_000, 'mm/h': 300,
};
/** { min, max } instead of the hub's 0 to 1,000,000, which stands for "not known". */
export const usualRange = ({ unit, min, max }) => (min === 0 && max === 1e6 && Object.hasOwn(USUAL, unit) ? { min, max: USUAL[unit] } : null);
