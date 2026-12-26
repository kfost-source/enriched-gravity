# ESP32 and Raspberry Pi Pico W

A controller for boards that run [MicroPython](https://micropython.org) (MIT licence). It uses the same
signed link, drivers and approvals as the Python client. It keeps the limits in your `devices.json` and those you
set in the hub, and remembers the hub's emergency stop.

> **Never run on a real board.** This was written from MicroPython's documentation and tested on a
> computer: ordinary Python and the real MicroPython, with pretend pins and a real hub. Expect to fix something the first time. Until you
> have seen it work on your board, connect lamps or meters, not pumps or heaters.

## What it cannot promise

- **A part that never answers stays as it is.** If a relay sticks or a pump controller hangs, no program can switch it off. The
  board tries again about every second and restarts after 15 seconds, again and again, and that may not help. Where running on would
  do harm, use hardware that stops by itself: a relay that falls back to off without a signal, a timer, or a
  float switch in the pump's power line.
- **It can be up to about 8 seconds late.** The board does one thing at a time, and it also waits for the
  network and for its parts. An output can therefore run a little longer than its limit.
- **It only keeps limits that fit into its memory.** On a Pico W that should be a project of up to 15 outputs, each
  with limits and a condition. That is calculated for an emergency stop while all of them run, the longest answer
  there is. Signed limits of that size (10 KB, more than 30 outputs with simple limits) arrived 50 times out of 50 in
  the real MicroPython with the memory of a Pico W, but on a computer, with 2 pretend outputs on the board itself, and
  never on a real board. All outputs of the project count, also those on other controllers. If the limits are too
  large, or from a newer version of the hub, nothing may be switched on, and the hub shows the reason on the project's
  Hardware page. What runs already goes on under the limits the board has.
- **If it cannot save, outputs with a daily limit stay off.** If the board cannot save how long an output ran today,
  an output with a daily limit may not be switched on.

## Set it up with one command

You need a computer with Python 3.8 or newer and a USB cable that also carries data. Your hub must have a public address that begins with `https://`. A board
cannot reach a hub that runs only on your computer, and it can't use the hub's address for [your home network](../../README.md#in-the-same-house) either,
because its software refuses the certificate of that.

1. Put MicroPython on the board, if it is not there yet: [Pico W](https://micropython.org/download/RPI_PICO_W/),
   [ESP32](https://micropython.org/download/ESP32_GENERIC/) or [another board](https://micropython.org/download/). This erases what is on the board.
2. Connect the parts while the board has no power, then plug it in.
3. In the hub: project → **Hardware** → **My own controller board** → **Set up a small board**. It shows the address and a one-time code. Run, in the folder above this one:

   ```bash
   python3 board.py https://hub.example.org CODE
   ```

   On Windows: `py board.py https://hub.example.org CODE`. The code works for 10 minutes, and only until the board is found: the rest has no time limit.

It asks for everything else, tries the Wi-Fi, looks for sensors on the pins you name, and shows what the board will do. Nothing starts before you type
yes. Then it copies the files, checks each of them on the board, reads the sensors once and starts the board.

- **What it stores:** the Wi-Fi password and the key go to the board only. On your computer they are never written to a file or shown. On the board, anyone who
  has it can read them. If you lose it, remove it in the hub (Hardware tab, Controllers) and change the Wi-Fi password.
- **A board that is in use** is stopped for a few seconds while the program looks at it, then goes on until you say yes. After that its outputs go to
  their safe state, and its approval is removed before anything is copied. If the copying breaks off or the cable is pulled, the board starts with
  nothing approved, and the program for the hub touches no pin. Your own `boot.py`, if there is one, still runs at each start.
- **Your own files** on the board, and those of this program that you changed, are never deleted. One that is in the way is kept as `NAME.before`, and
  you are asked first. Only an old `node.env` with a key of a hub is removed, so that the key does not stay. The program keeps a list of what it wrote in `eg_setup.json`.
- **To change a part or a pin,** run it again with a new code. The board gets a new key then, and the program names the old one to remove. The time that outputs ran today is
  counted from 0 on the board. An output with a longest run begins with a break of about a minute, as after each start.
- It cannot see what is connected to a pin. It asks, so check the number at relays: a wrong pin could switch something else. While it looks for sensors, it sends short signals on the pins you name.

## Set it up by hand

1. Install a current MicroPython on the board, and on your computer its tool `mpremote`.
2. In the hub: project → **Hardware** → **Add controller** → **Create key**. Save the three lines as `node.env` and add your Wi-Fi:

   ```
   WIFI_SSID=your network
   WIFI_PASSWORD=its password
   ```

3. Save the certificate authority of your hub's certificate as `ca.der`. The board trusts only this one. If you have it as a `.pem` file:

   ```bash
   openssl x509 -in root.pem -outform der -out ca.der
   ```

   Use the **root** certificate, not the hub's own, which changes every few weeks. If your certificates
   come from another authority one day, the board needs the new file.
4. Write `devices.json` as described in [DEVICES.md](../DEVICES.md), with the board's pins for the buses you use:

   ```json
   "io": { "i2c_bus": 0, "scl": 5, "sda": 4, "onewire_pin": 15 }
   ```

5. Approve it on your computer: `python3 hardware/devices.py approve devices.json`. That writes
   `approved.json`. The board checks the same fingerprints, so approve again after every change.
6. Copy the files to the board: `main.py`, `eg_board.py` and `eg_limits.py` from this folder, `eg_devices.py` from
   the folder above, your `devices.json`, `approved.json`, `node.env` and `ca.der`, and for each driver you use
   `drivers/NAME/driver.json` and `drivers/NAME/driver.py`. Then restart the board.

`mpremote` shows what the board prints.

**If the board says `MemoryError` while it starts**, compile the three larger files on your computer. The board then does not
have to do that, which takes about 50 KB more memory than loading compiled files. It makes no difference once the
program runs, so it does not make room for a larger project:

```bash
mpy-cross eg_board.py
mpy-cross eg_limits.py
mpy-cross eg_devices.py
```

Copy the three `.mpy` files **instead of** the `.py` files of the same name, and delete those from the board: MicroPython prefers
a `.py` file, so an old one would go on running. Compile again after every update. `mpy-cross` must fit the board's version of MicroPython, otherwise
the board says `incompatible .mpy file` and nothing starts. Do not compile `main.py` or the drivers: the board
compares each driver with what you approved.

To change files later, first delete `approved.json` from the board and restart it. Without it nothing starts, neither
your devices nor the watchdog, so there is time to copy. Copy `approved.json` back last.

## What is different from the Python client

- **If it cannot keep the hub's limits**, see above, it prints the reason, tells the hub that it does not have them, and tries
  again every minute.
- **A condition needs its sensor on the same board.** An output with a condition on a sensor that this board does not read
  stays off, and the board prints which one is missing. The Python client does the same.
- **The safe value is set in two places**: for the board, with its driver and the settings in `devices.json`, and in the hub,
  under **Limits** on the Automation tab. Give both the same value. The hub cannot change the board's, and for the board an
  output at any other value runs.
- **One thread and a watchdog.** If anything hangs for more than 8 seconds, the watchdog restarts the board, and starting puts
  every output in its safe state. The watchdog cannot be stopped, so the board also restarts 8 seconds after you
  press Ctrl+C. During a restart, pins float for a moment: fit a resistor that keeps the load off.
- **Outputs do not go safe at once when the hub disappears**, but after 5 failed syncs. By the time limits in the code, that can take up to
  about 2 minutes. The limits on running time keep working meanwhile.
- **Run times can overrun**, see above. `maxOnSec` and the limits from the hub are checked between steps. If switching off
  fails while the board waits for the network, the next try can take up to 5 seconds.
- **A press may have to be repeated.** A command given before the board started, before it finished making outputs safe, or within a few seconds after, is
  ignored, so that it cannot undo the safe state. Only a command to the safe value is always obeyed.
- **The limits are saved in two files**, `limits.a` and `limits.b`, written in turn, so a power cut during a write leaves the
  other one whole. If both are damaged, nothing may be switched on until the hub sends the limits again, and
  the time that outputs ran today is counted from 0. While an output with a
  daily limit runs, the board saves once a minute, and after a power cut it counts up to a minute too much.
- **A hanging part stops everything on that board**, also switching off another output, until the watchdog restarts it.
- **Messages appear a little later**, because the board prints only when nothing waits to be switched off. If there
  are very many, the oldest are left out.
- **The date comes from the internet** (NTP, which is not protected) because checking a certificate needs it. Someone
  who can fake it could make an expired certificate look valid. They still could not command the board, because
  every reply is also signed with the node key.
- **Fast pulses may be missed.** A flow meter could then read too low. Compare it with a measuring jug.
- **The key and your Wi-Fi password are readable** by anyone who can plug a cable into the board. If a board is lost,
  remove its node in the hub and change the Wi-Fi password.
