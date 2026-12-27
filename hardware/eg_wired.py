# SPDX-License-Identifier: AGPL-3.0-or-later
"""Sensors wired to the Raspberry Pi (or a similar board) that this program runs on, for home.py: a source as eg_sources.py
describes it. It only reads, with the drivers for sensors that come with this program (PARTS below).

The kernel lists 1-Wire thermometers by their serial numbers. I2C parts can't say what they are, and asking around could change
something in one of them. So nothing is looked for there: the owner says which part is connected, and at which address.
NEVER RUN ON REAL HARDWARE by this project. See DEVICES.md, "Sensors wired to a Raspberry Pi".
"""
import json
import os
import re
import secrets
import threading
import time

from devices import folder_of, numbers, yes_or_no
from eg_check import code_problems, read_files
from eg_devices import Device, DeviceError, check_declaration, clean, driver_class, fill_settings, fits, hidden, parse
from eg_io import PoliteIO
from eg_wifi import Reading, Watch, clock

KEY = "wired"
TITLE = "sensors wired to this Raspberry Pi (1-Wire and I2C)"
MORE = "Forget sensors that you don't need: start this program once with --add wired"

HERE = os.path.dirname(os.path.abspath(__file__))
THERMOMETER = "ds18b20"
PARTS = ("bme280", "sht31", "scd4x", "ina219", "ezo_ph", "ezo_ec")  # on I2C: each only measures
USUAL = range(8, 120)      # the other I2C addresses have a meaning of their own
ADDRESSES = {"scd4x": 98}  # of those that have no setting for it
SERIAL = re.compile(r"(10|22|28|3b|42)-[0-9a-f]{12}")  # families of thermometers that the kernel's w1_therm reads
ONEWIRE = "/sys/bus/w1/devices"
I2C_BUS = "/dev/i2c-1"
MODEL = "/proc/device-tree/model"  # only small boards have it. The I2C buses of a PC belong to its monitors and its memory
MOST_DEVICES = 40
FIRST_SECONDS = 12  # some need a while before they have measured


def model():
    try:
        with open(MODEL, encoding="utf-8", errors="replace") as fh:
            return clean(fh.read(200).strip("\0 \n"))
    except OSError:
        return None


def thermometers():
    try:
        return sorted(n for n in os.listdir(ONEWIRE) if SERIAL.fullmatch(n))
    except OSError:
        return []


def here():
    """Is this a computer that sensors can be wired to?"""
    return model() is not None


def open_io():
    return PoliteIO()


def declared_in(name):
    if not isinstance(name, str) or not re.fullmatch(r"[a-z][a-z0-9_]{0,40}", name):
        raise DeviceError("not a driver")
    declared, source = read_files(folder_of(os.path.join(HERE, "drivers"), name), "driver.json", "driver.py")
    return check_declaration(parse(declared, name + "/driver.json"), name), source


def declaration(name):
    """Of a driver that only measures, and its program."""
    d, source = declared_in(name)
    if len(d["uses"]) != 1 or d["uses"][0] not in ("i2c", "onewire") or any(p["kind"] != "sensor" for p in d["points"].values()):
        raise DeviceError("the driver \"%s\" does more than measure" % name)
    problems = code_problems(source, d.get("imports", ()))
    if problems:
        raise DeviceError("the driver \"%s\" does things that it has no need for: %s" % (name, "; ".join(problems)))
    return d, source


def address_of(driver, settings):
    """Its place on the I2C bus, or None."""
    return ADDRESSES.get(driver, settings.get("address"))


def used_elsewhere(folder):
    """A function that says for an I2C address what stands against it in devices.json, or nothing. Two that talk to one part at the
    same time would garble its answers, and the part of somebody's own driver could be one that switches something."""
    path, found, odd = os.path.join(folder, "devices.json"), set(), None
    if os.path.exists(path):
        try:
            with open(path, encoding="utf-8") as fh:
                config = json.load(fh)
            for entry in config["devices"] if config.get("io", {}).get("i2c_bus", 1) == 1 else ():
                name = entry["driver"]
                d, _ = declared_in(name)
                if "i2c" not in d["uses"]:
                    continue
                if name in PARTS + ("analog",):
                    found.add(address_of(name, fill_settings(d, entry.get("settings", {}), "devices.json")))
                else:
                    odd = "devices.json has the I2C driver \"%s\", and only that one knows its addresses. Add this sensor to devices.json, too" % clean(name)
        except (DeviceError, OSError, ValueError, LookupError, TypeError, AttributeError, RecursionError):
            odd = "devices.json is not in order, so nobody knows which I2C addresses it uses"

    def against(address):
        return None if address is None else odd or ("devices.json uses the same I2C address" if address in found else None)
    return against


# --------------------------------------------------------------------------- #
# The settings in home.json
# --------------------------------------------------------------------------- #

def fair(text, longest):
    return isinstance(text, str) and len(text) <= longest and bool(text.strip()) and not any(hidden(c) for c in text)


def must(good):
    if not good:
        raise ValueError("the part \"wired\" of home.json is not in order")


