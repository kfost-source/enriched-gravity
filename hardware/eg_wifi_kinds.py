# SPDX-License-Identifier: AGPL-3.0-or-later
"""What each make of Wi-Fi device is asked in the home network, and what its answers mean.

Written from the makers' documentation (and Tasmota's source): NEVER RUN WITH REAL DEVICES by this project. For the first
generation of Shelly, only a part of that documentation could be read; the rest is what other open source programs expect.
An answer is data from outside: it is read, never run, and what is not understood is left out, not guessed.

Each kind has
    login                 how it takes a password: None, "basic" or "digest"
    find(ask)             {id, name, locked} if this is such a device. No password is sent yet
    look(ask)             everything it says now, with its "id"
    names(ask, data)      the names its owner gave, for the finder only
    points(data, names)   {key: (label, unit, value, age in seconds or None if nobody knows)}
    look_outputs(ask)     only what outputs() needs, if that is less
    outputs(data, names)  {number: (label, is it on, is a timer running that will switch it)}
    limited(ask, n, on)   does the device itself end this state after a time that its owner has set? An error if that is unclear
    switch(ask, n, on, seconds)   seconds: the device goes back by itself after that. Returns whether it can do that
where ask(path, method, body, login) returns parsed JSON.
"""
import calendar
import collections
import re
import time

SLEEPS = "it runs on a battery and sleeps, so it can't be asked. Let it report by itself: over MQTT, or to an address from \"Connect equipment\" in the app"

ODD = (LookupError, TypeError, ValueError, AttributeError, ArithmeticError, RecursionError)  # what an answer can cause that is not as expected


class NotUsable(Exception):
    """This device cannot be used, and why."""


def one(value):
    """An id as it is kept: a device writes its own in several ways."""
    value = re.sub(r"[^0-9a-z]", "", str(value).lower()) if isinstance(value, (str, int)) else ""
    if not 4 <= len(value) <= 64 or len(set(value)) == 1:  # 000000000000 is nobody
        raise ValueError("the device doesn't say who it is")
    return value


def part(value, *path):
    """Something inside JSON, or None."""
    for key in path:
        if isinstance(value, dict):
            value = value.get(key)
        elif isinstance(value, list) and isinstance(key, int) and key < len(value):
            value = value[key]
        else:
            return None
    return value


def own_number(value):
    """The number that a sensor behind a device has of its own, or "". Its place in a list may go to another sensor one day."""
    return re.sub(r"[^0-9a-z]", "", value.lower()) if isinstance(value, str) else ""


def is_set(value):
    """A time in the settings of a device: true or a number above 0 if there is one."""
    if isinstance(value, (bool, int, float)) and value >= 0:
        return value > 0
    raise ValueError("it isn't clear whether the device has a time set")


def numbered(value):
    return list(enumerate(value)) if isinstance(value, list) else []


def called(own, word, number, how_many):
    """What to call a part of a device: its own name, or "Switch 1", or nothing if it is the only one."""
    return own if isinstance(own, str) and own else "" if how_many == 1 else "%s %s" % (word, number)


def joined(*words):
    return " ".join(w for w in words if w)


def since(now, then):
    """The age of something, from two times of the same clock. A clock that cannot be right tells nothing."""
    good = all(isinstance(t, (int, float)) and not isinstance(t, bool) and t > 1.6e9 for t in (now, then))
    return max(0, now - then) if good and now - then > -120 else None


# For Shelly2. component: (its name, {key: (label, unit, where)})
POWER = {"apower": ("power", "W", ("apower",)), "voltage": ("voltage", "V", ("voltage",)), "current": ("current", "A", ("current",)),
         "energy": ("energy", "Wh", ("aenergy", "total")), "returned": ("returned energy", "Wh", ("ret_aenergy", "total"))}
