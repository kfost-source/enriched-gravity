# SPDX-License-Identifier: AGPL-3.0-or-later
"""Finds devices that describe themselves over MQTT, and says which driver fits each.

It reads two formats: the one made for Home Assistant, which ESPHome, Zigbee2MQTT and many others use
(HOMEASSISTANT/.../config), and Tasmota's own (tasmota/discovery/...). It only listens. What a device says is data
from outside: nothing in it is run, and what is not fully understood is listed with the reason, not guessed.
"""
import json
import re

from eg_devices import clean, fits

PLACES = ("homeassistant/", "tasmota/discovery/")
TOPICS = tuple(place + "#" for place in PLACES)
MOST = 2000                 # descriptions
LONGEST = 32 * 1024         # bytes in one
LARGEST = 4 * 1024 * 1024   # bytes in all
LONGEST_TOPIC = 300         # characters
LONGEST_TEMPLATE = 300      # characters
MOST_PARTS = 100            # things one device offers in one description
BRIDGE_ONLY = {"sensor": 3 * 3600, "binary_sensor": 25 * 3600}  # seconds, see entity()
SHORT = {"stat_t": "state_topic", "cmd_t": "command_topic", "val_tpl": "value_template", "avty": "availability", "avty_t": "availability_topic",
         "avty_tpl": "availability_template", "pl_avail": "payload_available", "pl_not_avail": "payload_not_available", "pl_on": "payload_on", "pl_off": "payload_off",
         "stat_on": "state_on", "stat_off": "state_off", "unit_of_meas": "unit_of_measurement", "dev": "device", "uniq_id": "unique_id", "cmps": "components",
         "p": "platform", "exp_aft": "expire_after", "stat_cla": "state_class", "dev_cla": "device_class", "cmd_tpl": "command_template", "t": "topic"}
# {{ value_json.a.b }} or {{ value_json['a']["b"][0] }}, perhaps followed by a harmless filter. Templates are a language of their own: this reads no more of it.
TEMPLATE = re.compile(r"""\{\{-?\s*value_json((?:\.\w+|\[\s*(?:'[^'\]]*'|"[^"\]]*"|\d+)\s*\])+)\s*(?:\|\s*(?:float|int|is_defined|round(?:\(\s*(?:\d+\s*)?\))?)\s*)*-?\}\}""")
PART = re.compile(r"""\.(\w+)|\[\s*(?:'([^']*)'|"([^"]*)"|(\d+))\s*\]""")


class NotThis(Exception):
    """This cannot be used, and why."""


def path_of(template):
    """Where a template looks in the message: "" for all of it."""
    if template is None:
        return ""
    if len(str(template)) > LONGEST_TEMPLATE:
        raise NotThis("its template is too long")
    if re.fullmatch(r"\{\{\s*value\s*\}\}", str(template).strip()):
        return ""
    found = TEMPLATE.fullmatch(str(template).strip())
    if not found:
        raise NotThis("it calculates its value in a way this program does not know")
    parts = [next(p for p in m.groups() if p is not None) for m in PART.finditer(found[1])]
    if any(not p or "." in p or "=" in p or "#" in p for p in parts):
        raise NotThis("a name in its messages has a sign this program does not know")
    return ".".join(parts)


def short(value, most):
    """For showing it. Cut first: cleaning takes time for each letter."""
    return clean(str(value)[:most])


def word(value):
    return "true" if value is True else "false" if value is False else str(value)


def where(topic, path=""):
    if not isinstance(topic, str) or not topic or "#" in topic or "+" in topic:
        raise NotThis("it does not name a proper topic")
    return topic + ("#" + path if path else "")


def long_names(d):
    if not isinstance(d, dict):
        raise NotThis("its description is not in order")
    out = {SHORT.get(k, k): v for k, v in d.items()}
    base = out.get("~")
    if isinstance(base, str):
        for key, value in out.items():
            if key.endswith("topic") and isinstance(value, str) and value:
                out[key] = base + value[1:] if value[0] == "~" else value[:-1] + base if value[-1] == "~" else value
    if "availability" in out and isinstance(out["availability"], list):
        out["availability"] = [long_names({**({"~": base} if base else {}), **a}) if isinstance(a, dict) else a for a in out["availability"]]
    return out


