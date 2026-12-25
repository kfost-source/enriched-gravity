# SPDX-License-Identifier: AGPL-3.0-or-later
"""The device interface, version 1 (see DEVICES.md): checks declarations and approvals, loads
approved drivers, and turns them into the three functions a controller needs: read, apply, safe.

This file runs on Python 3.8+ and is written to run on MicroPython too, so it keeps to what both have.
"""
import binascii
import hashlib
import json

INTERFACE = 1
ACCESS = ("gpio", "pulses", "i2c", "onewire", "mqtt", "wifi", "homeassistant")
LETTERS = "abcdefghijklmnopqrstuvwxyz"
MAX_SEC = 86400
ALWAYS_ALLOWED = ("math", "struct", "binascii", "json")  # modules every driver may import


def hidden(c):
    """Control characters, and invisible ones that can make a text look like another."""
    n = ord(c)
    return n < 32 or 0x7F <= n < 0xA0 or n in (0xAD, 0x61C, 0x180E, 0xFEFF) or 0x200B <= n <= 0x200F or 0x2028 <= n <= 0x202E \
        or 0x2060 <= n <= 0x206F or 0xD800 <= n < 0xE000 or 0xFFF9 <= n <= 0xFFFB or 0xE0000 <= n < 0xE1000


def clean(message):
    """Safe to print: names from a file could hold codes that a terminal obeys."""
    return "".join("?" if hidden(c) else c for c in str(message))


class DeviceError(Exception):
    """A device, a declaration or an approval is not in order."""

    def __init__(self, message):
        super().__init__(clean(message))


class Refused(Exception):
    """A command was declined; no output was touched."""


# --------------------------------------------------------------------------- #
# Declarations and the owner's device list: plain data, checked before any code runs.
# --------------------------------------------------------------------------- #

def is_number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and v == v and -1e300 < v < 1e300


def is_name(v):
    return isinstance(v, str) and 0 < len(v) <= 40 and v[0] in LETTERS and all(c in LETTERS + "0123456789_" for c in v)


def fields(value, where, required=(), optional=()):
    if not isinstance(value, dict):
        raise DeviceError("%s must be an object" % where)
    for key in value:
        if key not in required and key not in optional:
            raise DeviceError("%s: unknown field \"%s\"" % (where, key))
    for key in required:
        if key not in value:
            raise DeviceError("%s: \"%s\" is missing" % (where, key))
    return value


def text(value, where, longest=200):
    if not isinstance(value, str) or not value or len(value) > longest or any(hidden(c) for c in value):
        raise DeviceError("%s must be plain text on one line, up to %d characters" % (where, longest))
    return value


def limits_ok(spec, where):
    if not is_number(spec.get("min")) or not is_number(spec.get("max")) or spec["min"] >= spec["max"]:
        raise DeviceError("%s: \"min\" and \"max\" must be numbers, min below max" % where)


def fits(value, spec):
    """Is this a proper value for a point or a setting?"""
    kind = spec["type"]
    if kind == "boolean":
        return isinstance(value, bool)
    if kind == "text":
        return isinstance(value, str) and len(value) <= 200 and all(32 <= ord(c) < 127 for c in value) and value in spec.get("choices", [value])
    if not is_number(value) or (kind == "integer" and not isinstance(value, int)):
        return False
    return spec.get("min", value) <= value <= spec.get("max", value)


def same(a, b, p):
    """Is an output where it should be? Exactly, if either value is the safe one: "almost off" is
    running. Otherwise within 1 % of its range, because hardware rounds."""
    if p["type"] == "boolean":
        return a == b
    span = p["max"] - p["min"]
    if abs(a - p["safe"]) <= span * 1e-6 or abs(b - p["safe"]) <= span * 1e-6:
        return abs(a - b) <= span * 1e-6
    return abs(a - b) <= span * 0.01


