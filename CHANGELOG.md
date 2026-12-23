# What changed

The newest changes are at the top. Before you update, read [Updating](README.md#updating).

## Not released yet

### New

- **Plant tracking:** batches with growth stages, a grow log, target ranges and photos. The place where
  a photo was taken and other hidden details are removed.
- **Long-term history:** hourly and daily summaries that stay after single readings are deleted, and CSV downloads.
- **Backup and restore** in the app and on the command line, encrypted with a passphrase you choose.
- **Claude and ChatGPT** can both connect with a sign-in that you approve, and you see which is which.
- **Test mode** (`npm run test-mode`) to try the app without setting it up.
- **A log** without secrets, a health check, and a clean stop that finishes what is running.
- Light and dark looks, a better layout for phones, and live charts.

### Better

- The first screen is a much smaller download, and screens open faster on a slow connection.
- The database is upgraded in one step when a new version starts, after a copy of it has been saved.

### Safer

- The controller client now also runs your safe-state step when a sensor or a command fails, and at start and
  stop. After a power cut it cannot, so the wiring has to be safe by itself.
- An "off" is sent again until the controller confirms it, and neither an agent nor other traffic can get in its way.
- The controller client can limit how long and how often an output runs.
- A command meant for the simulation is refused when the project uses live hardware.
- Agents can no longer change the limits of an output while AI control is on.
- Simulated and live readings are kept apart everywhere.
- Live views end together with the sign-in they belong to.
- Making, downloading or restoring a backup in the app needs your password as well as a fresh code.
- Your sign-in and trusted browsers have allowances of their own, and each AI connection has a limit on calls.

### For developers

- Automatic tests on Linux and Windows for every change, a check for private data, and limits for size,
  start-up and memory.
- [How the app is put together](docs/architecture.md) and [how to work on it](CONTRIBUTING.md).

## 0.1.0

The first published version: projects with a simulated 2D and 3D twin, dashboard and controls, sign-in with
trusted devices, a connection for AI agents, and a signed link to controllers.