def online_rules(d):
    """What must be true for the device to be there. All of it, even if the device would be content with one."""
    listed = d.get("availability") or ([{"topic": d["availability_topic"], "value_template": d.get("availability_template"), "payload_available": d.get("payload_available", "online")}] if d.get("availability_topic") else [])
    listed, rules = listed if isinstance(listed, list) else [listed], []
    if len(listed) > 2:
        raise NotThis("it depends on more than two others")
    for a in listed:
        if not isinstance(a, dict):
            raise NotThis("its description is not in order")
        wanted = word(a.get("payload_available", "online"))
        if "=" in wanted:
            raise NotThis("the word for \"online\" has a sign this program does not know")
        rules.append("%s=%s" % (where(a.get("topic"), path_of(a.get("value_template"))), wanted))
    return dict(zip(("online", "online_too"), rules))


def class_of(value):
    """What an on/off sensor stands for, if this may be such a word."""
    return value if isinstance(value, str) and re.fullmatch("[a-z_]{1,30}", value) else None


def entity(kind, d, device):
    """One thing a device offers, as {type, driver, settings, ...}."""
    name = d.get("name") or (None if "name" in d else d.get("device_class")) or ""
    label = " ".join(str(x) for x in (device, name) if x) or str(d.get("unique_id") or "?")
    out = {"label": short(label, 80), "unit": "", "type": "boolean", "output": kind == "switch", "device": short(str(device), 40)}
    try:
        if kind not in ("sensor", "binary_sensor", "switch"):
            raise NotThis("this program does not know this kind yet: %s" % short(kind, 30))
        source, rules = where(d.get("state_topic"), path_of(d.get("value_template"))), online_rules(d)
        # A bridge vouches only for itself, not for the device behind it. So a silent device counts for a limited time.
        bridge = len(rules) == 1 and rules["online"].split("=")[0].split("#")[0].endswith("/bridge/state")
        old = d.get("expire_after") or (BRIDGE_ONLY.get(kind, 0) if bridge else 0 if rules else 3600)
        if d.get("off_delay"):
            raise NotThis("it never says when it is off again")
        if kind == "sensor":
            unit = d.get("unit_of_measurement")
            if not unit and not d.get("state_class"):
                raise NotThis("it sends words, not a number")
            out.update(type="number", unit=short(unit or "", 12), driver="mqtt_sensor", point="value", settings=dict(rules, value=source, stale_after=old))
        elif kind == "binary_sensor":
            out.update(driver="mqtt_contact", point="on", settings=dict(rules, value=source, on=word(d.get("payload_on", "ON")), off=word(d.get("payload_off", "OFF")), stale_after=old))
            if class_of(d.get("device_class")):
                out["class"] = d["device_class"]
        else:
            if d.get("command_template"):
                raise NotThis("its commands are made in a way this program does not know")
            if not rules:
                raise NotThis("it does not report whether it is online, so nobody could tell that it is off")
            on, off = word(d.get("payload_on", "ON")), word(d.get("payload_off", "OFF"))
            out.update(driver="mqtt_switch", point="on", settings=dict(rules, state=source, state_on=word(d.get("state_on", on)), state_off=word(d.get("state_off", off)),
                                                                       command=where(d.get("command_topic")), command_on=on, command_off=off))
        out["name"] = source
        for key, value in out["settings"].items():
            spec = {"type": "integer", "min": 0, "max": 604800} if key == "stale_after" else {"type": "text"}
            if not fits(value, spec):
                raise NotThis("\"%s\" has letters or a length this program cannot use. Give the device a simpler name" % short(value, 60))
    except NotThis as e:
        out["problem"] = str(e)
        out.pop("settings", None)
    return out