def check_declaration(d, folder):
    if not isinstance(d, dict) or d.get("interface") != INTERFACE or isinstance(d.get("interface"), bool):
        raise DeviceError("%s: made for another version of the device interface (this is version %d)" % (folder, INTERFACE))
    fields(d, folder, ("interface", "name", "version", "title", "license", "uses", "points", "settings", "example"), ("summary", "imports", "shares_address"))
    if d["name"] != folder or not is_name(folder):
        raise DeviceError("%s: \"name\" must be the folder's name" % folder)
    for key in ("version", "title", "license"):
        text(d[key], "%s.%s" % (folder, key), 80)
    if "summary" in d:
        text(d["summary"], folder + ".summary", 400)
    if not isinstance(d.get("shares_address", False), bool):
        raise DeviceError("%s.shares_address must be true or false" % folder)
    for key in ("uses", "imports"):
        if not isinstance(d.get(key, []), list) or not all(isinstance(x, str) for x in d.get(key, [])):
            raise DeviceError("%s.%s must be a list of names" % (folder, key))
    for name in d.get("imports", []):
        if len(name) > 60 or not all(part and part[0] not in "0123456789" and all(c in LETTERS + LETTERS.upper() + "0123456789_" for c in part) for part in name.split(".")):
            raise DeviceError("%s.imports: \"%s\" is not the name of a module" % (folder, name))
    for name in d["uses"]:
        if name not in ACCESS:
            raise DeviceError("%s.uses: unknown access \"%s\"" % (folder, name))

    if not isinstance(d["settings"], dict) or not isinstance(d["points"], dict) or not d["points"]:
        raise DeviceError("%s: \"settings\" and \"points\" must be objects, with at least one point" % folder)
    for key, s in d["settings"].items():
        where = "%s.settings.%s" % (folder, key)
        if not is_name(key):
            raise DeviceError("%s: not a proper name" % where)
        fields(s, where, ("type",), ("min", "max", "default", "help", "choices"))
        if s["type"] not in ("integer", "number", "boolean", "text"):
            raise DeviceError("%s: unknown type" % where)
        if "min" in s or "max" in s:
            limits_ok(s, where)
        if "choices" in s and (s["type"] != "text" or not isinstance(s["choices"], list) or not s["choices"]):
            raise DeviceError("%s: \"choices\" is a list for a text setting" % where)
        if "help" in s:
            text(s["help"], where + ".help")
        if "default" in s and not fits(s["default"], s):
            raise DeviceError("%s: the default is not a proper value" % where)
    for key, p in d["points"].items():
        where = "%s.points.%s" % (folder, key)
        if not is_name(key):
            raise DeviceError("%s: not a proper name" % where)
        fields(p, where, ("kind", "type"), ("label", "unit", "min", "max", "safe"))
        if p["kind"] not in ("sensor", "actuator") or p["type"] not in ("number", "boolean"):
            raise DeviceError("%s: unknown kind or type" % where)
        for name in ("label", "unit"):
            if name in p:
                text(p[name], "%s.%s" % (where, name), 60)
        if p["type"] == "number":
            limits_ok(p, where)
        elif "min" in p or "max" in p:
            raise DeviceError("%s: an on/off point has no min or max" % where)
        if (p["kind"] == "actuator") != ("safe" in p):
            raise DeviceError("%s: every actuator, and only an actuator, declares \"safe\"" % where)
        safe = p.get("safe")
        if isinstance(safe, dict):
            fields(safe, where + ".safe", ("setting",))
            if safe["setting"] not in d["settings"]:
                raise DeviceError("%s.safe: there is no such setting" % where)
        elif "safe" in p and not fits(safe, p):
            raise DeviceError("%s.safe is not a proper value" % where)
    fill_settings(d, d["example"], folder + ".example")
    return d


def fill_settings(d, given, where):
    """The settings with defaults filled in, and every one of them checked."""
    if not isinstance(given, dict):
        raise DeviceError("%s must be an object" % where)
    for key in given:
        if key not in d["settings"]:
            raise DeviceError("%s: %s has no setting \"%s\"" % (where, d["name"], key))
    out = {}
    for key, s in d["settings"].items():
        if key not in given and "default" not in s:
            raise DeviceError("%s: \"%s\" must be filled in" % (where, key))
        out[key] = given.get(key, s.get("default"))
        if not fits(out[key], s):
            raise DeviceError("%s: \"%s\" is not a proper value" % (where, key))
    for key, p in d["points"].items():
        if isinstance(p.get("safe"), dict) and not fits(out[p["safe"]["setting"]], p):
            raise DeviceError("%s: \"%s\" is not a proper safe value" % (where, p["safe"]["setting"]))
    return out


