# Device interface, version 1

This is how other people's gear plugs in to an Enriched Gravity controller: a pH circuit, a
flow meter, a relay board, or something you built. Anyone may write a driver, for any part, and
anyone can check one with the test that comes with it.

> **Tested with fake devices only.** The interface, the example drivers and the MicroPython client
> have never been run on real hardware by this project. Read [Before you connect a pump](#before-you-connect-a-pump).

## The idea

A **driver** is a small folder of plain files on the controller. It has two parts:

- `driver.json`, the **declaration**: what the device reads, what it controls, its safe state and
  its settings. It is data, so you can read all of it before any code runs.
- `driver.py`, the **code**: a class with a few short methods.

You list your devices in `devices.json` and approve them. Then `devices.py` reads the sensors,
applies the commands and keeps the outputs safe, using the signed link in [README.md](README.md).

**What the hub can and cannot do.** The hub never sends code, drivers, settings or approvals to a
controller, and there is no request that would. All it can send is a number for a channel. Neither
a device nor an AI agent can add a driver: only somebody who can edit files on the controller can.

## Use a device

```bash
python3 hardware/devices.py find 192.168.1.10          # devices on your network, see below
python3 hardware/devices.py find wifi                  # Wi-Fi plugs and sensors that need no server
python3 hardware/devices.py list                       # the drivers in hardware/drivers
python3 hardware/devices.py test relay                 # the compatibility test, on a fake device
python3 hardware/devices.py approve devices.json       # shows everything, then asks you
python3 hardware/devices.py run devices.json --env node.env --fake   # real hub, fake devices
python3 hardware/devices.py run devices.json --env node.env          # real hub, real devices
```

### Parts that have a driver

| Part | Driver | Reads or controls |
|---|---|---|
| SHT30, SHT31, SHT35 | `sht31` | Air temperature and humidity |
| BME280, BMP280 | `bme280` | Air temperature and pressure, and humidity with the BME280 |
| SCD40, SCD41 | `scd4x` | Carbon dioxide, air temperature and humidity |
| DS18B20 | `ds18b20` | Water temperature |
| INA219 | `ina219` | Voltage, current and power of a low direct current. Never mains voltage |
| ADS1115 | `analog` | Any sensor with a voltage output |
| Atlas Scientific EZO | `ezo_ph`, `ezo_ec` | pH and conductivity |
| Flow meter with pulses | `flow_pulse` | Flow |
| Float switch or other contact | `level_switch` | On or off |
| Relay board | `relay` | Switches an output |

The carbon dioxide sensor measures by itself every 5 seconds, and its reading goes to the hub with its age. Set `altitude`, in metres, if you live high up.

If you only want to read sensors wired to a Raspberry Pi, you need no `devices.json`: [the program at home asks for them](#sensors-wired-to-a-raspberry-pi).

For parts on your network, see [below](#devices-on-your-network). For any other part, [write a driver](#write-a-driver).

`devices.json`:

```json
{
  "interface": 1,
  "devices": [
    { "id": "reservoir_ph", "driver": "ezo_ph",
      "channels": { "ph": "ph" } },
    { "id": "feed_pump", "driver": "relay",
      "settings": { "pin": 17, "active_low": true },
      "channels": { "on": "pump_on" },
      "limits": { "on": { "maxOnSec": 120, "restSec": 300 } } }
  ]
}
```

| Field | Meaning |
|---|---|
| `id` | Your name for this device: `a-z`, `0-9` and `_`, starting with a letter. |
| `driver` | The driver's folder name. |
| `settings` | Values for the settings its declaration lists. |
| `channels` | Which project channel each point feeds: `"point": "channel_key"`. Points you leave out are not connected. |
| `limits` | For each connected output, `maxOnSec`: the longest it may stay away from its safe state. It is required, so that you decide; `null` means no limit. `restSec` (normally 60) is how long it must then be safe, without a break, before that time starts over. `minOffSec` is the shortest pause after any stop. A restart counts as a stop with the time used up. A number output also takes a narrower `min` and `max`. |
| `io` (top level, optional) | `mqtt` and `homeassistant` on a computer (see [below](#home-assistant)); `gpiochip` and `i2c_bus` on Linux; `scl`, `sda` and `onewire_pin` on a microcontroller. |

### Approval

`approve` shows what each device reads and controls, its safe state, its settings and limits, and
anything its code may do besides talking to its device. It saves your answer in `approved.json`,
as fingerprints (SHA-256) of `devices.json` and of each driver's `driver.json`, `driver.py` and `fake.py`. If one of the
files it needs changes by one byte, the controller refuses to start until you approve again. (It needs `fake.py` only with `--fake`.)

**Approval is a decision, not a cage.** An approved driver runs with the same rights as the
controller program. The automatic check refuses drivers that import or call things a driver does
not need, which catches mistakes and makes surprises visible, but it cannot stop code that is
written to hide. Read `driver.py` before you approve it. Run the controller as a user with no other rights,
and approve as that same user: nobody else can read `approved.json`.
`test` runs `driver.py` and `fake.py` without asking for an approval, so read both before you test a driver from somebody else.

## The program at home

For a hub that runs somewhere else, such as on a web server or on another computer in the same house. It needs a computer at home that is always on (a Raspberry Pi will do),
with Python 3.8 or newer and this project's folder.

```bash
python3 hardware/home.py https://YOUR-HUB CODE     # Windows: py hardware\home.py https://YOUR-HUB CODE
python3 hardware/home.py                           # from then on
```

The hub shows the first line with its own address and a one-time code. If the hub is on another computer in the same house,
[open it to your home network](../README.md#in-the-same-house) first, and then download this folder on the Hardware tab: that download has a file
`hub-certificate.pem`, by which these programs know the hub. Nothing else on the computer trusts it. The program then:

1. swaps the code for a key of its own, and keeps it in `enriched-gravity-home` in your user folder. The hub learns the computer's name, or what you give with `--name`;
2. asks for your MQTT server and looks for devices there, then for [Wi-Fi devices](#wi-fi-devices-without-a-server), [devices with Modbus](#solar-inverters-batteries-and-power-meters), for your [Home Assistant](#home-assistant), for [ESPHome devices](#esphome-asked-directly), on a Raspberry Pi for [sensors wired to it](#sensors-wired-to-a-raspberry-pi), and for [other devices that answer in JSON](#any-device-that-answers-in-json). None of them is needed;
3. asks whether the hub may know the names of the sensors. After a yes, the names go to the hub, also those found later;
4. sends the readings of the sensors that you add in the app, and of no others.

It only connects outward, so your router needs no open port. To answer the questions again, delete `home.json` in that folder.
Devices with Modbus, the sensors of Home Assistant, ESPHome devices, wired sensors and devices that answer in JSON then count as new ones: add them in the app again. Wi-Fi devices keep their names.
To look for Wi-Fi devices again, or to add or remove devices with Modbus only, start it once with `--add wifi` or `--add modbus`. For Home Assistant, that is `--add homeassistant`; an empty address removes it. For ESPHome devices, it is `--add esphome`, for sensors wired to a Raspberry Pi `--add wired`, and for devices that answer in JSON, `--add json`.

The list for the hub has room for up to 200 sensors. Those you added come first and are read also if they don't fit, and the kinds of devices share the rest. If something didn't fit, the
program says what, and how to get it.

**Switches** need your approval on this computer. The hub can't add one. Stop the program with Ctrl+C and start it once like this:

```bash
python3 hardware/home.py --add switches
```

It looks for switches at your MQTT server, in your Wi-Fi and in your Home Assistant, and asks which ones the hub may use and how long each may run. Then it shows everything
once more and asks for your *yes*. Until then nothing changes, also if you close the window. After that it runs as before, and the Hardware tab of your project offers to add
the ones that the project does not have yet. If the project has an output with the same key already, that one now switches this device too. A project whose sensors and outputs
come with its model can't take others.

One device can be found more than once, such as by MQTT and by Home Assistant, or there as a switch and as a light. Choose it only once: two ways to the same switch work against each other, and then other outputs are switched off too. If two switches that you choose have the same name, the program asks whether they are really two.

What you chose is in `devices.json` in the same folder, and you can add to it in the same way later. To take a switch away, delete its part there and approve the file again with
`python3 hardware/devices.py approve ~/enriched-gravity-home/devices.json`. If it was the only one, delete the file instead.
In a container, mount the whole folder and not its files one by one: `approved.json` has to be replaced there.

### Start it with the computer

The program runs as long as its window is open. After a restart or a power cut it does not come back by itself, unless you set that up.

On a Raspberry Pi, or another Linux with systemd: answer the program's questions first, then stop it with Ctrl+C. Save this as
`/etc/systemd/system/enriched-gravity-home.service`, with your user name in place of `pi`, and the folder that you unpacked:

```ini
[Unit]
Description=Enriched Gravity, the program at home
Wants=network-online.target
After=network-online.target

[Service]
User=pi
WorkingDirectory=/home/pi/enriched-gravity
ExecStart=/usr/bin/python3 hardware/home.py
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now enriched-gravity-home
journalctl -u enriched-gravity-home -f          # what it says; Ctrl+C ends only this view
```

Stop it with `sudo systemctl stop enriched-gravity-home` before you start `home.py` by hand, for example with `--add`, and start it again afterwards.
On Windows, make a task in the Task Scheduler that starts `py` when you sign in, with `hardware\home.py` as its argument and the unpacked folder to start in.
In its settings, switch off the time limit (3 days at first) and the conditions about battery power, or the readings stop without a word. It starts only once you have signed in.
With approved switches, end the program with Ctrl+C in its window, not from the Task Scheduler, which may leave an output on.

Neither has been tried on a real computer at home yet. See that the readings come back after a restart.

## Home Assistant

Whatever [Home Assistant](https://www.home-assistant.io/) already knows can go on your dashboard, whichever way it is connected there.

1. Update Home Assistant to 2026.12.2 or newer. Older versions have [a serious security fault](https://alerts.home-assistant.io/alerts/orjson/).
2. Make a user for this program under **Settings > People**, without administrator rights, and sign in as that user.
3. Open that user's profile, then **Security**, and make a **long-lived access token**. It is shown once.
4. Start `home.py` and give it the address, such as `homeassistant.local`, and the token. If the program is set up already, use
   `python3 hardware/home.py --add homeassistant`.
5. Pick the sensors on the **Hardware** tab of your project.

**The token stays on this computer**, in a file such as `homeassistant-token-1a2b3c.txt` in the program's folder. Whoever has it can do everything that user can, so treat
it like a password. You can delete it in the same place where you made it. The program sends it only to the address you gave. Plain `http://` works only
on your own network, where others on that network could read it. With `https://`, the certificate must be valid. If it comes from a certificate authority of your own, the program asks for that one's certificate.

**What is offered:** sensors with a number (`sensor`) and on/off sensors (`binary_sensor`). Batteries, signal strength and the like come last, and texts are left out.
If there are more than fit in the list, disable those you don't need in Home Assistant, or let it send single ones to a secret address (**Connect equipment** on the Hardware tab).

**How old a reading is:** the program asks every 5 seconds, and sends along when Home Assistant last heard from the device. So an age is only as
right as what Home Assistant reports. Three things to know:

- Some integrations tell Home Assistant only about changes. A door that nobody opens for a day then has a reading that is a day old.
- After a start, Home Assistant repeats old states from its memory, and they look new. So the age counts as unknown for whatever was
  reported in the first 10 minutes, until the device reports again. It is also unknown after a device was away, until it has reported twice.
  The same goes for a state that first appeared in the 10 minutes before this program started, or before it could reach Home Assistant again.
  If it was away so briefly that the program could not see it, the reading counts as old as the one before.
- After this computer slept or its clock was set forward, the age counts as unknown until the device reports again.

"Unavailable" and "unknown" are never a reading.

**What a sensor or switch is called:** this program goes by the entity ID, as Home Assistant itself does. If you give the entity ID of one device to another there,
that one takes its place here too, so remove the old one from your project first, or from `devices.json`. If you change to another Home Assistant, say so when
`--add homeassistant` asks. Its sensors then count as new ones, and so does everything after `home.json` was deleted: add them again in the app.
Switches in `devices.json` keep the address and the token from before. To use those of the new one, delete their parts there and the part `homeassistant` under `io` (or the whole file, if nothing else is in it), and start `home.py --add switches`.

**Switches, lights and fans** need your approval on this computer, like all outputs: `python3 hardware/home.py --add switches`.

They count as switched only when Home Assistant reports it. One whose state Home Assistant only assumes is refused. If something else switches one on, it
is switched back, so take it out of your automations there. Home Assistant asks some devices for their state only now and then, so that can take a while to be noticed.
What [the section about MQTT](#devices-on-your-network) says about switches on a network holds here too: set a longest running time in the device itself.

Without `home.py`, `devices.py find homeassistant.local --token-file FILE --out devices.json` writes `devices.json` for them. One file can have outputs from Home
Assistant and from an MQTT server: `home.py --add switches` puts both in. `find` writes a new file for one of them; add the other by hand:

```json
"io": { "homeassistant": { "url": "http://homeassistant.local:8123", "token_file": "homeassistant-token-1a2b3c.txt" } }
```

If its certificate comes from a certificate authority of your own, put that one's certificate
(PEM) into the folder of `devices.json`, and add `--ca-file FILE` to `find`. The address must then begin with `https://`.

All of this was tested with a pretend Home Assistant only.

## Devices on your network

Many devices can talk to an MQTT server, such as [Mosquitto](https://mosquitto.org/). `devices.py find` listens there for a few seconds, lists
what it found, and writes `devices.json` for what you choose. It is a list to check, not an approval.

| What you have | What it needs |
|---|---|
| Zigbee2MQTT | Its Home Assistant integration switched on (`homeassistant: enabled: true`), and better also `availability`. Without that, nobody notices a dead sensor at once: its last reading counts for up to 3 hours, or 25 hours for contacts, and a switch out of reach still counts as off |
| ESPHome | The `mqtt:` part in the device's file. Without an MQTT server, see [ESPHome, asked directly](#esphome-asked-directly) |
| Tasmota | MQTT set up on the device. Its own way of describing itself is on by default |
| Anything else that describes itself for Home Assistant | Nothing more, if it uses simple descriptions |
| Any other device that uses MQTT | Fill in the drivers `mqtt_sensor`, `mqtt_contact` and `mqtt_switch` by hand. This works for Shelly, for example |

If nothing comes from the MQTT server for 10 seconds, the program connects again. Until then its sensors have no reading, and the outputs of this
controller go to their safe state, so give it a good connection. After each new connection, messages may still have waited in a server that stood still, and nothing in
them says when they were sent. So the age of what comes then counts as unknown for at least 5 seconds, and as long as the server was silent before, up to 2 minutes, until the server has
answered promptly all that time. A shorter standstill is not noticed, so a reading can be about 10 seconds older than it says. How long a message
was held up on its way to the server, such as by poor Wi-Fi, nobody can see. Some programs send values that they had remembered once more when they start. Those look new, and MQTT gives no way to tell.

What `find` can't use, it lists with the reason. It knows sensors, on/off sensors and switches, not yet lights, heating or covers.
All of this was tested with a pretend MQTT server and pretend devices only.

The connection is part of `devices.json`:

```json
"io": { "mqtt": { "host": "192.168.1.10", "username": "hub", "password_file": "mqtt-password.txt" } }
```

`port` is normally 1883, or 8883 with `"tls": true`. `ca_file` names the certificate (PEM) of your own certificate authority, in the folder of `devices.json`;
with `find`, that is `--tls --ca-file FILE`. Without TLS, the program connects only to
addresses on your own network. On Linux and Mac, the password file must be readable by you only (`chmod 600`).

**When a reading counts.** An MQTT server repeats old messages, so a value alone doesn't show that a device is still there. Each sensor needs
`online` (a topic and the word that means "here") or `stale_after` (the longest age in seconds). Otherwise it is refused.
The program tells the hub how old each reading is, and counts from the moment the message came. The server's kept messages have no date, so nobody knows the
age of a reading that is only there because the server had kept it: after a start of this program, that holds until the device sends again, and
until the first seconds of the connection are over.

For a condition in the hub, such as "no pump while the tank is low", a reading may be 60 seconds old, and an hour if you allow that. A sensor that reports less
often, or only when something changes, does not fit such a condition: the output would stay off.
A switch always needs `online`, and counts as switched only when the device itself reports it. If it is switched on by its own button, by
another program or by a command that arrives late, it is switched back, because nobody here would count how long it runs. That also puts
the other outputs of this computer in their safe state for a moment. It can take as long as one round with the hub: a few seconds, or
about half a minute while the hub doesn't answer.

**Switches on a network can't be switched off without the network.** If the MQTT server, the Wi-Fi or this program fails, the limits here can't
reach the device. So set a longest running time in the device itself, such as Shelly's auto off or Tasmota's `PulseTime`. Don't use such a
switch for anything that is dangerous when it stays on.

Whoever can write to your MQTT server can send false readings and switch the devices, with or without this program. Give it a password.

## Wi-Fi devices without a server

These can be asked directly in your own network. They need no MQTT server and no account with their maker.

| What you have | What it needs | Switches |
|---|---|---|
| Shelly Plus, Pro, and all newer ones | Nothing | Yes. It goes back by itself, see below |
| Shelly, first generation | Nothing | Yes. It goes back by itself |
| Tasmota | In its web page, under Tools and Console: `SetOption128 1`. Without that it answers no other program | Yes. It goes back by itself, from version 13.4 on. With `PowerOnState 5` it can't be used as a switch |
| HomeWizard | "Local API" turned on in its app | Yes, but it can't go back by itself |
| AirGradient (from firmware 3.0.10) | Nothing | |
| Awair | "Local API" turned on in its app | |
| WLED | Nothing | Only read: on or off, brightness, Wi-Fi signal, and the current that it estimates, if its limiter is on |

`home.py` asks whether to look for them, and `home.py --add switches` is for their switches. Without `home.py`, `devices.py find wifi` writes `devices.json` for both. To find them,
the program tries port 80 of each address around your computer's own once, up to 16 at a time, and asks those that answer up to eleven short questions.
It does so only when you say yes. You can also type the addresses.

All of this is written from the makers' documentation and was tested with pretend devices only.

- **Let your router always give a device the same address.** A device is known by its own number. If another one gets its address, that one is
  refused, and nothing is switched. Then start `home.py --add wifi` again, or change the address in `devices.json` and approve it again.
- **Passwords** are asked for once and stay in `wifi-passwords.json` in the same folder. They are in no log and never go to the hub. The newer Shelly
  devices never send or get the password itself. The first Shelly generation and Tasmota get it without encryption, so somebody in your network could read it.
  A Tasmota with a password doesn't say who it is without it, so the program asks for that one each time it looks for devices.
  If the address of such a Tasmota now belongs to another one with a password, that one gets the password once, and then at most
  once an hour. Until the right one is back and that hour is over, or you start the program again, the plug can't be switched from here.
- **Devices that run on a battery** sleep and can't be asked. Let them report by themselves: over MQTT, or to an address from **Connect equipment** in the app.
- **WLED** goes on giving its last brightness while the light is off, so look at *on* as well.
- **Each reading belongs to one device,** by its MAC address or serial number, and never goes to another one. Bluetooth sensors, and temperature probes that give their
  number, are told apart in the same way. Other things that are wired to a device are known only by their place there. With Tasmota, sensors without a number of their own, such as two BME280, get
  other names when one is added or removed, so check their readings then. Temperatures from Tasmota come in °C and pressures in hPa, whatever is set there. After you replace something, look for the devices again.
- **A reading that a device only passes on**, such as one from a Bluetooth thermometer or a gas meter, counts with its own age if the device gives that. If not, its age is
  shown as unknown, and the drivers `wifi_sensor` and `wifi_contact` refuse it. They also refuse readings older than `stale_after`, normally an hour.

**When the program or the network is gone,** a plug must not stay on. So each "on" tells a Shelly or a Tasmota to go off by itself after 120 seconds
(`back_after`), and the program says it again every half a minute while it runs. If you have set a time in the device itself, such as auto off or
`PulseTime`, that one counts instead and is not changed; the program says so once. A device whose own timer would end the safe state, such as auto on, counts as a fault. HomeWizard and older Tasmota versions have no such timer: they stay on.
Shelly's documentation doesn't say whether saying it again starts the time anew. If it doesn't, the plug goes off after 120 seconds.
Try it before you rely on it: switch the plug on, pull the network cable or stop the program with `kill -9`, and wait.
As with MQTT, a switch that somebody else turns on is switched back, and nothing that is dangerous when it stays on belongs on such a plug.

## Solar inverters, batteries and power meters

Most of them speak Modbus over the network (Modbus TCP), and so do many industrial controllers. [The program at home](#the-program-at-home) reads them, and
only reads: it can't change anything in them. All of this was tested with pretend devices only, never with a real one.

1. **Switch Modbus TCP on** in the device, in its app or on its own web page. It is often off at first. If you can choose, allow reading only.
2. Give the device a fixed address in your router.
3. Start the program, or add Modbus later with `python3 hardware/home.py --add modbus`. Answer *yes* to let it ask each address of your home network, or type the
   address of the device. It shows what it finds with the readings of this moment, so you can compare them with the device's own display.

| What you have | What happens |
|---|---|
| A device that describes itself by the SunSpec standard. Makers whose documents say so: SolarEdge, Fronius, SMA, Kostal | It is found with its name, and its readings are listed: power, energy, voltage, DC inputs, battery charge, and its meters |
| Carlo Gavazzi EM24 Ethernet | It is recognised |
| Eastron SDM120 and SDM630, ABB B21, B23 and B24 (these need a gateway from RS-485 to Modbus TCP), Janitza UMG 511, KEBA KeContact P30, ABB Terra AC, Victron Cerbo GX and other Victron GX devices | Pick it from the list |
| Anything else with Modbus TCP, such as a PLC | Enter its registers from its manual. You see each reading at once and say whether it is right |

Good to know:

- A solar inverter sleeps at night. Its readings then stop, and come back in the morning.
- A battery or meter that is part of a device and was off for long can take 10 minutes to come back. Two equal ones without a serial number give no
  readings if the device doesn't say where its list of parts ends.
- Some devices, such as SolarEdge inverters, accept one connection only. If another program reads it over Modbus too, one of the two gets nothing.
- Energy counters at 0 are listed once they have counted something. The standard gives 0 the meaning "nothing counted".
- Whether + means buying or selling differs between meters, and depends on how yours is built in. Compare it with the meter's display.
- Fronius meters have a device number of their own (normally 200), which is tried too. For others type it after the address: `192.168.1.20:502/3`.
- For Victron, switch it on in the GX device under Settings, Services, Modbus TCP. Battery power and current above 0 mean charging, and grid power below 0 means selling.
  Its phases L2 and L3 show 0 or nothing if you have one phase. The list was made from two copies of Victron's register list, so compare the first readings with its display.
- For a KEBA P40 with software older than 1.2.1 don't pick P30: it counts energy in another unit.
- If another device gets the address one day, nothing is read from it as long as the program can tell them apart: that works for devices that describe
  themselves and for the EM24 and SDM120. For all others it can't, so the fixed address matters. For a device that describes itself with a serial number,
  `--add modbus` finds the new address and its readings keep their names. A device that you forget and add again counts as a new one.
- For registers that you enter, the program can't know which number your device uses for "no value".

The readings are fetched every 5 seconds, only those you picked. Every 10 minutes the program looks at the others, to see what the device has,
and sooner if something gave no answer.

## ESPHome, asked directly

[ESPHome](https://esphome.io/) devices can be read without Home Assistant and without an MQTT server, through the web server that ESPHome brings along.
[The program at home](#the-program-at-home) only reads them.

1. Add this to the device's file, and install it on the device again. Put the password into your `secrets.yaml`:

   ```yaml
   web_server:
     port: 80
     auth:
       type: digest
       username: admin
       password: !secret web_password
   ```

2. Give the device a fixed address in your router.
3. Start the program, or add the device later with `python3 hardware/home.py --add esphome`, and type its address, such as `192.168.1.60`.
4. It shows the device's sensors, contacts and switches. Choose the ones you want. The hub gets the state of a switch, and can't switch it.

Good to know:

- **Use a password.** ESPHome's web server also has buttons for everything that the device can switch, so without one, everybody in your network can press them. With `type: digest`, the
  password itself is never sent, but whoever pretends to be the device could try out simple passwords at home: take a long random one. With `basic` it is sent without encryption, so somebody in your network could read it. It stays on this computer, in
  `esphome-passwords.json`. If the device refuses it, the program tries it again after an hour. `type: digest` needs a newer ESPHome: if yours doesn't know it, update it first.
- **How old a reading is:** the device tells the program each reading as it is made. What it says when the program connects is from its memory, so the age is
  shown as unknown until the next one. For a sensor that is measured every minute, that takes up to a minute. Contacts and switches only say when something changes: a door that nobody
  opens for a day has a reading that is a day old. Filters such as `heartbeat` repeat an old reading as a new one, and nobody can see that from outside.
- **Which device it is:** ESPHome's web server doesn't give a number of the device, only its name. If another name answers at the address, there are no readings
  until you add the device again. So give each device a name of its own.
- Older versions of ESPHome can call two things the same, such as sensors of the same name on two sub-devices. Those are left out: update ESPHome, or rename one.
- **After you rename a sensor** or change its unit, add the device again: until then it has no reading. Updates of ESPHome don't change the names here.
- The program keeps one connection open for each device while the hub uses its readings. On an ESP8266 with little free memory, that can be too much. It reads up to 20 devices and up
  to 60 readings of each.
- Add a device in one way only. One that Home Assistant or your MQTT server already knows would be there twice.

This is written from ESPHome's documentation and was tested with pretend devices only.

## Sensors wired to a Raspberry Pi

If the sensors are connected to the pins of a Raspberry Pi, run [the program at home](#the-program-at-home) on it. It asks what is connected, and you write no file. It only reads. For relays,
contacts, flow meters and the ADS1115, use [`devices.json`](#use-a-device).

1. Switch on what you need with `sudo raspi-config` under **Interface Options**: **1-Wire** for DS18B20 thermometers, **I2C** for the others. Then restart the Raspberry Pi.
   1-Wire takes GPIO 4 for itself, and I2C takes GPIO 2 and 3, so nothing else, such as a relay, may be connected there.
2. Turn off its power before you connect anything. Both kinds use 3.3 V. The data wire of the thermometers goes to GPIO 4, with a resistor of 4.7 kilo-ohms between data and 3.3 V.
3. Start the program, or add the sensors later with `python3 hardware/home.py --add wired`.
4. **Thermometers** are found by themselves. It shows what each one measures now, and you give those you want a name. To tell which is which, warm one with your hand.
5. **I2C sensors** can't say what they are, so you choose yours from a list and give its address. The program tries it at once and shows what it measures.

It knows these on I2C: SHT30/31/35, BME280 and BMP280, SCD40/41, INA219, and the pH and conductivity circuits of Atlas Scientific.

Good to know:

- **Only name a sensor that is really there.** To measure, the program has to write to its address. If another part has that address, such as a board that drives motors, it could change
  something. That is why the program doesn't look for I2C parts by itself.
- A thermometer is known by its serial number. I2C sensors have none that the program could go by: if you put another one of the same kind in its place, its readings count as the same sensor.
- Each address can be used once. A sensor whose address is also in the `devices.json` in the same folder is left out here. With a driver of your own for I2C in that file, add all I2C sensors there.
- If another program from this folder uses an address, the sensor has no reading here until that program ends. Programs of others can't be noticed.
- **Never connect an INA219 to mains voltage.** It is for direct current up to 26 V.
- If it says "Permission denied", add your user to the group `i2c` with `sudo adduser $USER i2c`, and sign in again.
- It works on similar boards too, if their Linux has the I2C bus as `/dev/i2c-1`.

This was tested with pretend sensors only.

## Any device that answers in JSON

Many devices show their readings at a web address in your own network, in a form for programs called JSON: weather stations and their gateways, solar gateways, energy
meters, or a small program of your own. [The program at home](#the-program-at-home) can read any of them, and only reads.

1. Find the address. The device's manual calls it a local API, a REST API or a JSON API. Open it in your browser: it should show text with names and numbers, such as
   `{"outside": {"temperature": 7.2}}`. Sometimes it has to be switched on in the device first.
2. Give the device a fixed address in your router.
3. Start the program, or add the device later with `python3 hardware/home.py --add json`, and type the address, such as `http://192.168.1.50/status.json`.
4. It shows all numbers and all that is on or off in the answer. Choose the ones you want, and give them names and units.

Good to know:

- **Give an address that only shows something.** The program opens it every 5 seconds while the hub uses its readings. With some devices, opening an address switches something.
  Those that Shelly, Tasmota and WLED are known for are refused, but no program can know all of them.
- **Only what you type is opened:** a number address in your own network that begins with `http://`. The hub can neither give nor see an address, and if a device points to
  another one, the program doesn't go there. Addresses with `https://` and devices that want a user name and a password can't be read yet.
- **A key in the address** stays on this computer, in `home.json`. It isn't shown again or sent to the hub. If the answer repeats it, those parts are left out
  as far as the program can recognize them: look at the list before you choose. Without encryption, others in your network could read it.
- **How old a reading is:** some devices only pass on what others have measured, and go on showing the last value when one of those is silent. No program can see that from outside, so it asks you.
  If you say no, or don't know, the hub shows the age of these readings as unknown, and they don't count for conditions such as "no pump while the tank is low".
- **When something changes:** a value whose unit or kind is another one than when you chose it is no reading any more, nor is one that is missing. In a list, the program goes by the
  name or number that an entry gives itself, if it has one, and otherwise by its place. If the answer has a MAC address or serial number, readings count only while that is the same.
- An answer may have up to 128 KB and take up to 5 seconds. One address can give up to 60 readings, and the program reads up to 20 addresses.

All of this was tested with pretend devices only.

## Write a driver

Copy `hardware/drivers/template`, rename the folder, and edit its three files. Then run
`python3 hardware/devices.py test your_driver` until it passes.

### `driver.json`

```json
{
  "interface": 1,
  "name": "relay",
  "version": "1.0.0",
  "title": "Relay or transistor switch",
  "license": "AGPL-3.0-or-later",
  "uses": ["gpio"],
  "points": {
    "on": { "kind": "actuator", "type": "boolean", "label": "Switched on", "safe": { "setting": "safe_on" } }
  },
  "settings": {
    "pin": { "type": "integer", "min": 0, "max": 511, "help": "GPIO number" },
    "active_low": { "type": "boolean", "default": false, "help": "The board switches on when the pin is low" },
    "safe_on": { "type": "boolean", "default": false, "help": "Safe state is on (for an air pump, say)" }
  },
  "example": { "pin": 17 }
}
```

| Field | Meaning |
|---|---|
| `interface` | The version of this document: `1`. A controller refuses a version it does not know. |
| `name`, `version`, `title`, `license` | `name` is the folder name. `version` is the driver's own. |
| `summary` | Optional: what it is for and what it needs, in a sentence or two. |
| `uses` | The hardware access it needs: `gpio`, `pulses`, `i2c`, `onewire`, `mqtt`, `wifi`, `homeassistant`. It gets nothing else. |
| `shares_address` | Optional: `true` if several devices with this driver may use one I2C address, such as the inputs of one converter. Otherwise that is refused. |
| `imports` | Optional: Python modules it needs besides `math`, `struct`, `binascii` and `json`. The owner is warned about each one, because it means the driver can do more than talk to its device, and changes to that module are not noticed. Files from the `hardware` folder or the drivers' folder are refused: put everything in `driver.py`. A module that loads others by name, such as `importlib`, can still reach them, so be wary of one. |
| `points` | What it reads (`"kind": "sensor"`) and controls (`"kind": "actuator"`). `type` is `number` (then `min` and `max` are required) or `boolean`. `label` and `unit` are optional. |
| `safe` | Required for each actuator: the value that is safe, or `{"setting": "name"}` when the owner chooses it. |
| `settings` | `type` is `integer`, `number`, `boolean` or `text`. Numbers take `min` and `max`; a text can list its `choices`. A setting without a `default` must be filled in. |
| `example` | Settings for the compatibility test to use. |

Unknown fields are refused, so a typing mistake cannot pass unseen.

### `driver.py`

```python
class Driver:
    def __init__(self, settings, io): ...   # connect; every output must start in its safe state
    def read(self): ...                     # sensors: return {"point": value}
    def write(self, point, value): ...      # outputs: do it, or raise an error
    def state(self): ...                    # outputs: return {"point": value} as they are now
    def safe(self): ...                     # outputs: put all of them in their safe state
    def age(self): ...                      # may be left out: how old the last reading is in seconds, or None if nobody knows
```

A driver without sensors leaves out `read`; one without outputs leaves out `write`, `state` and `safe`.

`settings` has every declared setting, checked, with defaults filled in. `io` is the only way to
the hardware, which is what makes a driver testable and lets the same file run on a Raspberry Pi and on a
microcontroller:

| Call | Gives you |
|---|---|
| `io.output(pin, level)` | An output pin that starts at `level`: `.set(level)`, `.get()` |
| `io.input(pin, pull)` | An input pin; `pull` is `"up"`, `"down"` or `None`: `.get()` |
| `io.pulses(pin, pull)` | A pulse counter: `.count()` is the total since it was opened |
| `io.i2c(address)` | A device on the I2C bus: `.write(data)`, `.read(length)` |
| `io.onewire(serial)` | A 1-Wire thermometer: `.celsius()` |
| `io.mqtt()` | MQTT messages, on a computer only: `.reading(where, online, stale_after)`, `.source(where)`, `.online(rule)`, `.publish(topic, text)`. A topic for commands belongs to one device. Ask for the value in every `read()`: the oldest value used there gives all points of the device their age |
| `io.wifi()` | Wi-Fi devices that need no server, on a computer only: `.reading(kind, address, device, point, stale_after)`, `.output(kind, address, device, number)`. A switch belongs to one device. Make the reading once, in `__init__`, and ask it for its value in every `read()`, because of the age |
| `io.homeassistant(entity)` | One switch, light or fan in Home Assistant, on a computer only: `.state(seconds)` is its state and when it was reported, `.turn(on, seconds)`. Both end after that many seconds |
| `io.sleep(seconds)` | Waits. Do not use another clock or timer |
| `io.clock_ms()` | Milliseconds since some moment; it only goes forward |

### Rules

1. **Never invent a reading.** If the device does not answer, or answers nonsense, raise an error.
   Never return zero or a guess, nor the last value as if it were new. Check every checksum the device sends.
   For a device that measures by itself every few seconds, `age()` says how old the values of the last `read()` are, from 0 seconds to 30 days.
   A driver that has a method of this name for something else needs another name for it.
2. **Outputs start safe.** `__init__` leaves every output in its safe state, with no moment in another state on the way.
3. **`safe()` works at any time**, more than once, also when a reading or an earlier `write()` is
   stuck or has failed. Switch first; do anything else afterwards.
4. **`write()` finishes the job or raises an error.** It must not start something that runs on by itself.
   If a value is too small for the hardware, use the smallest it can do or raise an error; do not round it to "off".
5. **`state()` tells the truth**: what the output is doing, not what was asked. It must be quick.
6. **Be quick.** Any method that takes longer than 5 seconds fails the test, and the controller
   treats a call of more than 10 seconds as hung.
7. **Hold no lock and wait for nothing without a time limit.** Methods run in a helper thread.
   After a hang another thread takes over, so `safe()`, or `write()` with the safe value, can run while an
   older call is still stuck.
8. **Do not retry for long.** The controller comes round again in a few seconds.

A device with a slow part, such as a motor valve that takes a minute to turn, declares the
target as its output and the measured position as a separate sensor.

### `fake.py`

A pretend device, so that anyone can test the driver without owning the part:

```python
class Fake:
    samples = {"ph": [4.0, 7.0, 9.18]}        # sensor values to try
    def __init__(self, io, settings): ...     # attach a pretend device to the pretend pins and buses
    def set(self, point, value): ...          # make the pretend world have this value
    def get(self, point): ...                 # outputs: what the pretend load is doing
```

It should speak the device's real protocol, checksums included. A fake made from the datasheet shows that the
driver agrees with the datasheet, not that it works with the part.

## The compatibility test

`python3 hardware/devices.py test NAME` checks that:

- the declaration is valid, and the code imports and calls only what it declares;
- each sensor reports what the fake device has, within its declared range;
- a dead bus, a garbled answer or a missing device gives an error, never a reading, and the
  driver works again afterwards;
- outputs start safe without a flicker, do what they are told, and report their real state;
- `safe()` works twice in a row, after a failed command, and while an earlier command is stuck;
- a stuck command that finishes late does not leave the output on;
- no call takes longer than 5 seconds.

Passing means "keeps the rules of this interface on a fake device". It does not mean the wiring,
the part or the calibration is right.

## What the controller does with your outputs

Besides the table of faults in [README.md](README.md), `devices.py`:

- puts **every** output in its safe state if **any** connected device fails, and tries each output even if
  another one cannot be reached;
- checks each output with `state()` after every command and after every `safe()`. A mismatch is a fault. The safe value must be met
  exactly; other values of a number output may be off by 1 % of its range, as long as the output is not at its safe value;
- refuses a command outside the declared range or your limits, and also keeps the limits and the emergency stop of the hub (see
  [README.md](README.md)), as the MicroPython client does;
- hands your `maxOnSec` and `restSec` to the controller program, which returns the output to its safe
  state when the time is up. Repeating the command does not restart the clock;
- treats a reading outside the declared range as a fault, not as a reading.

After a fault, outputs stay safe until a new command arrives, and while any connected sensor is
broken only the safe value is accepted. Outputs with conditions in the hub depend only on the sensors these name.

## Before you connect a pump

- Test with a lamp or a meter in place of the load. Then pull out the sensor, stop the
  program (`kill -9`) and cut the power, and watch what the output does each time.
- When the program or the board stops, nobody controls its pins: they may float or even keep their last level. Use a pull-up or pull-down resistor, or
  a relay board, that is off when the pin floats.
- Choose normally closed valves, and fit a float switch that cuts the pump without any software.
- The software cannot help if the whole computer freezes. Use the board's hardware watchdog.

## Versions

A change that would break an existing driver gets a new `interface` number, and this document will
say how long the old one keeps working. Additions that old drivers can ignore do not change it.
Drivers in this repository are AGPL-3.0-or-later; yours can have any licence you like if you
publish it yourself, as long as it may be used with this software.
