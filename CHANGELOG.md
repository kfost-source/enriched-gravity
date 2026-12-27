# What changed

The newest changes are at the top. Before you update, read [Updating](README.md#updating).

## 1.0.0-beta.1

Not released yet. This is a test version on the way to 1.0.0, and it still grows: what is added goes into this list.
A copy that calls itself 1.0.0 is an earlier state of it, and updates in the usual way.

The app grew from a simulated twin into a hub that can look after real systems: it has limits, an emergency stop,
schedules, long-term history and backups. Updating keeps everything from 0.1.0: projects, history, sign-in, trusted
devices, controllers and AI connections.

### Check when you update

- **Update `eg_node.py` on your controllers too.** Older ones do not keep the hub's limits. Follow [the steps](README.md#updating):
  your own functions have to be moved over, `fail_safe()` has to be checked because it now runs at every start, stop and fault,
  and an output can only be switched off until you say how long it may run. Once you have set a limit in the hub, the Automation tab of a project on live
  hardware names controllers that do not keep it.
- **Run controllers only on a board or computer that never sleeps.** While it sleeps, nothing can switch an output off: not the hub, and not the
  controller's own limits. So wire outputs so that they [go off by themselves](hardware/README.md#wiring-principles).
- **"Off" for outputs with a range on both sides of 0** is now 0, not the lowest value. For a motor from -100 to 100 the
  lowest value was full speed backwards. If yours needs another value to be safe, set it on the Automation tab under **Limits**.
- **The safe value of an output is set only on the Automation tab**, under **Limits**, once a controller has ever connected to the project, also one from before
  the update. Neither an import nor an AI connection can move it with a new design, and you cannot either. The hub keeps the old value, and refuses a design whose
  range does not contain it, with a hint about what to do.
- **If `git pull` stops at `package.json`,** run `git checkout -- package.json` and pull again.
- Reload pages of the app that were open during the update.
- **Look at the date of the hub's computer before you update.** Single readings older than a project's retention time (30 days unless
  you changed it) are deleted by that date, after they are summed up by the hour.

### New

- **Limits for each output:** longest run and break, most per day, and conditions such as no pump while the tank is low.
  `eg_node.py` and the client for small boards also keep them without the hub.
- **Emergency stop** on the pages of every project with outputs, always in sight and within reach, also while a dialog is open. Releasing it needs a code from your authenticator app.
- **An "Off" button** next to every slider. It sends exactly the safe value of that output.
  An "off" is kept for each controller until that one has carried it out, also when the design or the source changes meanwhile.
- **Alerts in the app** for readings out of range, silent sensors, offline controllers, limits that stepped in and the emergency stop,
  for dosing, schedules and rules that the hub stopped and that wait for you, and for a dosing pump that runs although it should be off.
- **Messages outside the app** about new alerts, through [ntfy](https://ntfy.sh) (open source, the public server or your own), a webhook, or e-mail from your own mailbox. Off until
  you set them up under **Alerts**. They say only that something needs attention, and in which project, unless you choose more.
- **Two places for e-mail with the same mailbox** share the wait after a wrong password, so that its provider is less likely to lock it. An emergency stop never waits for another place.
- **A sensor that is changed from a number to on/off** warns at once if its controller reported "on" last, also while that controller is away. After a restart of the hub, it warns once the controller reports again.
- **A quiet alert** when dosing has waited more than a day for something that only you can do, such as a calibration or fresh water. It is on the Alerts page only,
  unless you choose "Also quiet alerts" for messages.
- **Automation:** schedules and rules for outputs, with a preview first. They run in Simulation only for now.
- **History for years:** hourly and daily summaries that stay after single readings are deleted, charts, and CSV downloads.
- **Backup and restore** in the app and on the command line, encrypted with a passphrase you choose.
- **Claude and ChatGPT** can each connect with a sign-in that you approve.
- **Your phone or a Raspberry Pi in the same house.** One press on the Going online page gives the hub a second, encrypted address in your home network. It makes its
  own certificate for that, so it needs no account, no name of your own and no change in the router. Off until you open it. Not tried with a real phone yet.
  See [the steps](README.md#in-the-same-house).
- **Going online:** a guide, and a check of the hub's address that says what is wrong and how to fix it.
- **Device drivers** for common sensors and relays, and a client for ESP32 and Pico W boards.
- **Devices on your network:** Zigbee2MQTT, ESPHome, Tasmota and others are found through an MQTT server. Only tested with simulated devices.
  See [DEVICES.md](hardware/DEVICES.md#devices-on-your-network).
- **The hub on a web server.** `sh deploy/setup.sh hub.example.org` starts it in a container with its own HTTPS certificate, so the dashboard
  opens from anywhere. See [docs/hosting.md](docs/hosting.md).
- **Connect equipment**, on the Hardware tab: a secret address for anything that can call one, with steps for Home Assistant, Shelly, ESPHome, LoRaWAN,
  Node-RED, Python and more. The readings that arrive are listed, and you pick which ones go on the dashboard.
- **A program at home** (`hardware/home.py`) finds Zigbee2MQTT, ESPHome, Tasmota and other devices that use MQTT, and passes on the readings you
  pick to a hub somewhere else. It is paired with a one-time code instead of a copied key. `--add switches` lets you choose and approve switches there.
- **What your equipment has to offer.** The Hardware tab lists what a controller sends and the project does not have yet, with a button to add it.
- **Drivers for more parts:** carbon dioxide (SCD40, SCD41), air pressure (BME280, BMP280) and the voltage, current and power of a battery or
  panel (INA219). [All parts](hardware/DEVICES.md#parts-that-have-a-driver)
- **Home Assistant:** the program at home also offers the sensors that Home Assistant knows, with an access token that the hub never gets. Its switches,
  lights and fans can be used after your approval on that computer. Only tested with a pretend Home Assistant. See [the steps](hardware/DEVICES.md#home-assistant).
- **Wi-Fi devices without a server.** The program at home and `devices.py find wifi` find Shelly, Tasmota, HomeWizard, AirGradient, Awair and WLED (reading only) in your own
  network and ask them directly. Shelly plugs, and those with Tasmota 13.4 or newer, are told to switch off by themselves when the program or the network is gone. Written from the makers'
  documentation and tested with pretend devices only. See [hardware/DEVICES.md](hardware/DEVICES.md#wi-fi-devices-without-a-server).
- **Solar inverters, batteries, power meters and industrial controllers** that speak Modbus over the network: the program at home finds those that describe
  themselves (SunSpec), has a list of other meters, car chargers and Victron GX devices, and takes registers that you enter. It only reads. See
  [hardware/DEVICES.md](hardware/DEVICES.md#solar-inverters-batteries-and-power-meters).
- **Adding a switch at home** also finishes when the power failed right after your yes, when `devices.json` is mounted into a container, and when `devices.py` is started next. Files of your own beside `devices.json` are left alone.
- **Download the programs for controllers** from the hub itself.
- **Easier to read:** numbers from 10 000 on have a thin space between the thousands, seconds from an hour on are shown as hours or days on a card, and a reading older than five minutes says so.
- **Needs attention:** sensors that warn, or that have gone silent, are listed at the top of the dashboard, and one press leads to their card. Without any, nothing is shown.
- **How a number is shown:** choose a number, a gauge or a level, and the decimals, in the form of a sensor. What is saved, and what warns, keeps every decimal. Rules and limits now show the exact values that were set.
- **Names for on and off:** a sensor can say “Open” and “Closed”, or words of your own. For a new reading from Home Assistant or MQTT, the hub uses the names that fit what the source says it is. Outputs keep On and Off.
- **Arrange the dashboard:** move sensors, outputs and groups up and down, rename groups, put several into a group at once, and hide what you don't need every day. What is hidden goes on recording and still raises alerts, and an output shows again whenever it is not sure to be off. An alert leads to its sensor.
- **Groups by device:** readings that the program at home finds begin in a group for each device that has several, not all in one. A new reading joins the group its device has already, also if you gave that another name. Dashboards that exist stay as they are.
- **Readings on the dashboard:** a new kWh, A, V or pH reading shows two decimals, and whole numbers where a decimal says nothing. A reading whose age nobody knows says just that.
- **The drivers for Atlas EZO circuits and SHT3x sensors check which part answers** before they take a reading, at the start and after each error. If you use one of them in `devices.json`, approve that file again
  after the update. The same goes for the drivers `wifi_sensor` and `wifi_contact`, which now know WLED too.
- **Sensors wired to a Raspberry Pi, without writing a file:** `home.py --add wired` finds 1-Wire thermometers, and asks which I2C sensors are connected. It only reads. Tested with pretend
  sensors only. See [hardware/DEVICES.md](hardware/DEVICES.md#sensors-wired-to-a-raspberry-pi).
- **ESPHome devices without Home Assistant and without an MQTT server:** `home.py --add esphome` reads them through ESPHome's own web server, with the true age of each reading. It only reads.
  Tested with pretend devices only. See [hardware/DEVICES.md](hardware/DEVICES.md#esphome-asked-directly).
- **Any device at home that shows its readings in JSON** at a web address, such as a weather station or a solar gateway: `home.py --add json` shows what is in the answer,
  and you choose. It only reads, and only the addresses that you typed on that computer. Tested with pretend devices only. See [hardware/DEVICES.md](hardware/DEVICES.md#any-device-that-answers-in-json).
- **Set up an ESP32 or Pico W with one command:** `python3 hardware/board.py` finds the board on the USB port, asks for the Wi-Fi and the connected parts,
  copies what the board needs, and shows its first readings. Tested with a pretend board only. The Hardware tab shows the line to run, under **My own controller board**.
  See [its guide](hardware/micropython/README.md#set-it-up-with-one-command).
- Sensors that report only now and then are no longer shown as stale after 20 seconds. The hub learns how often they report, and tells you when
  one stays away.
- **The true age of a reading.** The program at home and the controllers say how old a reading is, also after a restart, a lost connection or a sleep of the
  computer. The dashboard, history, alerts and limits go by that age. When nobody knows it, as with a value from before the program was
  started, the dashboard says that it waits for the next message, and nothing is switched because of it. An MQTT server that stands still is noticed after 10 seconds. Update the programs from `hardware/` together with the hub.
- **Dosing a tank:** pH and nutrients in small amounts with waiting times, limits per hour and per day, and a stop at anything that doesn't fit. It is an optional
  part, runs in Simulation only, and has only been tested with a simulated tank. See [docs/dosing.md](docs/dosing.md). The database is upgraded for it (version 7);
  a copy is saved first.
- **Controllers with slow sensors** tell the hub how old a reading is by the time they send it. Update `eg_node.py` or `eg_board.py` on them.
- **Controllers keep the most per day also when the hub's date jumps,** as the hub does. Update `eg_node.py` or `eg_limits.py` on them.
- **Long dashboards:** from 13 sensors and controls on, a search and the choice between cards and one line each. An output that nobody has confirmed
  lately says so, and old readings stand out as much as warnings in the compact view.
- **Add, change or remove a sensor or an output by hand** on the dashboard, without an AI connection and without JSON. On live hardware an output, its range and
  its safe value change only while its controller confirms that it is off.
- **Undo a design change:** "Undo" appears right after a change by hand, and the **Settings** tab of a project lists the last 20 changes of yours and
  of AI connections, each with a way back. Outputs that run are never touched, and readings, limits, schedules and dosing stay as they are. An AI
  connection cannot see earlier designs. The database is upgraded for it (version 8); a copy is saved first.
- **On live hardware an AI connection can add sensors, and you alone change or remove them and their warnings.** In Simulation it can redesign freely. If
  that changed what you had set up, you are asked before the project goes to live hardware. A list of sensors that it read before your last change is refused.
  The last 10 of the 80 places are left to you.
- **An AI connection can create a project,** empty and in Simulation, and read alerts, schedules, rules, limits and the emergency stop, so that it can say
  why a pump does not run. It still cannot change any of them. Connections that you approved before get this once you press "Allow" on the **AI connection**
  page. There you can also take permissions away, and a new connection can replace the old one.
- **An AI connection that reads live values of an archived project** is told that it is in the archive.
- **An AI connection can suggest a schedule or a rule.** It waits on the **Automation** tab, marked with who suggested it and why. Nothing runs until you have
  checked and saved it, tried it in a preview and switched it on. One press dismisses it.
- **Clearer answers for AI connections:** times as a clock shows them, how old each reading is, what became of a command, and errors that name the choices.
- **Start with the computer:** an installer for Windows and for Linux with systemd. It also updates the hub, puts the version
  before back if the new one does not start, and can undo the last update. Try it with `--dry-run` first.
- **Install it as an app.** It then opens without the hub and shows the last known readings with their age. This needs
  trusted HTTPS or the hub's own computer.
- **Plant tracking, if you grow something:** batches, a log, target ranges and photos without hidden details such as the place.
- **Test mode** (`npm run test-mode`) to try the app without setting it up.
- **The Nutrient Dosing Machine** is ready to open as a project: a detailed 3D model, a control screen and a simulator. It is a
  design; it has not been built or connected yet.
- **A new look:** neutral dark by default, or light, three kinds of menu, and a better layout for phones.
- **Easier to use** without a mouse, with large text or with a screen reader.
- **The 3D view** draws more smoothly, rests when nothing moves or nobody sees it, has a lighter model for slow devices, and starts again by itself when
  the browser stops it.
- A much smaller first download, a log without secrets, and a health check.
- **Your own colors:** choose the accent, "on and good", background, cards and text under **Settings**, for the dark and the light look separately.
  All text stays readable, dashboards and the twin keep their own colors, and warnings, alarms and the emergency stop stay yellow and red.
  The choice is kept on each device.
- **Clearer where people got stuck:** a new device without a trusted one at hand, restoring a backup, a new password, an empty project, a design that cannot be imported, and an output that is held back
  now say what is going on and what to do next. A window that shows a key, an access token or recovery codes for the only time closes only with its button.
- **A new project needs only a name.** What an AI needs to design it is folded away, and the brief states only what you said. Whatever you have not decided is
  shown as "Not decided", also to the AI, which then asks you. Projects from before keep their settings.
- **Backups** are near the top of the Security page and linked from the Settings. Recovery codes can be saved as a file.
- **Made-up values cannot be taken for real ones:** going to Simulation asks first when real equipment is connected. While its readings are ignored,
  every page of the project says so, and simulated cards look different.
- **On/off sensors can warn:** choose in the sensor's form whether it warns when it is on or off, such as a leak or an open door, and for how long
  it has to be so first. If several devices report the same sensor, each counts, and the alert names them. An AI can propose it in a design, too. An older version of the hub refuses
  a design with such a time (`warnAfterSec`).
- **Honest about what does not run yet:** schedules on live hardware say that they are not running, limits say which controller has not confirmed them,
  and a controller that refuses a command can tell why. Update `eg_node.py` on your controllers for that.
- **Simulation shows ordinary values** for sensors picked from equipment: a room at 21 °C and a leak sensor that is dry, not the middle of the range.
- **A new device goes on by itself** once it is approved, in every page that waits for it.
- **Settings** end with the version of the app and a link to what changed in it.
- **Two sensors or outputs with the same name** each show where they come from: the name of the controller or equipment, otherwise the key. This is so on the dashboard,
  in every list to choose from, in rules, alerts and downloads. When you add one whose name is taken, the app says so and offers another. Unique names stay as they are.
- **One list of devices on the Security page,** with the sign-ins of each beside it. Every sign-in can be ended there.
- **Dosing in plain words:** refusals and stops name your pumps, and say what may be entered. The page says when the emergency stop is on, how long mixing takes, that a reading is
  out of its range, that the batch of the plan is finished, and when the amount for a day was used up in a preview. Finishing or deleting that batch says first what it means for dosing.
- **A new phone, or a lost one:** the authenticator can be replaced on the Security page, with your password and a code from the old one or a recovery code.
- **After signing in with a recovery code** the app says how many are left, and the question for an authenticator code says what to do without the app.
- **Finished projects** can be archived in their settings: they leave the list and keep everything, and nothing in them starts by itself. With seven projects or more, the overview has a field to find one.
- **Copy a project** as a start for the next one, in its settings. The copy has the design, limits, schedules, rules and dosing plan. It is in Simulation, all of that is switched off until you have looked at it, and controllers, keys, readings, plant records and permissions for AI agents stay behind.
- **When the last backup is more than a month old,** the overview says so once a month, and the Security page shows its age.
- **Several alerts** can be acknowledged at once, after a look at the list. Warnings of leak detectors and other on/off sensors, and whatever waits for you, still need a look of their own. The history of alerts can be narrowed down to one project.
- **Project cards** on the overview show open alerts, and when equipment that is offline was last heard from.
- **Removed sensors** can still be looked at on the History tab.
- **The log on the Security page** opens as a whole, back to the first entry that is kept, and shows what you did, what AI connections did, or what somebody did who was not signed in.
- **An alert about a reading** says since when no reading has come, instead of going on as if it were happening now.
- **Removed sensors** keep their name and unit in the downloads. When you change the unit of a sensor, the app says that older readings are not converted.
- **Repaired:** "Add to log" and changing an entry in the plant records did nothing.
- **Easier on a phone:** lists on the Security page are readable without scrolling sideways, the button that saves stays in sight in every dialog, and the
  settings of a project are folded. A chart in a new project begins with its first reading.
  No choice is cut off, long names wrap, and the overview shows its figures once there is a project.

### Safer

- **An older copy of the database** that somebody puts in place by hand is noticed at the start: the emergency stop is then on in every project with
  outputs, and schedules, rules and dosing are off, because nobody can tell what was stopped since.
- The controller client puts outputs in their safe state at start and stop, and when a sensor or a command fails. After
  a power cut it cannot, so the wiring has to be safe by itself.
- Your "off", also from an emergency stop, is sent again until the controller confirms it, even after a restart of the hub.
  An agent cannot switch the output on before that; you always can. The controller
  always accepts the safe value of an output. It ignores any other command from before its last safe state, so a repeated
  "off" cannot stop an output whose safe value is "on".
- Except for "off", which always gets through, a press that arrives too late, after a newer one, or was meant for the
  simulation never reaches live hardware.
- What the hub confirms, such as an emergency stop, an "off", new limits or a changed password, is on the disk before it answers.
  A power cut can only take back the last readings and a few minor notes, if the disk keeps what it reports as written.
- The hub finishes what is running when you stop it, and restarting it no longer loses running time. After a crash it adds 10 seconds for
  an output that was running. Time that the hub's computer was asleep counts too.
- If the hub's date suddenly jumps ahead, old history is not deleted at first. After a jump of two weeks or more, the hub asks you
  under **Alerts**. When you update, it compares the date with your last reading. After weeks with the hub off it may ask you once, although the date is right.
- In the hub, a daily limit does not start again because the hub's date was wrong for a while and is then set right. Sign-ins, codes and connections end in time even if the clock is set back.
- Outputs that run at a very low value count as running, for limits, conditions, running time and the emergency stop. Update `eg_node.py` or
  `eg_limits.py` on your controllers for it, too.
- A project page also shows a controller, a design or a safe value that arrived just while the page was opening.
- **Removing a controller or a project** waits until its outputs are confirmed as off, and offers to switch them off. If the controller
  no longer answers, the window names what may still be on, and you decide.
- Simulated and live readings are kept apart everywhere.
- While AI control is on, or the project uses live hardware, agents cannot change the limits, name, unit or step of an output. Each
  connection has a limit on calls.
- Once a controller has connected, a new design keeps what "off" means for every output, also for one that is removed and comes back.
- Backups in the app need your password as well as a fresh code. A restore that you cancel is removed, and never the next one with it. Live views end with the sign-in they belong to.
- The database is upgraded in one step, after a copy of it has been saved.

### Never tested

The hub and the controller client are tested automatically on Linux and Windows, with simulated hardware. The installer was
tried on GitHub's test machines only. The screens were checked with a script, in Firefox only. A computer that really slept, for an hour, was tried once, with simulated controllers. Nobody has tried it with:

- real sensors, relays, pumps, valves or heaters
- a real ESP32 or Pico W (the client was run with the real MicroPython on a computer)
- a real phone or tablet (only small windows on a computer), or browsers other than Firefox
- a sign-in from the real Claude, Claude Code or ChatGPT (only other programs that connect in the same way)
- the chat box on the New project page with the real services
- a real screen reader (only automatic checks of the pages)
- a real power cut (only the setting that makes the hub wait for the disk)
- the installer on a home computer, or through a restart of the whole computer
- a Mac

So test each output with nothing dangerous connected first, and stay with it: [before you connect a
pump](hardware/DEVICES.md#before-you-connect-a-pump).

### For developers

- Automatic tests, a check for private data, and limits for start-up and memory run for every change.
- [How the app is put together](docs/architecture.md) and [how to work on it](CONTRIBUTING.md).

## 0.1.0

The first published version: projects with a simulated 2D and 3D twin, dashboard and controls, sign-in with
trusted devices, a connection for AI agents, and a signed link to controllers.