LIGHT = dict(POWER, on=("on", "", ("output",)), brightness=("brightness", "%", ("brightness",)))
PHASE = {"power": ("power", "W", ("act_power",)), "voltage": ("voltage", "V", ("voltage",)), "current": ("current", "A", ("current",)), "pf": ("power factor", "", ("pf",))}
PHASES = {"%s_%s" % (p, k): ("phase %s %s" % (p.upper(), label), unit, ("%s_%s" % (p, where[0]),)) for p in "abc" for k, (label, unit, where) in PHASE.items()}
PARTS = {
    "switch": ("Switch", dict(POWER, on=("on", "", ("output",)), inside=("temperature inside", "°C", ("temperature", "tC")))),
    "cover": ("Cover", dict(POWER, position=("position", "%", ("current_pos",)))),
    "light": ("Light", LIGHT), "rgb": ("Light", LIGHT), "rgbw": ("Light", LIGHT), "cct": ("Light", LIGHT),
    "pm1": ("Meter", POWER),
    "em1": ("Meter", PHASE),
    "em1data": ("Meter", {"energy": ("energy", "Wh", ("total_act_energy",)), "returned": ("returned energy", "Wh", ("total_act_ret_energy",))}),
    "em": ("Meter", dict({"power": ("power", "W", ("total_act_power",)), "current": ("current", "A", ("total_current",))}, **PHASES)),
    "emdata": ("Meter", {"energy": ("energy", "Wh", ("total_act",)), "returned": ("returned energy", "Wh", ("total_act_ret",))}),
    "temperature": ("Temperature", {"value": ("", "°C", ("tC",))}),
    "humidity": ("Humidity", {"value": ("", "%", ("rh",))}),
    "voltmeter": ("Voltmeter", {"value": ("", "V", ("voltage",))}),
    "illuminance": ("Light level", {"value": ("", "lx", ("lux",))}),
    "input": ("Input", {"on": ("", "", ("state",)), "percent": ("", "%", ("percent",)), "count": ("count", "", ("counts", "total")), "freq": ("frequency", "Hz", ("freq",))}),
    "flood": ("Flood alarm", {"on": ("", "", ("alarm",))}),
    "smoke": ("Smoke alarm", {"on": ("", "", ("alarm",))}),
}


class Shelly2:
    """Shelly Plus, Pro and all newer ones: https://shelly-api-docs.shelly.cloud/gen2/"""

    title, login = "Shelly", "digest"
    # BTHome object ids, https://bthome.io/format/
    BTHOME = {1: ("battery", "%"), 2: ("temperature", "°C"), 69: ("temperature", "°C"), 3: ("humidity", "%"), 46: ("humidity", "%"), 4: ("pressure", "hPa"), 5: ("light level", "lx"),
              12: ("voltage", "V"), 18: ("CO₂", "ppm"), 33: ("motion", ""), 45: ("open", ""), 63: ("rotation", "°"), 64: ("distance", "mm")}

    @staticmethod
    def find(ask):
        d = ask("/shelly", login=False)
        if not isinstance(part(d, "gen"), int) or d["gen"] < 2:
            return None
        return {"id": one(d.get("mac")), "name": d.get("name") or d.get("app") or "Shelly", "locked": d.get("auth_en") is True}

    @staticmethod
    def look(ask):
        d = ask("/rpc/Shelly.GetStatus")
        # What a Bluetooth sensor measures and which one it is are only in the settings. Numbers such as 200 are given out again.
        config = ask("/rpc/Shelly.GetConfig") if any(key.startswith("bthomesensor:") for key in d) else None
        probes = None
        if any(re.fullmatch(r"temperature:1\d\d", key) for key in d):  # on an add-on
            try:
                probes = part(ask("/rpc/SensorAddon.GetPeripherals"), "ds18b20")
            except OSError as e:
                # 404: it doesn't know the question. Otherwise nobody knows now which probe is which, so these have no reading.
                probes = None if "HTTP 404" in str(e) else False
        return dict(d, id=one(part(d, "sys", "mac")), config=config, probes=probes)

    @staticmethod
    def look_outputs(ask):
        d = ask("/rpc/Shelly.GetStatus")
        return dict(d, id=one(part(d, "sys", "mac")))

    @staticmethod
    def names(ask, data):
        if part(data, "devicepower:0", "external", "present") is not True and ("devicepower:0" in data or part(data, "sys", "wakeup_period")):
            raise NotUsable(SLEEPS)
        return data.get("config") or ask("/rpc/Shelly.GetConfig")

    def points(self, data, names=None):
        out, now, kinds = {}, part(data, "sys", "unixtime"), collections.Counter(key.partition(":")[0] for key in data)
        for key, status in data.items():
            kind, _, number = key.partition(":")
            if kind == "bthomesensor" and isinstance(status, dict):
                about = part(data, "config", key)
                if not own_number(part(about, "addr")):
                    continue
                label, unit = self.BTHOME.get(part(about, "obj_id"), ("sensor " + number, ""))
                # From a sensor that wakes up now and then. The documentation has both spellings.
                out["bthome:%s.%s.%s" % (own_number(about["addr"]), part(about, "obj_id"), part(about, "idx"))] = (part(about, "name") or "Bluetooth " + label, unit, status.get("value"), since(now, status.get("last_updated_ts", status.get("last_update_ts"))))
            if kind not in PARTS or not number.isdigit():
                continue
            title, inside = PARTS[kind]
            if data.get("probes") is False and re.fullmatch(r"temperature:1\d\d", key):
                continue
            probe = re.sub(r"[^0-9a-z]+", "-", str(part(data, "probes", key, "addr") or "").lower())  # numbers of one to three digits
            place = "%s@%s" % (kind, probe) if probe else key
            own = called(part(names, key.replace("em1data", "em1").replace("emdata", "em"), "name"), title, number, kinds[kind] if inside.get("value", (1,))[0] else 0)
            for name, (label, unit, where) in inside.items():
                out["%s.%s" % (place, name)] = (joined(own, label), unit, part(status, *where), 0)
        return out

    @staticmethod
    def outputs(data, names=None):
        found = {int(key[7:]): s for key, s in data.items() if key.startswith("switch:") and key[7:].isdigit() and isinstance(s, dict)}
        return {n: (called(part(names, "switch:%d" % n, "name"), "Switch", n, len(found)), s.get("output"), "timer_started_at" in s) for n, s in found.items()}

    @staticmethod
    def limited(ask, n, on):
        return is_set(ask("/rpc/Switch.GetConfig?id=%d" % n)["auto_off" if on else "auto_on"])

    @staticmethod
    def switch(ask, n, on, seconds=0):
        ask("/rpc/Switch.Set?id=%d&on=%s%s" % (n, "true" if on else "false", "&toggle_after=%d" % seconds if seconds else ""))
        return bool(seconds)