def check_settings(settings):
    must(isinstance(settings, dict) and isinstance(settings.get("devices"), list) and len(settings["devices"]) <= MOST_DEVICES)
    ids, places = set(), set()
    for d in settings["devices"]:
        must(isinstance(d, dict) and isinstance(d.get("id"), str) and re.fullmatch(r"[a-z0-9_]{1,50}", d["id"]) and fair(d.get("name"), 30) and d.get("driver") in PARTS + (THERMOMETER,))
        try:
            declared, _ = declaration(d["driver"])
            must(isinstance(d.get("settings"), dict) and fill_settings(declared, d["settings"], "wired") == d["settings"])
        except DeviceError:
            must(False)
        must(d["driver"] != THERMOMETER or SERIAL.fullmatch(d["settings"]["serial"]))
        must(isinstance(d.get("points"), list) and d["points"] and all(isinstance(p, str) and p in declared["points"] for p in d["points"]) and len(set(d["points"])) == len(d["points"]))
        ids.add(d["id"])
        places.add(d["settings"].get("serial") or address_of(d["driver"], d["settings"]))
        must(address_of(d["driver"], d["settings"]) in (None,) + tuple(USUAL))
    must(len(ids) == len(places) == len(settings["devices"]))


def repair(settings):
    """The sensors that are in order in damaged settings."""
    devices = []
    for d in settings["devices"]:
        try:
            check_settings({"devices": devices + [d]})
            devices.append(d)
        except ValueError:
            pass
    return {"devices": devices} if devices else None


# --------------------------------------------------------------------------- #
# Reading
# --------------------------------------------------------------------------- #

class Part:
    """One sensor, as eg_wifi.Watch looks at a device."""

    def __init__(self, d, io, clock=clock):
        self.d, self.clock, self.kind = d, clock, self
        self.address = d["name"]  # for the log
        self.declared, source = declaration(d["driver"])
        self.device = Device({"id": d["id"], "settings": d["settings"], "driver": driver_class(d["driver"], source), "declaration": self.declared,
                              "points": self.declared["points"], "channels": {}}, io, {})

    def look(self):
        got = self.device.read()
        if not isinstance(got, dict):
            raise OSError("it gives no proper answer")
        return got, self.device.age

    def points(self, data):
        """{point: (label, unit, value, age)}: only what the sensor can measure."""
        got, age = data
        return {k: (p.get("label", k), p.get("unit", ""), got[k], age) for k, p in self.declared["points"].items() if got.get(k) is not None and fits(got[k], p)}


def label_of(driver, point, p):
    return "temperature" if driver == THERMOMETER else p.get("label", point)


class Source:
    def __init__(self, settings, folder, log, clock=clock):
        self.closing, self.told, self.found, self.readings = threading.Event(), False, [], {}
        if not here():
            raise OSError("no sensors can be wired to this computer")
        io, taken = open_io(), used_elsewhere(folder)
        for d in settings["devices"]:
            try:
                clash = taken(address_of(d["driver"], d["settings"]))
                if clash:
                    raise OSError(clash)
                part = Part(d, io, clock)
            except (DeviceError, OSError) as e:  # the others go on
                log("[%s] %s is left out: %s" % (KEY, clean(d["name"]), clean(str(e))))
                continue
            watch = Watch(part, log, True, self.closing, KEY)
            for point in d["points"]:
                p, name = part.declared["points"][point], "%s:%s/%s" % (KEY, d["id"], point)
                self.found.append({"name": name, "label": ("%s %s" % (d["name"], label_of(d["driver"], point, p)))[:60].strip(), "unit": p.get("unit", ""), "type": p["type"], "output": False, "device": d["name"]})
                self.readings[name] = Reading(watch, point)

    def results(self):
        told, self.told = self.told, True
        return None if told else self.found

    def value(self, name):
        return self.readings[name].get()

    def close(self):
        self.closing.set()


def start(settings, folder, log):
    return Source(settings, folder, log)


# --------------------------------------------------------------------------- #
# The questions
# --------------------------------------------------------------------------- #

def show(points):
    return ", ".join(("%s %.4g %s" % (label, value, unit)).strip() for label, unit, value, _ in points.values())


def measure(d, seconds=FIRST_SECONDS):
    """What it measures now, as Part.points() gives it."""
    io, end = open_io(), time.monotonic() + seconds
    try:
        return measure_with(Part(d, io), end)
    except DeviceError as e:
        raise OSError(clean(str(e)))
    finally:
        if hasattr(io, "close"):
            io.close()  # or its note would keep out the program that reads it from now on


def measure_with(part, end):
    while True:
        try:
            points = part.points(part.look())
            if points:
                return points
            problem = OSError("it measures nothing that is possible")
        except Exception as e:  # a driver can raise anything
            problem = e
        if time.monotonic() > end:
            raise OSError(clean(str(problem) or type(problem).__name__)[:200])
        time.sleep(1)


def text(longest, otherwise=None):
    def check(answer):
        if not answer and otherwise:
            return otherwise
        if not fair(answer, longest):
            raise ValueError("Plain text, up to %d letters." % longest)
        return answer
    return check