def check_devices(config, declaration_of):
    """Check devices.json. `declaration_of(name)` returns the checked declaration of a driver."""
    fields(config, "devices.json", ("interface", "devices"), ("io",))
    if config["interface"] != INTERFACE or isinstance(config["interface"], bool):
        raise DeviceError("devices.json: \"interface\" must be %d" % INTERFACE)
    if not isinstance(config["devices"], list) or not 0 < len(config["devices"]) <= 40:
        raise DeviceError("devices.json: list 1 to 40 devices")
    io = fields(config.get("io", {}), "devices.json: io", (), ("gpiochip", "i2c_bus", "scl", "sda", "onewire_pin", "mqtt", "homeassistant"))
    for key, value in io.items():
        if key in ("mqtt", "homeassistant"):
            continue  # devices.py checks it: a board has neither
        if key == "gpiochip":
            if not isinstance(value, str) or value[:13] != "/dev/gpiochip" or not value[13:].isdigit():
                raise DeviceError("io.gpiochip must look like /dev/gpiochip0")
        elif not fits(value, {"type": "integer", "min": 0, "max": 511}):
            raise DeviceError("io.%s must be a number" % key)
    ids, channels, items = [], [], []
    for n, entry in enumerate(config["devices"]):
        where = "devices[%d]" % n
        fields(entry, where, ("id", "driver", "channels"), ("settings", "limits"))
        if not is_name(entry["id"]) or entry["id"] in ids:
            raise DeviceError("%s: \"id\" must be a proper name that is used once" % where)
        ids.append(entry["id"])
        where = entry["id"]
        if not is_name(entry["driver"]):
            raise DeviceError("%s: \"driver\" is not a proper name" % where)
        d = declaration_of(entry["driver"])
        settings = fill_settings(d, entry.get("settings", {}), where + ".settings")
        limits = entry.get("limits", {})
        if not isinstance(entry["channels"], dict) or not entry["channels"] or not isinstance(limits, dict):
            raise DeviceError("%s: \"channels\" and \"limits\" must be objects, with at least one channel" % where)
        for point, channel in entry["channels"].items():
            if point not in d["points"]:
                raise DeviceError("%s: %s has no point \"%s\"" % (where, d["name"], point))
            if not is_name(channel) or channel in channels:
                raise DeviceError("%s: \"%s\" must be a channel key that is used once" % (where, channel))
            channels.append(channel)
        for point in limits:
            if point not in entry["channels"] or d["points"][point]["kind"] != "actuator":
                raise DeviceError("%s.limits: \"%s\" is not a connected output" % (where, point))
        points = {}
        for point, p in d["points"].items():
            p = dict(p)
            if p["kind"] == "actuator":
                if isinstance(p["safe"], dict):
                    p["safe"] = settings[p["safe"]["setting"]]
                if point in entry["channels"]:
                    add_limits(p, limits.get(point), "%s.limits.%s" % (where, point))
            points[point] = p
        items.append({"id": entry["id"], "declaration": d, "settings": settings, "channels": entry["channels"], "points": points})
    return items


def add_limits(p, given, where):
    if given is None or "maxOnSec" not in given:
        raise DeviceError("%s: say how long it may run: \"maxOnSec\", in seconds, or null for no limit" % where)
    fields(given, where, ("maxOnSec",), ("restSec", "minOffSec", "min", "max") if p["type"] == "number" else ("restSec", "minOffSec"))
    for key, least in (("maxOnSec", 1), ("restSec", 1), ("minOffSec", 0)):
        if key in given and not (key == "maxOnSec" and given[key] is None):
            if not fits(given[key], {"type": "integer", "min": least, "max": MAX_SEC}):
                raise DeviceError("%s: \"%s\" must be a whole number of seconds, %d to %d" % (where, key, least, MAX_SEC))
    if "restSec" in given and given["maxOnSec"] is None:
        raise DeviceError("%s: \"restSec\" has no effect without \"maxOnSec\"" % where)
    if given.get("restSec", MAX_SEC) < given.get("minOffSec", 0):
        raise DeviceError("%s: \"restSec\" must not be shorter than \"minOffSec\"" % where)
    for key in ("min", "max"):
        if key in given:
            if not fits(given[key], p):
                raise DeviceError("%s: \"%s\" is outside the declared range" % (where, key))
    if p["type"] == "number":
        p["min"], p["max"] = given.get("min", p["min"]), given.get("max", p["max"])
        limits_ok(p, where)
        if not fits(p["safe"], p):
            raise DeviceError("%s: the safe value %s must stay allowed" % (where, p["safe"]))
    p["limits"] = {k: given[k] for k in ("maxOnSec", "restSec", "minOffSec") if k in given}