class Shelly1:
    """The first generation of Shelly: https://shelly-api-docs.shelly.cloud/gen1/"""

    title, login = "Shelly (first generation)", "basic"

    @staticmethod
    def find(ask):
        d = ask("/shelly", login=False)
        if not isinstance(part(d, "type"), str) or "gen" in d:
            return None
        return {"id": one(d.get("mac")), "name": d["type"], "locked": d.get("auth") is True}

    @staticmethod
    def look(ask):
        d = ask("/status")
        return dict(d, id=one(d.get("mac")))

    @staticmethod
    def names(ask, data):
        if "bat" in data:
            raise NotUsable(SLEEPS)
        return ask("/settings")

    @staticmethod
    def points(data, names=None):
        def named(group, word, i):
            return called(part(names, group, i, "name"), word, i, len(data[group]))

        out = {}
        for i, s in numbered(data.get("relays")):
            out["relay:%d.on" % i] = (joined(named("relays", "Switch", i), "on"), "", part(s, "ison"), 0)
        for i, s in numbered(data.get("lights")):
            out["light:%d.on" % i] = (joined(named("lights", "Light", i), "on"), "", part(s, "ison"), 0)
        for i, s in numbered(data.get("rollers")):
            out["roller:%d.position" % i] = (joined(named("rollers", "Cover", i), "position"), "%", part(s, "current_pos"), 0)
        for i, s in numbered(data.get("meters")):
            if part(s, "is_valid") is True:
                out["meter:%d.power" % i] = (joined(named("meters", "Meter", i), "power"), "W", part(s, "power"), 0)
                total = part(s, "total")  # watt-minutes
                out["meter:%d.energy" % i] = (joined(named("meters", "Meter", i), "energy"), "Wh", total / 60 if isinstance(total, (int, float)) else None, 0)
        for i, s in numbered(data.get("emeters")):
            if part(s, "is_valid") is True:
                for key, label, unit in (("power", "power", "W"), ("voltage", "voltage", "V"), ("current", "current", "A"), ("pf", "power factor", ""), ("total", "energy", "Wh"), ("total_returned", "returned energy", "Wh")):
                    out["emeter:%d.%s" % (i, key)] = (joined(named("emeters", "Meter", i), label), unit, part(s, key), 0)
        for i, s in numbered(data.get("inputs")):
            out["input:%d.on" % i] = ("Input %d" % i, "", {0: False, 1: True}.get(part(s, "input")), 0)
        for group, key, label, unit in (("ext_temperature", "tC", "Temperature", "°C"), ("ext_humidity", "hum", "Humidity", "%")):
            for i, s in (data[group].items() if isinstance(data.get(group), dict) else ()):
                if i.isdigit():
                    out["%s:%s" % (group, own_number(part(s, "hwID")) or i)] = ("%s %s" % (label, i), unit, part(s, key), 0)
        out["temperature"] = ("Temperature inside", "°C", data.get("temperature"), 0)
        return out

    @staticmethod
    def outputs(data, names=None):
        if part(names, "mode") == "roller":
            return {}  # its relays drive a motor
        return {i: (called(part(names, "relays", i, "name"), "Switch", i, len(data["relays"])), part(s, "ison"), part(s, "has_timer") is not False) for i, s in numbered(data.get("relays"))}

    @staticmethod
    def limited(ask, n, on):
        settings = ask("/settings")
        if settings.get("mode") == "roller":
            raise OSError("its switches drive a motor")
        return is_set(settings["relays"][n]["auto_off" if on else "auto_on"])

    @staticmethod
    def switch(ask, n, on, seconds=0):
        ask("/relay/%d?turn=%s%s" % (n, "on" if on else "off", "&timer=%d" % seconds if seconds else ""))
        return bool(seconds)


