# ESP32 and Raspberry Pi Pico W

A controller for boards that run [MicroPython](https://micropython.org) (MIT licence). It uses the same
signed link, drivers, approvals and limits as the Python client.

> **Never run on a real board.** This was written from MicroPython's documentation and tested on a
> computer: ordinary Python, pretend pins and a real hub. Expect to fix something the first time. Until you
> have seen it work on your board, connect lamps or meters, not pumps or heaters.

## Set it up

1. Install a current MicroPython on the board, and on your computer its tool `mpremote`.
2. In the hub: project → **Hardware** → **Add node**. Save the three lines as `node.env` and add your Wi-Fi:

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
6. Copy the files to the board: `main.py` and `eg_board.py` from this folder, `eg_devices.py` from
   the folder above, your `devices.json`, `approved.json`, `node.env` and `ca.der`, and for each driver you use
   `drivers/NAME/driver.json` and `drivers/NAME/driver.py`. Then restart the board.

`mpremote` shows what the board prints.

To change files later, first delete `approved.json` from the board and restart it. Without it nothing starts, neither
your devices nor the watchdog, so there is time to copy. Copy `approved.json` back last.

## What is different from the Python client

- **One thread and a watchdog.** If anything hangs for more than 8 seconds, the watchdog restarts the board, and starting puts
  every output in its safe state. The watchdog cannot be stopped, so the board also restarts 8 seconds after you
  press Ctrl+C. During a restart, pins float for a moment: fit a resistor that keeps the load off.
- **Run times can overrun.** `maxOnSec` is checked between steps, so an output can run some seconds
  longer, at most about as long as the watchdog waits.
- **A hanging part stops everything on that board**, also switching off another output, until the watchdog restarts it.
- **Messages appear a little later**, because the board prints only when nothing waits to be switched off. If there
  are very many, the oldest are left out.
- **The date comes from the internet** (NTP, which is not protected) because checking a certificate needs it. Someone
  who can fake it could make an expired certificate look valid. They still could not command the board, because
  every reply is also signed with the node key.
- **Fast pulses may be missed.** A flow meter could then read too low. Compare it with a measuring jug.
- **The key and your Wi-Fi password are readable** by anyone who can plug a cable into the board. If a board is lost,
  remove its node in the hub and change the Wi-Fi password.
