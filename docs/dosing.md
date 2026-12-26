# pH and nutrient dosing

**Status: it runs in the app, in Simulation only, with a simulated tank. It has never moved a real pump or met a real probe.** The Dosing
page appears in a project once it has a dosing plan; the first one is made from a link on the Automation page. If the code and this document disagree, one of them has a bug.

Acid, base and concentrates can hurt people and kill a crop within minutes. So the rule behind everything here is: a
tank that is a little off can wait. When anything is unclear, no dose is given.

There are two ways to dose, and they do not share a pump. This document is about the first, and [machine.md](machine.md) about the second:

| | A. A tank with small dosing pumps | B. The [Nutrient Dosing Machine](https://github.com/kfost-source/nutrient-dosing-machine) |
|---|---|---|
| Who decides on a dose | the app: `server/dosing.js` | the machine |
| Who stops a dose that goes wrong | the app's limits, later also the controller, then a small bottle | the machine's own controller, safety board and emergency stop |
| What the app does | everything below | shows status, and passes on two kinds of request |

# A tank with small dosing pumps

## What it needs

- a pH probe, an EC probe and a water level sensor;
- a pump that keeps the tank moving (the **mixer**), with an output the app can see;
- one on/off dosing pump each for: acid or base or both, and 1 to 4 nutrient concentrates.

## The plan

```json
{
  "version": 1,
  "sensors": { "ph": "ph", "ec": "ec", "level": "res_level" },
  "mixer": "pump",
  "batch": "b_Kk20vjuANyQB",
  "litres": 100,
  "acid": { "output": "ph_down", "mlPerSec": 0.5, "doseMl": 5, "dailyMl": 60 },
  "base": { "output": "ph_up", "mlPerSec": 0.5, "doseMl": 5, "dailyMl": 60 },
  "feeds": [
    { "output": "feed_a", "mlPerSec": 1, "doseMl": 20, "dailyMl": 400 },
    { "output": "feed_b", "mlPerSec": 1, "doseMl": 20, "dailyMl": 400 }
  ],
  "mixSec": 600, "steadySec": 60, "oppositeSec": 14400, "maxDoses": 10,
  "calibrateDays": 30
}
```

- `litres` is the water in the tank at the **lowest** level at which dosing is allowed. It only guards against slips in the numbers: one dose of
  acid or base may be at most 0.2 mL for each litre, and the amount for 24 hours 2 mL. For nutrients it is 2 and 20 mL. These caps are rough guesses,
  and strong acid is dangerous far below them.
- `mlPerSec` is measured by the owner: run the pump into a measuring cylinder.
- `dailyMl` is the most in any 24 hours, without the time in which the hub is off. It is not counted by the calendar, so midnight frees nothing.
- `doseMl` is one dose, and always the same. The feeds' doses
  are also their ratio.
- `mixSec` (120 to 7200): time after a dose before anything is measured. `steadySec` (30 to 600): how long both probes must
  stand still before they are believed.
- `oppositeSec` (3600 to 86 400): the shortest time between acid and base, in either order.
- `maxDoses` (1 to 50): doses for one correction before a person has to look.
- `calibrateDays` (7 to 90): how long a calibration counts.
- Unknown fields are refused.

The **targets** are the pH and EC ranges of the current stage of `batch`, from the batch's own plan. When
the stage changes, the targets change with it. Without both ranges, or with a finished batch, nothing is dosed. A tank that feeds several
batches follows the one named here.

## One correction

1. **Look.** Both probes must be usable, in range and steady, the mixer must run and the level must be high enough.
2. **Choose one thing.** EC below its range comes first, because nutrients also move the pH. Then pH. A correction starts when the
   reading is outside its range, and ends when it reaches the middle.
3. **One dose**, by one pump. For nutrients: the first concentrate, mix, the next concentrate, mix, and so on, because
   concentrates that meet undiluted can form solids. The mixing time is never cut short. A round begins with the concentrate that got the fewest
   doses in the last 24 hours, so that rounds which end early do not always leave out the same one. Nutrients pumped into a cup by hand count as given
   too, so the others may then go first for a while.
4. **Mix, wait, measure again.** Then start at 1. Only time counts in which the mixer reported that it runs, or in which new reports came
   from both probes. One call adds at most 5 seconds, so a computer that slept has not mixed or measured anything.

Between two concentrates of a round nothing is measured, so that their ratio stays right. The round still ends early if the targets are gone, the EC is above
its range, the amount for 24 hours is used up, a dose was cut short, or the hub was away for more than a minute.

EC above its range cannot be fixed by dosing. The app asks for fresh water and still looks after the pH.

## What stops it

**It waits, and goes on by itself** when: a reading is missing, old or out of range; a probe is not steady; the mixer
is off; the level is low; a limit blocks the pump; the amount for 24 hours is used up; the other of acid and base was used too recently; a calibration is
overdue.

**It stops until the owner has looked** when:

| | Because |
|---|---|
| a dosing pump runs although it should be off | it may be stuck: cut its power |
| a pump was told to run and does not report it | nobody knows what arrived |
| three doses in a row moved the reading hardly at all, or the wrong way | the bottle is empty, a tube is off, or the probe is wrong |
| one dose, or one round of nutrients, moved it by more than 1 pH or 0.8 mS/cm, or to a value that cannot be right | the tank is nearly empty, the dose is far too big, or the probe is wrong |
| a pH dose went past the other end of the range | it must never swing between acid and base |
| two doses in one correction were cut short, other than by the owner | only the first concentrate would go in again and again, or doses of an unknown size |
| `maxDoses` did not get there | something eats the correction |
| the hub restarted, or did not run for a minute, during a dose; or the controller stopped answering | nobody knows how much went in |
| the plan was changed during a dose | the pump may not be the one it was. The hub should refuse such a change |
| the saved state cannot be read, or the time is unknown | the amounts for 24 hours count as used up |

Whenever it stops during a dose, the longest time that `maxOnSec` could allow is counted as given, not only the dose.

A pump that runs although it should be off raises the most urgent alert, also while dosing is switched off or the emergency stop is on. It stays until the pump
has been off for a minute, and if dosing stopped because of it, until the owner continues. A pump that nobody hears from does not count as off. As long as
a pump runs although it should be off, no plan without it can be saved. Deleting the plan is possible: the pumps of the last one are still watched.

While it is stopped, an alert says why and what to look at. It counts in the menu although dosing only runs in Simulation. A wait that
ends by itself, such as for mixing or for a fresh reading, raises none. A wait for a calibration, for a range, for fresh water
or for a pump that the plan does not have ends only when somebody does something. At first only the Dosing tab shows it. After a day, there is a quiet
alert: it is on the Alerts page, but no mark on the other pages counts it, and a message outside the app goes only to a place where "Also quiet alerts" is chosen.
Each of them counts for itself. The day goes on while nobody can tell, for example while the mixer is off, and begins anew when dosing is switched off. A reading
has to be back in its range for half an hour before that is over.

The owner continues with an authenticator code, and only answers the stop that the page showed. That does not give back any of the amount.

While there is no plan, the pumps of the last one still count, so deleting a plan and making it again gives nothing back. After a restored backup the state of
today goes on. If there is none, or if the backup is newer than what is on this computer, the amounts count as used up. That is also so for a backup from here
that is so old that its last line is not in the log any more, which keeps 2000 lines. The same holds for going back to an
earlier version of the app, and for an update that did not work. The exception is a version from before dosing: it keeps nothing of it. After the next
update the plan has to be made, calibrated and previewed again, and the amounts begin at 0.

**The amount for 24 hours** is counted in time that the hub measured itself. Hours in which the computer slept count too, because they
passed for the tank as well. Setting the clock, another time zone, a restart or Continue changes nothing
about it. While the hub is off, no time passes for this count, because nobody knows for certain how long that was. So a hub that is off for 8 hours every night
frees an amount after about a day and a half, not after a day. While dosing waits for this, the status says how many hours of running are left.

An emergency stop, switching dosing off, the owner's "off" for the pump, or another dosing pump that starts, ends a dose at once. What has gone in is counted, and the mixing time still has to
pass before the next one. A dose that was cut short is checked afterwards like a whole one. If dosing was off or stopped for longer than
`mixSec`, the correction starts from the beginning: somebody may have changed the water. A pause of only the mixer or a probe does not do that, because with a
mixer on a timer no round and no check would ever be finished. So change the water with dosing switched off, or it may stop and ask.

A change of the plan between doses starts over with mixing. A pump that was taken out is an ordinary output again, which only its limits end. The decision still wishes it to be off for 10 minutes, but the hub does not pass that on. If a
liquid moves to another output, what it used moves with it, also if it was out of the plan for a while. After any change among the nutrient
pumps, the most that one of them gave before it counts for all of them, because the app cannot tell which is which. It cannot see at all when bottles are
exchanged without a change of the plan: do not do that. A run by hand that is still going on when its pump leaves the plan counts with the longest time its limits allow.

## Through the limits, not around them

The decision only **wishes** for a pump to run. The wish goes the same way as any program of
[automation.md](automation.md): limits, interlocks and the emergency stop have the last word. A plan is refused unless every dosing pump has all of these:

| Limit | Why |
|---|---|
| `safe` 0 | off when anything is wrong |
| `maxOnSec` from one dose and 12 s to two doses and 25 s | if the hub or its "off" is lost, this is the most that can go in. |
| `restSec` of at least 60 | so that `maxOnSec` cannot start over at once |
| `maxDailySec`, at most what `dailyMl` needs plus one dose | a second counter, independent of this one. It goes by the calendar day and counts a little more, so it can cut a dose short |
| an interlock on the mixer: `block: "off"` | no concentrate into still water |
| an interlock on the level: `block: "below"`, at a tenth of the sensor's range or more | a small rest of water would get far too strong |

One dose has to take at least 10 seconds, because a controller reports and gets its commands only every few seconds. Keep that interval at 5
seconds or less: at 10 seconds the app stops at the first dose, because it can't see what the pump did. Use a
slower pump or thinner acid instead of shorter doses. It may take at most 120 seconds.

Amounts count while a pump **reports** that it runs, and while it was told to run and there is no report. A pump that somebody runs by hand
counts from their command, and with the longest time its limits allow if the hub restarts meanwhile: it uses up the amount for 24 hours and needs the mixing time too, and it holds off the opposite of acid and base.
Before a run by hand that can go over the amount for 24 hours, the page says so and asks. It is the owner's decision, and the limits of the pump hold either way. Dosing itself never goes over it.
While the hub cannot save anything, for example on a full disk, dosing gives nothing. A run by hand still works then, but if the hub is cut off before it can save, that run is not counted.

Usable readings lie inside pH 3 to 10 and EC 0.05 to 9.9, because broken probes often report the ends of their scale. So a tank of pure water, with
an EC near 0, needs its first nutrients by hand.

AI connections can see the plan, the log and the state. They cannot change the plan, continue after a stop, or start a dose.

**Still open for real hardware.** Until the controller enforces limits and interlocks by itself, this runs in Simulation
only, like all programs. Even then, use a bottle that holds no more than the plants survive if all of it goes in, thin acid and base, and a
non-return valve on every tube.

## Calibration

Each probe has a record: when, which solutions, what the probe read before and after, and who did it. After
`calibrateDays` the app reminds the owner. A week later it stops dosing. Without a record, or with one from the future, it does not dose at all.

## The dose log

One line for each dose: when, which pump, wanted and counted millilitres, readings before, readings after mixing, and
how it ended. Doses by hand and doses that were cut short are in it too. Stops and "continue" are lines of their own. Simulated doses are
not copied into the log of the batch, which is about what really happened.

## The decision

`decide(plan, state, input)` in `server/dosing.js` is one function without side effects: no clock, no database, no hardware. It
returns a new state and changes nothing it was given.

| Input | |
|---|---|
| `elapsed` | ms since the last call, by a clock nobody can set. Call it every few seconds |
| `now` | calendar time in ms, only for calibration |
| `on`, `stop`, `resume` | dosing is switched on; emergency stop; the owner has just pressed Continue |
| `readings` | `{ key: { v, age } }`, for the sensors and what the outputs report |
| `usable` | which sensors `limits.js` finds usable |
| `blocked` | `{ output: reason }` from `limits.js`, for pumps that may not run now, and `BY_OWNER` for one that the owner has switched off |
| `targets` | `{ ph: [low, high], ec: [low, high] }` of the current stage |
| `isBatchOver` | the batch is finished or deleted. It changes only what the owner reads: without targets, nothing is dosed anyway |
| `calibrated` | `{ ph: time, ec: time }` |
| `byHand` | `{ output: true }` for pumps that somebody switched on by hand, for as long as that holds |
| `restarted` | true on the first call after the hub has started |

| Output | |
|---|---|
| `outputs` | 0 or 1 for every dosing pump, never more than one 1. For 10 minutes also 0 for pumps that were taken out of the plan |
| `status` | `{ phase, text, reminders, next, loose, running, unheard }` for the owner. `loose` are the pumps that run although they should be off, `running` also those that may still be stopping, `unheard` those without a report. `next` is the one thing that the correction under way calls for: `acid`, `base`, `ec` or null |
| `events` | lines for the dose log. `ml` of a dose is never less than what came out; with `most`, it is the longest time the limits allow |

# Simulation

`server/dosing-sim.js` is a pretend tank: water with alkalinity, so that acid does little at first and then a lot; doses that take
time to mix; slow probes; and plants that use up nutrients. Its numbers are made up to be plausible, not measured. It can also break: a stuck
pump, an empty bottle, a wrong or frozen probe. It is good for testing the rules, not for finding doses for a real tank.

# Not decided yet

- filling and draining water by itself, for EC that is too high. It risks a flood and is left out on purpose.
