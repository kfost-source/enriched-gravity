# Hardware nodes

A **node** is one controller board (ESP32, Raspberry Pi, Pico W, any Linux box) that belongs to
one project. It reads sensors, drives actuators, and talks to the hub with a single request
repeated every few seconds. This folder holds the reference client and the protocol, which is
small on purpose so it can be ported to any microcontroller.

For common sensors and relays, and for devices on your network, you need no code of your own: see [DEVICES.md](DEVICES.md). For an ESP32
or Pico W, see [micropython/README.md](micropython/README.md): `board.py` sets one up over its USB cable.

## Using the reference client

`eg_node.py` needs Python 3.8+ and nothing else.

1. In the hub: project → **Hardware** → **Add controller** → **Create key**. Save the three lines it shows as `node.env`
   next to `eg_node.py`, readable only by you:

   ```bash
   chmod 600 node.env
   ```

2. Prove the link before wiring anything. `--simulate` asks the hub which channels the project
   defines and sends plausible simulated readings for them; commands from the dashboard are
   printed and reflected back:

   ```bash
   python3 eg_node.py --env node.env --simulate
   ```

   Switch the project to **Live hardware** to see the readings arrive.

3. Edit three functions at the top of `eg_node.py`:

   | Function | Your job |
   |---|---|
   | `read_sensors()` | Return `{channel_key: value}` for everything this node measures, including the *actual* state of its actuators. A value can be a function that takes the reading; then one broken sensor does not hide the others. |
   | `apply_command(channel, value)` | Drive the actuator. Check the value again here: it is the last line of defence. Returning tells the hub "done"; raise `CommandRefused` to decline, also for a channel this controller does not have: with several controllers, an "off" can go to all of them. |
   | `fail_safe()` | Put outputs in a safe state (valves closed, pumps off). It must be safe to call at any time, more than once. |

   Then say in `LIMITS`, just above them, how long each output may run. An output you do not
   list there only accepts its safe value:

   ```python
   LIMITS = {
       "pump": {"maxOnSec": 900, "restSec": 300},   # 15 minutes, then a break of 5
       "vent": {"safe": 100, "maxOnSec": None},     # open when in doubt, no time limit
   }
   ```

   | Setting | Meaning | If left out |
   |---|---|---|
   | `maxOnSec` | longest run, in whole seconds, or `None` for no limit | the output may not run |
   | `restSec` | break after which the run time starts over | 60, or `minOffSec` if that is longer |
   | `minOffSec` | shortest time off after any stop | 0 |
   | `safe` | the safe value, always accepted; any other value counts as running | 0 |
   | `min`, `max` | range of accepted values. They must include the safe value the hub shows for the output, or its "off" is refused | only the hub's range applies |

   Limits you set in the hub are kept here as well, with its signature, in `NODE_ID.limits.json` next to
   the `--env` file (or `--limits-file PATH`). They hold without the hub and over a restart. Where both have a limit, the
   stricter one wins, and a safe value from the hub outside your `min` and `max` is not used. For an output with a
   `maxOnSec` in `LIMITS`, state `safe` there as well if it is not off: without it, one from the hub is not used. An output with
   a `maxOnSec` in the hub does not need an entry in `LIMITS`.

   If you set no safe value in the hub, it uses off, or the value in the range closest to 0: 0 for -100 to 100, 20 for 20 to 100.

4. Run it for real, ideally as a service that restarts on boot:

   ```bash
   python3 eg_node.py --env node.env
   ```

Options: `--interval SECONDS` (default 2), `--once` (sync once, ignore commands given before the start except to the safe value, put outputs in their safe state
and exit; exit code 1 on failure).

### What the client does when something goes wrong

