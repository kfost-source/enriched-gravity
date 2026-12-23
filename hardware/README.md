# Hardware nodes

A **node** is one controller board (ESP32, Raspberry Pi, Pico W, any Linux box) that belongs to
one project. It reads sensors, drives actuators, and talks to the hub with a single request
repeated every few seconds. This folder holds the reference client and the protocol, which is
small on purpose so it can be ported to any microcontroller.

## Using the reference client

`eg_node.py` needs Python 3.8+ and nothing else.

1. In the hub: project → **Hardware** → **Add node**. Save the three lines it shows as `node.env`
   next to `eg_node.py`, readable only by you:

   ```bash
   chmod 600 node.env
   ```

2. Prove the link before wiring anything. `--demo` asks the hub which channels the project
   defines and sends plausible made-up readings for them; commands from the dashboard are
   printed and reflected back:

   ```bash
   python3 eg_node.py --env node.env --demo
   ```

   Switch the project to **Live hardware** to see the readings arrive.

3. Edit three functions at the top of `eg_node.py`:

   | Function | Your job |
   |---|---|
   | `read_sensors()` | Return `{channel_key: value}` for everything this node measures, including the *actual* state of its actuators. A value can be a function that takes the reading; then one broken sensor does not hide the others. |
   | `apply_command(channel, value)` | Drive the actuator. Check the value again here: it is the last line of defence. Returning tells the hub "done"; raise `CommandRefused` to decline. |
   | `fail_safe()` | Put outputs in a safe state (valves closed, pumps off). It must be safe to call at any time, more than once. |

4. Run it for real, ideally as a service that restarts on boot:

   ```bash
   python3 eg_node.py --env node.env
   ```

Options: `--interval SECONDS` (default 2), `--once` (sync once, put outputs in their safe state
and exit; exit code 1 on failure).

### What the client does when something goes wrong

| Event | Response |
|---|---|
| Start (even with broken settings), and stop (Ctrl+C, `SIGTERM` from a service manager, closed terminal) | `fail_safe()` runs. A second Ctrl+C cannot interrupt it. |
| A sensor raises an error or returns something that is not a number | Logged and left out; the other readings are still sent. `fail_safe()` runs once, when the fault appears. |
| `apply_command()` raises an error | Logged, `fail_safe()` runs, and the rest of that batch is dropped. The hub is never told the command was done, so it expires there. |
| 5 failed syncs in a row | `fail_safe()` runs. |
| `fail_safe()` itself raises an error | It is tried again every cycle, and commands are ignored until it works. |

The loop keeps running through all of these. After a fault, outputs stay in their safe state until
you send a new command, even if the sensor is still broken; if an actuator must not run without a
certain sensor, enforce that in `apply_command()`.

Software cannot cover everything: a sensor call that never returns, `kill -9`, or a power cut stops
the client without `fail_safe()`, and Windows may end a closed console window too early. Use outputs that switch off by themselves, and a hardware watchdog.

Channel keys are the ones defined in the project (hover a widget title on the Dashboard, or ask
the hub with `"describe": true`, below).

## The protocol (v1)

One endpoint, always called by the node:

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
{ "values": { "tank_level": 71.4, "valve_open": 25 }, "acks": ["c_9f2…"], "describe": false }
```

- `values`: current readings and actuator states. Keys that are not channels of the project are ignored.
- `acks`: ids of commands this node has applied since its last sync.
- `describe` (optional): when `true`, the reply also lists the project's channels.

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
  "accepted": 2,
  "commands": [ { "id": "c_9f2…", "channel": "valve_open", "value": 40, "issued": 1797065250100 } ]
}
```

- `mode` is `"live"` or `"simulation"`. In simulation the hub ignores readings and sends no commands.
- `commands`: apply each one, then include its `id` in `acks` on the next sync. Drop any command
  where `serverTime - issued` is more than 30 000 ms.
- With `describe`, a `channels` array of `{key, kind, type, min, max, initial, warnLow, warnHigh}`.

**Reply signature**, in the `X-EG-Signature` response header. **Verify it before acting:**

```
hex( HMAC-SHA256( node_key, "v1:reply:" + request_nonce + ":" + hex(SHA-256(reply_body)) ) )
```

Because it covers your nonce, an old reply cannot be replayed to you, and a server without your
key cannot command your hardware.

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
   Keep hard limits (maximum run time, minimum level) in firmware, independent of the hub.
6. **Report reality.** Send the measured actuator state, not the last requested value.
7. **Protect the key.** Store it in the controller's protected storage where the board has one,
   never in a public repository, and never paste it into a chat with an AI agent. If it may have
   leaked, remove the node in the hub (that kills the key) and add a new one.

## Wiring principles

- Electronics above and away from water; drip loops on every cable.
- Low-voltage DC (12/24 V) wherever possible, a fuse on every supply. Mains wiring needs a
  qualified person.
- Normally-closed valves and pumps that stop when power or signal is lost.
- A manual override for everything automated, and labels on both ends of every cable.
- Screw terminals and standard connectors over soldered-in parts, so anyone can repair it.
