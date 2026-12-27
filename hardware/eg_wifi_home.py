# SPDX-License-Identifier: AGPL-3.0-or-later
"""Wi-Fi devices for home.py: a source as eg_sources.py describes it. It only reads. What was found stays in home.json, so the
names are the same after a restart, also when a device is away. `home.py --add wifi` looks again."""
from eg_devices import clean, fits
from eg_wifi import KINDS, Wifi, place
from eg_wifi_find import MOST_DEVICES, MOST_POINTS, offers, search

KEY = "wifi"
TITLE = "Shelly, Tasmota, HomeWizard, AirGradient, Awair and WLED, without a server"
MORE = "Read some of them with a second program: it needs a new code from the Hardware tab and a --folder of its own. Or use them through devices.json: see DEVICES.md, \"Wi-Fi devices without a server\""


def check_settings(settings):
    try:
        devices = settings["devices"]
        good = isinstance(devices, list) and len(devices) <= MOST_DEVICES
        for d in devices if good else ():
            place(d["address"])
            good = good and d["kind"] in KINDS and all(isinstance(d[k], str) and 0 < len(d[k]) <= 64 for k in ("id", "name")) and len(d["points"]) <= MOST_POINTS
            for key, p in d["points"].items():
                good = good and fits(key, {"type": "text"}) and p["type"] in ("number", "boolean") and all(isinstance(p[k], str) and len(p[k]) <= 60 for k in ("label", "unit"))
    except (KeyError, TypeError, AttributeError):
        good = False
    if not good:
        raise ValueError("the part \"wifi\" of home.json is not in order")


def repair(settings):
    """The devices that are in order in damaged settings."""
    devices = []
    for d in settings["devices"]:
        try:
            check_settings({"devices": devices + [d]})
            devices.append(d)
        except ValueError:
            pass
    return {"devices": devices} if devices else None


def set_up(folder, ask, old):
    try:
        found = search(folder, ask)
    except (OSError, ValueError) as e:  # such as a damaged file with passwords: the other questions go on
        print("Wi-Fi devices are left out: %s. Put that right, and start this program once with --add wifi" % clean(str(e)))
        return old
    if found is None:
        return old
    usable = [d for d in found if "problem" not in d]
    switches = sum(len(d["outputs"]) for d in usable)
    if switches:
        print("\nWi-Fi switches found: %d. The hub can show their state, but not switch them. To choose and approve those it may switch, on this computer, start this program once with --add switches" % switches)
    kept = {d["id"]: {k: d[k] for k in ("kind", "address", "id", "name", "points")} for d in usable if d["points"]}
    for d in (old or {}).get("devices", []):  # a sensor behind a device may have nothing to say just now
        now = kept.get(d["id"])
        if now and now["kind"] == d["kind"]:
            silent = {key: p for key, p in d["points"].items() if key not in now["points"]}
            now["points"] = dict(list(dict(now["points"], **silent).items())[:MOST_POINTS])
            if silent:
                print("Kept, although they have no reading now: " + ", ".join("%s %s" % (d["name"], p["label"]) for p in silent.values()))
    away = [d for d in (old or {}).get("devices", []) if d["id"] not in kept]
    if away:
        print("Kept, although they did not answer now: " + ", ".join(d["name"] for d in away))
    return {"devices": (list(kept.values()) + away)[:MOST_DEVICES]}


def switches(settings, folder, ask):
    return [f for f in offers(search(folder, ask) or []) if f["output"] and "problem" not in f], {}


class Source:
    def __init__(self, settings, folder, log):
        self.wifi, self.told, self.readings, self.found = Wifi(folder, log), False, {}, []
        try:
            self.wifi.passwords()
        except (OSError, ValueError) as e:  # these devices have no readings then, but everything else goes on
            log("[wifi] No Wi-Fi device is read: %s" % e)
        for d in settings["devices"]:
            for key, p in d["points"].items():
                name = "%s:%s/%s" % (KEY, d["id"], key)
                self.found.append({"name": name, "label": ("%s %s" % (d["name"], p["label"]))[:80], "unit": p["unit"], "type": p["type"], "output": False, "device": d["name"]})
                self.readings[name] = (d, key)

    def results(self):
        told, self.told = self.told, True
        return None if told else self.found

    def value(self, name):
        d, key = self.readings[name]
        reading = self.wifi.reading(d["kind"], d["address"], d["id"], key)
        value, age = reading.get()
        # A new version of its software may say it in another way.
        if isinstance(value, bool) != (d["points"][key]["type"] == "boolean") or clean(str(reading.unit)[:12]) != d["points"][key]["unit"]:
            raise ValueError("the device means something else by that now")
        return value, age

    def close(self):
        self.wifi.close()


def start(settings, folder, log):
    return Source(settings, folder, log)