| Event | Response |
|---|---|
| Start (even with broken settings), and stop (Ctrl+C, `SIGTERM` from a service manager, closed terminal) | `fail_safe()` runs. A second Ctrl+C cannot interrupt it. |
| A sensor raises an error, returns something that is not a number, or does not answer within 10 seconds | Logged and left out; the other readings are still sent. `fail_safe()` runs once, when the fault appears. While any sensor is broken, outputs only accept their safe value, except those with conditions in the hub: these name the sensors they depend on. |
| An output reaches `maxOnSec`, whether or not the hub can be reached | It is switched to its safe value. If that fails or takes over 3 seconds, `fail_safe()` runs. Sending "on" again, a short break or a restart does not give it more time. |
| An emergency stop in the hub | Every output goes to its safe value and stays there, also after a restart, until the hub sends a newer set of limits without it. |
| The saved limits were altered or damaged | Outputs only accept their safe value until the hub has sent the limits again. |
| A command beyond `LIMITS` or the hub's limits | Refused, and never reported as done. |
| `apply_command()` raises an error or hangs | Logged, `fail_safe()` runs, and the rest of that batch is dropped. The hub is never told the command was done, so it expires there. While a hung command has not come back, no other is accepted; if it comes through late, `fail_safe()` runs again. |
| A command for an output's safe value ("off") | Always accepted, whatever else is wrong and however old it is. |
| 5 failed syncs in a row | `fail_safe()` runs. How long that takes depends on how the hub went away, see below. |
| The project is switched to Simulation | `fail_safe()` runs, because the hub no longer shows or commands these outputs. |
| `fail_safe()` itself raises an error or hangs | Every output in `LIMITS` is set to its safe value with `apply_command()`, again and again: after 1 second at first, later every 10. An error in `fail_safe()` also has it tried again. Until it works, outputs only accept their safe value. |

**Outputs do not go safe at once when the hub disappears.** With the usual 2 seconds between syncs, expect about 10 seconds if the
hub has stopped but its computer still answers. If the controller runs on Windows, it is about 20 seconds, because each refused connection takes 2 seconds there. If nothing
answers at all (power cut at the hub, a cable pulled out), it takes about a minute, and up to 2½ minutes if a connection hangs in the worst way.
A longer `--interval` adds 5 times the difference. The outputs' own limits (`maxOnSec`) keep working all that time, so
set them to what your system can stand.

The loop keeps running through all of these. After a fault, outputs stay in their safe state until
you send a new command, and that is refused while a sensor is still broken. If you take a sensor out
of use, remove it from `read_sensors()`.

To get past a call that hangs, the client leaves it behind in its thread and goes on in a new one. An
output is switched off at most a second late because of a slow sensor call. So `fail_safe()`, and
`apply_command()` with the safe value, can run while an older call is still stuck: never wait for a
lock or a device without a time limit.

Software cannot cover everything: `kill -9`, a frozen computer, a driver that blocks all of Python,
or a power cut stops the client without `fail_safe()`, and Windows may end a closed console window too early. Use outputs that switch off by themselves, and a hardware watchdog.

**Never let the controller's computer sleep.** While it sleeps, the client sleeps too, and nothing switches an output off: neither its
limits, nor `fail_safe()`, nor the hub. An output that is on stays on until the computer wakes. Run the controller on a board or computer that
never sleeps, with sleep and hibernation turned off, and wire outputs so that they go off by themselves, for example with a timer relay. In a run with simulated controllers on
a computer that slept for an hour, two outputs stayed on for that hour. The controllers' limits switched them off within a second of waking.

Channel keys are the ones defined in the project (hover a widget title on the Dashboard, or ask
the hub with `"describe": true`, below).

## The protocol (v1)