# --------------------------------------------------------------------------- #
# Approval: fingerprints of exactly what the owner was shown.
# --------------------------------------------------------------------------- #

def fingerprint(*parts):
    whole = hashlib.sha256()
    for part in parts:
        whole.update(hashlib.sha256(part).digest())
    return binascii.hexlify(whole.digest()).decode()


def parse(raw, where):
    try:
        return json.loads(raw.decode())
    except ValueError:
        raise DeviceError("%s is not proper JSON" % where)


def check_imports(d, is_local):
    """No driver may import a file from beside it: the owner would not be shown that file, and could
    not notice a change. `is_local(module)` tells whether an import would find one there."""
    for module in list(ALWAYS_ALLOWED) + d.get("imports", []):
        if is_local(module.split(".")[0]):
            raise DeviceError("%s: the module \"%s\" would come from the folders of the controller or its drivers, where a change is not noticed" % (d["name"], module))


def load(config_raw, approved_raw, read_file, is_local):
    """Everything needed to run, or a DeviceError. `read_file(driver, name)` returns bytes, and
    `is_local` is explained above. Each file is read once, so what is checked is what runs."""
    approved = parse(approved_raw, "approved.json")
    if not isinstance(approved, dict) or not isinstance(approved.get("drivers"), dict) or approved.get("interface") != INTERFACE:
        raise DeviceError("approved.json is damaged: approve again")
    if approved.get("devices") != fingerprint(config_raw):
        raise DeviceError("devices.json has changed since you approved it: approve again")
    code = {}

    def declaration_of(name):
        if name not in code:
            declared, source = read_file(name, "driver.json"), read_file(name, "driver.py")
            if approved["drivers"].get(name) != fingerprint(declared, source):
                raise DeviceError("the driver \"%s\" is not approved, or has changed since: approve again" % name)
            code[name] = (check_declaration(parse(declared, name + "/driver.json"), name), source)
            check_imports(code[name][0], is_local)
        return code[name][0]

    config = parse(config_raw, "devices.json")
    items = check_devices(config, declaration_of)
    for item in items:
        name = item["declaration"]["name"]
        item["driver"] = driver_class(name, code[name][1])
    return items, config.get("io", {})


def driver_class(name, source):
    space = {"__name__": "driver_" + name}
    try:
        exec(source.decode(), space)
        return space["Driver"]
    except Exception as e:
        raise DeviceError("the driver \"%s\" does not load: %r" % (name, e))


# --------------------------------------------------------------------------- #
# Running
# --------------------------------------------------------------------------- #

