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
    { "id": "s1", "name": "Run the circulation pump", "on": true, "output": "pump", "value": 1,
      "type": "schedule", "days": [1, 2, 3, 4, 5, 6, 7], "from": "06:00", "to": "22:00",
      "everySec": 3600, "forSec": 600 },
    { "id": "r1", "name": "Cool the workshop", "on": true, "output": "fan", "value": 1,
      "type": "rule", "sensor": "air_temp", "when": "above", "start": 28, "stop": 26 }
  ]
}
```

- Names of sensors and outputs are the project's channel keys. An output is an `actuator` channel.
- Every duration is a whole number of **seconds** and says so in its name. Every measurement is in
  the unit of its channel. On/off channels use 0 and 1.
- Unknown fields are refused, not ignored: a mistyped limit must not go unnoticed.
- At most 40 outputs with limits (a safe value alone does not count), 50 programs, and 5 interlocks per output.

## Words

- **Safe value**: what an output is set to when nothing may run. If not given, it is off for an
  on/off output and the allowed value closest to 0 for any other: 0 for a range of -100 to 100,
  20 for 20 to 100, and -20 for -100 to -20. A heater that is set from -5 to 20 degrees rests at 0, so set -5 if
  that is meant. A vent that must stay open has the safe value 100.
  It cannot be changed while the emergency stop is on.
  On live hardware it changes only while the controller confirms that the output is off, or is at the new safe value already.
- **Range and step** of an output: changed by hand on live hardware only while its controller confirms that it is off. The safe
  value stays, and a range without it is refused. A design that is imported whole keeps the safe value as well, and is refused
  only while an output it changes runs.
  After a change of either kind, or of the safe value, the output may run again only once a controller that keeps the limits
  has the new ones.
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
  keeps a loose cable from switching a pump on and off. A sensor with no history counts as fine.

An unusable reading never keeps anything running. A rule that depends on it stops at once, and an
interlock that depends on it blocks.

## Limits, for each output

| Field | Meaning | Allowed | If left out |
|---|---|---|---|
| `safe` | the safe value | within the channel's `min` and `max` | off, or the value closest to 0 |
| `maxOnSec` | longest running time between two full breaks | 1 to 86 400 | no limit |
| `restSec` | how long it must be off, without a pause in between, before `maxOnSec` starts over | 1 to 86 400 | 60, and at least `minOffSec` |
| `maxDailySec` | total running time per day | 1 to 86 400 | no limit |
| `minOnSec` | a program lets it run at least this long | 0 to 3 600 | 0 |
| `minOffSec` | after any stop, it stays off at least this long | 0 to 3 600 | 0 |
| `interlocks` | conditions that forbid running | up to 5 | none |

- `maxOnSec` adds up all running time since the last break of at least `restSec`. A shorter pause does not
  start it over, so on for 899 seconds, off for 1 and on again gets nobody around a limit of 900.
- `minOnSec` only holds back a **program** that wants to stop. An emergency stop, a limit, an
  unusable sensor or a person stops the output at once. It cannot be longer than `maxOnSec`.
- `maxDailySec` counts per calendar day in `timeZone`. When it is used up, the output stays at its safe
  value until midnight. A run that crosses midnight counts on both sides, and midnight does not
  restart `maxOnSec`.
- An output counts as running if the hardware **reports** that it runs, so a relay that sticks uses up its
  limit instead of hiding from it. It also counts for the first 30 seconds after a command to run, and for as
  long as that command stands without a fresh report.
- A number output that **reports** a value within 1 % of its range from the safe value counts as being there, because hardware rarely
  reports a dial back exactly. This does not hold for an output whose last command was itself that close to the safe value: then any other report counts as
  running, until its controller confirms "off" or reports it exactly. So if a controller stops it by itself and the device never reads exactly "off", the time goes
  on counting in the hub until it is switched off there. If it confirms "off" and then settles a little higher, such as a valve
  at 2 %, the hub sends "off" once more. If it comes back to the same value, that counts as being there too, up to 5 % of its range and no more than 1 % above where it settled. This does not hold during an
  emergency stop. A **command** has to be exactly the safe value.
- The break and `minOffSec` begin when the output has really stopped.
- Commands from people and agents count from the moment they are given, so pulses shorter than a second add up as well.
- `maxOnSec`, `restSec`, `minOnSec`, `minOffSec` and the age of readings use a clock that nobody can set. If the hub's computer
  sleeps, that time counts too, as if the output went on doing what it did; of a night asleep, only the part since midnight counts for the new day.
  Only `maxDailySec` and schedules use the date and time. A day is over once the date is later than any seen
  before, so setting the clock back does not free anything. If the clock was more than two days ahead for a while, the time used
  still counts, and the next midnight ends the day as usual. The same holds if the clock is more than two days behind for a while, as on a
  small computer without a battery for its clock, and is then set right. Until the date is right
  again, a new day begins with the very next date, for example if midnight passes meanwhile, or after the hub has run for 24 hours. Then the time can be free again when the date is set right.
  The controllers do the same with the date that the hub sends them. After a restart, until a controller has a date again, it frees nothing.
  Two things begin at 0 on a controller: the time used by an output that had no daily limit when the power failed, and all times after its saved file was damaged. The hub's own count still holds
  for every command that goes through it.
- Counters survive a restart. The time in between does not count, neither as running nor as a break.
  They are saved, and on the disk, when an output starts or stops, every 10 seconds, and when the hub is stopped. After a crash or a power cut,
  10 seconds are added for an output that was running, the most that can be missing. The time while the hub is off is not known,
  so a controller that keeps the limits by itself is what holds them then.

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
`on`, `output`, and `value`, which must be within the channel's range and more than 1 % of that range away from the safe value.

**A schedule** (`"type": "schedule"`) wants its output to run

- on the given `days`: 1 is Monday, 7 is Sunday;
- from `from` until `to`, in 24-hour local time. If `to` is earlier, it ends on the next day and
  belongs to the day it began on. If both are the same, it is the whole day;
- and, with `everySec` (60 to 86 400) and `forSec` (1 or more, less than `everySec`), only for
  the first `forSec` of each `everySec`, counted from `from`.

When the clocks change, a schedule follows the clock on the wall: a start in the hour that is skipped happens right
after it, and one in the hour that is repeated happens only the first time. With `everySec`, there are never more
runs than on any other day, so a window that lasts an hour longer ends without one. Nothing is made up for either: a day of
23 hours can have fewer runs, so that two never follow each other too closely. The limits hold as always.

**A rule** (`"type": "rule"`) wants its output to run while a sensor asks for it. The space between
`start` and `stop` is the dead band. It keeps an output from switching all the time.

| `when` | Starts | Stops |
|---|---|---|
| `above` | at or above `start` | at or below `stop`, which must be lower than `start` |
| `below` | at or below `start` | at or above `stop`, which must be higher than `start` |

Between the two, a rule keeps its last state; with no last state it does not run.

With an on/off sensor, such as a float switch, `when` is `on` or `off`, and there is no `start` or `stop`.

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
automatic sooner. When the time is up, or a limit stops the output, automatic takes over again. If its program or
automation as a whole is off by then, the output goes to its safe value: nothing started with a timer stays on without one.
Switching automation off ends all manual overrides at once.
A command from an AI connection does the same, always for 30 minutes.

When the owner switches an output of live hardware off, an AI connection cannot switch it on again before its controller has confirmed that. The same
goes for an emergency stop that was released. The hub remembers it over a restart, and only a newer press of the owner takes it back. If no controller has ever said
anything about the output, that ends after each of them was told sixty times. A controller that is out of order for good can hold it up: delete
it from the project, or set the output yourself.

For an output without a switched-on program there is no timer: it keeps the value it was given, within its limits.

## Emergency stop

Any signed-in browser can press it, without a code. It works with or without automation. It

- sends every output its safe value, again and again until the hardware reports it. In Simulation, real controllers are told to put
  what they report as running back to the safe value it had in Live hardware, or to 0 if the project was never Live;
- ends all manual overrides and refuses every command that would make something run, also one that was given before the stop and arrives
  after it was released;
- switches automation off.

It outlasts a restart. If it cannot be saved, it holds anyway, and the hub keeps trying. Only the owner can release it, with an authenticator code. Releasing it starts nothing:
automation has to be switched on again. Every output that has not shown since the stop that it is off is then told again to go to its safe value, for as long as
it takes, until its controller confirms it or the owner sets it to something else.

This is a stop by software. It does not replace a switch that cuts the power.

## Switching it on

Automation is off until the owner switches it on, and:

1. The hub must have run a **preview** of exactly these programs, limits and channels.
   It plays them against the simulator, at least one full day, and shows when each output would run and
   which limits would step in.
2. Switching on takes an authenticator code.

It switches itself off, and says so, when

- the document is changed, other than switching programs off, renaming or deleting them;
- a channel it uses is removed or gets another type, unit, `min` or `max`, for example in a redesign by an AI;
- the project changes between Simulation and Live hardware.

Limits and the emergency stop are not part of this switch. **Limits work as soon as they are saved**, also
while automation is off. A change that loosens or removes a limit takes an authenticator code.

For now, programs run in **Simulation** only. Live hardware follows once the controller enforces the limits itself.

## When the channels change

Everything here works through the project's channels, so a redesign must not be a way around it.

| Refused | For the owner | For an AI connection |
|---|---|---|
| any change to outputs while the emergency stop is on | yes | yes |
| any change to outputs of live hardware | while that output runs. Removing it, or another type, also while its "off" is open (see below) | always |
| removing or changing an output that has limits | if the limits no longer fit | always |
| removing a sensor that an interlock depends on, or changing its type or unit | removing it, or type and unit | always, also its range |

**A design does not move the safe value** once a controller has ever connected to the project, whoever sends it, in Simulation too. Where a new range
would mean another "off", the hub writes the old one down as the safe value of that output. A range without the old "off" is refused,
and nothing of the design is applied. The same holds for an output that changes between on/off and a range, where only 0 means the
same in both, and for one that is removed and comes back later. The owner sets another safe value on the Automation tab, with a code.
A controller does not go to a new safe value by itself while the output rests at the old one, unless it is nearer to 0 or the longest run is used up:
to the new settings, an output at the old value runs. A restored backup brings its own safe values.
What the hub wrote down is no limit of the owner: an AI connection may still change or remove that output in Simulation.

A change to an output means adding or removing it, or another type, `min` or `max`. A program whose channel is gone or no longer fits
stays in the document, switched off, until the owner deletes or repairs it.

After going back to Live hardware with a changed range, check the readings of the outputs: an "off" that still waited is dropped if it
is no longer the safe value.

An "off" that was still open when a project leaves Live hardware is sent on in Simulation, to each controller that may have the output, until that
controller confirms it or reports it (twice in a row, if the hub does not know that it ran the output). It also goes on, in either source, when its
output is taken out of the design in Simulation.
On live hardware, an output can only be taken out of the design, or get another kind or type, once its "off" is over: confirmed, reported, or
given up after a controller was told sixty times and never said anything about it. One that no controller has can be taken out in Simulation.

A confirmed "off" is not said again to that controller, also after a restart of the hub, because somebody may have started the output there since. But when a limit or the emergency
stop steps in, every controller that may have the output is asked anew. While the stop is on, the controller that reports the output is asked again
until it reports "off", and so is every controller if none reports it. An "off" of an AI connection is said anew to all who were told an earlier one
of the owner that is still open. An "off" that the hub sends only to be sure, with nobody having asked for it, is dropped once the output clearly runs.
If two controllers reported the same output within the last 20 seconds, both have to confirm. An "off" of an AI connection is sent on in Simulation, too.
During a stop, an output that was taken out of the design is switched off as well, if a controller reports that it runs.

When a project goes from Live hardware to Simulation, outputs that still run are told to go to their safe value, until their controller
reports or confirms it, also after a restart of the hub. This is the safe value that held at the switch: nothing that is designed or set in
Simulation reaches the hardware. For the same reason controllers keep the set of limits from Live hardware meanwhile, and one that was never
Live gets a set in which the safe value of every output is 0, so that only the emergency stop counts. An output "runs" as long as its controller has not said
otherwise. The hub forgets about it if that controller is deleted from the project (see below), or was told to switch it off sixty times and has never reported or confirmed
anything about it. Other controllers are still asked. Back in Live hardware, what still runs is switched off by the design that holds then. This switch is refused during an
emergency stop.

A controller, or a project with its controllers, can be deleted only once its outputs are confirmed as off, because the hub cannot switch them
afterwards. This does not hold for a controller that no longer answers, that was told "off" for about a minute without confirming it, or that
confirmed it and still reported "on" for a minute: then the hub names the outputs that may still be on, and the owner has to agree.

The same holds for archiving a project. An archived project keeps its design, readings and records, but schedules, rules and dosing are off and cannot be
switched on, its outputs take no command but "off", its simulation stands still, and it raises no alerts. Readings of equipment that is still connected are
still kept. An "off" that no controller has confirmed is sent on. Taken out of the archive, everything stays off until the owner switches it on.

Simulation and Live hardware have their own running times. Going back and forth neither uses up nor refreshes a limit.

## Settings that cannot be read

If the saved document or its counters are damaged, the project counts as stopped: only safe values are accepted, and because the saved ones are
lost, these are off or the value closest to 0. The controller gets no new set and keeps the last good one, with its safe values: every "off" is marked
`"safe": true` then, which means "your own safe value". So a circulation pump with the safe value 1 keeps running. A controller program from before this
mark takes it as 0. Starting over with empty settings also forgets the safe values, so a pump whose safe value was only set in the hub goes off then. The damaged settings stay
untouched until the owner starts over with empty ones, with an authenticator code. The emergency stop then stays on until the owner releases it.

## After restoring a backup

Limits, schedules and rules are those of the backup, automation is switched off, and timers of outputs set by hand are gone. Three things are
about today and not about settings, so the backup does not turn them back: an emergency stop, the running times that count toward limits,
and which real outputs still run. The next set of limits for a controller gets a higher revision than any it had before.

## What the controller will enforce

The controller gets limits, **never programs**. A controller with a schedule of its own could start something
while nobody can see or stop it. So when the hub goes away, nothing new starts, and what is running stays under its limits
until the first of these stops it: a limit, or 5 failed syncs in a row, after which every output goes to its safe value. That takes about 10 to 20 seconds if only the
hub has stopped, and about a minute or more if its computer or the network is gone too
([details](../hardware/README.md#what-the-client-does-when-something-goes-wrong)).

**What this costs:** every schedule stops while the hub is down. If your system depends on an output that must keep
going, such as a circulation pump, give it the safe value 1. It then keeps running when the
hub is away, a sensor fails or the emergency stop is pressed, and no limit switches it off, because for such an output "running" means
*not* being at its safe value. Protect that pump in hardware, for example with a float switch in its power line.
In `eg_node.py`, your own `fail_safe()` has to agree: it must leave an output with the safe value 1 *on*. If it switches that output off,
the pump stops in exactly the cases in which it should go on.

**Ranges on both sides of 0:** without a safe value of your own, "off" is the value of the range closest to 0. Before this version it was the
lowest value. For a motor from -100 to 100 that was full speed backwards, and it is 0 now. If your equipment needs the lowest value to be
safe, set it as the safe value under **Limits**, and check that your controller's `LIMITS` and `fail_safe()` say the same.

**Controllers that cannot do this:** a controller says which revision of the limits it keeps, each time it reports. One that names none, or an older one,
does not count as protected. That is so for older versions of `eg_node.py`, and for a small board whose memory is too small for the limits: it then lets
nothing be switched on, and the Hardware page says why. For these the hub applies the limits as long as it is connected, the Automation page names them, and programs may never be
switched on in Live hardware.

**A possible later step:** programs the owner marks `"offline": true`, such as short watering pulses, could go on without the hub.
For it: roots can dry out within hours, and a hub can be away for days. Against it: the controller could start something while
nobody can see or stop it. This will be decided once the controller enforces the limits. Until then, `offline` is
refused like any unknown field.

The hub sends one complete set:

```json
{
  "version": 1,
  "project": "p_LqBscqmYAOzW",
  "revision": 1798012345678,
  "stop": false,
  "timeZone": "Europe/Berlin",
  "channels": [ { "key": "pump", "kind": "actuator", "type": "boolean", "min": 0, "max": 1 } ],
  "sensors": { "res_level": { "maxAgeSec": 60, "min": 1, "max": 100 } },
  "limits": { "pump": { "maxOnSec": 900, "restSec": 300, "safe": 0 } }
}
```

- `channels` lists every output of the project and every sensor under `sensors`. The controller needs them to refuse a value out of range
  and to tell when an output is close enough to its safe value.
- `limits` has an entry with `safe` for every output, also for one without limits, so that no controller has to work it out. In a set
  without it, it is off or the value closest to 0.
- `revision` only goes up, whenever anything else in the set changes. It is the time of the change in milliseconds, or one more than
  the last one if that is higher, so that it also goes up after an older backup was restored. Removing all limits is a new
  set in which every output has only `safe`, with a higher revision.
- The controller keeps the set together with the hub's signature. It refuses a set that is older, altered, or for
  another project, and goes on with the one it has. If a set is genuine but has an unknown version or unknown fields, nothing may be switched on until
  the hub sends one that the controller understands. What runs stays under the limits it has.
- `stop` is the emergency stop. The controller remembers it across its own restart. Only a newer signed set releases it.
  The set that begins the stop says which values are safe. Until the stop is released, a later set cannot change them.
- When `safe` changes, an output that is not at the new value counts as running from then on, so a limit can move it there soon after.
- Limits written into the controller's own program hold as well. The stricter one wins. A `safe` outside the controller's own range is
  not used. Nor is one other than off, or the value closest to 0, for an output with a `maxOnSec` but no `safe` in the controller's `LIMITS`:
  an output may stay at its safe value for ever, so that would switch the longest run off.
- If a new set takes away the only limit on how long an output may run, the controller switches it off when it runs.
- If the controller fails to enforce a set, because of an error in its own program, outputs go to their safe state and nothing may run
  until it has worked for 30 seconds without an error.
- On the controller, `maxOnSec` also holds if the output always reports that it is off: the time since the command to run counts.
- The controller saves the time used today when a run ends, when it stops, and once a minute during a run. A crash can forget the rest.
- An interlock needs a sensor of the same controller. For one that another controller reads, the output stays at its safe value.
- A controller that reports a revision more than a year ahead of the hub's clock is not followed.
- The date for `maxDailySec` comes from the hub's signed time.
- An output without interlocks accepts only its safe value while any sensor of that controller is broken. One with interlocks
  depends only on the sensors they name. Until the controller supports interlocks, every output follows the stricter rule.

The decision is one function without side effects, in `server/limits.js`. The cases in `test/limits-cases.json` describe it as data
(settings, a series of readings and commands, expected values), so that the Python version is checked against the very same cases.