class Finder:
    def __init__(self):
        self.heard, self.size, self.news = {}, 0, False

    def feed(self, topic, payload):
        """One message. An empty one means that the device was removed. Returns whether it was a description."""
        if not topic.startswith(PLACES) or not topic.endswith(("/config", "/sensors")):
            return False  # some devices send their readings there too
        if len(topic) > LONGEST_TOPIC or self.heard.get(topic) == payload:
            return True  # no device has such a name, or it was said again
        self.news = True
        self.size -= len(self.heard.pop(topic, b""))
        if payload and len(payload) <= LONGEST and len(self.heard) < MOST and self.size + len(payload) <= LARGEST:
            self.heard[topic] = payload
            self.size += len(payload)
        return True

    def fresh(self):
        """What has been heard, for results(), or None if that is nothing new since the last time."""
        news, self.news = self.news, False
        return dict(self.heard) if news else None

    def results(self, heard=None):
        """Everything found: what can be used first, each name once."""
        heard = self.heard if heard is None else heard
        found, seen = [], set()
        for topic, payload in sorted(heard.items()):
            parts = topic.split("/")
            if parts[-1] != "config":
                continue
            try:
                d = json.loads(payload.decode())
                if parts[0] == "homeassistant" and len(parts) in (4, 5):
                    found += self.home_assistant(parts, d)
                elif parts[:2] == ["tasmota", "discovery"] and len(parts) == 4:
                    found += self.tasmota(d, heard.get("/".join(parts[:-1] + ["sensors"])))
            except (ValueError, KeyError, TypeError, IndexError, AttributeError, RecursionError, NotThis):
                found.append({"label": short(topic, 80), "unit": "", "type": "number", "output": False, "problem": "its description is not in order"})
        out = []
        for item in sorted(found, key=lambda i: ("problem" in i, i["output"], i["label"].lower())):
            key = (item.get("name"), item["output"], item["label"] if "problem" in item else "")
            if key not in seen:
                seen.add(key)
                out.append(item)
        return out

    @staticmethod
    def home_assistant(parts, d):
        d = long_names(d)
        about = d.get("device") if isinstance(d.get("device"), dict) else {}
        device = about.get("name") or ""
        if parts[1] != "device":
            return [entity(parts[1], d, device)]
        shared = {k: v for k, v in d.items() if k not in ("components", "device", "origin", "o")}
        if len(d["components"]) > MOST_PARTS:
            raise NotThis("it offers too much at once")
        out = []
        for part in d["components"].values():
            part = long_names({**({"~": d["~"]} if "~" in d else {}), **part})
            if set(part) - {"platform", "~"}:  # with nothing else, it was removed
                out.append(entity(str(part.get("platform")), {**shared, **part}, device))
        return out

    @staticmethod
    def tasmota(d, sensors):
        command, status, regular = (d["ft"].replace("%prefix%", p).replace("%topic%", d["t"]) for p in d["tp"][:3])
        rules = {"availability_topic": regular + "LWT", "payload_available": d["onln"]}
        off, on = d["state"][:2]
        relays, out = [i for i, kind in enumerate(d["rl"], 1) if kind == 1], []
        for i in relays:
            power = "POWER%d" % i if len(relays) > 1 or i > 1 else "POWER"
            name = d["fn"][i - 1] if i <= len(d["fn"]) else None
            out.append(entity("switch", {**rules, "name": name if name != d["dn"] else None, "state_topic": status + power, "command_topic": command + power, "payload_on": on, "payload_off": off}, d["dn"]))
        values = json.loads(sensors.decode())["sn"] if sensors else {}
        units = {"Temperature": "°" + str(values.get("TempUnit", "C")), "DewPoint": "°" + str(values.get("TempUnit", "C")), "Humidity": "%", "Pressure": str(values.get("PressureUnit", "hPa")),
                 "Power": "W", "ApparentPower": "VA", "ReactivePower": "var", "Voltage": "V", "Current": "A", "Total": "kWh", "Today": "kWh", "Yesterday": "kWh", "Illuminance": "lx", "CarbonDioxide": "ppm", "Distance": "cm"}
        for part, inside in values.items():
            for name, value in inside.items() if isinstance(inside, dict) else ():
                if isinstance(value, (int, float)) and not isinstance(value, bool):
                    out.append(entity("sensor", {**rules, "name": "%s %s" % (part, name), "state_topic": regular + "SENSOR", "state_class": "measurement",
                                                 "value_template": "{{ value_json['%s']['%s'] }}" % (part, name), "unit_of_measurement": units.get(name)}, d["dn"]))
        return out
