# The Nutrient Dosing Machine and its two requests

Read from version 3.11.0 of its plans and programs. That machine has not been built yet either.

It mixes batches and sends them to up to eight zones. It weighs every dose, sets the pH by itself, and has its own limits, alarms and
emergency stop. **The app never doses with it.** It shows what the machine reports, and passes on what the owner asks for.

## The link

**For now, the app only asks the simulated machine that comes with it.** A link to a real one is planned like this, and not built:

The machine's controller talks over a USB cable to its screen computer, which runs `controls/hmi/server.py`. That
program answers only on that computer itself (`127.0.0.1:8080`): `GET /state` gives the state, `POST` takes one request. The cable has room for one program.

So the link is a small program on the screen computer that asks `/state` every few seconds and sends the result through the app's signed
hardware link. Nothing on the machine has to change, and nobody can reach the machine from the network.

## Requests

Only these two exist in the app. Everything else, such as confirming an alarm, is done at the machine.

| Request | Line to the machine | When |
|---|---|---|
| strength goal of a zone | `ec ZONE VALUE` | the machine waits (`IDLE`), and the value is between 0.5 and the zone's own limit |
| send this zone a batch now | `sendnow ZONE` | the machine waits **without any message or alarm**, and the zone is switched on, not blocked, below its daily limit, and has no sensor kit |

"Any message" has one exception: "Zone link lost", because zones without a sensor kit always show it. "Below its daily limit" means that at least 7 L are
left: the machine makes a batch smaller so that it passes the limit by at most 6 L, never makes one of less than 12 L, and rounds what it reports.
A zone without a sensor kit gets 24 L: by itself every 12 hours at the earliest, after the zones that need it, and sooner when asked. "No sensor kit" looks the same as a kit that does not
answer. So the app also asks the owner to confirm that the tank has room for a whole batch.

The machine **remembers** `sendnow`. In its simulator, with an overdue calibration, nothing happened for two hours, and the batch came as soon as the
calibration was renewed. That is why no message may be open, why it must have waited for a minute (some messages come late), and why the app tells the owner that a request it sent cannot be taken back. The request also does not jump the
queue: zones whose tanks the machine can see and that need water go first.

Neither is sent if the machine's state is older than 10 seconds (its own `age` and the time since it was read), within 10 minutes of the last request, while the app's emergency stop is on, or while the machine has a critical
alarm or says that a recipe has changed by itself. The owner confirms each request. The machine checks it again and may refuse
without an answer, so the app calls a request done only when the machine's own state shows it.

**Never sent, and why:**

- `ack` confirms an alarm. Someone has to look first.
- `zone ZONE 0` and `1` switch an outlet. **Switching an outlet off also clears its lockout** in the machine's program, so off and on again
  would send solution to a zone that was blocked for a leak.
- calibration, set-up, cleaning, wand, parking, safety test: they need a person beside the machine.

## Three things to know

1. **The app's emergency stop does not stop this machine.** It has no request for that. Use its red button. The app says so in the head of the
   project, and shows its own stop button only if the project also has outputs that the app itself controls. While that stop is on, it passes on no request.
2. **Requests wait for a person at the screen.** The machine's screen has a code, and it takes changes only while unlocked. The app does
   not ask for this code: unlocking from afar would also unlock the screen for whoever stands there. So a request works only in the 10
   minutes after someone used the screen. Each accepted request also keeps the screen unlocked for 10 more minutes. That is why the app waits
   longer than that between two requests: they can never keep it open by themselves. Otherwise the app says so and forgets the request. If this is too strict, the machine's own program needs a
   second, protected way in. That is a change to the machine, for its owner to decide.
3. **Its strength is not the tank's EC.** The machine's goal is the EC **on top of** the source water. The app says so where the owner enters the goal: a target of 1.8 with water of 0.4 is a goal of 1.4. The pH goal of each zone is fixed in the machine's
   program and is not reported, so the app cannot check it against the batch's range.