One endpoint, always called by the node (and one more for [pairing](#pairing-and-found-sensors)):

```
POST {hub}/api/node/v1/sync
Content-Type: application/json
X-EG-Node: n_AbCdEf123456            node id
X-EG-Timestamp: 1797065251020        node clock, milliseconds since the Unix epoch
X-EG-Nonce: 3q2-7wEAAQIDBAUG         8–64 characters of A–Z a–z 0–9 _ -, never reused
X-EG-Signature: <64 hex characters>
```

**Request body** (at most 32 KiB):

```json
{ "values": { "tank_level": 71.4, "valve_open": 25 }, "acks": ["c_9f2…"], "describe": false, "limits": 0 }
```

- `values`: current readings and actuator states. Keys that are not channels of the project are only offered to the owner.
  Send on/off sensors every time, not only when they change.
  A reading that is not from now goes with its age: `[21.5, 75]` was true 75 seconds ago, and `[21.5, null]` at a time nobody knows. The age is in whole seconds,
  from 2 on, and one of more than 30 days counts as unknown. A reading without an age is from now. If a round of your node can take longer than that,
  work the age out just before sending. An older hub leaves a reading with an age out, so send one of a sensor of your own that way only after a reply with
  `"ages": true`.
  Age and time count from when a message is read by the hub. If the hub's computer stands still, a message that waited meanwhile looks as if it had just been sent: in a test
  in which the hub stood still for 20 seconds, one reading was saved 19 seconds late.
  For an output, leave the age out if you can read its state now. An "on" with an age counts like one from now. An "off" with an age is no sign that it has stopped:
  its running time ends with an "off" without an age, or when the node confirms a command to switch it off. Unless the output is meant to run, the hub sends that command.
- `acks`: ids of commands this node has applied since its last sync.
- `refused` (optional): commands this node did not carry out, with the reason in words: `{ "c_9f2…": "no output may run while a sensor is broken" }`.
  The hub shows it to the owner as plain text, up to 160 characters, so keep passwords, paths and addresses out of it. `eg_node.py`
  sends only reasons of its own, with the names of your sensors and outputs. What a driver says stays in its log. For an "off" it changes nothing: that is repeated until you confirm it.
- `describe` (optional): when `true`, the reply also lists the project's channels.
- `outputs` (optional): the keys in `values` that this node can switch. The hub offers what a node sends and the project does not have yet on the Hardware tab,
  as a sensor or as an output. It adds nothing by itself.
- `limits` (optional): the revision of the limits this node has, or 0. Send it only if the node enforces them.
- `refusedLimits` (optional): why the node cannot keep the limits it was sent, `"too_large"` or `"not_understood"`. The hub shows it to the
  owner. Until it is solved, let nothing be switched on. Leave `limits` out, or go on sending the revision you still keep: the hub then
  sends its set again each time.

**Request signature:**

```
signature = hex( HMAC-SHA256( node_key,
    "v1:" + node_id + ":" + timestamp + ":" + nonce + ":" + hex(SHA-256(body)) ) )
```

The key is the `EG_NODE_KEY` string, used as UTF-8 bytes. The timestamp is the exact header text.

**Reply** (HTTP 200):

```json
{
  "ok": true,
  "serverTime": 1797065251342,
  "mode": "live",
  "ages": true,
  "accepted": 2,
  "commands": [ { "id": "c_9f2…", "channel": "valve_open", "value": 40, "issued": 1797065250100 } ]
}
```

- `mode` is `"live"` or `"simulation"`. In simulation the hub ignores readings, so put outputs in their safe state when it begins. The only commands it sends then put outputs that ran in live mode, or run during an emergency stop, back to the safe value they had in live mode (0 if the project was never live). Their ids start with `rest:`; acknowledge them like any other.
- `commands`: apply each one, then include its `id` in `acks` on the next sync. Drop any command
  where `serverTime - issued` is more than 30 000 ms, except one that sets an output to its safe value: always apply that.
  An "off" is repeated until you confirm it. If you send `limits`, its `issued` stays the time it was first given. Otherwise it is always new.
  An "off" with `"safe": true` means your own safe value, whatever `value` says: the hub cannot read its settings and does not know it.
  After an output was put in its safe state, also at the start, only a command issued later may set it to anything else. Work that out from
  `serverTime - issued` and a clock of your own that nobody can set.
- With `limits`, `day`: `{ "date": "2026-03-10", "left": 3600 }`, the date in the project's time zone and the
  seconds until midnight there. If the node's revision is not the current one, also
  `limits`: `{ "set": "…", "signature": "…" }`. Act on it before any command in the same reply. `set` is JSON text, described in
  [docs/automation.md](../docs/automation.md). Its signature covers that exact text, so keep the text as it is:

  ```
  hex( HMAC-SHA256( node_key, "v1:limits:" + node_id + ":" + hex(SHA-256(set)) ) )
  ```

  Refuse a set that is not signed, not newer, for another project, or has anything in it you do not know.
- `ages` is `true` if the hub takes readings with their age, see above. An older hub leaves it out.
- With `describe`, a `channels` array of `{key, kind, type, min, max, initial, warnLow, warnHigh}`.

**Reply signature**, in the `X-EG-Signature` response header. **Verify it before acting:**

```
hex( HMAC-SHA256( node_key, "v1:reply:" + request_nonce + ":" + hex(SHA-256(reply_body)) ) )
```

Because it covers your nonce, an old reply cannot be replayed to you, and a server without your
key cannot command your hardware.

### Pairing and found sensors

`home.py` uses two additions. A node that doesn't need them leaves them out.

**Pairing**, once: `POST {hub}/api/node/v1/pair` with `{"code": "…", "name": "Living room"}` over HTTPS. The code is from the Hardware tab. The reply is
`{"node": "n_…", "key": "…", "url": "…"}`. Keep using the address that the owner typed; `url` is only for display. Don't follow a redirect.

**Found sensors**, in the signed sync:

- `found` in the request: `[{"name": "kitchen/temperature", "label": "Kitchen temperature", "unit": "°C", "type": "number"}]`, sensors only, `type` is `number` or
  `boolean`, at most 200, names up to 120 characters. Send it when the list has changed, or after a reply with `"find": true` to a message without `found`. Never send it twice in a row, or readings would never go out.
- `picked` in the reply: the names that the owner has added in the app. Ignore a name that you did not offer.
- `readings` in the request: `{"kitchen/temperature": 21.5}`, for picked names only. Send it in every message without `found`, also when it is empty (`{}`): only then does the reply have `picked`. Leave out a reading whose device is gone, and give an old one with its age, as in `values`.

**Errors**

| Status | `error` | Meaning |
|---|---|---|
| 401 | `node_unauthorized` | Unknown or removed node, malformed headers or wrong signature. |
| 401 | `clock_skew` | Timestamp more than 90 s from the hub's clock. The reply is signed and carries `serverTime`: a node without a real-time clock can adopt it and retry once. |
| 401 | `replayed` | That nonce was already used. |
| 429 | `rate_limited` | More than 300 syncs a minute. |

## Rules for a port (MicroPython, C, Rust…)

1. **HTTPS with certificate validation.** Plain HTTP is for `localhost` testing only.
2. **A fresh random nonce per request** (12 random bytes, base64url, is plenty).
3. **Verify the reply signature in constant time** and ignore unsigned or mis-signed replies.
4. **Re-check every command** against your own limits, and drop stale ones.
5. **Fail safe.** On boot, on a sensor or actuator error, and after repeated failed syncs, put
   outputs in their safe state. Never acknowledge a command that failed.
   Keep hard limits (maximum run time, minimum level) in firmware, independent of the hub, and
   measure run times with a clock that nobody can set.
6. **Report reality.** Send the measured actuator state, not the last requested value.
7. **Protect the key.** Store it in the controller's protected storage where the board has one,
   never in a public repository, and never paste it into a chat with an AI agent. If it may have
   leaked, remove the node in the hub (that kills the key) and add a new one.

## Wiring principles

- Electronics above and away from water; drip loops on every cable.
- Low-voltage DC (12/24 V) wherever possible, a fuse on every supply. Mains wiring needs a
  qualified person.
- Normally-closed valves and pumps that stop when power or signal is lost. A computer that sleeps or hangs may keep the signal on, so
  fit something that ends a run by itself where a long one does harm: a timer relay, a float switch or a hardware watchdog.
- A manual override for everything automated, and labels on both ends of every cable.
- Screw terminals and standard connectors over soldered-in parts, so anyone can repair it.
