# The hub on a web server

Run the hub on a server on the internet, and its dashboard opens from anywhere: `https://hub.example.org`. Your equipment
stays where it is and calls the hub, so nothing at home has to be opened to the internet.

Read [Before you go online](../SECURITY.md#before-you-go-online) first.

## What you need

- **A Linux server** of your own, such as a small rented one, with 1 GB of memory. Providers usually charge a monthly fee.
- **A name** that leads to the server's public address: an A record, and an AAAA record if the server has an IPv6 address.
- **Ports 80 and 443** open in the provider's firewall. Nothing else of the hub is reachable from outside.
- **[Docker](https://docs.docker.com/engine/install/)** with Compose, and Git, on the server.

## Start it

On the server:

```bash
git clone https://github.com/kfost-source/enriched-gravity.git
cd enriched-gravity
sh deploy/setup.sh hub.example.org
```

It starts two containers: the hub, and [Caddy](https://caddyserver.com/), which gets the HTTPS certificate free of charge and
renews it. Then it shows the address and a **setup token**. Open the address and create your account with the token right away.

To try it on your own computer first, use `localhost` as the name. Your browser then warns about the certificate, which
is only valid on that computer.

## Connect your equipment

Open a project and go to **Hardware**. These are the ways, and a project can use all of them:

| Your equipment | How it connects | Outputs |
| --- | --- | --- |
| Can use the internet by itself: Home Assistant, Shelly, ESPHome, LoRaWAN, Node-RED, scripts, services with webhooks | It sends readings to a secret address that the hub makes for it | No, readings only |
| Is in a network at home or elsewhere: Zigbee2MQTT, ESPHome, Tasmota and others with MQTT, and solar inverters, batteries, power meters and controllers with Modbus, and whatever Home Assistant knows there | [A program on a computer there](../hardware/DEVICES.md#the-program-at-home) finds it and passes on the readings you pick. It is paired with a one-time code | Only those you approve on that computer |
| Is in your Wi-Fi and answers there: Shelly, Tasmota, HomeWizard, AirGradient, Awair | The same program, [without a server](../hardware/DEVICES.md#wi-fi-devices-without-a-server) in between | Only those you approve on that computer |
| Is a controller board you build yourself | With a key, over signed requests | Yes, within the limits you set |

When readings arrive, the hub lists them. Tick those you want, and they are on the dashboard.

A server far away is not a place for safety. When the connection is down, the hub cannot switch anything off, so the limits have to be
in the controller, and outputs have to be wired so that they [go off by themselves](../hardware/README.md#wiring-principles).

### What a secret address understands

`POST` or `PUT` with JSON, a form, or one `name=value` on each line, up to 64 KB. Or `GET` with the readings after a question mark:

```bash
curl "https://hub.example.org/api/in/SECRET?temperature=21.5&humidity=40"
```

Numbers, on/off words and values with a unit (`"21.5 °C"`) are readings. Values inside other values get a name with dots, such as
`shed.temperature`. Times and other text are left out. The answer says how many readings were found, and how many went to the dashboard. A link
takes up to 300 messages a minute and remembers up to 200 different readings.

The hub keeps the last word about anything that is on or off until the next one, so a leak sensor may speak only when it changes. If the
answer is 503, the reading could not be saved: send what the sensor says at that moment, not an older message from a queue.

Give each device an address of its own. If several devices share one, their numbers get mixed in one sensor. For on/off readings the hub keeps
devices apart if each message names its device, such as in `device_id`, `devEui`, `mac` or `device`: a sensor that warns then does so for each of
them, up to 50 for a reading. A gateway may name itself as well as
the sensor behind it, such as `mac` with `nodeId` or `sensorId`: together they tell which one it was, so send the same names each time. In a list, keep each device at the same place. If a device
gets another name, or adds one only sometimes, the hub may take it for another device, and an alert of the old one stays until you choose *Is it gone?*
Without a name, the "dry" of one device ends the alert of another.

## Move a hub that you already have

1. In the old hub, choose **Security**, *Make a backup*, and download it. Then stop the old hub, so that there are not two.
2. Start the hub on the server as above, but do not create an account. Copy the backup file there, and in the project's folder run:

   ```bash
   docker compose --file deploy/compose.yaml stop hub
   docker compose --file deploy/compose.yaml run --rm --volume "$PWD/my.egbackup:/tmp/my.egbackup:ro" hub node tools/backup.js restore /tmp/my.egbackup
   docker compose --file deploy/compose.yaml start hub
   ```

   If it may not read the file, run `chmod 644 my.egbackup` first.
3. Sign in with your old password and a **recovery code**: at the new address your browser counts as a new device.
4. Give each controller and all other equipment the new address, and connect AI apps again.

## Look after it

All of these in the project's folder:

| | |
| --- | --- |
| Update | `git pull`, then `sh deploy/setup.sh`. Make a backup first |
| See its messages | `docker compose --file deploy/compose.yaml logs --tail 100` |
| Stop it | `docker compose --file deploy/compose.yaml stop` |
| Start it | `docker compose --file deploy/compose.yaml start` |
| Change its name | `sh deploy/setup.sh new.example.org` |
| Other [settings](../README.md#configuration) | Write them into `deploy/hub.env`, one `NAME=value` on each line. Then `sh deploy/setup.sh` |

- **Backups:** make them on the Security page and download them. The server can be lost with everything on it.
- **The data** is in the Docker volume `enriched-gravity_data`. `docker compose down` keeps it. **`docker compose down --volumes` deletes it for good.**
- **Keep the server up to date**, too. `sh deploy/setup.sh` rebuilds the hub with the Node.js that Docker has already. To get newer ones of Node.js and Caddy,
  run `docker compose --file deploy/compose.yaml build --pull` and `docker compose --file deploy/compose.yaml pull caddy` before it.

## On a hosting platform

Platforms that run a container for you can work too. None has been tried so far. It needs:

- the image from `deploy/Dockerfile`, built from the project's folder, with visitors led to its port 8787;
- a disk that stays, at `/data`, that user 1000 may write to. Without one, every restart deletes everything;
- **exactly one** running copy that is never put to sleep;
- `EG_ORIGIN=https://` followed by the public name, and `EG_TRUST_PROXY=1` if the platform puts the visitor's address last in `X-Forwarded-For`.
  The **Going online** page checks this.

Ordinary web space for PHP or plain files is not enough: the hub is a program that has to keep running.