class DeviceIO:
    """What one driver gets: the hardware access it declared, on pins and addresses no other device uses."""

    def __init__(self, io, owner, declaration, taken):
        self._io, self._owner, self._uses, self._taken = io, owner, declaration["uses"], taken
        self._group = "driver " + declaration["name"] if declaration.get("shares_address") else owner
        self.sleep, self.clock_ms = io.sleep, io.clock_ms
        self.heard = None  # what it uses of MQTT
        self.asked = None  # and of the Wi-Fi devices

    def _need(self, access):
        if access not in self._uses:
            raise DeviceError("%s uses \"%s\" without declaring it" % (self._owner, access))

    def _claim(self, access, what, owner=None):
        self._need(access)
        owner = owner or self._owner
        if self._taken.get(what, owner) != owner:
            raise DeviceError("%s: %s is already used by %s" % (self._owner, what, self._taken[what]))
        self._taken[what] = owner

    def output(self, pin, level):
        self._claim("gpio", "pin %d" % pin)
        return self._io.output(pin, bool(level))

    def input(self, pin, pull=None):
        self._claim("gpio", "pin %d" % pin)
        return self._io.input(pin, pull)

    def pulses(self, pin, pull=None):
        self._claim("pulses", "pin %d" % pin)
        return self._io.pulses(pin, pull)

    def i2c(self, address):
        self._claim("i2c", "I2C address %d" % address, self._group)
        return self._io.i2c(address)

    def mqtt(self):
        self._need("mqtt")
        if not hasattr(self._io, "mqtt"):
            raise DeviceError("%s: MQTT works on a computer, not on this board" % self._owner)
        if self.heard is None:  # one for the device, however often the driver asks
            self.heard = self._io.mqtt(lambda topic: self._claim("mqtt", "MQTT topic " + topic))
        return self.heard

    def wifi(self):
        self._need("wifi")
        if not hasattr(self._io, "wifi"):
            raise DeviceError("%s: Wi-Fi devices work on a computer, not on this board" % self._owner)
        if self.asked is None:
            self.asked = self._io.wifi(lambda what: self._claim("wifi", what))
        return self.asked

    def homeassistant(self, entity):
        self._claim("homeassistant", entity)
        if not hasattr(self._io, "homeassistant"):
            raise DeviceError("%s: Home Assistant can be used from a computer, not from this board" % self._owner)
        return self._io.homeassistant(entity)

    def onewire(self, serial):
        self._claim("onewire", "1-Wire serial " + serial)
        return self._io.onewire(serial)


class Device:
    """One device. No locks: after a hang, another thread must be able to make it safe."""

    def __init__(self, item, io, taken):
        self.id, self.settings, self.driver = item["id"], item["settings"], item["driver"]
        self.points, self.channels = item["points"], item["channels"]
        self.outputs = {k: p["safe"] for k, p in self.points.items() if p["kind"] == "actuator"}
        self.io = DeviceIO(io, self.id, item["declaration"], taken)
        self.handle = None
        self.age = 0          # of what read() gave last, in seconds. None: nobody knows
        self.busy = []        # what is being done right now; more than one after a hang
        self.safe_count = 0   # so that a command can tell that safe() ran in the meantime

    def doing(self, what, function):
        """Run `function`, unless an earlier call for the same thing is still stuck."""
        if what in self.busy:
            raise DeviceError("%s: an earlier call is still stuck (%s)" % (self.id, what))
        self.busy.append(what)
        try:
            return function()
        finally:
            self.busy.remove(what)

    def open(self):
        if self.handle is None:
            def connect():
                self.io.heard = self.io.asked = None  # what an earlier attempt had asked for does not count
                return self.driver(dict(self.settings), self.io)
            self.handle = self.doing("connecting", connect)
        return self.handle

    def read(self):
        self.open()

        def used():
            return [n.used for n in (self.io.heard, self.io.asked) if n]

        def ask():  # a call that is refused, because an earlier one is stuck, must not touch the ages of that one
            for n in used():
                n.begin()
            got = self.handle.read()
            now = used()  # also what the driver asked for only now
            if now:
                return got, now[0].age(now)
            if not callable(getattr(self.handle, "age", None)):
                return got, 0
            age = self.handle.age()  # the driver knows: its device measures by itself
            if age is not None and (type(age) not in (int, float) or not 0 <= age <= 30 * 86400):
                raise DeviceError("%s: %r is not an age" % (self.id, age))
            return got, age
        got, self.age = self.doing("reading", ask)
        return got

    def state(self):
        """What the outputs are doing, checked."""
        now = self.open().state()
        for point in self.outputs:
            if not isinstance(now, dict) or not fits(now.get(point), {"type": self.points[point]["type"]}):
                raise DeviceError("%s: no proper state for \"%s\"" % (self.id, point))
        return now

    def same(self, point, a, b):
        return same(a, b, self.points[point])

    def safe(self):
        self.safe_count += 1
        self.doing("making safe", self._safe)

    def _safe(self):
        self.open().safe()
        now = self.state()
        for point, value in self.outputs.items():
            if not self.same(point, now[point], value):
                raise DeviceError("%s: \"%s\" is %s, not in its safe state" % (self.id, point, now[point]))

    def write(self, point, value):
        before = self.safe_count
        handle = self.open()
        to_safe = self.same(point, value, self.outputs[point])
        if to_safe:
            self.safe_count += 1  # an older command that is still stuck must not undo this one
            before = self.safe_count
        try:
            if to_safe:
                handle.write(point, value)  # never held up by a stuck command
            else:
                self.doing("switching " + point, lambda: handle.write(point, value))
        finally:
            # A stuck command that ends after safe() has run must not have the last word.
            late = self.safe_count != before
            if late:
                handle.safe()
        if late:
            raise DeviceError("%s: made safe while the command was still going on" % self.id)
        now = self.state()[point]
        if not self.same(point, now, value):
            raise DeviceError("%s: \"%s\" is %s after being set to %s" % (self.id, point, now, value))


