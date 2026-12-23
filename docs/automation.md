# Schedules, rules and limits: the format

This document is the contract between the parts that enforce automation. Today that is the hub.
Later the controller will enforce the **limits** part by itself, also when the hub is down. If the
code and this document disagree, one of them has a bug.

A project has one automation document:

```json
{
  "version": 1,
  "timeZone": "Europe/Berlin",
  "sensors": { "res_level": { "maxAgeSec": 60, "min": 1, "max": 100 } },
  "limits": {
    "pump": {
      "safe": 0, "maxOnSec": 900, "restSec": 300, "maxDailySec": 14400,
      "minOnSec": 30, "minOffSec": 60,
      "interlocks": [ { "sensor": "res_level", "block": "below", "at": 15, "clear": 20 } ]
    }
  },
  "programs": [
    { "id": "s1", "name": "Water the trays", "on": true, "output": "pump", "value": 1,
      "type": "schedule", "days": [1, 2, 3, 4, 5, 6, 7], "from": "06:00", "to": "22:00",
      "everySec": 3600, "forSec": 600 },
    { "id": "r1", "name": "Cool the rack", "on": true, "output": "fan", "value": 1,
      "type": "rule", "sensor": "air_temp", "when": "above", "start": 28, "stop": 26 }
  ]
}
```

- Names of sensors and outputs are the project's channel keys. An output is an `actuator` channel.
- Every duration is a whole number of **seconds** and says so in its name. Every measurement is in
  the unit of its channel. On/off channels use 0 and 1.
- Unknown fields are refused, not ignored: a mistyped limit must not go unnoticed.
- At most 40 outputs with limits, 50 programs, and 5 interlocks per output.

## Words

- **Safe value**: what an output is set to when nothing may run. If not given, it is off for an
  on/off output and the lowest allowed value for any other. A vent that must stay open has the safe value 100.
- **Running**: the output has any value other than its safe value.

## Who decides

For each output, the first line that applies wins:

1. **Emergency stop.** Every output goes to its safe value and stays there.
2. **Limits.** An output that may not run goes to its safe value, whoever started it.
3. **Manual override**, until its timer ends.
4. **Programs** that are switched on.
5. **Nothing.** An output with at least one switched-on program goes to its safe value. Any other
   output is left as it is.

Limits hold for everybody: programs, the owner's buttons and AI connections. Setting an output to its
safe value is always allowed, and is never delayed by a limit or by a cap on the number of commands.

## Sensors

A reading is **usable** if all of these are true:

- it is no older than `maxAgeSec` (5 to 3600, normally 60), and not from the future;
- it lies within `min` and `max`. Without them, the channel's own `min` and `max` count. Set them
  tighter where a broken sensor reports the end of its scale, such as a pH of exactly 0;
- the sensor has had only usable readings for the last 30 seconds, if it was unusable before. This
  keeps a loose cable from switching a pump on and off.

An unusable reading never keeps anything running. A rule that depends on it stops at once, and an
interlock that depends on it blocks.

## Limits, for each output

| Field | Meaning | Allowed | If left out |
|---|---|---|---|
| `safe` | the safe value | within the channel's `min` and `max` | off, or the lowest value |
| `maxOnSec` | longest run without a break | 1 to 86 400 | no limit |
| `restSec` | break after `maxOnSec` was reached | 1 to 86 400 | 60, and at least `minOffSec` |
| `maxDailySec` | total running time per day | 1 to 86 400 | no limit |
| `minOnSec` | a program lets it run at least this long | 0 to 3 600 | 0 |
| `minOffSec` | after any stop, it stays off at least this long | 0 to 3 600 | 0 |
| `interlocks` | conditions that forbid running | up to 5 | none |

- `minOnSec` only holds back a **program** that wants to stop. An emergency stop, a limit, an
  unusable sensor or a person stops the output at once. It cannot be longer than `maxOnSec`.
- `maxDailySec` counts per calendar day in `timeZone`. When it is used up, the output stays at its safe
  value until midnight. A run that crosses midnight counts on both sides, and midnight does not
  restart `maxOnSec`.
- Running time counts from what was **sent** or what the hardware **reports**, whichever says it is
  running. A relay that sticks therefore uses up its limit instead of hiding from it.
- Counters survive a restart. If the clock goes back, time stands still for the counters, and a day is
  only over once the date is later than before. If it jumps ahead, the jump counts as running time.

An **interlock** is one of:

