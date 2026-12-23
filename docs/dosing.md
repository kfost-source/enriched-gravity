# pH and nutrient dosing: the design

**Status: a design with a tested decision and a simulated tank. It is not connected to the app yet, and it has never moved
a real pump or met a real probe.** If the code and this document disagree, one of them has a bug.

Acid, base and concentrates can hurt people and kill a crop within minutes. So the rule behind everything here is: a
tank that is a little off can wait. When anything is unclear, no dose is given.

There are two ways to dose, and they do not share a pump:

| | A. A tank with small dosing pumps | B. The [Nutrient Dosing Machine](https://github.com/kfost-source/nutrient-dosing-machine) |
|---|---|---|
| Who decides on a dose | the app: `server/dosing.js` | the machine |
| Who stops a dose that goes wrong | the app's limits, later also the controller, then a small bottle | the machine's own controller, safety board and emergency stop |
| What the app does | everything below under A | shows status, and passes on two kinds of request |

# A. A tank with small dosing pumps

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
- `dailyMl` is the most in any 24 hours in which the hub runs. It is not counted by the calendar, so midnight frees nothing.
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

The owner continues with an authenticator code. That does not give back any of the amount.

**The amount for 24 hours** is counted in time that the hub measured itself. Setting the clock, another time zone, a restart or Continue changes nothing
about it. While the hub is off, no time passes for this count, because nobody knows for certain how long that was. So a hub that is off for 8 hours every night
frees an amount after about a day and a half, not after a day. While dosing waits for this, the status says how many hours of running are left.

An emergency stop, switching dosing off, the owner's "off" for the pump, or another dosing pump that starts, ends a dose at once. What has gone in is counted, and the mixing time still has to
pass before the next one. A dose that was cut short is checked afterwards like a whole one. If dosing was off or stopped for longer than
`mixSec`, the correction starts from the beginning: somebody may have changed the water. A pause of only the mixer or a probe does not do that, because with a
mixer on a timer no round and no check would ever be finished. So change the water with dosing switched off, or it may stop and ask.

A change of the plan between doses starts over with mixing. A pump that was taken out is still told to be off for 10 minutes. If a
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
how it ended. Doses by hand and doses that were cut short are in it too. Stops and "continue" are lines of their own. The log also shows in the batch's
grow log as feeding, so that there is one history of the plants.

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
| `calibrated` | `{ ph: time, ec: time }` |
| `byHand` | `{ output: true }` for pumps that somebody switched on by hand, for as long as that holds |
| `restarted` | true on the first call after the hub has started |

| Output | |
|---|---|
| `outputs` | 0 or 1 for every dosing pump, never more than one 1. For 10 minutes also 0 for pumps that were taken out of the plan |
| `status` | `{ phase, text, reminders, next }` for the owner. `next` is the one thing that the correction under way calls for: `acid`, `base`, `ec` or null |
| `events` | lines for the dose log. `ml` of a dose is never less than what came out; with `most`, it is the longest time the limits allow |

# B. The Nutrient Dosing Machine

Read from version 3.11.0 of its plans and programs. That machine has not been built yet either.

It mixes batches and sends them to up to eight crops. It weighs every dose, sets the pH by itself, and has its own limits, alarms and
emergency stop. **The app never doses with it.** It shows what the machine reports, and passes on what the owner asks for.

## The link

The machine's controller talks over a USB cable to its screen computer, which runs `controls/hmi/server.py`. That
program answers only on that computer itself (`127.0.0.1:8080`): `GET /state` gives the state, `POST` takes one request. The cable has room for one program.

So the link is a small program on the screen computer that asks `/state` every few seconds and sends the result through the app's signed
hardware link. Nothing on the machine has to change, and nobody can reach the machine from the network.

## Requests

Only these two exist in the app. Everything else, such as confirming an alarm, is done at the machine.

| Request | Line to the machine | When |
|---|---|---|
| strength goal of a crop | `ec CROP VALUE` | the machine waits (`IDLE`), and the value is between 0.5 and the crop's own limit |
| send this crop a batch now | `sendnow CROP` | the machine waits **without any message or alarm**, and the crop is switched on, not blocked, below its daily limit, and has no sensor kit |

"Any message" has one exception: "Zone link lost", because crops without a sensor kit always show it. "Below its daily limit" means that at least 7 L are
left: the machine lets a batch of 12 L pass the limit by at most 6 L, and it rounds what it reports. "No sensor kit" looks the same as a kit that does not
answer. So the app also asks the owner to confirm that the tank has room for a whole batch.

The machine **remembers** `sendnow`. In its simulator, with an overdue calibration, nothing happened for two hours, and the batch came as soon as the
calibration was renewed. That is why no message may be open, and why the app tells the owner that a request it sent cannot be taken back.

Neither is sent if the machine's state is older than 10 seconds (its own `age` and the time since it was read), within 10 minutes of the last request, while the app's emergency stop is on, or while the machine has a critical
alarm or says that a recipe has changed by itself. The owner confirms each request. The machine checks it again and may refuse
without an answer, so the app calls a request done only when the machine's own state shows it.

**Never sent, and why:**

- `ack` confirms an alarm. Someone has to look first.
- `zone CROP 0` and `1` switch an outlet. **Switching an outlet off also clears its lockout** in the machine's program, so off and on again
  would send solution to a crop that was blocked for a leak.
- calibration, set-up, cleaning, wand, parking, safety test: they need a person beside the machine.

## Three things to know

1. **The app's emergency stop does not stop this machine.** It has no request for that. Use its red button. The app has to say so next to
   its own stop button.
2. **Requests wait for a person at the screen.** The machine's screen has a code, and it takes changes only while unlocked. The app does
   not ask for this code: unlocking from afar would also unlock the screen for whoever stands there. So a request works only in the 10
   minutes after someone used the screen. Each accepted request also keeps the screen unlocked for 10 more minutes. That is why the app waits
   longer than that between two requests: they can never keep it open by themselves. Otherwise the app says so and forgets the request. If this is too strict, the machine's own program needs a
   second, protected way in. That is a change to the machine, for its owner to decide.
3. **Its strength is not the tank's EC.** The machine's goal is the EC **on top of** the source water. The app asks for the source water's EC and
   subtracts it: a target of 1.8 with water of 0.4 is a goal of 1.4. The pH goal of each crop is fixed in the machine's
   program and is not reported, so the app cannot check it against the batch's range.

# Simulation

`server/dosing-sim.js` is a pretend tank: water with alkalinity, so that acid does little at first and then a lot; doses that take
time to mix; slow probes; and plants that use up nutrients. Its numbers are made up to be plausible, not measured. It can also break: a stuck
pump, an empty bottle, a wrong or frozen probe. It is good for testing the rules, not for finding doses for a real tank.

# Not decided yet

- filling and draining water by itself, for EC that is too high. It risks a flood and is left out on purpose.
