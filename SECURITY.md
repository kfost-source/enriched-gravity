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
| Stolen or guessed password | Authenticator code required on every sign-in; scrypt password hashing; sign-in rate limits. |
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
- **Trusted devices.** Each browser gets a random device token in an HttpOnly cookie; the hub
  stores only its hash. Signing in on an unknown browser with the correct password and code
  creates a *pending* device and shows a short approval code. It becomes trusted only when you
  type that code on a device that is already trusted (five attempts, 15 minutes). A recovery
  code also approves the device it is used on, so a lost phone or laptop cannot lock you out.
  Devices can be renamed and revoked; revoking ends their sign-ins immediately.
- **Sessions.** Random 256-bit identifiers stored hashed on the server, bound to the device,
  ended after 8 hours idle or 14 days (configurable). Signing in on several devices at once is
  supported; each sign-in is listed and can be ended individually.
- **Step-up.** Anything that changes who or what can reach your systems (new access tokens,
  approving a connector, creating or removing node keys, pairing windows, enabling AI control,
  password and recovery-code changes, device approval and removal, deleting a project) needs an authenticator code from the last
  10 minutes.
- **Audit trail.** Sign-ins, failures, device changes, connections, design updates, agent tool
  calls and commands are recorded with time, actor and address, and shown on the Security page.

## Browser surface

Sent on every response:

```
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:;
    connect-src 'self'; font-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self';
    frame-ancestors 'none'; require-trusted-types-for 'script'; trusted-types 'none'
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
- Cookies are `HttpOnly`, `SameSite=Strict`, `Secure`, with the `__Host-` prefix over HTTPS.
- State-changing requests must be same-origin (`Origin` and `Sec-Fetch-Site` checked), carry a
  custom header that plain HTML forms cannot send, and a per-session CSRF token.
- The `Host` header must match the configured address (HTTP 421 otherwise), which defeats DNS
  rebinding.
- Static files are served from an exact allow-list built at start-up, so path traversal has
  nothing to traverse. Request bodies are size-limited and JSON only (plus form encoding on the
  OAuth token endpoint, as the standard requires), with slow-request timeouts.
- Rate limits apply per address and per action (sign-in, step-up, approval codes, tokens,
  commands, node sync).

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
  rotate on every use, and reuse of an old one revokes the whole connection.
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

## Hardware nodes

- **Outbound only.** Controllers call the hub; nothing listens on your farm network and no
  router ports are opened.
- **Per-node keys**, shown once, stored encrypted on the hub. Removing a node kills its key.
- **Signed both ways.** Each request carries an HMAC-SHA256 over the node id, timestamp, a
  one-time nonce and the body hash. The hub rejects bad signatures, timestamps more than 90
  seconds off and repeated nonces. Each reply is signed over the request nonce and the reply
  body, so a node can tell a real hub from an impostor even if TLS is misconfigured.
- **Commands** are limited to the channel's min/max, expire after 30 seconds if not delivered,
  are superseded by newer commands for the same channel, and are acknowledged by the node.
- **Simulation and live data never mix.** While a project simulates, node readings are ignored
  and no commands are sent.
- The reference client checks ranges again, drops stale commands, and calls `fail_safe()` after
  repeated failed syncs.

## Before you go online

- [ ] Use HTTPS with a real certificate, and set `EG_ORIGIN` to the exact public address.
- [ ] Prefer a private network (WireGuard or similar) if you do not need cloud connectors.
- [ ] Run the hub as an unprivileged user; keep `data/` readable by that user only.
- [ ] Back up `data/` (database **and** `master.key`), and keep recovery codes offline.
- [ ] Set `EG_TRUST_PROXY=1` only behind your own reverse proxy, and make that proxy overwrite
      `X-Forwarded-For`.
- [ ] Keep Node.js and the operating system patched.
- [ ] Give each agent the fewest permissions that work. Leave Control off unless you supervise it.
- [ ] Review the trusted-device list and the audit trail now and then.

## Your hardware must be safe on its own

Software cannot make an unsafe build safe. Whatever the hub, an agent or the network does:

- Valves should close and pumps stop on loss of power or signal. Fit overflow paths and float
  switches that work with the controller unplugged.
- Give everything automated a manual override.
- Keep electronics above and away from water. Use low-voltage DC where you can, with a fuse on
  every supply. Mains wiring is a job for a qualified person.
- Enforce hard limits (maximum run times, minimum levels) in the controller firmware, not only
  on the hub.

## Known gaps

- Passkeys (WebAuthn) are not implemented yet.
- Rate limits and replay caches are in memory, sized for a single-owner instance; they reset on
  restart (timestamps still bound replay to a 90-second window).
- An agent with **both** Design and Control can change a channel's min/max and then send a command
  within the new range. Do not give one connection both, or watch it closely, and keep hard limits
  in the controller.
- No independent security audit has been done. Read the code, run `npm test`, and report what
  you find.
