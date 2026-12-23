# How the app is put together

For people who want to change the app. What each file does is written at its top, the list of files
is in the [README](../README.md#project-layout), and the security rules are in
[SECURITY.md](../SECURITY.md).

## The parts

```
 browser ──── /api/…, live view ────┐
 Claude or ChatGPT ── /mcp, OAuth ──┤   hub (server/)          data folder
 controller ── /api/node/v1/sync ───┴── one Node process ───── SQLite, photos, key, backups
```

- **The hub** is one Node.js process without dependencies. It serves the page, answers the browser,
  the AI agents and the controllers, and runs the simulator.
- **The page** (`public/`) is plain JavaScript modules, sent as they are. There is no build step.
- **A controller** (`hardware/`) calls the hub every few seconds. The hub never calls a controller, so
  nothing on the farm's network has to be reachable.

## The way of a request

`server/index.js` does the same steps for every request, in this order:

1. Is the `Host` one of ours? If not, it stops here.
2. A path outside the API is a file from `public/`. The list of files is read once at start-up.
3. Limit the number of requests, per sign-in for the owner and per address for others, then find the route.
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
| `'open'` | Anyone. The handler checks by itself: agents with a token, controllers with a signature. |

`test/access.test.js` holds the list of all routes that work without a sign-in or need a fresh code,
so a route cannot become open by accident. A few routes ask for the code only in some cases, inside the
handler, such as switching on AI control.

## Data

`server/store.js` opens the database. There are two kinds of data in it:

- **Small documents** (projects, sessions, devices, tokens, controllers) are in `col.*`. They are kept in
  memory and written at once. Use `transaction()` when several have to change together.
- **Rows** (readings, hourly summaries, batches, grow log, photos, audit) are ordinary tables, read with SQL.

Tables are changed only by adding a numbered upgrade in `server/migrations.js`; the rules are at the
top of that file. The folder also holds `master.key`, which encrypts the few secrets the hub has to be
able to read again. A new kind of file in the data folder has to be added to the backup as well.

## Readings and commands

A project is either **simulated** or **live**, and the two never mix: switching cancels the
commands that are waiting. The project remembers when it was switched, and that tells which source a single
reading came from, so read the table `samples` only through `fromCurrentSource()` or `was_simulated()`.
Hourly summaries store the source themselves. `server/telemetry.js` handles both.

A command from the owner or an agent goes through one function, `queueCommand`. It checks the channel,
its minimum and maximum, that the sender knows whether the project is live, and how many were sent. An
agent cannot replace a command of the owner that is still on its way. It does **not** check whether AI
control is on: whoever calls it for an agent has to do that first, as `send_command` in `server/mcp.js` does.

The controller collects the command with its next signed message and confirms it. A command that is not
collected in time expires. **Switching off is different:** an "off" (the channel's lowest value) is not
counted, and is sent again until the controller confirms it. On delivery the limits and AI control are
checked once more. The controller client checks the signature and the age, and has run limits of its own; your
`apply_command()` should check the range again.

## Designs are data

An agent describes a project as JSON: channels, 3D parts, dashboard and guide. `server/schema.js`
checks every field against a list and refuses what it does not know. The page draws the result
itself. Nothing an agent sends is ever run, or put into the page as HTML.

## The page

- `h()` in `public/js/dom.js` makes elements. The browser policy forbids inline scripts, inline
  style text and `innerHTML`, so there is no other way.
- `public/js/api.js` talks to the hub, and asks for a fresh code when the hub wants one.
- Each file in `public/js/views/` is one screen or a large part of one. Those that are not needed at first are loaded
  with `import()` when they are opened.
- A live view is one long answer from the hub (`/api/projects/:id/stream`), which ends when the
  sign-in ends.