class Devices:
    """All approved devices as one controller: read(), apply(channel, value), safe()."""

    def __init__(self, items, io, refused=Refused, buses=None, between=lambda: None):
        # The pins of the buses belong to the buses.
        taken = {"pin %d" % (buses or {})[k]: "the bus (io.%s)" % k for k in ("scl", "sda", "onewire_pin") if k in (buses or {})}
        self.devices = [Device(item, io, taken) for item in items]
        self.refused, self.between, self.clock_ms = refused, between, io.clock_ms
        self.by_channel = {c: (d, p) for d in self.devices for p, c in d.channels.items()}

    def limits(self):
        """What the owner stated for each output, in the form LIMITS has in eg_node.py."""
        out = {}
        for channel, (device, point) in self.by_channel.items():
            p = device.points[point]
            if p["kind"] == "actuator":
                out[channel] = dict(p["limits"])
                if p["type"] == "number":
                    out[channel].update({"safe": p["safe"], "min": p["min"], "max": p["max"]})
                else:
                    out[channel].update({"safe": int(p["safe"]), "min": 0, "max": 1})
        return out

    def read(self):
        """{channel: function}. Points of one device share one reading for this round. A function gives the value, or
        (value, age in seconds) for one that came over the network a while ago."""
        seen = {}
        return {c: self._reader(d, p, seen) for c, (d, p) in self.by_channel.items()}

    def _reader(self, device, point, seen):
        spec = device.points[point]

        def read():
            if spec["kind"] == "actuator":
                return device.state()[point]
            if device.id not in seen:
                try:
                    seen[device.id] = device.read(), self.clock_ms()
                except Exception as e:
                    seen[device.id] = e, 0
            (got, when), age = seen[device.id], device.age
            if isinstance(got, Exception):
                raise got
            value = got.get(point) if isinstance(got, dict) else None
            if value is None:
                raise DeviceError("%s: no reading for \"%s\"" % (device.id, point))
            if not fits(value, spec):
                raise DeviceError("%s: %r is not a possible reading for \"%s\"" % (device.id, value, point))
            if age is not None:
                age += (self.clock_ms() - when) / 1000  # slow devices may have been read in between
            return value if age is not None and age < 2 else (value, age)

        return read

    def apply(self, channel, value):
        if channel not in self.by_channel:
            raise self.refused("no device here has the channel \"%s\"" % channel)
        device, point = self.by_channel[channel]
        spec = device.points[point]
        if spec["kind"] != "actuator":
            raise self.refused("\"%s\" is a sensor" % channel)
        if spec["type"] == "boolean" and value in (0, 1):
            value = bool(value)  # the hub sends 0 and 1
        if not fits(value, spec):
            raise self.refused("%r is not allowed for \"%s\"" % (value, channel))
        device.write(point, value)

    def safe(self):
        """Every output of every device, even if one of them fails."""
        failed = []
        for device in self.devices:
            if device.outputs:
                self.between()
                try:
                    device.safe()
                except Exception as e:
                    failed.append("%s: %r" % (device.id, e))
        if failed:
            raise DeviceError("not known to be safe: " + "; ".join(failed))
