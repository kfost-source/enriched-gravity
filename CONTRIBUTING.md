# Working on the app

You need Node.js 22.13 or newer and Git. There is nothing to install and nothing to build. Python 3.8
or newer is needed for the tests of the controller client.

## Try it

```bash
npm run test-mode
```

This starts the app, already signed in, on simulated data that is deleted when you stop it. Open the
address it prints, and start it again after a change. [docs/architecture.md](docs/architecture.md) explains how the parts fit together.

## Rules that keep the app what it is

- **No runtime dependencies and no build step.** Node's and Python's own libraries are enough so far.
- **Open source tools only**, for the checks as well.
- **Simulated hardware only** while developing. Never point a development copy at a real pump or valve.
- **Security first.** New routes use `auth: 'session'` unless there is a reason. Anything that comes from
  outside is checked before it is used. Update [SECURITY.md](SECURITY.md) when a rule in it changes.
- **Fail safe.** When something goes wrong, an output goes off, not on.
- Write for people who build their own systems, whatever those do: short, plain sentences, and what to do next.
- A released database upgrade is never edited. Add a new one.
- Each JavaScript, CSS and Python file has the line `SPDX-License-Identifier: AGPL-3.0-or-later` at its top.

## Checks

```bash
npm test
```

```bash
npm run check:private
```

The second looks for hub data, keys and tokens. Run it **before** you push, because a push already
publishes. GitHub runs both for every change, and the tests on Linux and Windows with the oldest and
the newest supported versions.

```bash
npm run check:speed
```

This compares start-up and memory with limits that leave a lot of room. If one is passed, find out why
before you raise it. It also shows the download size, which has no limit.

When you change what is saved, or how the hub starts, try the update itself. This runs an older version with
made-up data, updates it to the files in this folder, goes back and updates again:

```bash
npm run check:update -- 84a0ab8
```

Any later commit works in place of 84a0ab8, and a second one after it is used instead of this folder.
The last line says YES or NO, and the exit code is 0 only for YES. GitHub runs it for every change, from this commit and from the main branch as it was before.

When you change a screen, and have Firefox installed, this opens every screen on a computer and phone size:

```bash
npm run check:ui
```

GitHub runs it for every change too. When a check fails there, open the run, and `failed-screens` at the bottom
holds pictures of the screens that failed, where one could be taken. On your own computer, add `-- --failed FOLDER` for the same pictures.

Add a new screen to the list `SCREENS` in `tools/ui-check.js`. It is then also checked for use without a mouse,
for visible focus, with the text at 200 % and 400 %, with "reduce motion", and by the open source checker
axe-core. That one runs only on GitHub, unless you get it yourself: run `npm ci --ignore-scripts` in `test/axe`,
then add `-- --axe test/axe/node_modules/axe-core/axe.min.js`. It is not part of the app.

Test a driver with `python3 hardware/devices.py test NAME`, which uses a fake device.

Tests start a real hub on a free port with its own temporary folder; `test/support/hub.js` has the
helpers. A test should fail without your change: try that once.

## Sending a change

1. Make a branch, and keep one change to one pull request.
2. Add a line to the top part of [CHANGELOG.md](CHANGELOG.md) if somebody who uses the app would notice.
3. Say in the pull request what changes for the user and how you checked it.

Leave the version number alone. The owner of the project changes it with a release.

**Found a security problem?** Please do not open a public issue or pull request for it.
[SECURITY.md](SECURITY.md#reporting-a-problem) says how to report it.