class Tasmota:
    """https://tasmota.github.io/docs/Commands/"""

    title, login = "Tasmota", "basic"
    CLOSED = "Tasmota doesn't answer other programs yet. Open its web page, then Tools and Console, and enter: SetOption128 1"
    UNITS = {"Power": "W", "ApparentPower": "VA", "ReactivePower": "var", "Voltage": "V", "Current": "A", "Frequency": "Hz", "Total": "kWh", "Today": "kWh",
             "Yesterday": "kWh", "Illuminance": "lx", "CarbonDioxide": "ppm", "Distance": "cm"}

    @staticmethod
    def find(ask):
        d = ask("/cm?cmnd=Status", login=False)
        if part(d, "WARNING") or part(d, "Warning"):
            return {"id": None, "name": "Tasmota", "locked": True}
        if not isinstance(part(d, "Status"), dict) or "Module" not in d["Status"]:
            return None
        return {"id": one(part(ask("/cm?cmnd=Status%205", login=False), "StatusNET", "Mac")), "name": "Tasmota", "locked": False}

    @staticmethod
    def look(ask):
        d = ask("/cm?cmnd=Status%200")
        return dict(d, id=one(part(d, "StatusNET", "Mac")))

    @staticmethod
    def names(ask, data):
        given, s = part(data, "Status", "FriendlyName"), part(data, "Status")
        given = given if isinstance(given, list) else [given]
        return {"name": part(s, "DeviceName") or given[0], "relays": given if part(s, "DeviceName") != given[0] or len(given) > 1 else []}

    def measured(self, name, value, values):
        """(unit, value). Its owner can change °C to °F and hPa to mmHg in the device, but the hub goes on with one unit."""
        number = isinstance(value, (int, float)) and not isinstance(value, bool)
        if re.fullmatch(r"\w*Temperature\d*|DewPoint|HeatIndex", name):
            given = values.get("TempUnit", "C")
            return "°C", value if number and given == "C" else round((value - 32) / 1.8, 2) if number and given == "F" else None
        if name in ("OBJTMP", "AMBTMP"):  # these two come in °C, whatever is set
            return "°C", value if number and value >= -273.15 else None  # -999: it did not answer
        if re.fullmatch(r"\w*Pressure\d*", name):
            factor = {"hPa": 1, "гПа": 1, "хПа": 1, "mmHg": 1.333224, "ммHg": 1.333224, "мм рт.ст.": 1.333224, "inHg": 33.86389}.get(values.get("PressureUnit", "hPa"))
            return "hPa", value if number and factor == 1 else round(value * factor, 1) if number and factor else None
        return "%" if re.fullmatch(r"Humidity\d*", name) else self.UNITS.get(name, ""), value

    def points(self, data, names=None):
        out, values = {}, data.get("StatusSNS")
        values = values if isinstance(values, dict) else {}
        for group, inside in values.items():
            if group in ("Time", "Epoch"):
                continue
            if not isinstance(inside, dict):
                out[group] = (group, *self.measured(group, {"ON": True, "OFF": False}.get(inside) if isinstance(inside, str) else inside, values), 0)
                continue
            # A Bluetooth sensor that Tasmota only passes on: nobody says when it was heard.
            age = None if any(k.lower() in ("rssi", "mac") for k in inside) else 0
            # With two of a kind, Tasmota writes DS18B20-1 and DS18B20-2, and counts anew when one comes or goes.
            own = next((n for n in (own_number(v) for k, v in inside.items() if k.lower() in ("id", "mac")) if n), "")
            place = "%s@%s" % (re.sub(r"-\d+$", "", group), own) if own else group
            for name, value in inside.items():
                for i, v in numbered(value) or [(None, value)]:
                    where = name if i is None else "%s:%d" % (name, i)
                    if not isinstance(v, str):
                        out["%s.%s" % (place, where)] = ("%s %s" % (group, where.replace(":", " ")), *self.measured(name, v, values), age)
        for n, (label, on, _) in self.outputs(data, names).items():
            out["POWER%d" % n] = (joined(label, "on"), "", on, 0)
        return out

    @staticmethod
    def outputs(data, names=None):
        s, out = data.get("StatusSTS"), {}
        # With PowerOnState 5, PulseTime runs while the switch is off, and then switches it on.
        turned = part(data, "Status", "PowerOnState") == 5
        if "StatusSHT" in data or (turned and names is not None):
            return out  # its relays drive a motor, or it can't stay off
        for key, word in (s.items() if isinstance(s, dict) else ()):
            if re.fullmatch(r"POWER([1-9]\d?)?", key):
                n = int(key[5:] or 1)
                out[n] = (called(part(names, "relays", n - 1), "Switch", n, sum(k.startswith("POWER") for k in s)), {"ON": True, "OFF": False}.get(word) if isinstance(word, str) else None, turned)
        return out

    @staticmethod
    def limited(ask, n, on):
        pulse = ask("/cm?cmnd=PulseTime%d" % n)["PulseTime%d" % n]
        return is_set(pulse["Set"] if isinstance(pulse, dict) else int(str(pulse).split()[0])) and on

    @staticmethod
    def switch(ask, n, on, seconds=0):
        if seconds:
            # Its own source: the same command again starts the time anew, and at the end it sends the opposite, not "toggle".
            if part(ask("/cm?cmnd=TimedPower%d%%20%d,%d" % (n, seconds * 1000, on)), "Command") is None:
                return True
        ask("/cm?cmnd=Power%d%%20%d" % (n, on))  # also for a Tasmota from before TimedPower
        return False


