# Enriched Gravity

**A self-hosted hub for your own automated systems.**

Enriched Gravity runs on your own computer and connects to equipment you build or already have:
anything from one valve on a small tank to a machine with dozens of pumps and sensors, a workshop,
or an off-grid home with solar and batteries. What it automates is up to you. You describe a
project, an AI agent you already use (Claude or ChatGPT) designs it with you, and the hub shows it
as a live 2D/3D digital twin with a dashboard and controls: first simulated, then driven by your
real hardware.

- **Yours alone.** One owner per instance, signing in only from devices on an approved list.
  Nobody else's devices or projects are hosted. Other people run their own copy.
- **Free and open.** No paid services, no vendor cloud, no build step, **zero runtime
  dependencies**: Node.js for the hub and the Python standard library for the hardware client.
  The only thing you might pay for is the AI agent you choose to connect.
- **Right to repair.** Designs favour standard parts, documented wiring and a full bill of
  materials. Software is AGPL-3.0-or-later; see [LICENSING.md](LICENSING.md).
- **Security first.** This connects machinery to the internet, so every feature was shaped to
  fit the security model, not the other way round. See [SECURITY.md](SECURITY.md).

![The Nutrient Dosing Machine as a live 3D twin, with its valves, pumps and readings](docs/screenshots/twin.jpg)

