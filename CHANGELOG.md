# What changed

The newest changes are at the top. Before you update, read [Updating](README.md#updating).

## Not released yet

Tested with simulated hardware only.

### Check when you update

- **"Off" for outputs with a range on both sides of 0** is now 0, not the lowest value. For a motor from -100 to 100 the lowest
  value was full speed backwards. If yours needs another value to be safe, set it on the Automation tab under **Limits**.
- Update `eg_node.py` on your controllers too. Older ones do not keep the hub's limits. Once you have set a limit in the hub, the Automation tab of a project on live
  hardware names controllers that do not keep it.
  Follow [the steps](README.md#updating): your own functions have to be moved over and `fail_safe()` checked, because it now runs more often.
- **If `git pull` stops at `package.json`,** run `git checkout -- package.json` and pull again.

### New

- **Automation:** schedules and rules for outputs, with a preview before you can switch them on. They run in Simulation only for now.
- **Limits for each output:** longest run and break, most per day, and conditions such as no pump while the tank is
  low. `eg_node.py` and the client for small boards also keep them without the hub.
- **Emergency stop** on the pages of every project with outputs, always in sight. Releasing it needs a code from your authenticator app.
- **A hub on a computer that sleeps** counts the time asleep: a press from before it is refused, and run times and breaks go on.
- **An "Off" button** next to every slider. It sends exactly the safe value of that output, which the steps of a slider can miss.
- **Outputs keep their names:** while AI control is on, or the project uses live hardware, an AI connection cannot change the name, unit, step or number of
  decimals of an output either.
- **A design keeps what "off" means:** once a controller has been connected, an imported design or an AI connection cannot move the safe value of an
  output. You change it on the Automation tab.
- **"Off" holds:** when you switch an output off, or press the emergency stop, controllers are told until they confirm it, also after a restart of
  the hub, and an AI connection cannot switch it on again before that. Update `eg_node.py` for the rest: it accepts nothing but the safe value in
  Simulation, and switches nothing on under limits it does not understand.
- **Long-term history:** hourly and daily summaries that stay after single readings are deleted, and CSV downloads.
- **Backup and restore** in the app and on the command line, encrypted with a passphrase you choose.
- **Claude and ChatGPT** can each connect with a sign-in that you approve, and you see which is which. So far
  this is tested only with local test clients, some of them made by others.
- **A guide for going online**, with a check of the hub's address that says what is wrong and how to fix it.
- **Device drivers** for common sensors and relays, and a MicroPython client for ESP32 and Pico W. Tested with
  fake devices only, never on real hardware.
- **Plant tracking, if you grow something:** batches with growth stages, a grow log, target ranges and photos. The place where
  a photo was taken and other hidden details are removed.
- **Test mode** (`npm run test-mode`) to try the app without setting it up.
- **A log** without secrets, a health check, and a clean stop that finishes what is running.
- **Install it as an app.** It opens without the hub and shows the last known readings with their age. This
  needs trusted HTTPS or the hub's own computer.
- **The Nutrient Dosing Machine** is ready to open: a detailed 3D model made from its CAD files, a control screen on
  the dashboard and on the model's touchscreen, and a simulator that follows the machine's own steps. It is a design; it has
  not been built or connected yet.
- **A new look:** neutral dark by default, or light, a better layout for phones, and live charts.

### Better

- The first screen is a much smaller download, and screens open faster on a slow connection.
- The database is upgraded in one step when a new version starts, after a copy of it has been saved.
- Easier to use without a mouse, with large text or with a screen reader. What you have selected is no longer
  hidden under a menu, and every page names its window.

### Safer

- Controllers stay connected when the hub's clock is corrected.
- Restarting the hub no longer forgets the last few seconds of running time. After a crash or a power cut it adds 10 seconds for
  an output that was running.
- What the hub confirms, such as an emergency stop, an "off", new limits or a changed password, is on the disk before it answers.
  A power cut can only take back the last readings and a few minor notes. This relies on a disk that keeps what it reports as written.
- Sign-ins, codes and connections end after the time they were given, also when the hub's clock is set back.
- Old history is not deleted while the date of the hub is in doubt. After two weeks or more, the hub asks you under **Alerts**.
- The controller client now also runs your safe-state step when a sensor or a command fails, and at start and
  stop. After a power cut it cannot, so the wiring has to be safe by itself.
- An "off" is sent again until the controller confirms it, for up to 5 minutes, and an agent cannot replace it.
- `eg_node.py` ignores a command that is older than the last time it put the output in its safe state, so a repeated "off"
  cannot switch an output whose safe value is "on".
- The controller client limits how long and how often an output runs. List each output in its `LIMITS`: one that
  is not listed can only be switched off.
- A command meant for the simulation is refused when the project uses live hardware.
  A press that reaches the hub too late, or after a newer one, is refused.
- Agents can no longer change the limits of an output while AI control is on.
- Simulated and live readings are kept apart everywhere.
- A project page also shows a controller, a design or a safe value that arrived just while the page was opening.
- Live views end together with the sign-in they belong to.
- Making, downloading or restoring a backup in the app needs your password as well as a fresh code.
- Your sign-in and trusted browsers have allowances of their own, and each AI connection has a limit on calls.

### For developers

- Automatic tests on Linux and Windows for every change, a check for private data, limits for start-up
  and memory, and a report of the download size.
- [How the app is put together](docs/architecture.md) and [how to work on it](CONTRIBUTING.md).

## 0.1.0

The first published version: projects with a simulated 2D and 3D twin, dashboard and controls, sign-in with
trusted devices, a connection for AI agents, and a signed link to controllers.
