# Checks for the ages of readings

Independent checks for the pull request that shows how old each reading is. They are not part of the app, and this branch is not meant to be merged. Everything is simulated: a pretend MQTT server, pretend devices and a pretend controller, all on 127.0.0.1. No real device is touched.

You need Linux, macOS or Windows, Node 26 and Python 3. Nothing has to be installed. The scripts ran on Windows; the versions here were made portable afterwards and have not run on Linux yet. If a script itself breaks there, repair the script and do not count it as a fault of the app.

## Get ready

`SHA` is the commit to test. The second checkout only supplies starter projects.

    git worktree add ../under-test SHA
    git worktree add ../starter b73edd2
    export APP=$(realpath ../under-test) STARTER=$(realpath ../starter)
    cd tools/age-checks

## 1. An output switched on at the device itself: `aged.mjs`

    node --test aged.mjs

28 tests, all must pass. The limit is 30 s; reports come every 2 s.

- Six ways to report "on" (from now; an age that grows; always 3 s old; age unknown; now and then from now; first old, later unknown). For each: "off" is sent within 8 s after the limit, is said again at least 3 times in 60 s, and an "on" by the owner gets status 409.
- Each of the six, followed by an "off" that is 5 minutes old, of unknown age, or from just before it was switched on: it must not count as stopped. Only an "off" from now ends the repeats.
- The owner presses "off" and only an old "off" comes back: sent at least 4 times in 60 s.
- A confirmed "off" counts, and a later "on" at the device is stopped again.
- Reports stop altogether after an old "on": "off" is still sent in time.
- Emergency stop after an old "on": "off" is sent.

## 2. The MQTT server really freezes: `held.py`

    python3 held.py "$APP" run

30 tries, 20 at a time, about 3 minutes. The server's process is frozen while a device goes on sending for half of that time. The program prints, for each length, how much older a reading was than the program said.

- 12, 20 and 40 s: at most 2 s in every try. Commit 8b76a9e gave 0.
- 6 and 9 s: up to about 5 s is the described limit. Commit 8b76a9e gave at most 4 and 5 s.
- "ages known again at the end" must be 6 for each length.
- If it stops with "age not known before the freeze", the try proves nothing. Repeat it.

## 3. Seven cases with the whole chain: `readings.mjs`

    node readings.mjs /tmp/ages-1
    python3 summary.py /tmp/ages-1

About 20 minutes. Use a new folder each time. One case alone: `node readings.mjs /tmp/ages-2 ownerRestart`. The value of each pretend reading is the time when it was measured, so its real age is always known. `summary.py` must end with 0 and say: all seven cases, to the end, 55 checks, 0 failed. Commit 8b76a9e sent readings at most 2.7 s older than it said.

| Case | What happens | What must come out |
| --- | --- | --- |
| `pickedSilent` | Three kinds of device and a secret address fall silent for 75 s | Each old reading keeps its own time within 6 s, or says that its age is unknown; all come back |
| `mqttFrozen` | The MQTT server is there but says nothing, while the plug is on | "Off" is still answered; afterwards the plug is off and the readings are back |
| `homeOften` | The program at home is frozen for 7 s, killed and started, four times, while one device dies | Nothing goes out more than 3.5 s older than said; the dead device keeps its own time |
| `ownerRestart` | The program at home restarts and finds a kept reading of a dead device | Its age is unknown; it is not in the history, raises no alert, and a condition refuses "on" with status 409; the others keep their own time; all are back within 150 s |
| `homeAsleep` | The program at home stands still for 3, 7, 12 and 45 s | Nothing goes out more than 3.5 s older than said; the readings are back within 60 s |
| `mqttOldState` | The MQTT server restarts with what it had kept, one device is dead | The old reading keeps its own time, or its age is unknown |
| `ownerSilent` | A device behind a bridge falls silent, with an alert and a condition on it | The page has the real age, or none; the condition refuses "on" with status 409 |

After every case: nothing of a sensor that was not picked is kept or in the history, and nothing else was sent to the hub.

A busy computer can make a check late. Repeat a failed case alone before you call it a fault, and say so in the result.

## Not covered

Real devices, a real MQTT server such as Mosquitto, a real sleep of the computer, and the project's own tests, which run apart from these.