*The [Nutrient Dosing Machine V3](https://github.com/kfost-source/nutrient-dosing-machine), an open
hardware design, as it runs in the app. It is a design: the machine has not been built yet, and all
readings are simulated.*

| The machine's control screen | The touchscreen on the 3D model | Light colors, with the narrow menu |
|---|---|---|
| ![Dashboard with the flow through the machine, its tanks, valves and readings](docs/screenshots/dashboard.jpg) | ![Touchscreen on the 3D model](docs/screenshots/touchscreen.jpg) | ![The control screen in light colors](docs/screenshots/light.jpg) |

![On a phone: the dashboard, the history of a reading and the settings of the machine](docs/screenshots/phone.jpg)

## Quick start

1. **Get Node.js** 22.13 or newer from [nodejs.org](https://nodejs.org/en/download), if you don't have it. `node --version` shows
   which one you have. The app needs nothing else.
2. **Get the app.** With [Git](https://git-scm.com/), in the folder where it should live:

   ```bash
   git clone https://github.com/kfost-source/enriched-gravity.git
   ```

   Without Git: on [the project's page](https://github.com/kfost-source/enriched-gravity), press **Code**, then **Download ZIP**, and
   unpack the file. Its folder is then called `enriched-gravity-main`.
3. **Open a terminal in that folder.** On Windows, right-click the folder and choose **Open in Terminal**. Elsewhere, type `cd`, a
   space and the folder's path.
4. **Start it:**

   ```bash
   npm start
   ```

   If Windows says that running scripts is disabled, type `npm.cmd start` instead.

Leave that window open: the hub runs as long as it does. Later it can [start with the computer](#running-it-as-a-service).
The window shows a one-time **setup token** and the address, `http://localhost:8787`. Open the address in a browser on the same
computer, then:

1. **Make the hub yours**: paste the setup token (also saved in `data/setup-token.txt`), choose a
   username and a password (12+ characters).
2. **Add your authenticator**, an app on your phone that makes 6-digit codes. Any TOTP app works.
   [Ente Auth](https://ente.com/auth/) (Android and iPhone) and [Aegis](https://getaegis.app/) (Android) are free and open source. Scan the
   QR code (or type the key), enter the current 6-digit code and name this device. It becomes
   your first trusted device. The key is random and new for every setup attempt, and the QR code
   is drawn in your browser by the hub's own encoder, so it is never sent anywhere.
3. **Save the recovery codes.** They are shown once.

Setup then closes permanently. There is no sign-up page and no second account.

Run the checks any time with:

```bash
npm test
```

GitHub runs the same checks on Linux and Windows for every push and pull request
([checks.yml](.github/workflows/checks.yml)). Before you push, this looks for hub data, keys and
tokens that must not become public:

```bash
npm run check:private
```

### Try it without signing in

```bash
npm run test-mode
```

Open `http://localhost:8790`. The app is already signed in and runs the Nutrient Dosing Machine with
simulated readings; a bar at the top says so. It is for trying and developing the
app only: it answers on this computer alone, cannot use live hardware, never reads or changes
`data/`, and deletes everything when you press Ctrl+C. The normal start always asks for the full sign-in.

## What you get

| | |
|---|---|
| **Overview** | Your projects, plus an empty **+** widget to start a new one. |
| **Alerts** | What needs attention: a reading outside its limits for a minute (10 seconds for an on/off sensor such as a leak detector), a sensor or controller not heard from for two minutes, a sensor stuck at the end of its scale, an output held back by a limit, the emergency stop, dosing that stopped and waits for you, a dosing pump that runs although it should be off, dosing that has waited more than a day for something only you can do, schedules, rules or dosing that the hub switched off, and a controller that does not confirm its limits. A mark on every page leads to the list. Acknowledge, snooze for an hour to a week, and look back over a year. If you want, the hub also sends you a message: to your phone with the open source app [ntfy](https://ntfy.sh), to a webhook, or by e-mail from your own mailbox. |
| **New project** | A name is enough, and one press leads straight to connecting equipment. For an AI that designs the system there is more, folded away: a six-step scale with rough hardware cost, build time and complexity; ideas to explore; site, hardware, power, water, budget, twin detail, dashboard depth and automation level; repairability and safety principles. A brief is written live from what you say, and lists what you have not decided. |
| **Twin** | An interactive 3D model (orbit, pan, zoom, click a part) and front/top 2D schematics, animated by live values: tanks fill, valves turn, lights glow, pipes show flow. A machine can also have a detailed model made from its CAD files, with a working picture of its touchscreen. See [docs/models.md](docs/models.md). |
| **Dashboard** | Gauges, levels, live charts and controls generated from the project's channels. Open a chart to see 1 hour to 30 days, zoom and move with mouse, touch or keyboard, compare with target ranges, see log entries on the time line, read exact values or view them as a table. Commands are range-checked. The Nutrient Dosing Machine has a control screen of its own, in the style of an industrial panel: the flow through the machine, the current step, and every tank, pump and valve. |
| **History** | Hourly and daily averages, lows and highs of every sensor for five years, and what share of the time a pump or fan was on. Zoom from a year down to single hours, and download readings, summaries and the log as CSV. |
| **Automation** | Schedules ("10 minutes every hour, 06:00 to 22:00") and rules ("fan on at 28 °C, off at 26 °C", or along a batch's target range). For each output: longest run and break, most per day, shortest run and pause, and conditions such as no pump when the tank is low. A preview against the simulator comes before anything can be switched on. Take over by hand for a while, and an **emergency stop** on the pages of every project with outputs. Schedules and rules run in Simulation only for now; limits and the emergency stop also work with live hardware. The format is in [docs/automation.md](docs/automation.md). |
| **Build guide** | Step-by-step path from idea to working hardware with a parts list and rough costs. |
| **Hardware** | Connect equipment and controllers, and switch a project between **Simulation** and **Live hardware**. |
| **AI connection** | Connect Claude or ChatGPT in a few steps, with per-connection permissions and one-click revoke. |
| **Security** | How the hub is protected, the list of devices with their sign-ins, credentials and the audit trail. |
| **Settings** | Dark or light, your own colors for buttons, background, cards and text (dashboards and the twin keep theirs), and the menu: open on the left, icons only, or tabs along the top like in a web browser. The name in the menu can be hidden. |

It works on a phone as well as a desktop. Point at anything in the menus, or hold it with a finger, to read what it is for.

**Install it and open it anywhere.** Use your browser's "Install app" or "Add to Home Screen" to give it
its own icon. If the hub cannot be reached, the app still opens and shows the last known readings,
marked with their age. Controls stay off until the hub is back, and the app never saves up a press to
send later. This needs a trusted HTTPS address (or the hub's own computer), and you can turn off
the saved readings on the Security page. [What is kept, and when it is erased](SECURITY.md#opening-without-the-hub).

A new project starts empty, ready for a design from your AI agent. The Nutrient Dosing Machine is
ready to open from the Overview: a complete machine with its twin, control screen, simulator and build
guide, before any AI or hardware is involved.

## Connecting your AI

The hub is an [MCP](https://modelcontextprotocol.io) server at `/mcp`. A connected agent gets
these tools: `get_design_guide`, `list_projects`, `get_project`, `get_telemetry`, `get_alerts`,
`get_automation`, `propose_automation`, `get_dosing`, `create_project`, `set_channels`, `set_scene`, `set_build_guide` and
`send_command`.

Each connection holds only the permissions you tick:

| Permission | Allows |
|---|---|
| **Read** | See projects, briefs, designs, equipment and readings, the dosing plan and its log, alerts, schedules, rules, limits and the emergency stop. Not where alerts are sent outside the app. |
| **Design** | Create projects, and replace a project's twin, channels and build guide with validated data. On live hardware it can add sensors, but not remove or change those that are there. Suggest schedules and rules: they wait on the Automation tab, and none runs unless you have checked and saved it. |
| **Control** | Send actuator commands, and only in projects where you also switched on *Let AI agents send commands*. Off by default. |

> **How the "AI builds the model" feature stays safe.** The agent never sends code, HTML or
> anything the browser executes. It sends a declarative description (shapes, positions, channels,
> steps) that the hub validates field by field and draws with its own renderer. Unknown fields
> and types are rejected.

### Claude and ChatGPT

Both services reach your hub from the internet, so it needs a public HTTPS address first (see
[Going online](#going-online)). Then, on the **AI connection** page, press **Connect Claude** or
**Connect ChatGPT**. The hub copies its address (`https://your-host/mcp`), opens a 10-minute
pairing window for that service only, and shows the steps:

| | Claude | ChatGPT |
|---|---|---|
| Where | [Connectors](https://claude.ai/customize/connectors) | [Plugins](https://chatgpt.com/plugins), on the web |
| Add | **Add → Add custom connector**, paste the address, **Continue**, **Add** | **+ → Add custom MCP server**, name it, paste the address as the **Server URL**, choose **OAuth** |
| Finish | **Connect** | Accept the notice, **Create as a plugin**, then install it |

Either one sends you back to the hub to choose permissions and approve. The page shows the
connection as soon as it is made, and the pairing window closes.

- Both get the same tools, permissions and limits. **Control** starts unticked for both.
- The audit trail and each design show which one acted. A sign-in is labelled "Claude" or "ChatGPT"
  only when it returns to that service's own published address; anything else is "Other app".
- ChatGPT asks you before it uses a tool that changes something. Claude has its own tool
  permissions on the connector's page.
- Whether you can add a custom server depends on your plan and, at work, on your administrator.
  [OpenAI's help](https://help.openai.com/en/articles/12584461-developer-mode-apps-and-full-mcp-connectors-in-chatgpt-beta)
  names ChatGPT Business (an admin or owner adds it), Enterprise and Edu. With Pro, ChatGPT can only read.
- A connection from before **Read** covered alerts and schedules gets them once you press **Allow** on the
  **AI connection** page. There you can also take permissions away. To add one, connect again.
- Claude only connects to the standard HTTPS port, 443.
- After you revoke a connection, press the Connect button again before reconnecting. In ChatGPT
  you can reuse the plugin you already created.

Sign-in uses OAuth 2.1 with PKCE. New apps can only register while a pairing window is open,
and nothing is connected until you approve it on a trusted device.

### Claude Code

This works on the hub's own computer without going online, and needs no access token. On the
**AI connection** page, under *Other ways to connect*, open a pairing window. Then run this
command, which is the same on Windows, Mac and Linux:

```bash
claude mcp add --transport http --scope user enriched-gravity http://localhost:8787/mcp
```

Start Claude Code, type `/mcp`, choose `enriched-gravity`, sign in, and approve on the hub. For a
computer without a browser, the same page shows how to use an access token instead.

### Claude Desktop (local bridge)

`tools/mcp-bridge.js` relays MCP over stdio to the hub with an access token (Node standard
library only). Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "enriched-gravity": {
      "command": "node",
      "args": ["/path/to/enriched-gravity/tools/mcp-bridge.js"],
      "env": { "EG_URL": "http://localhost:8787", "EG_TOKEN": "paste-token-here" }
    }
  }
}
```

### Then say

> Use Enriched Gravity. Open my project "…", read the design guide and my brief,
> then ask me your questions before you design anything.

The twin, dashboard and build guide update in the open page as the agent works.

### No connection?

Copy the brief from the project's **AI** tab into any Claude or ChatGPT conversation. The design can be
pasted back as JSON on the same tab and goes through the same validation.

## Connecting hardware

The **Hardware** tab of a project offers three ways. The hub lists the readings that arrive, and you pick what goes on the dashboard:

- **It sends them itself:** Home Assistant, Shelly, ESPHome, LoRaWAN, Node-RED, scripts and webhooks send their readings to a
  secret address. The app shows the steps for each. It only ever brings readings in. [What it understands](docs/hosting.md#what-a-secret-address-understands).
- **A program fetches them:** it runs on a computer near the equipment, finds devices on that network and what Home Assistant knows there, and is paired
  with a one-time code.
- **My own controller board:** it can switch outputs, too. The rest of this section is about those.

Controllers never accept inbound connections. A node makes one signed HTTPS request every few
seconds, carrying readings up and bringing commands back.

An ESP32 or Pico W is set up [with one command](hardware/micropython/README.md#set-it-up-with-one-command) over its USB cable. It needs a hub with a public address:
**My own controller board** → **Set up a small board** shows the line to run. For a Raspberry Pi or another computer:

1. **Hardware** tab → **Add controller** → **Create key**. The key is shown once: save it as `node.env` on the controller.
2. Test the link with simulated readings for your project's channels:

   ```bash
   python3 hardware/eg_node.py --env node.env --simulate
   ```

3. For common sensors and relays, use a ready driver: see [hardware/DEVICES.md](hardware/DEVICES.md). For Zigbee2MQTT, ESPHome, Tasmota
   and other devices with MQTT, `python3 hardware/devices.py find ADDRESS` [finds them](hardware/DEVICES.md#devices-on-your-network),
   and `python3 hardware/devices.py find wifi` finds Shelly, Tasmota and others that [need no server](hardware/DEVICES.md#wi-fi-devices-without-a-server).
   For solar inverters, batteries and power meters, see [Modbus](hardware/DEVICES.md#solar-inverters-batteries-and-power-meters).
   Sensors wired to a Raspberry Pi can be read [without writing a file](hardware/DEVICES.md#sensors-wired-to-a-raspberry-pi).
   ESPHome devices can also be [asked directly](hardware/DEVICES.md#esphome-asked-directly), without a server.
   Other devices at home that show their readings [in JSON at a web address](hardware/DEVICES.md#any-device-that-answers-in-json) can be read too.
   For anything else, write a driver, or fill in `read_sensors()`, `apply_command()`, `fail_safe()` and `LIMITS` in
   [hardware/eg_node.py](hardware/eg_node.py) for your wiring, then run it without `--simulate`.
4. Switch the project to **Live hardware**.

The setup of small boards, their [MicroPython client](hardware/micropython/README.md) and the drivers, also those for MQTT, have only been
tested with fake devices so far. The protocol is small enough to port to
anything else: see [hardware/README.md](hardware/README.md).

## Going online

On your own machine the hub listens on `127.0.0.1` over plain HTTP, and nothing else can reach it.
The **Going online** page (linked from *AI connection*) has the steps for changing that.

### In the same house

For your phone, a tablet or a Raspberry Pi in your home network: open **Going online**, press **Open to my home network** and give a
code from your authenticator app. The hub then also answers at a second address, such as `https://workshop.local:8788`. That one is always encrypted.
`http://localhost:8787` stays as it is, so you approve the phone from the computer, and controllers and AI apps need no change.

1. Save the hub's certificate on that page and install it on the phone. The page has the steps for iPhone, Android and other computers.
2. Scan the code on the page with the phone, and sign in.
3. Approve the phone on the computer, under **Security**.

For a Raspberry Pi there is nothing to install: the program that you download on the **Hardware** tab brings the certificate with it.

- **It is closed until you open it**, and one press closes it again.
- **It answers only in the network in which you opened it.** In another Wi-Fi it is closed by itself, and also when the computer changes from Wi-Fi to a cable: open it again there. If your computer is in several networks, the page asks which
  one is your home network. Never choose one of a VPN.
- **The certificate stays good for ten years**, also when your router gives the computer another number. In a network of more than about a thousand
  addresses, that can fail for the address with the number. The one with the name goes on.
- **Your computer's firewall may ask or be in the way.** The page says what to allow. The hub never changes the firewall or the router.
- AI connections, secret addresses for readings and small boards such as an ESP32 cannot use this address.

What it protects against, and what it does not, is in [SECURITY.md](SECURITY.md#the-address-for-your-home-network). It has not been tried
with a real phone yet.

### From anywhere

**The hub refuses to start on any other address without HTTPS.** To reach it from anywhere, or from Claude or ChatGPT, give
it a domain name and TLS. The page goes through this step by step, says what being public means, and checks the address afterwards.

**On a web server**, so that the dashboard opens from anywhere: one command starts the hub in a container with its own
HTTPS certificate. See [docs/hosting.md](docs/hosting.md).

```bash
sh deploy/setup.sh hub.example.org
```

**On your own computer**, there are two free ways:

**A reverse proxy that handles certificates** (for example Caddy, which gets Let's Encrypt
certificates automatically):

```
hub.example.org {
    reverse_proxy 127.0.0.1:8787
}
```

```bash
EG_ORIGIN=https://hub.example.org EG_TRUST_PROXY=1 npm start
```

**Or TLS in the hub itself**, with a certificate you already have:

```bash
EG_ORIGIN=https://hub.example.org EG_HOST=0.0.0.0 EG_PORT=443 EG_TLS_CERT=/path/fullchain.pem EG_TLS_KEY=/path/privkey.pem npm start
```

Once the hub has a new address, it only answers there. Your browser counts as a new device, so have a
recovery code ready for the first sign-in. Controllers need the new address, and AI apps must be
connected again.

If you only need your own devices in the same house, [open the hub to your home network](#in-the-same-house) instead. That keeps it off
the public internet entirely, and is the safest option.

Before exposing it, read the checklist in [SECURITY.md](SECURITY.md#before-you-go-online).

## Configuration

All settings are environment variables, read once at start-up.

| Variable | Default | Meaning |
|---|---|---|
| `EG_PORT` | `8787` | Port to listen on. |
| `EG_HOST` | `127.0.0.1` | Address to bind. |
| `EG_ORIGIN` | `http://localhost:<port>` | The exact public address. Must be `https://` unless it is loopback. Also the only accepted `Host` and `Origin`. |
| `EG_TLS_CERT`, `EG_TLS_KEY` | – | Serve HTTPS directly (TLS 1.2+). |
| `EG_TRUST_PROXY` | off | Set to `1` only when a reverse proxy you control is directly in front (uses `X-Forwarded-For` for rate limits and the audit trail). |
| `EG_DATA_DIR` | `./data` | SQLite database, master key, setup token and the certificate for your home network. Created with owner-only permissions. |
| `EG_MASTER_KEY` | generated | 64 hex characters. Encrypts the authenticator secret and node keys at rest. If unset, a key is generated in `data/master.key`. |
| `EG_SESSION_IDLE_MIN` | `480` | Sign-ins end after this much inactivity. |
| `EG_SESSION_MAX_DAYS` | `14` | Absolute sign-in lifetime. |
| `EG_STEPUP_MIN` | `10` | How long a fresh authenticator code keeps sensitive actions unlocked (1–60). |
| `EG_LOG` | text | Set to `json` for one JSON object per line, for programs that collect logs. The setup token is then only in its file. |
| `EG_CLAUDE_MODEL` | `claude-opus-5-5` | Claude model for optional in-app brainstorming. |
| `EG_OPENAI_API_KEY` | – | Turns on ChatGPT for in-app brainstorming. Read from the environment only; never stored or shown. |
| `EG_OPENAI_MODEL` | `gpt-6.2-sol` | OpenAI model for in-app brainstorming. |

## Running it as a service

The hub can start with the computer, on Windows and on Linux with systemd. See first what would happen; this changes nothing:

```bash
npm run service -- install --dry-run
```

Then install it: on Linux with `sudo`, on Windows in a terminal opened with "Run as administrator".

```bash
npm run service -- install
```

> **Where this was really tried:** on GitHub's test machines with Ubuntu and Windows Server. Each version of the app installs, backs up and
> restores, crashes, updates, takes back a broken update, goes back and is removed there. It was not tried on a home computer, with other kinds of Linux, or
> through a restart of the whole computer. Make a backup before you install, and see that the hub comes back after a restart.

If you have used the hub before, stop it and add `--data data` to take a copy of your data along, or `--new` to begin with nothing.

| Command after `npm run service --` | |
|---|---|
| `update` | Installs the version in this folder. If it does not work, the version before runs again, with your data as it was. The hub is off for a short time, up to 10 minutes if the new version hangs. If another program holds the database, the new version waits until that ends, or until you press Ctrl+C and use `back` |
| `back` | Goes back to the version before the last update, once. While an update waits for another program, gives that update up |
| `status`, `start`, `stop`, `restart` | Use `restart` after changing the settings, and to put a chosen backup in place |
| `remove` | Removes the program and keeps your data. With `--delete-data` everything in the data folder goes too, also the backups |

| | Linux | Windows |
|---|---|---|
| Program | `/opt/enriched-gravity` | `C:\Program Files\Enriched Gravity` |
| Data | `/var/lib/enriched-gravity` | `C:\ProgramData\Enriched Gravity\data` |
| Settings | `/etc/enriched-gravity/hub.env` | `C:\ProgramData\Enriched Gravity\hub.env` |
| Log | `journalctl -u enriched-gravity` | `C:\ProgramData\Enriched Gravity\logs` |
| Runs as | a user of its own, only while it runs | LOCAL SERVICE, through a scheduled task |

- **It downloads nothing and opens nothing.** It installs the files next to it, and only this computer can reach the hub until you change the settings.
- **It leaves what belongs to others alone.** If one of these folders, or a service with this name, was there before, or if others than the
  administrator could change a folder with the program or the settings, it stops and names it. "remove" leaves a settings folder that is not its own as it is, and says so.
  It never deletes a folder that it did not make.
- **On Windows, edit the settings with an editor that you started with "Run as administrator".** If you open the folder in the Explorer and let it give you
  access, your own account may change the settings from then on. The installer then stops and shows the command that takes this back.
- **Going back** after an update that changed the database puts the copy from before the update in place. What you recorded since then is no longer
  shown. It is kept in a folder `database-set-aside-…` inside the data folder. Delete such folders yourself when you no longer need them.
  Your password and authenticator are the ones from before the update. Browsers that you trust now stay trusted, and AI agents have to be connected again.
  An emergency stop stays on, and schedules and rules are off until you switch them on again. If the newer database is too damaged to tell, the emergency
  stop is on in every project with outputs. A version from before schedules and limits has no emergency stop at all, so there it cannot stay on: "back" says so.
- **If an update does not work**, everything goes on as before it. But an emergency stop that you pressed while it was tried stays on, and schedules and rules
  that were off by then stay off. If that cannot be read any more, the emergency stop is on in every project with outputs. The installer, its `status` and the log say so.
  **Then look at the emergency stop of each project yourself**, also after going back. One that the hub could not save, for example because the disk was full, is not kept.
  An "off" that you gave by hand to an output with a schedule or rule meanwhile is not kept either: there the schedule goes on.
- **Room on the disk.** An update and going back need twice the size of the database, and 100 MB more. They do not begin without it.
- **If an update is interrupted**, for example by a power cut, the computer finishes or undoes it when the hub starts again. `status` tells you which version runs.
- For backups and restores on the command line, name the data folder: `EG_DATA_DIR=/var/lib/enriched-gravity`, with administrator rights.
- With your own certificate files, the service must be able to read them. It cannot see home folders on Linux. A reverse proxy avoids this.

For your own service manager, or to watch the hub:

- **Is it working?** `GET /api/health` answers `{"status":"ok"}` with code 200 when the hub can use its
  database, and code 503 when it cannot. It needs no sign-in and says nothing else. Like
  every request, it has to be sent to the address in `EG_ORIGIN`; for example, for the default address:

```bash
curl -f http://localhost:8787/api/health
```

- **Stopping.** On Ctrl+C or a stop signal, the hub lets running requests finish (up to 5 seconds), ends
  live views and closes its database. Asked a second time, it no longer waits for
  requests. Many Windows service tools end a program without asking. No saved data is lost then either.
- **Log.** The hub writes to the terminal, or wherever your service manager sends that. When the app shows
  an error with a number, search the log for the number.

## Backup and restore

A backup is one file with everything in it: projects, readings, plants, photos, your sign-in and the
controller keys. It is encrypted with a passphrase you choose. **Without the passphrase nobody can open
it, and it cannot be recovered**, so keep it somewhere safe, away from the hub.

**In the app:** open Security, choose *Make a backup*, then *Download* it to another device. The hub keeps
working meanwhile. To go back, choose *Restore* or *Restore from a file*. The hub checks the backup, and
puts it in place when you stop the hub and start it again within an hour. Each step asks for the current
password of the hub you are using, not the one from the backup.

**On the command line:** the hub may be running while you make a backup, but stop it before a restore.

```bash
npm run backup -- /path/to/usb-stick
```

```bash
npm run restore -- /path/to/usb-stick/enriched-gravity-20261223T010203Z.egbackup
```

Without a path, the backup goes to `data/backups`. Use `restore` as well to move to a new computer: install
the app there and restore before the first start. For scheduled backups, set `EG_BACKUP_PASSPHRASE`.

Good to know:

- **Nothing is overwritten.** The data from before a restore moves to `data/before-restore-<date>`. Delete
  that folder yourself when you no longer need it. To undo the last restore, stop the hub and run
  `npm run restore -- --undo`. Do not move the files by hand: the database is more than one file.
- Sign in with the password and authenticator from the time of the backup. All sign-ins end, and AI agents
  have to be connected again. A browser the backup does not know, as on a new computer, has to be
  approved: enter a recovery code instead of the authenticator code. It has to be one you had at
  the time of the backup, so keep old codes for as long as you keep the backup. The same goes for the entry in your
  authenticator app, if you replaced it since. Controllers keep working if they were already set up at that time.
- Other things you removed after the backup was made come back, such as a controller, a device you removed
  from the list or a used recovery code. A device you revoked stays revoked, unless the
  database that is replaced is too damaged to read: then revoke it again. Look through the Security page after a restore.
- An address for readings that you removed or renewed since the backup stays ended. Equipment with a renewed address goes on with the new one.
  Equipment you removed is listed on the Hardware tab again, without an address: make a new one there, or remove it. If you deleted the whole
  project since, its addresses work again with it.
- Automation is off after a restore. Check your limits, run a preview and switch it on yourself. An emergency stop stays on until you release it.
- With `EG_MASTER_KEY` set, only backups with the same key can be restored, and the key is not written to
  disk. The key is inside every backup all the same.
- Backups are not made by themselves and are never deleted for you. The overview reminds you when the last one is more than a month old. It does
  not know of those that `npm run backup` saved in another folder.

## Updating

Installed as a service: get the new version into the folder you installed from, and run `npm run service -- update` with administrator rights.

Otherwise, stop the app, replace its files with the new version (keep your `data/` folder), and start it again:

```bash
git pull
```

```bash
npm start
```

**If `git pull` says that `package.json` would be overwritten,** you probably once ran `npm install` in this
folder, for the chat box below. If you changed the file yourself, keep a copy first. Then undo the change and
pull again. What you installed stays:

```bash
git checkout -- package.json
```

**Controllers.** Update `eg_node.py` on each of them too:

1. Switch all outputs off, then stop the old program. Version 0.1.0 leaves outputs as they are when it stops.
2. Keep a copy of your own file under another name, such as `my_node.py`, and take the new `eg_node.py`. If the file is in
   the folder you pull in, run `git checkout -- hardware/eg_node.py` after making the copy, then `git pull` again.
3. Copy your `read_sensors()`, `apply_command()` and `fail_safe()` into the new file, with everything they need. Check two things:
   - **`fail_safe()` really switches every output to its safe state.** In 0.1.0 it only ran when the hub could not be reached.
     Now it also runs at every start, stop and fault, and the program then takes the outputs to be in their safe state.
   - To decline a command, `apply_command()` has to `raise CommandRefused`. Returning means "done".
4. Say in `LIMITS` how long each output may run. Until it has a `maxOnSec` there (a time, or `None` for no limit) or a longest
   run in the hub, an output can only be switched off. If its safe state is not off, also give `safe`, for example
   `"vent": {"safe": 100, "maxOnSec": None}`. [More about this](hardware/README.md#using-the-reference-client).
5. Start the new program, and try each output while you watch. One with a longest run first takes its break after a
   start, so it can refuse to run for a minute or more.

The key and `node.env` stay as they are.

If the new version stores data differently, it upgrades your database as it starts. It first saves
a copy of the database in `data/backups/` (the last three are kept; photo files are not copied), then makes every change in one step: either
all of it works, or your data stays exactly as it was and the app tells you why.

Versions after 0.1.0 refuse to open a database newer than themselves. Version 0.1.0 itself does
not check, so never start it on an upgraded database without restoring the backup first. To go back,
stop the app, move `enriched-gravity.db`, `enriched-gravity.db-wal` and `enriched-gravity.db-shm`
out of `data/`, copy the backup to `data/enriched-gravity.db`, and start the older version.
Anything recorded since the upgrade is not in that copy, and **neither is an emergency stop that you pressed since then.**
Version 1.0.0-beta.1 and later notice an older copy when they start: the emergency stop is then on in every project with outputs, and
schedules, rules and dosing are off. Look at your hardware, then release it on the Automation tab. It is not noticed if you put the whole `data/`
folder back, because everything in it is equally old, nor if the copy was made since the hub last started and the hub was then cut off
instead of stopped, nor if you go back to the newer database after an earlier version has run on the older one.
Earlier versions notice nothing, and go on with the schedules from then. In all these cases, switch off the power of
the outputs first, start the hub, press the emergency stop again, and only then switch the power on. After going back by hand, also look
through the devices on the Security page and the connections on the AI connection page: what you ended since the copy was made works
again. In one rare case the hub stops everything although nothing is wrong: when the date was once far ahead, and you ran an earlier
version on an older copy in between.

## In-app brainstorming (optional)

The connection above is the main way to work with your AI and needs nothing extra. If you would
also like a chat box on the New project page, set up one or both services on the *server*. Both
are off until you do, and both are paid API accounts, separate from a Claude or ChatGPT
subscription.

**Claude:**

```bash
npm install --no-save @anthropic-ai/sdk
```

(`--no-save` leaves `package.json` alone, so that the next `git pull` works.)

then sign the server in. Either the browser sign-in (no key to manage):

```bash
ant auth login
```

or an API key in the server's environment (`ANTHROPIC_API_KEY`). The hub never stores a key and
never asks for one in the browser. API usage is billed by Anthropic to that account. The request
enables Anthropic's server-side refusal fallbacks, so a declined request is retried on a fallback
model automatically.

**ChatGPT:** set `EG_OPENAI_API_KEY` in the server's environment. There is nothing to install. The
name is deliberately not `OPENAI_API_KEY`, so a key you set for another tool never turns this on.
Usage is billed by OpenAI. The request asks OpenAI not to store the conversation for later retrieval
(`store: false`).

The chat sends what you type and your draft settings to the service you pick. If both are set up,
switching starts a new chat, so one service never receives what you said to the other.

## Changing the front end

There is no build step: edit the files in `public/` and restart. Static files are read into an
exact allow-list at start-up (which is also why no request path can reach outside `public/`).
The page runs under a strict Content-Security-Policy with Trusted Types: no inline scripts or
styles, no `innerHTML`, no third-party origins. Build DOM with the `h()` helper in
`public/js/dom.js`.

Two tools help, both using an installed copy of Firefox (open source) and temporary simulated data:

```bash
npm run check:ui    # opens every screen at desktop and phone size, dark and light, and tries the main actions
npm run measure     # start-up time, memory, page weight and response times
```

The goals and the latest numbers are in [docs/performance.md](docs/performance.md).

## Project layout

[How the app is put together](docs/architecture.md), [how to work on it](CONTRIBUTING.md) and
[what changed](CHANGELOG.md) have pages of their own.

```
server/      index.js (router, request pipeline)   security.js (crypto, headers, limits)
             auth.js (owner, devices, sessions)    oauth.js (connector sign-in, tokens)
             agents.js (Claude or ChatGPT?)        mcp.js (agent tools)
             address.js  online.js (going online: checks the hub's own address)
             schema.js (design validation + agent guide)
             store.js (database)  migrations.js (database upgrades)
             automation.js (runs schedules and rules)  automation-format.js (checks them)  limits.js (decides)
             plants.js (batches, stages, grow log)  plants-catalog.js (starting plans)
             photos.js (photos of batches)  jpeg.js (rebuilds uploads without hidden data)
             history.js (hourly and daily summaries, CSV downloads)
             alerts.js (what is wrong now, and what was)
             notify.js, notify-send.js, notify-mail.js (messages about alerts outside the app: ntfy, webhook, e-mail)
             projects.js  telemetry.js (live data, simulator, node sync)  sim-values.js (ordinary values for sensors)  templates.js (what a new project starts with)  ai.js
             links.js, link-format.js (equipment that sends readings to a secret address)
             word.js, last-words.js (what each source last said about an on/off sensor: alerts go by it)
             hardware-files.js, hardware-list.js (the download with the programs in hardware/)
             machines/ (the Nutrient Dosing Machine: parts, signals, simulator)
public/      index.html, sw.js, css/, js/ (dom, api, app, offline, theme, catalog, chart, zoom, twin3d, twin2d, ndm3, widgets, qr, popup, views/), fonts/, models/
hardware/    eg_node.py (reference node client), README.md (protocol)
             devices.py, drivers/ (open device interface, see DEVICES.md), micropython/ (ESP32, Pico W)
deploy/      setup.sh, compose.yaml, Dockerfile, Caddyfile (the hub on a web server, see docs/hosting.md)
tools/       mcp-bridge.js (stdio bridge for Claude Desktop)   test-mode.js (signed in, on temporary data)
             service.js, service/ (install as a service on Linux and Windows, update, go back)
             ui-check.js (tries every screen in Firefox)     measure.js (speed and size)
             check-speed.js (limits for start-up and memory, shows size)
             check-hosting.js (starts deploy/ in containers and uses it)
test/        smoke.test.js (end-to-end security and behaviour checks)
             migrations.test.js (updating from 0.1.0 without losing anything)
             links.test.js (equipment that sends readings, pairing)
             plants.test.js (batches, stages, grow log, photos)
             history.test.js (summaries and downloads)
             automation.test.js, decisions.test.js, limits-cases.json (schedules, rules, limits, emergency stop)
             alerts.test.js (when alerts open and end)
             look-back.test.js (several alerts at once, removed sensors, the older log), copy-project.test.js
             last-words.test.js (a leak stays an alert, whatever happens to the project meanwhile)
             notify.test.js, notify-faults.test.js, notify-room.test.js (messages outside the app, sent to pretend servers)
             stop-reasons.test.js (after a restore or an undone update: who stopped what)
             machine.test.js (the Nutrient Dosing Machine: model, control screen and simulator agree)
             ai-connections.test.js (Claude and ChatGPT sign-in, limits, labels)
             real/update.js (updates from one version to another and goes back, for real)
```

## Honest limits

- **Tested here:** the full browser flow, simulator, node client, MCP tools through the bridge,
  and the sign-in for Claude and ChatGPT against a local test client that follows their published
  documentation. GitHub also connects the official open source MCP client libraries to a hub
  (`test/mcp-client`). **Not yet tested:** a connection from the real Claude or ChatGPT (that needs a
  public HTTPS address), OpenAI's Secure MCP Tunnel, Claude Code itself, always-on agents such as OpenAI's Dots or
  Claude Duet, and in-app brainstorming against the live APIs.
- Hardware cost ranges and parts lists are rough guides, not quotes.
- Schedules and rules run on the hub, so they stop when it does; the controller then puts every output in its
  safe state. Do not let anything important depend on them alone. `eg_node.py` keeps the limits also without the hub.
- Alerts show inside the app. Messages outside it are off until you set them up, and have only been tested with
  pretend servers. When the hub, its power or its internet connection is down, it cannot send any. An alert never
  switches anything off. Limits come from the channel's `warnLow` and `warnHigh` (for an on/off sensor, from the state that should warn
  and how long it has to last; after a restart of the hub, that time starts again). Each device that reports an on/off sensor keeps its own
  last word until it says another one, so the alert of a leak or a door stays while that device is off. What changes while the hub
  and the program at home cannot reach each other for over an hour may stay unknown until the sensor speaks again. A channel without
  them only alerts when its sensor goes silent or sits at the end of its scale. Zero and percentages
  do not count as the end of a scale, because dark nights and full tanks are ordinary.
- Old history is deleted by date. If the hub's date is suddenly more than a day later than expected, or than the last reading when you update from 0.1.0, deleting pauses: for three days, or
  from two weeks on until you confirm the date under **Alerts**. Readings taken with a wrong date keep it. While the
  hub's date or time is wrong, codes from your authenticator app do not fit. Set the clock right first, or sign in with a recovery code.
- This software is not a safety system. Design the hardware to fail safe on its own.

## Roadmap

- Passkeys (WebAuthn) as a second factor
- Trying the device drivers and the MicroPython client on real hardware
- Schedules and rules for live hardware

## License

Software: [AGPL-3.0-or-later](LICENSING.md). Hardware designs you publish with it: CERN-OHL-S-2.0
is recommended. Contributions welcome.