class HomeWizard:
    """https://api-documentation.homewizard.com/ (version 1)"""

    title, login = "HomeWizard", None
    PLACES = {"w": "W", "v": "V", "a": "A", "hz": "Hz", "va": "VA", "var": "var", "kwh": "kWh", "m3": "m³", "lpm": "l/min"}
    CLOSED = "it doesn't answer other programs yet. In the HomeWizard app, open the device's settings and turn on \"Local API\""

    @staticmethod
    def find(ask):
        d = ask("/api", login=False)
        if not isinstance(part(d, "product_type"), str) or "api_version" not in d:
            return None
        return {"id": one(d.get("serial")), "name": d.get("product_name") or "HomeWizard", "locked": False}

    @staticmethod
    def look(ask):
        about = ask("/api")
        d = dict(ask("/api/v1/data"), id=one(about.get("serial")))
        if str(about.get("product_type")).startswith("HWE-SKT"):
            d["state"] = ask("/api/v1/state")
        return d

    @staticmethod
    def look_outputs(ask):
        return {"id": one(ask("/api").get("serial")), "state": ask("/api/v1/state")}

    @staticmethod
    def names(ask, data):
        return {}

    def points(self, data, names=None):
        out = {}
        for key, value in data.items():
            words = key.split("_")
            if words[-1] in self.PLACES and "offset" not in words and "timestamp" not in words:
                # Gas is measured by another meter, which reports once an hour or so.
                out[key] = (" ".join(w for w in words[:-1] if w != "active").capitalize(), self.PLACES[words[-1]], value, None if "gas" in words else 0)
        for i, meter in numbered(data.get("external")):
            if isinstance(part(meter, "type"), str) and isinstance(part(meter, "unique_id"), (str, int)):
                unit = str(meter.get("unit") or "").replace("m3", "m³")
                out["external.%s" % meter["unique_id"]] = (meter["type"].replace("_", " ").capitalize(), unit, meter.get("value"), None)
        if "state" in data:
            out["on"] = ("On", "", part(data, "state", "power_on"), 0)
        return out

    @staticmethod
    def outputs(data, names=None):
        return {0: ("", part(data, "state", "power_on"), False)} if "state" in data else {}

    @staticmethod
    def limited(ask, n, on):
        return False

    @staticmethod
    def switch(ask, n, on, seconds=0):
        ask("/api/v1/state", "PUT", {"power_on": bool(on)})
        return False