def setting(ask, key, spec):
    default = spec.get("default")
    if key == "address":
        spec = dict(spec, min=max(spec["min"], USUAL[0]), max=min(spec["max"], USUAL[-1]))

    def check(answer):
        try:
            value = default if not answer and default is not None else int(answer, 0) if spec["type"] == "integer" else float(answer.replace(",", "."))
        except ValueError:
            raise ValueError("A number, please.")
        if not fits(value, spec):
            raise ValueError("From %s to %s, please." % (spec.get("min"), spec.get("max")))
        return value
    return ask("  %s (empty for %s): " % (spec.get("help", key), default), check)


def new_id(driver):
    return "%s_%s" % (driver, secrets.token_hex(4))


def add_thermometers(ask, devices):
    known = {d["settings"].get("serial") for d in devices}
    there = [s for s in thermometers() if s not in known][:MOST_DEVICES - len(devices)]
    if not there:
        return
    try:
        driver_class(THERMOMETER, declaration(THERMOMETER)[1])
    except DeviceError as e:
        print("\n1-Wire thermometers are left out: %s" % clean(str(e)))
        return
    print("\n1-Wire thermometers found: %d. To tell which is which, warm one with your hand, and start this program once with --add wired." % len(there))
    print("Measuring ...", flush=True)
    for serial in there:
        d = {"id": new_id(THERMOMETER), "driver": THERMOMETER, "settings": {"serial": serial}, "points": ["temperature"]}
        try:
            now = "%.1f °C" % measure(dict(d, name=serial), 0)["temperature"][2]
        except OSError as e:
            now = "no reading (%s)" % e
        name = ask("  What does %s measure, now %s? A name such as Water (empty to leave it out): " % (serial, now), lambda a: text(30)(a) if a else None)
        if name:
            devices.append(dict(d, name=name))


def add_parts(ask, devices, folder):
    offered = []
    for name in PARTS:
        try:
            d, source = declaration(name)
            driver_class(name, source)
            offered.append((name, d))
        except DeviceError as e:
            print("Left out: %s" % clean(str(e)))
    if not offered:
        return
    print("\nSensors on I2C (the pins SDA and SCL) can't say what they are, so this program doesn't look for them. It knows these:")
    for i, (_, d) in enumerate(offered, 1):
        print("  %d  %s" % (i, clean(d["title"])))

    def one(answer):
        picked = numbers(len(offered))(answer)
        if len(picked) > 1:
            raise ValueError("One after the other, please.")
        return picked
    while len(devices) < MOST_DEVICES:
        picked = ask("Is one of these connected? Its number (empty for no, or no more): ", one)
        if not picked:
            return
        driver, declared = offered[picked[0] - 1]
        if declared.get("summary"):
            print("  %s" % clean(declared["summary"]))
        settings = {key: setting(ask, key, spec) for key, spec in declared["settings"].items()}
        address = address_of(driver, settings)
        clash = used_elsewhere(folder)(address)
        if not clash and any(address_of(d["driver"], d["settings"]) == address for d in devices):
            clash = "address %d (0x%02x) is in use already" % (address, address)
        if clash:
            print("  Nothing was added: %s." % clash)
            continue
        if not ask("  This asks the part at address %d (0x%02x) to measure. Is that surely this sensor? Another part could be changed by it. (yes or no): " % (address, address), yes_or_no):
            continue
        d = {"id": new_id(driver), "driver": driver, "settings": settings}
        print("  Measuring ...", flush=True)
        try:
            points = measure(dict(d, name=driver))
        except OSError as e:
            print("  Nothing was added: %s. Are its wires and its address right?" % e)
            continue
        print("  It measures: %s" % show(points))
        name = ask("  What do you call it? Such as Shed: ", text(30))
        devices.append(dict(d, name=name, points=list(points)))


def set_up(folder, ask, old):
    board = model()
    if board is None:
        if os.path.exists(os.path.join(folder, "home.json")):  # somebody asked for it with --add
            print("Sensors can't be wired to this computer. Start this program on the Raspberry Pi that they are connected to.")
        return old
    onewire, i2c = bool(thermometers()), os.path.exists(I2C_BUS)
    devices = list(old["devices"]) if old else []
    if devices:
        print("\nThese sensors wired to this %s are read:" % (board or "computer"))
        for i, d in enumerate(devices, 1):
            print("  %d  %s: %s" % (i, clean(d["name"]), d["driver"]))
        gone = ask("Numbers of those to forget (empty to keep all): ", numbers(len(devices)))
        devices = [d for i, d in enumerate(devices, 1) if i not in gone]
    if not onewire or not i2c:
        print("\nSensors wired to this %s: %s. If you have some, switch %s on (sudo raspi-config, Interface Options), restart it, and start this program once with --add wired. 1-Wire takes GPIO 4 for itself, and I2C takes GPIO 2 and 3: nothing else, such as a relay, may be connected there" % (
            board or "computer", " and ".join((["no 1-Wire thermometer was found"] if not onewire else []) + (["I2C is off"] if not i2c else [])), "that" if onewire or i2c else "1-Wire or I2C"))
    add_thermometers(ask, devices)
    if i2c:
        add_parts(ask, devices, folder)
    return {"devices": devices} if devices else None
