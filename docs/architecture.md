# How the app is put together

For people who want to change the app. What each file does is written at its top, the list of files
is in the [README](../README.md#project-layout), and the security rules are in
[SECURITY.md](../SECURITY.md).

## The parts

```
 browser ──── /api/…, live view ────┐
 Claude or ChatGPT ── /mcp, OAuth ──┤   hub (server/)          data folder
 equipment ── /api/in/<secret> ─────┤
 controller ── /api/node/v1/sync ───┴── one Node process ───── SQLite, photos, key, backups
```

- **The hub** is one Node.js process without dependencies. It serves the page, answers the browser,
  the AI agents and the controllers, and runs the simulator.
- **The page** (`public/`) is plain JavaScript modules, sent as they are. There is no build step.
- **Other equipment** sends readings to a secret address. `server/links.js` takes them in, `server/link-format.js` finds the readings in
  almost any message, and the owner picks which ones become sensors. A link can never reach an output.
- **A controller** (`hardware/`) calls the hub every few seconds. The hub never calls a controller, so
  nothing on the network your equipment uses has to be reachable. `devices.py` runs drivers that you approved on the
  controller, `micropython/` does the same on small boards, and `home.py` offers sensors found over MQTT, over Modbus, in your Wi-Fi and in Home Assistant to a hub somewhere else (`eg_sources.py` is where more kinds plug in). The hub never sends code. See
  [DEVICES.md](../hardware/DEVICES.md).

## The way of a request

`server/index.js` does the same steps for every request, in this order:

1. Is the `Host` one of ours? If not, it stops here.
2. A path outside the API is a file from `public/`. The list of files is read once at start-up.
3. Limit the number of requests: per sign-in or trusted browser for the owner, per address for others, with
   agents counted apart. The health check and controller messages are not limited here; accepted
   controller messages have a limit of their own. Then find the route.
4. For the browser: same origin, the app's own header, sign-in, CSRF token and, where the route asks
   for it, a fresh authenticator code.
5. Run the route's `before`, if it has one, which can refuse from the headers alone. Then read the body, up
   to the route's size limit, and run the handler.
6. An `HttpError` becomes its status and a sentence for the user. Any other error is logged with a
   short number, and the user sees only that number.

A route says who may use it:

| `auth` | Who |
|---|---|
| `'session'` | The signed-in owner. Use this unless there is a reason not to. |
| `'sudo'` | The owner, with an authenticator code entered in the last minutes. For anything that changes who or what gets in. |
| `'public'` | The app's own page before the sign-in. |
| `'open'` | Anyone. The handler checks agents' tokens and controllers' signatures itself; the health check and sign-in addresses reveal nothing private. |

`test/access.test.js` holds the list of all routes that work without a sign-in or need a fresh code,
so a route cannot become open by accident. One route asks for the code only in one case, inside the
handler: switching AI control on or off.

## Data

`server/store.js` opens the database. There are two kinds of data in it:

- **Small documents** (projects, sessions, devices, tokens, controllers) are in `col.*`. They are kept in
  memory and written at once. Use `transaction()` when several have to change together.
- **Rows** (readings, hourly summaries, batches, grow log, photos, audit) are ordinary tables, read with SQL.
- **Earlier designs** (`design_changes`) hold what each design change replaced, for "Undo" and the list on the Settings tab. Every
  change of `channels`, `scene` or `guide` has to call `keepBefore()` in `server/design-history.js` in its own transaction, or the
  way back is wrong. They are for the owner's browser only: never give them to an AI connection.

Tables are changed only by adding a numbered upgrade in `server/migrations.js`; the rules are at the
top of that file. The folder also holds `master.key`, which encrypts the few secrets the hub has to be
able to read again. A new kind of file in the data folder has to be added to the backup as well.
`home-network.json` is left out of it on purpose: see `server/home-network.js`.

## Readings and commands

A project is either **simulated** or **live**, and the two never mix: switching cancels the
commands that are waiting, except an "off" on its way to real hardware. The project remembers when it was switched, and that tells which source a single
reading came from, so read the table `samples` only through `fromCurrentSource()` or `was_simulated()`.
Hourly summaries store the source themselves. `server/telemetry.js` handles readings and commands,
`server/history.js` the summaries.

A command from the owner or an agent goes through one function, `queueCommand`. It checks the channel,
its minimum and maximum, that the sender knows whether the project is live, and how many were sent. A
command names the source it is meant for, and one for live hardware is refused without it. The page also
sends when the button was pressed, in the hub's time (`hubClock()` in `server/clock.js`, which counts a sleep of the computer); a press older than 30 seconds, or older than a newer
one, is refused. "Off" is always accepted. An
agent cannot replace a command of the owner that is still on its way, nor switch on what the owner or an emergency stop switched off until that is
confirmed (`owed`, saved with the state of the automation). It does **not** check whether AI
control is on: whoever calls it for an agent has to do that first, as `send_command` in `server/mcp.js` does.

Anything that expires is stored and compared with `lived()` from `server/lived.js`, never with `Date.now()`, because the
hub's date can be changed. To show such a time, use `dateOf()`. Ask `mayClean()` before deleting anything because of its age.
It compares the date with the one saved before, and at the first start after an update from a version that saved none, with the last reading that
does not come alone weeks after all others.

The controller collects the command with its next signed message and confirms it. A command that is not
collected in time expires. **Switching off is different:** an "off" (the channel's safe value) is not
counted, and is sent again until the controller confirms it. After 5 minutes the command itself ends, which the page shows, and a new one takes its place at once. On delivery the limits and AI control are
checked once more. The controller client checks the signature and the age, and has run limits of its own; your
`apply_command()` should check the range again.

## Designs are data

An agent describes a project as JSON: channels, 3D parts, dashboard and guide. `server/schema.js`
checks every field against a list and refuses what it does not know. The page draws the result
itself. Nothing an agent sends is ever run, or put into the page as HTML.

A list of channels from an agent has to name the revision it was made from, or it is refused. What the owner relies on
is in `server/watched.js`: on live hardware an agent can add sensors, but not change those that are there. In Simulation
it can, and the project remembers what the owner had (`watched`), so that the owner is asked before it goes live.

## The page

- `h()` in `public/js/dom.js` makes elements. The browser policy forbids inline scripts, inline
  style text and `innerHTML`, so there is no other way.
- `public/js/api.js` talks to the hub, and asks for a fresh code when the hub wants one.
- Each file in `public/js/views/` is one screen or a large part of one. Those that are not needed at first are loaded
  with `import()` when they are opened.
- A live view is one long answer from the hub (`/api/projects/:id/stream`), which ends when the
  sign-in ends.
- `public/sw.js` keeps one complete version of the app's public files, so the app opens without the hub. It
  never handles API requests. The hub fills in its file list and version at start-up. `public/js/offline.js` keeps the
  last known readings; `pick` lists what may be saved. Controls stay off without the hub, and no press is saved for later.