class AirGradient:
    """https://github.com/airgradienthq/arduino/blob/master/docs/local-server.md"""

    title, login = "AirGradient", None
    POINTS = {"rco2": ("CO₂", "ppm"), "pm01": ("PM1", "µg/m³"), "pm02": ("PM2.5", "µg/m³"), "pm02Compensated": ("PM2.5 corrected", "µg/m³"), "pm10": ("PM10", "µg/m³"),
              "atmp": ("Temperature", "°C"), "atmpCompensated": ("Temperature corrected", "°C"), "rhum": ("Humidity", "%"), "rhumCompensated": ("Humidity corrected", "%"),
              "tvocIndex": ("VOC index", ""), "noxIndex": ("NOx index", "")}

    @classmethod
    def find(cls, ask):
        d = ask("/measures/current", login=False)
        if "serialno" not in d or "model" not in d:
            return None
        return {"id": one(d["serialno"]), "name": "AirGradient", "locked": False}

    @staticmethod
    def look(ask):
        d = ask("/measures/current")
        return dict(d, id=one(d.get("serialno")))

    @staticmethod
    def names(ask, data):
        return {}

    def points(self, data, names=None):
        return {key: (label, unit, data[key], 0) for key, (label, unit) in self.POINTS.items() if key in data}

    @staticmethod
    def outputs(data, names=None):
        return {}


class Awair:
    """https://support.getawair.com/hc/en-us/articles/360049221014"""

    title, login = "Awair", None
    POINTS = {"score": ("Score", ""), "temp": ("Temperature", "°C"), "humid": ("Humidity", "%"), "dew_point": ("Dew point", "°C"), "abs_humid": ("Absolute humidity", "g/m³"),
              "co2": ("CO₂", "ppm"), "voc": ("VOC", "ppb"), "pm25": ("PM2.5", "µg/m³")}

    @staticmethod
    def find(ask):
        d = ask("/settings/config/data", login=False)
        if not str(part(d, "device_uuid")).startswith("awair"):
            return None
        return {"id": one(d["device_uuid"]), "name": "Awair", "locked": False}

    @staticmethod
    def look(ask):
        about = ask("/settings/config/data")
        return dict(ask("/air-data/latest"), id=one(about.get("device_uuid")))

    @staticmethod
    def names(ask, data):
        return {}

    def points(self, data, names=None):
        try:  # its own clock, in UTC: 2026-12-24T00:15:37.000Z
            age = since(time.time(), calendar.timegm(time.strptime(data["timestamp"][:19], "%Y-%m-%dT%H:%M:%S")))
        except (KeyError, TypeError, ValueError):
            age = None
        return {key: (label, unit, data[key], age) for key, (label, unit) in self.POINTS.items() if key in data}

    @staticmethod
    def outputs(data, names=None):
        return {}


class Wled:
    """https://kno.wled.ge/interfaces/json-api/"""

    title, login = "WLED", None

    @staticmethod
    def find(ask):
        d = ask("/json/info", login=False)
        if part(d, "brand") != "WLED" and not isinstance(part(d, "leds"), dict):  # one from before "brand"
            return None
        return {"id": one(d.get("mac")), "name": d.get("name") or "WLED", "locked": False}

    @staticmethod
    def look(ask):
        info = ask("/json/info")
        return {"id": one(part(info, "mac")), "info": info, "state": ask("/json/state")}

    @staticmethod
    def names(ask, data):
        return {}

    @staticmethod
    def points(data, names=None):
        bright, power = part(data, "state", "bri"), part(data, "info", "leds", "pwr")
        good = isinstance(bright, int) and not isinstance(bright, bool) and 0 <= bright <= 255
        return {"on": ("On", "", part(data, "state", "on"), 0), "brightness": ("Brightness", "%", round(bright / 2.55, 1) if good else None, 0),
                "current": ("Current, estimated", "mA", power or None, 0),  # 0: it doesn't estimate
                "signal": ("Wi-Fi signal", "%", part(data, "info", "wifi", "signal"), 0)}

    @staticmethod
    def outputs(data, names=None):
        return {}


KINDS = {"shelly": Shelly2(), "shelly1": Shelly1(), "tasmota": Tasmota(), "homewizard": HomeWizard(), "airgradient": AirGradient(), "awair": Awair(), "wled": Wled()}