| `block` | The output may not run when the sensor is | Runs again when the sensor is |
|---|---|---|
| `below` | at or below `at` | at or above `clear`, which must be higher than `at` |
| `above` | at or above `at` | at or below `clear`, which must be lower than `at` |
| `off` | off (0), such as a float switch | on |
| `on` | on (1), such as a leak detector | off |

`off` and `on` need an on/off channel and take no `at` or `clear`. The other two need a number channel.
Between `at` and `clear`, an interlock keeps its last state; with no last state it blocks. An
interlock may name another output, for example "no heater unless the pump runs", but not its own.

## Programs

Common fields: `id` (`a-z`, `0-9`, `-`, `_`, up to 40 characters), `name` (up to 60 characters),
`on`, `output`, and `value`, which must be within the channel's limits and not the safe value.

**A schedule** (`"type": "schedule"`) wants its output to run

- on the given `days`: 1 is Monday, 7 is Sunday;
- from `from` until `to`, in 24-hour local time. If `to` is earlier, it ends on the next day and
  belongs to the day it began on. If both are the same, it is the whole day;
- and, with `everySec` (60 to 86 400) and `forSec` (1 or more, less than `everySec`), only for
  the first `forSec` of each `everySec`, counted from `from`.

When the clocks change, a schedule follows the clock on the wall.

**A rule** (`"type": "rule"`) wants its output to run while a sensor asks for it. The space between
`start` and `stop` is the dead band. It keeps an output from switching all the time.

| `when` | Starts | Stops |
|---|---|---|
| `above` | at or above `start` | at or below `stop`, which must be lower than `start` |
| `below` | at or below `start` | at or above `stop`, which must be higher than `start` |

Between the two, a rule keeps its last state; with no last state it does not run.

Instead of `start` and `stop`, a rule can follow the target range of a batch's current stage:

```json
"target": { "batch": "b_Kk20vjuANyQB", "measure": "air_temp", "band": 2 }
```

`above` then starts at the top of the range and stops `band` below it; `below` starts at the bottom and
stops `band` above it. `measure` is `air_temp`, `humidity` or `water_temp`. If the batch is finished, the
stage has no such range, or the band is wider than the range, the rule does not run and says why.

A rule cannot use a pH or EC sensor. Dosing needs more protection than this format has, and will get
its own.

If several programs ask for one output, the value furthest from the safe value wins. If two are equally
far, the higher one wins.

## Manual override

Setting an output that has a switched-on program puts it in manual mode for a time the owner picks: 1 minute to
24 hours, normally 30 minutes. The time left is always shown, and the owner can return to
automatic sooner. When the time is up, or a limit stops the output, automatic takes over again.
A command from an AI connection does the same, always for 30 minutes.

For an output without a switched-on program there is no timer: it keeps the value it was given, within its limits.

## Emergency stop

Any signed-in browser can press it, without a code. It works with or without automation. It

- sends every output its safe value, again and again until the hardware reports it;
- ends all manual overrides and refuses every command that would make something run;
- switches automation off.

It outlasts a restart. Only the owner can release it, with an authenticator code. Releasing it starts nothing:
automation has to be switched on again.

This is a stop by software. It does not replace a switch that cuts the power.

## Switching it on

Automation is off until the owner switches it on, and:

1. The hub must have run a **preview** of exactly these programs, limits and channels.
   It plays them against the simulator, at least one full day, and shows when each output would run and
   which limits would step in.
2. Switching on takes an authenticator code.

It switches itself off, and says so, when

- the document is changed, other than switching a single program off;
- a channel it uses is removed or gets another type, unit, `min` or `max`, for example in a redesign by an AI;
- the project changes between Simulation and Live hardware.

Limits and the emergency stop are not part of this switch. **Limits work as soon as they are saved**, also
while automation is off. A change that loosens or removes a limit takes an authenticator code.

For now, programs run in **Simulation** only. Live hardware follows once the controller enforces the limits itself.

## What the controller will enforce

The controller gets `version`, `timeZone`, `sensors` and `limits`, and the state of the emergency stop.
It does not get the programs. With the hub gone:

- it applies the same limits to whatever is running, from its own readings and counters;
- its own rule stays the same: after 5 failed syncs, everything goes to its safe value.

The hub's decision is a function without side effects, in `server/limits.js`. The cases in
`test/limits-cases.json` describe it as data (settings, a series of readings and commands, expected values), so
that the Python version can be checked against the very same cases.
