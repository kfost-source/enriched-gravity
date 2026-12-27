# Security

Enriched Gravity connects automated machinery to the internet. The rule it was built under:
**if a feature threatens security, the feature changes.** This document says what is protected,
how, and what is still your job.

## Reporting a problem

Please report vulnerabilities privately to the maintainer of the copy you got this from (for
example through the repository's private security advisory form), not in a public issue.

## What we are protecting against

| Threat | Main defences |
|---|---|
| Someone on the internet finds the hub | Nothing useful without signing in; no sign-up; setup closes after the first owner; rate limits; `noindex`. |
| Stolen or guessed password | Authenticator code required on every sign-in; scrypt password hashing; sign-in rate limits, with a separate allowance for each trusted browser so that strangers cannot use up yours (behind a proxy, set `EG_TRUST_PROXY=1`, or everybody counts as one address). |
| Stolen password **and** authenticator code | Trusted-device list: a new browser stays locked out until approved from a device already trusted. |
| Malicious web page in another tab (CSRF, clickjacking, DNS rebinding) | `SameSite=Strict` cookies, Origin and `Sec-Fetch-Site` checks, a CSRF token header, `Host` allow-list, framing forbidden. |
| Script injection (XSS), including through AI-written designs | Strict Content-Security-Policy with Trusted Types, no `innerHTML` anywhere, designs are data validated against an allow-list. |
| A confused or hostile AI agent | Scoped tokens, no code execution, validated declarative designs, hardware control off by default and double-gated, everything audited. |
| Forged or replayed traffic to or from a controller | Per-node keys, HMAC-signed requests and replies, timestamps and one-time nonces, short command lifetime, range checks. |
| Eavesdropping or tampering on the wire | HTTPS required for any non-loopback address; HSTS; the node client verifies certificates. |
| Theft of the database file | Password is hashed (scrypt); tokens and device secrets are stored as SHA-256 hashes; authenticator secret and node keys are encrypted (AES-256-GCM) with a master key kept outside the database. |

Out of scope: a compromised server operating system or reverse proxy, a compromised trusted
device, physical access to controllers, and denial of service at the network level.

## One owner, approved devices

- **First run.** The server prints a one-time setup token to its console and to
  `data/setup-token.txt` (owner-only permissions). Only someone with access to the server can
  claim the instance. The token uses no look-alike characters, ignores case and dashes, and
  stays the same across restarts until it is used. After the owner account exists, setup is
  closed for good.
- **Password.** 12 to 256 characters, hashed with scrypt (N = 2^17, r = 8, p = 1) and a
  per-password salt. Common and username-derived passwords are refused.
- **Second factor, always.** A TOTP authenticator code (RFC 6238) is required at every sign-in.
  The secret is 160 random bits from the operating system's generator, created fresh for each
  setup attempt and stored encrypted. The enrolment QR code is drawn in the browser by the
  hub's own encoder (`public/js/qr.js`): no image service, no network request.
  Each code works once (replay protection). Ten single-use recovery codes are issued at setup
  and can be regenerated.
- **Another authenticator.** Replacing it on the Security page takes the password and a code from the present one or an unused
  recovery code. Being signed in is not enough. The new one counts once it has shown a code; until then the old one does. Then
  the old one and its recovery codes stop working, there are ten new codes, all other sign-ins end, and devices that wait for approval
  have to ask again. AI connections and controllers stay connected. **If you have neither the authenticator nor a recovery code,
  you cannot sign in any more,** and nobody can let you in: keep the recovery codes where you will find them without your phone.
- **Trusted devices.** Each browser gets a random device token in an HttpOnly cookie; the hub
  stores only its hash. Signing in on an unknown browser with the correct password and code
  creates a *pending* device and shows a short approval code. It becomes trusted only when you
  type that code on a device that is already trusted (five attempts, 15 minutes). A recovery
  code also approves the device it is used on, so you can get in without your phone or your other devices, as long as you have one left.
  Devices can be renamed and revoked; revoking ends their sign-ins immediately.
  Signing in gives the browser a new token. The one before still names the browser, without opening anything, until the new one was used,
  because an answer can get lost on its way.
- **Sign-in limits.** 10 attempts in 15 minutes for each trusted browser, and for each place without one: an IPv4 address, or an
  IPv6 network (/64). New browsers share 120 attempts an hour, except in a place where the owner has a sign-in that has not
  ended. On a new browser, attempts with an unused recovery code count for neither: each code has 10 an hour, so whoever finds one cannot guess the
  password with it. Once the other attempts are used up, a different answer can tell whoever has such a code, or is in such a place, that it is one.
- **Sessions.** Random 256-bit identifiers stored hashed on the server, bound to the device,
  ended after 8 hours idle or 14 days (configurable). Refreshes a page makes by itself do not count as activity. Signing in on several devices at once is
  supported; each sign-in is listed and can be ended individually. Sessions, codes and tokens end by the time
  that has passed, not by the date alone, so setting the hub's clock back does not extend them. If that is done while the hub is
  off, the time it was off is not known: up to as much as the clock was set back may not be counted, but at least a minute is.
- **Step-up.** Anything that changes who or what can reach your systems (new access tokens,
  approving a connector, creating or removing node keys, pairing windows, enabling AI control,
  password and recovery-code changes (replacing the authenticator always asks for more, see above), device approval and removal, deleting a project, confirming a doubtful date of the hub) needs an authenticator code from the last
  10 minutes.
- **Audit trail.** Sign-ins, failures, device changes, connections, design updates, agent tool
  calls and commands are recorded with time, actor and address, and shown on the Security page.

## Test mode is a separate program

`npm run test-mode` opens the app without a sign-in, for development. The server contains no
bypass, so no setting, header or address can switch one on in the normal start. Test mode is a
separate program (`tools/test-mode.js`) that starts the ordinary server on an empty temporary
folder, completes the ordinary setup itself, and relays the browser to it as that temporary owner.

- It listens on `127.0.0.1` only and refuses to start when any hub setting (address, HTTPS, proxy,
  data folder, key) or `NODE_ENV=production` is present.
- The hub behind it still checks `Host`, `Origin`, cross-site requests and CSRF tokens.
- Live hardware, node keys and paid AI requests are refused.
- It drops browser cookies in both directions, so a real hub's sign-in on the same computer is
  neither read nor replaced.
- Its data is deleted when it closes. If it is killed instead, an `eg-throwaway-…` folder of simulated
  data stays in the system's temporary folder and can be deleted.
- Any program running on the same computer can open it. Do not enter anything real in it.

## Opening without the hub

The app can open when the hub cannot be reached and show the last known readings. Browsers allow
this only over trusted HTTPS or on the hub's own computer.

- **App files.** The offline worker (`public/sw.js`) keeps the public files of one version of the
  app. The hub gives it an exact list with checksums. It never handles API, AI, token or live
  stream requests, so no reply from the hub ends up in its cache. (The page on which you approve an AI
  connection is one of the app's own files too; its address, with what the AI service put in it, is not kept.)
- **Saved readings.** The browser keeps, for each project: its id, name, scale, whether it is
  simulated, how many controllers it has and had online, the twin model with its labels and notes, the channel
  definitions, and the latest value of each channel with its time. It does not keep descriptions,
  briefs, settings, guides, plant records or photos, controller names or keys, tokens, your
  username, or any sign-in secret. Beside them it keeps when they were saved and expire, the clock
  difference with the hub, and the ids of the last sign-ins on this browser, which open nothing.
- **When they are erased.** On sign-out (even if the hub cannot be told), when the hub ends the
  sign-in, when someone else signs in, and when the sign-in would have expired from lack of use.
  "Remove saved readings" on the offline screen erases them at once (they are kept again after the
  hub is back), and a switch on the Security page stops them from being kept.
- **Names of pages.** Every page names its browser window, with the name of the open project. The browser keeps
  these names in its own history, also after sign-out. On a shared computer, delete the history or use a private window.
- **What this does not protect against.** The copy is not encrypted, so anyone who can use that
  browser profile can read it. Expiry is checked when the app is opened. Revoking a lost device
  cannot erase a copy on it while it is out of reach of the hub.
- **Hardware commands are never saved up by the app.** Controls are switched off, "off" included, as
  soon as the app knows the hub is out of reach. When a connection dies without a word, that can take
  up to half a minute, or 10 seconds after a press. "Off" is sent straight away. Any other
  press waits for the answer to the one before it, at most about 10 seconds, and only while the page
  is open and connected; a newer press replaces it. Nothing is sent twice or in the background. Each press carries the time it was made, and the hub refuses one that
  arrives more than 30 seconds later, or after a newer one, except "off". If no answer comes, the app says it does not know
  whether the press was applied, because a slow network can still deliver it within that time. **If you must
  stop something while the hub is out of reach, do it at the equipment.**

## Browser surface

Sent on every response:

```
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:;
    connect-src 'self'; font-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self';
    frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types eg-offline
X-Content-Type-Options: nosniff        X-Frame-Options: DENY
Referrer-Policy: no-referrer           Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Resource-Policy: same-origin
X-Robots-Tag: noindex, nofollow
Permissions-Policy: accelerometer=(), camera=(), geolocation=(), gyroscope=(), microphone=(), payment=(), usb=()
Strict-Transport-Security: max-age=63072000; includeSubDomains      (over HTTPS)
```

(The exact policy string lives in `server/security.js`.)

- No third-party scripts, fonts, styles, analytics or CDNs. Everything is served from the hub.
- No inline scripts or styles and no `eval`. The front end never assigns `innerHTML`; all text
  reaches the page through `textContent`, and Trusted Types makes the browser enforce that.
- Exactly one Trusted Types policy may be created, `eg-offline`. It is needed to start the offline
  worker, it returns the fixed address `/sw.js` whatever it is given, and it is created once as the
  app loads, after which its name cannot be used again (`public/js/offline.js`).
- Cookies are `HttpOnly`, `SameSite=Strict`, `Secure`, with the `__Host-` prefix over HTTPS.
- State-changing requests must be same-origin (`Origin` and `Sec-Fetch-Site` checked), carry a
  custom header that plain HTML forms cannot send, and a per-session CSRF token.
- The `Host` header must match the configured address (HTTP 421 otherwise), which defeats DNS
  rebinding.
- Static files are served from an exact allow-list built at start-up, so path traversal has
  nothing to traverse. Request bodies are size-limited and JSON only (plus form encoding on the
  OAuth token endpoint, as the standard requires), with slow-request timeouts.
- Requests are limited per sign-in or trusted browser for the owner, and per address for everybody
  else, with agents counted apart. So neither an agent nor a stranger can use up the allowance you need
  to switch something off, even from the same address. Only a browser that is not trusted yet shares it.
  Accepted requests from controllers are limited one by one. App files, the health check and refused
  controller requests are not limited: they cost little.
- Further rate limits apply per address (first setup, pairing, tokens and connecting an app: per IPv6 network) and per action (sign-in, step-up, approval codes, tokens,
  agent calls, commands, node sync).

## AI agents

The original idea was that an AI model writes the code for a 2D/3D model and sends it to the
page. Running AI-written (or attacker-influenced) code in a page that can drive pumps and valves
is exactly the kind of feature that had to change. Instead:

- Agents send a **declarative design**: a list of typed objects with positions, sizes, colours
  and bindings, a list of channels, and guide steps as plain text.
- `server/schema.js` validates every field against an allow-list: known object types only,
  numeric ranges, `#rrggbb` colours, lowercase ids, length and count limits. Unknown fields are
  rejected, not ignored. There is no field that takes a URL, HTML, a script or an image.
- The hub's own renderer draws the result. Labels are rendered as text.
- Access is by bearer token with scopes `read`, `design`, `control`. Tokens are stored hashed,
  shown once, expire, and can be revoked. OAuth access tokens last one hour; refresh tokens
  rotate on every use, and reuse of an old one revokes the whole connection. One exception, for an
  answer lost on the way: the token used last is accepted once more within a minute, for the same
  app, while nobody has used the tokens that replaced it. Those stop working.
- An app must return to exactly the address it registered. Only for a program on your own computer
  (`localhost`, `127.0.0.1`, `[::1]`) may the port differ, because it gets another one each time.
- OAuth client registration is closed except during a 10-minute pairing window that you open,
  redirect addresses must be HTTPS (or loopback), PKCE (S256) is mandatory, authorization codes
  are single-use, and consent happens on a trusted device after a step-up. The consent screen
  leaves Control unticked even if the app asked for it, and the hub never suggests it.
- **Claude and ChatGPT get the same tools, permissions and limits.** A pairing window opened with
  *Connect Claude* or *Connect ChatGPT* accepts only that service's published return address; the
  general window (*Another app*) accepts any. An app that is not connected can neither register
  nor ask for your approval outside a matching window. Every window closes after the first
  completed connection.
- **Names are not trusted.** A sign-in is labelled "Claude" or "ChatGPT" (consent screen, audit
  trail, designs) only when its return address is exactly the one that service documents
  (`server/agents.js`). Any other sign-in is recorded as "Other app: ...". The label shows which
  *service* receives access, not whose account there: approve only what you started yourself.
- **Grants are bound to this hub.** A `resource` parameter naming any other address is refused at
  consent, at the token endpoint and on refresh (RFC 8707), and sign-ins stop working if the hub's
  address changes. (Access tokens you create by hand are not tied to an address.) Every answer to an app names the hub as issuer (`iss`, RFC 9207), so an app
  connected to several servers cannot be tricked into sending a code to the wrong one.
- Revoking ends access at once, including an approval the app has not used yet. The app's registration (an id, a name and a return address; no
  secret) is kept for 90 days so ChatGPT can come back without being set up again, but coming
  back needs a new pairing window and your approval, exactly like a new app.
- The hub does not fetch client ID metadata documents. Both services also support registration,
  and this way an unauthenticated request can never make the hub call another server.
- Tools carry read-only or destructive hints and the permissions they need, so the agent's own app
  can ask you before a change. These hints are advice to the app; the hub enforces the permissions
  itself on every call.
- `send_command` needs the `control` scope **and** the project's *Let AI agents send commands*
  switch, which is off by default and needs a step-up to turn on. Values outside a channel's
  range are refused.
- **In-app brainstorming** is off by default for both services and has no tools: it cannot read or
  change projects or hardware. It runs only for the signed-in owner, 40 messages an hour. The key
  (`EG_OPENAI_API_KEY`, or the Anthropic credentials) is read from the server's environment, and
  is never stored, logged or sent to the browser. What you type and your draft go to the service
  you pick, and nowhere else.
- Agents cannot read passwords, authenticator secrets, device tokens or node keys through any
  tool, and the design guide tells them never to ask you for one.
- Text from an agent (labels, notes, guide steps) is displayed to you; treat it like any text
  written by a third party.
- **An agent cannot change what an output allows while AI control is on, or while the project uses live hardware.** It cannot add or remove
  an output or change its name, type, unit, min, max, step or number of decimals, so it can neither widen a limit nor take away your way
  to switch something off, and your controls keep the names you know. It can still name sensors and groups. Only the owner can, directly or by switching to Simulation, with AI
  control off, for a redesign. Switching it back on needs an authenticator code and accepts the limits as they are
  then, so the app lists them first.

## Equipment that sends readings

- A **secret address** (`/api/in/…`) holds 256 random bits and belongs to one project. The hub stores only its SHA-256 hash and shows the address once.
  Making, renewing and removing one needs a fresh authenticator code, and the old one stops working at once.
- Whoever has the address can send readings to it, true or false ones, and nothing more. It cannot read anything, add a sensor or reach an
  output. The owner picks which readings are shown. **So do not let a rule switch anything dangerous because of such a reading alone.**
- Names and values are treated as outside text: cleaned, cut, and at most 200 for each link. A link takes 300 messages a minute of up to 64 KB. Requests with
  a wrong address use an allowance of their own, so they cannot lock the owner out.
- The hub's own log never holds the address. The Caddy set up by `deploy/` leaves addresses out of its log as well. If you use another
  proxy, see to that yourself.
- A **pairing code** for a program at the equipment has 12 characters, works once, for 10 minutes, and is kept only in memory. Each address (or IPv6 network) on the
  internet has 10 tries, and after 100 wrong ones altogether all codes end. The program then gets a key like any controller.
- Such a program tells the hub the names of the sensors it found, never their readings, until the owner picks some. It cannot offer an output.

### In a container

- The hub runs as an ordinary user, without extra rights, and can write only to its data. Only Caddy can be reached from outside.
- Who can control Docker on that server can read everything of the hub. So can its provider, in principle.

## Plant tracking (optional)

- Batches and the grow log are reachable only by the signed-in owner on a trusted device
  (`/api/projects/<id>/batches` and `/log`). Changes need the same-origin and CSRF checks like
  every other write. AI connections have no tool that reads or changes them.
- Every field is checked on the server: known kinds only, numeric ranges, length and count
  limits (200 batches and 50,000 log entries per project). Text is shown as text, never as markup.
- Deleting a project deletes its batches and log, in the same step.

### Photos

An uploaded photo (`/api/projects/<id>/batches/<batch>/photos`) is treated as untrusted:

- **Same checks as any write**: signed-in owner, same origin, CSRF token, JSON body. This route
  accepts up to 6 MB; the limits of other routes are unchanged. At most 60 uploads a minute.
- **Rebuilt, not trusted.** The browser redraws the photo before sending it. The hub then accepts
  only JPEG and writes a new file from the parts needed to draw it. Every metadata section
  (location, camera details, comments, embedded previews) and anything after the end of the
  picture is left out, also when something other than the app sends it. The hub never decodes
  the picture, so there is no image library to attack.
- **Limits**: 4 MB and 4,096 pixels a side, 1,000 photos per project, and no upload when less than
  500 MB of disk space is left.
- **Stored** in `data/photos` under random names chosen by the hub; no name or path from the
  sender is used. Files are not encrypted, so protect `data/` like the database.
- **Shown** only to the signed-in owner, always as `image/jpeg` with `nosniff`. A browser may keep
  a copy, but has to ask the hub, signed in, before using it again after a reload.
- Deleting a photo or a batch removes the files at once, deleting a project within a minute, or
  as soon as no other program has them open. Files the database does not know are left alone, for
  example after restoring an older backup: remove those from `data/photos` by hand.

### Log and health check

- The log never gets passwords, codes, keys, request contents or full addresses. As a second line of
  defence, anything that looks like one of the hub's own keys, tokens, setup tokens or recovery codes, written
  the way the hub shows them, is blanked, and control
  characters are removed so that nobody can fake a line.
- The one exception is the setup token, shown in the terminal until the hub has an owner. With
  `EG_LOG=json` it is left out as well.
- `/api/health` is open to anyone who can reach the hub. It gives one word: no version, no reason. Its
  answer is worked out at most once in 5 seconds.

### Backups

- **Encrypted** with AES-256-GCM under a key made from the passphrase with scrypt (128 MB of memory per
  guess) and a new random salt for each file. Only the date, the app version and the key settings can
  be read without the passphrase. A changed, cut or reordered file is refused.
- **Everything is in it**, including the master key, so its passphrase protects as much as your sign-in
  does. The passphrase is never stored, logged or taken from the command line.
- In the app, making, downloading, deleting and restoring each need a fresh authenticator code and are
  written to the audit log. Making, downloading and restoring need your password as well, so an unlocked
  browser is not enough to take everything, or to replace it with a backup made by somebody else. At most 10 passphrases are tried per minute. The command line needs no code
  and logs only restores: whoever can run it can already read `data/`.
- While a backup is made or checked, a copy of its content is in `data/`, with the same owner-only
  permissions. If the hub is cut off in the middle, the next start removes that copy (one from the command
  line after a day).
- **A restore** is unpacked and checked beside the current data: only file names the app knows, a whole
  database, a matching key, no newer version. The swap happens before the hub opens anything, and an
  interrupted one is finished by the next start. The old data is kept, never overwritten.
  One program at a time does this. They agree on it through the empty file `restore.lock` in the data folder, so leave it
  there. On Windows, every account that restores or runs the hub needs the right to change that file. With the right to
  read only, two programs would not notice each other.
- **After a restore**, and after undoing one, all sign-ins and agent connections have ended, so one that was removed since the
  backup cannot return. Devices in both the backup and the data it replaces keep their current state,
  so a revoked one stays revoked (not if the replaced database is too damaged to read; the log of the hub says so then). The device used for a restore in the app stays trusted. A secret
  address for readings that was removed or renewed since the backup does not work again, with the same exception. Controllers, the password, the authenticator, recovery codes and other devices are as they were then: check them. If you replaced an authenticator because somebody else may have it, replace it again after restoring a backup from before.
- **Automation is off** after a restore, limits are those of the backup, and an emergency stop stays on if it was on in the backup or
  just before the restore. Today's running times stay, and real outputs that run are still put to rest where the restored project
  uses Simulation or describes them differently. If the data being replaced is too damaged to read, the hub cannot know about
  a stop in it and says so in its log.

### Installed as a service

- `tools/service.js` needs administrator rights, the hub does not. The hub runs as a user of its own on Linux (`DynamicUser`, no capabilities unless its
  port is below 1024, read-only system, no home folders) and as LOCAL SERVICE on Windows. It cannot change its program or its settings.
- LOCAL SERVICE is shared with some of Windows' own services. They could read the hub's data. On Linux nobody but root can.
- The installer runs the files in its folder with administrator rights. So use a folder that only you can write to, and look at where you got it.
- Going back after an update uses the database from before it. Sign-ins and agent connections in it end, and which browsers are trusted stays as it is now.
  But a password or authenticator you changed since is the old one again, so change it once more.
- Going back also keeps an emergency stop on, and leaves schedules and rules off. After an update that did not work, a stop that was pressed while it was
  tried stays on, too. If the newer database cannot be read, every project with outputs is stopped. A version from before schedules and limits (database
  version 4 or lower) has no emergency stop, so it cannot keep one. The installer says so. The time that outputs ran meanwhile counts toward their limits.
- What the service reports back is not trusted: the installer takes only a version, a file name and a reason from it.
- An update never opens a port or changes who can reach the hub. The settings can hold secrets, so only administrators and the hub can read them.
- The first setup token is in the log, as with a normal start. It stops working once the owner account exists.

### History and downloads

- `/api/projects/<id>/summary` and `/export` only read, and only for the signed-in owner from the
  app's own pages. Each download is written to the audit log; at most 10 start per minute.
- In CSV files, text that a spreadsheet would run as a formula gets a leading apostrophe.
- Hourly summaries are kept for five years, longer than "Keep history for" in the project
  settings, which covers single readings. Deleting a project deletes its summaries too.

## Requests to the Nutrient Dosing Machine

| Route (under `/api/projects/:id`) | Needs |
|---|---|
| `GET machine` | signed-in owner |
| `POST machine/request` | signed-in owner and an authenticator code |

- **Only two requests exist**: another EC goal for a zone, and a batch for a zone without a sensor kit. The hub builds the line itself from a checked
  number, so no other text can reach the machine. [docs/machine.md](docs/machine.md) says when each is refused, and what is never sent.
- **Only the simulated machine can be asked.** In a project with live hardware the request is refused.
- **AI connections** have no tool for it.
- **The app cannot stop the machine.** Its page says so. While the emergency stop of the project is on, no request is passed on.

## Dosing

Small pumps that keep the pH and EC of a tank in range, in Simulation only. [docs/dosing.md](docs/dosing.md) has the rules.

| Route (under `/api/projects/:id`) | Needs |
|---|---|
| `GET dosing`, `POST dosing/preview`, `POST dosing/off` | signed-in owner |
| `PUT dosing`, `POST dosing/on`, `POST dosing/continue`, `POST dosing/calibrations` | signed-in owner and an authenticator code |

- **It has no way of its own to an output.** It only wishes for a pump to run, and that wish is treated like one of a schedule: the emergency
  stop, limits, conditions and the owner's hand come first.
- **Refused without limits.** Every pump needs a longest run, a longest time per day and conditions on the mixer and the level. If one of
  them, or a channel that it uses, changes afterwards, dosing switches itself off until the next preview. The page sets these limits, and lists every limit that would get weaker before it saves. No output has both a dosing plan and a schedule or rule.
- **It can only be switched on** after a preview of exactly this plan and these limits. It is off after a restored backup, a press of the emergency stop or a
  change to live hardware, and what was given in the last 24 hours still counts.
- **The state is saved before a pump is told to run.** If that fails, there is no dose. When nobody knows how much was given, the most it could be is counted.
- **AI connections** can read the plan, the state and the log with `get_dosing`. They cannot change the plan, switch it on, continue after a stop, or command
  a pump of the plan, also not where the owner allows AI control. They may switch one off, but never shorten an "off" of the owner.
- **A new design is no command.** Simulated outputs keep their value when the channels change, and a dosing pump always starts off. An agent cannot change what an output with limits, a dosing pump or the mixer starts with.

## Messages outside the app

- **Off until the owner sets it up.** Adding, changing, testing, switching on and removing a place needs an authenticator code and is in the audit
  log. Switching off needs only the sign-in. AI connections and controllers have no way to read or change any of it.
- **What leaves the hub:** by default, that something needs attention and the names of the projects. The kind of alert, and readings, only if the owner
  chooses them. Never a link, the hub's address, or a key other than the topic or token of that server itself, or the user name and password of the mailbox. The server sees the
  internet address that the message comes from. The public ntfy.sh can read what is sent there, and so can anybody who knows the topic.
- **Not a way into the network.** The hub looks a name up, checks every address it leads to, and connects to exactly those. If the computer does not find a name at once, the hub also asks
  the name server itself. If that has no answer, or one that is not allowed, it goes by the address that worked last, for a day at most. Each is checked in the same way, each time. A place is only saved with an address found just then. An address in a private
  network works only after the owner has confirmed it, and stops working when the name leads elsewhere. This computer itself (each of its addresses, on every port), link-local
  addresses and names that lead into the own network and to the internet at once are always refused. A public IPv6 address counts as the internet, also when the
  computer that has it stands in your home: it needs no confirmation, but HTTPS with a valid certificate. On the internet, only HTTPS with a valid certificate. No redirect is followed, and the page never
  shows an answer: only whether the message was delivered, and if not, a short reason in the hub's own words.
- **E-mail** goes out through the owner's own mailbox, on port 465 only: encrypted from the first byte, with a valid certificate, or the server is told nothing, not even the user name.
  The mail server is looked up and checked like any other place. An address, user name or password with a line break is refused, and the text is encoded, so nothing in it can become a command,
  a header or a second recipient. The subject says only what kind of message it is. The hub greets the server without its name. The password and both addresses are encrypted; the page shows
  the owner where the mail goes, but never the password. It can open the mailbox, so use an app password, or a mailbox made for this. If the server refuses the
  password, an open stop is tried only every 30 minutes after the first tries, which makes it less likely that the provider locks the mailbox. A new stop, or a restart of the hub, begins with the first tries again. Both providers can read the mail.
- **Topic, token and the whole address** (for a webhook, its path can be a secret) are encrypted like other secrets, and not shown again. The name and port of the server, and
  the addresses in the own network that the owner confirmed, are not: they are in the database, the audit log, the log and the file `notified`, and the page shows the name. They are part of a backup; after a restore every place is off until the owner
  switches it on.
- **No links, no line breaks, no hidden characters:** names and reasons in a message can come from an AI connection or a controller, so they are made harmless first.
- **An emergency stop comes first.** Messages about one have a queue of their own, which shares no try and no limit with other alerts. While a stop is on, and the owner has not
  acknowledged or snoozed it, its message is tried until it arrives: every 5 minutes after the first tries, or every 15 if the server takes it and does not answer. Then it can arrive more
  than once. There is a minute or more between two tries, except that a stop which the hub pressed itself is sent at once, or as soon as a message on its way has ended. A stop that is released and pressed again is a new one. Each place is on its own: one that cannot be found holds up no other. If the hub cannot write into its database, for example because the disk is full, no other alert opens, and no message about one is sent. An alert about a stop does open, and is told and saved as soon as that works. A message names at most 8 stops, and the others follow in the next.
- **No flood of other alerts:** each once, unless something goes wrong. If a server takes a message and does not answer, or a proxy reports this (504), an alert is given up after five tries
  and an hour, and the app shows that messages do not arrive. The `id` for a webhook, and the Message-ID of an e-mail, stay the same as long as the hub runs. After any other error it is
  tried again for as long as the alert is open, soon every hour only, also when a proxy reports an error for a message that did arrive. That an alert is over is tried for about a day.
  20 messages, or tries that reached the server, an hour at most for each place, also over a restart. There are 10 more for an alert that was not sent within the last hour, and 5 of them also
  for a dosing pump that runs although it should be off.
- **After a restart**, nothing is sent twice, except an emergency stop if the hub cannot be sure that it is the one it told you about. What was sent is written down in the file `notified` in the data folder, so that an update that is undone, or an older copy
  of the database, does not send it again.

## Automation

Schedules, rules and limits for outputs. [docs/automation.md](docs/automation.md) has the exact meaning of each.

| Route (under `/api/projects/:id`) | Needs |
|---|---|
| `GET automation`, `POST automation/preview`, `POST automation/off`, `POST automation/manual`, `POST stop` | signed-in owner |
| `PUT automation` | signed-in owner; an authenticator code if a limit gets weaker |
| `POST automation/on`, `POST automation/reset`, `POST stop/release` | signed-in owner and an authenticator code |

- **Off by default.** It can only be switched on after a preview of exactly these settings, and in Simulation only. It switches
  itself off when the settings, a channel it uses or the data source change.
- **Every command passes the same check**, from the owner, an AI connection or a schedule: when it is given, and again just
  before it is delivered to a controller. Limits and the emergency stop therefore hold for all of them. Setting an output to its safe value is
  always allowed and skips the limit on the number of commands. For the signed-in owner, that and the emergency stop also skip
  the limit on requests per address.
- **AI connections** have no tool to read or change automation, to switch it on or off, or to release the emergency stop. Nor can a
  redesign get around them: an AI cannot add, remove or change outputs while the emergency stop is on or the project uses live
  hardware, nor outputs that have limits, nor the sensors their conditions depend on. The owner cannot either while the stop is on, while a real output
  runs, or if the limits would no longer fit. Any other redesign of a channel in use switches automation off.
- **The emergency stop** needs no code to press, survives a restart, and starts nothing when released. If it cannot be
  saved, for example on a full disk, it holds all the same, the page says so, and the hub keeps trying to save it.
- **Saved means on the disk.** The hub answers a change only after the system reports it as written, so a power cut does not take it
  back: the emergency stop, an "off", limits, running times, passwords, codes, devices and connections. Readings, the entries for
  what an agent only read, when a controller or a sign-in was last used, hourly averages and what the hub notes about alerts do not wait: a power cut can lose the last of them.
  On a full disk, an "off" and the emergency stop are answered although they could not be saved, because they have to work at once. A disk or memory card that reports writes too early can
  still lose more. This was checked by the setting in force at each change, not by cutting the power.
- **Commands to switch off** go out with every sync until the controller confirms them, for at most 5 minutes. After that, the hub begins
  again for an output that it knows to be running, for as long as the hardware does not report the value. Every controller that ran the output has to confirm. If none is known to have it, all of the project's controllers are told. On a full disk, readings
  and commands go on without being written down.
- **Settings that cannot be read** stop the project: only safe values are accepted, and controllers keep the last limits they have. The damaged
  settings are not overwritten until the owner starts over, with an authenticator code.
- **An old or impossible reading** never keeps anything running. This cannot detect a sensor that is wrong but believable.
- Settings are checked field by field, and unknown fields are refused. Sizes are limited: 128 KB, 40 outputs, 50 schedules and rules.
  One preview runs at a time, in short steps, so that it does not hold up the hub.
- The log of what automation did keeps the last 500 entries of a project. Changes of settings, switching on and off, and
  emergency stops are in the audit log.
- **All of this runs on the hub.** If the hub stops, a controller only has its own protection: `fail_safe()` after 5 failed
  syncs, which takes from about 10 seconds to 2½ minutes, and its limits on running time. It is software, and does not replace a float switch, a fuse or a switch that cuts the power.
- **A controller whose computer sleeps protects nothing.** Its program sleeps too, so an output that is on stays on until the computer wakes,
  whatever its limits say and whatever the hub sends. Run controllers on a board or computer that never sleeps.

## Hardware nodes

- **Outbound only.** Controllers call the hub; nothing listens on the network your equipment uses and no
  router ports are opened.
- **Per-node keys**, shown once, stored encrypted on the hub. Removing a node kills its key.
- **Signed both ways.** Each request carries an HMAC-SHA256 over the node id, timestamp, a
  one-time nonce and the body hash. The hub rejects bad signatures, timestamps more than 90
  seconds off and repeated nonces. Each reply is signed over the request nonce and the reply
  body, so a node can tell a real hub from an impostor even if TLS is misconfigured.
- **Commands** are limited to the channel's min/max, expire after 30 seconds if not delivered (an "off" does not),
  are superseded by newer commands for the same channel, and are acknowledged by the node. They
  are checked again on delivery: a lowered limit, or AI control switched off, cancels them.
  A browser can also send when a button was pressed, in hub time. The 30 seconds then count from
  the press, and one that arrives later is refused, so a slow network cannot act on it late.
  A setting that still waits for an earlier one is dropped when the page loses its connection.
  Switching an output off is accepted however late it is, and nothing pressed earlier can undo it.
  It is sent again until the controller confirms it, and for the first 5 minutes no agent can replace it before that.
  After a restart of the hub in between, check the reading of the output: on a full disk, for example, it can get lost.
- **Each command says whether it is meant for the simulation or for live hardware.** If the owner has
  switched since, or a command for live hardware does not say so, it is refused. A page or an AI
  that still believes it is playing with the simulation cannot move anything real. Switching off
  always works.
- **Simulation and live data never mix.** While a project simulates, node readings are ignored
  and nothing designed or set in Simulation reaches the hardware. Controllers keep the limits and safe values that held when
  the project left Live hardware, and if it was never Live they get the emergency stop, with 0 as
  the safe value of every output. The only commands sent put outputs that
  still run back to those safe values. Going to Live hardware is refused during an emergency stop. Switching cancels waiting commands and clears the current values, and
  history shows only samples from the source in use.
- The reference client drops stale commands and never acknowledges a failed one. It calls
  `fail_safe()` on start, on stop, on a sensor or command error, and after repeated failed syncs.
  It ends runs that reach their longest time by itself, also without the hub.
- **Limits on the controller.** The limits and the emergency stop are sent as one set, signed for that
  node. The client keeps it with the signature, checks it again after a restart, and refuses a set that is older, altered,
  for another node or project, or not fully understood. If the saved set is damaged, nothing may run until the
  hub has sent it again. Whoever can read the node key can also forge a set.
- **Setting up a small board** (`hardware/board.py`) happens over its USB cable, on your computer. The Wi-Fi password and the node key are kept
  in memory only, go to the board, and are left out of everything the program prints. It opens only the port you choose, and gives the board the one root
  certificate that it finds for your hub among those your computer trusts. The board's old approval is the first thing it removes and the new one the last it
  writes, after your yes and after every file was checked on the board. Until then the program for the hub touches no pin when the board starts.
  A `boot.py` of your own stays, and so does your own `main.py` until your yes: they run as before. After your yes it goes on only with the board it looked at, by the number of its chip. Anyone who holds the board can read
  the key and the Wi-Fi password: if it is lost, remove its node and change the password.
- **Device drivers are installed on the controller by hand**, never through the hub: there is no
  request that sends code, settings or approvals to a controller. `devices.py run` and the
  MicroPython client run a driver only after you approve it, and a changed file ends the approval.
  `devices.py test` runs a driver's code on a fake device without an approval. Changes to other
  Python modules that a driver uses are not noticed; `approve` names them. No driver is
  confined, so read it before you test or approve it: see [hardware/DEVICES.md](hardware/DEVICES.md).

- **The program at home** (`hardware/home.py`) offers the hub the names of sensors that it finds over MQTT, in your Wi-Fi, over Modbus and in Home Assistant, only after a yes on that
  computer, and sends readings only for the names that the owner added in the app. Whoever controls the hub could therefore read any sensor that was
  offered. They can't reach an output this way: outputs need `devices.json` and its approval on that computer. The pairing code goes only to the
  address that was typed, over HTTPS, and follows no redirect.
- **MQTT.** What devices send is treated as data from outside: descriptions are read, never run, and what is not fully understood is not
  used. Without TLS, the client connects only to addresses on a private network; whoever is on that network can then read the password
  and the messages. Whoever can write to the MQTT server can send false readings and switch its devices past every limit here. A limit
  on an MQTT switch also ends with the network, so the device needs one of its own.
- **Wi-Fi devices without a server.** The program looks for them only after a yes on that computer, and only at private addresses. Each answer is checked
  for the device's own number before it counts or anything is switched. That catches a changed address, not somebody in your network who
  pretends to be the device. Answers have a size and time limit, and no redirect is followed. Passwords stay in `wifi-passwords.json` on that computer. First-generation
  Shelly and Tasmota devices get theirs without encryption, so whoever is on that network can read it. A Shelly says who it is first; a Tasmota with a password can't,
  so another device at its address could get that password once.
- **Home Assistant.** Its access token stays in a file of its own on the computer at home, readable by that user only. It is never printed and never goes to the hub.
  The program sends it only to the address that was typed, follows no redirect, uses no proxy, and without HTTPS connects only to addresses on a private
  network; whoever is on that network can then read the token. The token can do whatever its user can in Home Assistant, so make one for a user without
  administrator rights. The hub can't reach anything there: it gets the names of sensors after a yes, and readings of those that were picked. Switches need
  `devices.json` and its approval, and whoever controls Home Assistant can switch them past every limit here.
- **ESPHome devices, asked directly, and devices that answer in JSON.** The program opens only number addresses on a private network that were typed on that computer. The hub can neither give nor
  see one. It only asks for readings, follows no redirect, uses no proxy, and limits the size and time of an answer. For ESPHome it opens a single address, the event stream. Passwords stay in `esphome-passwords.json`
  on that computer, and a device that once asked for the encrypted form never gets the password itself. Whoever pretends to be it could still try out simple passwords with the answer, so take a long random one. ESPHome says its name but has no number to know it by, so somebody
  in your network can pretend to be the device. Nothing is encrypted, so whoever is on that network can read the readings, and a key in the address of a device that answers in JSON.
- **Sensors wired to a Raspberry Pi.** The program loads only the drivers in its own folder that measure and control nothing, and talks only to the I2C addresses that were named on that computer. It says nothing to an address that a program with `devices.json` uses.
- **Modbus** has no password and no encryption. The program at home connects only to addresses on a private network, only after a yes, and can only
  read: it has no code that writes to a device. But once Modbus is switched on in a device, everybody on that network can read it, and often
  change its settings. Where the device offers it, allow reading only, or only the address of the computer that runs the program. Never open its port
  in the router. The names that go to the hub contain the maker, the model and what the device
  calls its inputs, not its serial number or address.

## The address for your home network

The hub can answer at a second address in the owner's home network ([README](README.md#in-the-same-house)). It is off by default.
Opening it needs a code from the authenticator app, on the hub's own computer. Closing it needs no code and cuts all of its connections.

- **Who can reach it.** The hub listens on the one address that the computer has in the network that was chosen, which must be a private one (10.x, 172.16.x to
  172.31.x or 192.168.x). It drops connections from outside that network before it does any work for them. If the computer is in several networks, the owner
  has to say which one is the home network, because a VPN can look like one. In another network, or if the computer is in the same one in another way (such as by cable instead of Wi-Fi), it is closed. A network elsewhere that uses the same numbers can't be told from yours, so close it before you take the computer along.
- **What they can do there.** Everybody in your home network sees the sign-in page, as visitors of a public hub do. The same checks apply: password,
  authenticator code, approved device, limits for attempts, `Host` and `Origin`. The first set-up, AI connections (`/mcp`, `/oauth`) and secret
  addresses for readings are not there. Controllers are, because their messages are signed. An AI connection can be managed from there, but no AI app connects there.
- **What they can disturb.** Strangers have limits of their own for connections, requests, attempts to sign in and codes for pairing, so they can't use up what
  the hub's own address, an approved browser or a paired controller needs. The large files of the machine models are only for approved browsers. But whoever is in the network can still fill it or this
  address, so that a phone that was never approved, one that has just got a new number from the router, or a controller that the hub did not hear in the last hour gets no answer for a while. A controller then keeps to its own limits, as with any lost connection.
- **The certificate.** Phones accept a certificate from their owner only if it is an authority. The hub makes one that says, marked critical, that
  it counts only for this computer's name and its home network. With it the hub signs its own certificates for ten years, and then forgets the authority's
  key: it is never written down. So even a device that ignores that limit can't be tricked with it later.
- **The hub's own key** is in `data/home-network.json`, readable by the hub's user only and sealed with the master key. It is in no log and no download. Backups
  leave it out on purpose: on another computer a restored hub starts closed, and a restore on the same one changes nothing about it. If you copy the whole
  data folder by hand instead, the copy opens in a network with the same numbers.
  If somebody may have read the data folder, make a new certificate on the page and remove the old one from your devices.
- **How the certificate gets to the phone matters.** The hub does not offer it over the network, because somebody there could exchange it for their own. Send
  it yourself, and never install one that reaches you in another way. If a browser warns about the hub's certificate, don't go on.
- **Always open it from a bookmark, the home screen or the code.** If somebody types the name without `https://`, a browser may first ask
  without encryption, and anyone in that network could answer. The hub sends no HSTS there, because that rule would also break other programs that the
  same computer serves under its name.
- **A Raspberry Pi** trusts the certificate only inside the program from the download.
- **Not tried yet:** a real iPhone, Android phone, Raspberry Pi, Windows firewall or home router. Tests check with OpenSSL and Python that a
  certificate for another name is refused, and Chromium was tried by hand. Safari and Firefox were not, so don't rely on the limit there: it is a second line behind the key that is thrown away.

## Before you go online

- [ ] Use HTTPS with a real certificate, and set `EG_ORIGIN` to the exact public address.
- [ ] Use [the address for your home network](#the-address-for-your-home-network) instead if you only need your own devices in the same house.
- [ ] Run the hub as an unprivileged user; keep `data/` readable by that user only.
- [ ] Make a backup now and then, keep a copy away from the hub, and keep its passphrase and the
      recovery codes offline.
      Database upgrades leave copies in `data/backups/`. They hold the same hashed and encrypted
      secrets as the database, with the same owner-only permissions, so protect them equally.
- [ ] Set `EG_TRUST_PROXY=1` only behind your own reverse proxy, and make that proxy overwrite
      `X-Forwarded-For`.
- [ ] Keep Node.js and the operating system patched.
- [ ] Give each agent the fewest permissions that work. Leave Control off unless you supervise it.
- [ ] Review the trusted-device list and the audit trail now and then.

## Your hardware must be safe on its own

Software cannot make an unsafe build safe. Whatever the hub, an agent or the network does:

- Valves should close and pumps stop on loss of power or signal. Fit overflow paths and float
  switches that work with the controller unplugged.
- Outputs should also go off by themselves when the controller's program stands still, for example while its computer sleeps or hangs:
  the signal can stay on then. Use a timer relay or a hardware watchdog.
- Give everything automated a manual override.
- Keep electronics above and away from water. Use low-voltage DC where you can, with a fuse on
  every supply. Mains wiring is a job for a qualified person.
- Enforce hard limits (maximum run times, minimum levels) in the controller firmware, not only
  on the hub.

## Known gaps

- Passkeys (WebAuthn) are not implemented yet.
- Rate limits and replay caches are in memory, sized for a single-owner instance; they reset on
  restart (timestamps still bound replay to a 90-second window).
- Live and simulated history are told apart by the time of each switch. Moving the hub's clock back
  across a switch, or switches made before this was recorded, can still mix them. Hourly summaries
  keep such a mix for as long as they last, up to five years.
- No independent security audit has been done. Read the code, run `npm test`, and report what
  you find.
