# SPDX-License-Identifier: AGPL-3.0-or-later
"""Any device at home that answers a web address in JSON, for home.py: a source as eg_sources.py describes it. It only reads.

The owner types the address here and says which of the values in the answer are readings. No address ever comes from the hub or
from an answer: this module opens exactly what is in home.json, which must be a number address in the owner's own network, and
follows no redirect. An answer is data from outside: it is read, never run, and what is not understood is left out.
NEVER RUN WITH REAL DEVICES by this project. See DEVICES.md, "Any device that answers in JSON".
"""
import json
import re
import secrets
import threading
import time
import urllib.parse

from devices import numbers, yes_or_no
from eg_devices import clean, hidden
from eg_wifi import Reading, Watch, clock, fetch, place

KEY = "json"
TITLE = "any device at home with a web address that answers in JSON"
MORE = "Leave out what you don't need: start this program once with --add json"

ASK_SECONDS = 5
MOST_PAGES = 20
MOST_POINTS = 60      # of one page
MOST_SHOWN = 300      # values of one answer
MOST_NAMED = 12       # with more than that, nobody wants to be asked for each name
DEEPEST = 12
ODD = (LookupError, TypeError, ValueError, AttributeError, ArithmeticError, RecursionError)
UNIT_NEXT = ("unit", "units", "u", "uom", "unit_of_measurement")  # beside a value, they say its unit
VALUE = ("value", "val", "v", "state")                            # their own names say nothing about a reading
TELL_APART = ("id", "key", "serial", "mac", "name", "sensor", "channel", "label")  # they say which entry of a list this is
WHO = ("mac", "macaddress", "mac_address", "serial", "serialnumber", "serial_number", "sn", "uuid", "deviceid", "device_id", "uniqueid", "unique_id", "chipid", "chip_id")
WITH_UNIT = re.compile(r"\s*([+-]?\d{1,15}(?:\.\d{1,15})?)\s*([%°µμΩA-Za-z][%°µμΩA-Za-z²³/·]{0,10}[23]?)?\s*")
# Addresses that can switch something, also when they are only opened. The first ones belong to devices that --add wifi reads.
COMMANDS = re.compile(r"/(cm|relay|light|color|white|roller|rpc|settings|reset|reboot|ota|update|win)([/?&.]|$)", re.I)


# --------------------------------------------------------------------------- #
# The address, and the answer
# --------------------------------------------------------------------------- #

def page_from(answer):
    """("192.168.1.50:8080", "/status.json?all=1") from what the owner typed."""
    text = answer if "://" in answer else "http://" + answer
    if len(text) > 500 or not all(32 < ord(c) < 127 for c in text):
        raise ValueError("An address such as http://192.168.1.50/status.json, without spaces.")
    scheme, rest = text.split("://", 1)
    if scheme.lower() != "http":
        raise ValueError("Only addresses that begin with http:// can be read so far.")
    host, path = re.fullmatch(r"([^/?#]*)(.*)", rest).groups()
    if "@" in host:
        raise ValueError("A name or a password in the address can't be used.")
    if "#" in path:
        raise ValueError("Leave out the part from # on.")
    place(host)
    path = path if path.startswith("/") else "/" + path
    if COMMANDS.match(urllib.parse.unquote(path)):
        raise ValueError("That address can switch or change something in a device. Shelly and Tasmota are read with --add wifi.")
    return host, path


def read(host, path, seconds=ASK_SECONDS, fetch=fetch):
    """The parsed answer. No error says the path, because there may be a key in it."""
    status, _, data = fetch(host, "GET", path, {}, None, seconds)
    if status in (401, 403):
        raise OSError("it wants a password, which this program can't give")
    if 300 <= status < 400:
        raise OSError("it points to another address. Type that one, if you want it to be read")
    if status != 200:
        raise OSError("it refused (HTTP %d)" % status)
    try:
        return json.loads(data.decode("utf-8-sig"))
    except (ValueError, RecursionError):
        raise OSError("it answers, but not in JSON")


def value_of(value):
    """(a number, True or False, the unit that stands behind it), or None if this is no reading."""
    if isinstance(value, bool):
        return value, ""
    if isinstance(value, (int, float)):
        return (value, "") if value - value == 0 and abs(value) <= 1e9 else None
    if isinstance(value, str) and len(value) <= 40:
        if value.lower() in ("on", "off", "true", "false"):
            return value.lower() in ("on", "true"), ""
        m = WITH_UNIT.fullmatch(value)
        if m and abs(float(m[1])) <= 1e9:
            return float(m[1]), m[2] or ""
    return None


def step_into(items, i):
    """How to find entry i of a list again: by what it calls itself, if no other one does, because its place can change."""
    if isinstance(items[i], dict) and len(items) <= MOST_SHOWN:
        for field in TELL_APART:
            own = items[i].get(field)
            if isinstance(own, (str, int)) and not isinstance(own, bool) and 0 < len(str(own)) <= 60 and sum(isinstance(x, dict) and x.get(field) == own for x in items) == 1:
                return [field, own]
    return i


def follow(data, path):
    """What is at this place now. A LookupError if there is nothing, or nobody can tell which one it is."""
    for step in path:
        if isinstance(step, list):
            there = [x for x in data if isinstance(x, dict) and x.get(step[0]) == step[1]] if isinstance(data, list) else []
            if len(there) != 1:
                raise LookupError("not there")
            data = there[0]
        elif isinstance(step, str) == isinstance(data, dict) and isinstance(data, (dict, list)):
            data = data[step]
        else:
            raise LookupError("not there")
    return data


def leaves(data, path=(), above=None):
    """(path, value, what it stands in) for all that is no list and no object, in its order."""
    if len(path) > DEEPEST:
        return
    if isinstance(data, dict):
        for key, inside in data.items():
            yield from leaves(inside, path + (key,), data)
    elif isinstance(data, list):
        for i, inside in enumerate(data[:MOST_SHOWN]):
            yield from leaves(inside, path + (step_into(data, i),), data)
    else:
        yield path, data, above


def unit_of(data, path, own):
    """The unit that the device gives with this value."""
    if own or not path or path[-1] not in VALUE:
        return clean(own)[:12]
    beside = follow(data, path[:-1])
    for key in UNIT_NEXT if isinstance(beside, dict) else ():
        if isinstance(beside.get(key), str) and value_of(beside[key]) is None:
            return clean(beside[key].strip())[:12]
    return ""


def label_of(path):
    words = [str(step[1] if isinstance(step, list) else step + 1 if isinstance(step, int) else step) for step in path]
    if len(words) > 1 and words[-1].lower() in VALUE:
        words.pop()
    return clean(" ".join(words)).strip()[-40:].strip() or "Value"


def secrets_in(page):
    """What may be a key in the address. A device can repeat it in its answer, and then it must not become a name for the hub."""
    path, _, query = page.partition("?")
    parts = [urllib.parse.unquote_plus(p.partition("=")[2] or p) for p in re.split("[&;]", query)] + [urllib.parse.unquote(p) for p in path.split("/") if len(p) >= 16]
    return [p for p in parts if len(p) >= 4]


def readings(data, page=""):
    """[{path, label, unit, type, value}] of an answer."""
    out, private = [], secrets_in(page)
    for path, raw, _ in leaves(data):
        got = value_of(raw)
        if any(word in str(part) for word in private for part in path + (raw,)):
            continue
        if got is None or (path and isinstance(path[-1], str) and path[-1] in TELL_APART + WHO):
            continue
        if all(isinstance(step, (int, str)) and (isinstance(step, int) or fair(step, 100)) or isinstance(step, list) and fair(str(step[1]), 60) for step in path):
            out.append({"path": list(path), "label": label_of(path), "unit": unit_of(data, path, got[1]) if not isinstance(got[0], bool) else "",
                        "type": "boolean" if isinstance(got[0], bool) else "number", "value": got[0]})
        if len(out) == MOST_SHOWN:
            break
    return out


def who_is_it(data):
    """[path, value] by which the device says who it is, or None."""
    for path, value, _ in leaves(data):
        if len(path) <= 3 and path and all(isinstance(step, str) for step in path) and path[-1].lower() in WHO and isinstance(value, (str, int)) and not isinstance(value, bool) \
                and 4 <= len(str(value)) <= 80 and len(set(str(value))) > 1:
            return [list(path), value]
    return None


# --------------------------------------------------------------------------- #
# The settings in home.json
# --------------------------------------------------------------------------- #

def fair(text, longest, empty=False):
    return isinstance(text, str) and len(text) <= longest and (empty or bool(text)) and not any(hidden(c) for c in text)


def must(good):
    if not good:
        raise ValueError("the part \"json\" of home.json is not in order")


def fair_path(path):
    return isinstance(path, list) and len(path) <= DEEPEST + 1 and all(
        fair(step, 100) or (isinstance(step, int) and not isinstance(step, bool) and 0 <= step < MOST_SHOWN)
        or (isinstance(step, list) and len(step) == 2 and step[0] in TELL_APART and isinstance(step[1], (str, int)) and not isinstance(step[1], bool)) for step in path)


def check_settings(settings):
    must(isinstance(settings, dict) and isinstance(settings.get("devices"), list) and len(settings["devices"]) <= MOST_PAGES)
    ids = []
    for d in settings["devices"]:
        must(isinstance(d, dict) and fair(d.get("name"), 40) and isinstance(d.get("id"), str) and re.fullmatch(r"[a-z0-9_]{1,50}", d["id"]) and isinstance(d.get("fresh"), bool))
        must(isinstance(d.get("host"), str) and isinstance(d.get("page"), str))
        try:
            must(page_from("http://" + d["host"] + d["page"]) == (d["host"], d["page"]))  # also after somebody edited the file
        except ValueError:
            must(False)
        who = d.get("who")
        must(who is None or (isinstance(who, list) and len(who) == 2 and fair_path(who[0]) and isinstance(who[1], (str, int))))
        must(isinstance(d.get("points"), list) and 0 < len(d["points"]) <= MOST_POINTS)
        for p in d["points"]:
            must(isinstance(p, dict) and isinstance(p.get("key"), str) and re.fullmatch(r"[a-z0-9_]{1,40}", p["key"]) and fair(p.get("label"), 40) and fair_path(p.get("path")))
            must(p.get("type") in ("number", "boolean") and fair(p.get("unit"), 12, True) and fair(p.get("said"), 12, True))
        must(len({p["key"] for p in d["points"]}) == len(d["points"]))
        ids.append(d["id"])
    must(len(set(ids)) == len(ids))


def repair(settings):
    """The pages that are in order in damaged settings."""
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

class Page:
    """One address, as eg_wifi.Watch looks at a device."""

    def __init__(self, d, fetch=fetch, clock=clock):
        self.d, self.address, self.fetch, self.clock, self.kind = d, d["host"], fetch, clock, self

    def look(self):
        data = read(self.d["host"], self.d["page"], fetch=self.fetch)
        if self.d.get("who"):
            path, was = self.d["who"]
            try:
                same = follow(data, path) == was
            except ODD:
                same = False
            if not same:
                raise OSError("another device has this address now, or it no longer says who it is. If that is right, forget it with --add json and add it again")
        return data

    def points(self, data):
        """{key: (label, unit, value, age)}: only what is still what the owner picked."""
        out = {}
        for p in self.d["points"]:
            try:
                got = value_of(follow(data, p["path"]))
                if got and isinstance(got[0], bool) == (p["type"] == "boolean") and (p["type"] == "boolean" or unit_of(data, p["path"], got[1]) == p["said"]):
                    out[p["key"]] = (p["label"], p["unit"], got[0], 0 if self.d["fresh"] else None)
            except ODD:
                pass
        return out


class Source:
    def __init__(self, settings, log, fetch=fetch, clock=clock):
        self.closing, self.told, self.found, self.readings = threading.Event(), False, [], {}
        for d in settings["devices"]:
            watch = Watch(Page(d, fetch, clock), log, True, self.closing, KEY)
            for p in d["points"]:
                name = "%s:%s/%s" % (KEY, d["id"], p["key"])
                self.found.append({"name": name, "label": ("%s %s" % (d["name"][:max(10, 59 - len(p["label"]))].strip(), p["label"]))[:60].strip(), "unit": p["unit"], "type": p["type"], "output": False})
                self.readings[name] = Reading(watch, p["key"])

    def results(self):
        told, self.told = self.told, True
        return None if told else self.found

    def value(self, name):
        return self.readings[name].get()

    def close(self):
        self.closing.set()


def start(settings, folder, log):
    return Source(settings, log)


# --------------------------------------------------------------------------- #
# The questions
# --------------------------------------------------------------------------- #

def key_for(label, taken):
    key = first = re.sub(r"[^a-z0-9]+", "_", label.lower()).strip("_")[:34].strip("_") or "value"
    n = 1
    while key in taken:
        n += 1
        key = "%s_%d" % (first, n)
    taken.add(key)
    return key


def text(longest, otherwise=None):
    def check(answer):
        if not answer and otherwise is not None:
            return otherwise
        if not fair(answer, longest):
            raise ValueError("Plain text, up to %d letters." % longest)
        return answer
    return check


def show(value):
    return ("on" if value else "off") if isinstance(value, bool) else "%.10g" % value


def add(ask, devices, host, page):
    """Ask the address once more for what it has, and the owner for what of it is wanted."""
    old = next((d for d in devices if (d["host"], d["page"]) == (host, page)), None)
    print("Asking %s ..." % host, flush=True)
    try:
        data = read(host, page)
        who = who_is_it(data)
        if who:
            time.sleep(1)
            again = read(host, page)
            who = who if who_is_it(again) == who else None  # what changes by itself says nothing about who it is
        there = readings(data, page)
    except (OSError,) + ODD as e:
        print("  Nothing was added: %s." % clean(str(e) if isinstance(e, OSError) else "it gives no proper answer"))
        return
    if not there:
        print("  Nothing was added: there is no number and nothing that is on or off in its answer.")
        return
    for i, r in enumerate(there, 1):
        print("  %d  %s: %s" % (i, r["label"], ("%s %s" % (show(r["value"]), r["unit"])).strip()))

    def some(answer):
        picked = numbers(len(there))(answer)
        if len(picked) > MOST_POINTS:
            raise ValueError("Up to %d of one address." % MOST_POINTS)
        return picked
    picked = [there[n - 1] for n in ask("Which of these are readings that you want? (numbers such as 1 3 5-7, all, or empty for none): ", some)]
    if not picked:
        print("  Nothing was %s." % ("changed" if old else "added"))
        return
    name = ask("What do you call this device?%s " % (" (empty for %s)" % old["name"] if old else ""), text(40, old["name"] if old else None))
    before = {json.dumps(p["path"]): p for p in old["points"]} if old else {}
    points, taken = [], {p["key"] for p in before.values()}  # the name of a reading never goes to another one
    if len(picked) > MOST_NAMED:
        print("  They keep the names shown above. Ask for up to %d at a time to give your own." % MOST_NAMED)
    for r in picked:
        p = before.get(json.dumps(r["path"]))
        label, unit = (p["label"], p["unit"]) if p else (r["label"], r["unit"])
        if len(picked) <= MOST_NAMED:
            label = ask("Name of \"%s\", now %s (empty to keep it): " % (label, show(r["value"])), text(40, label))
            if not r["unit"] and r["type"] == "number":
                unit = ask("  Its unit, such as °C (empty for %s): " % (unit or "none"), text(12, unit))
        same = p and p["type"] == r["type"] and p["said"] == r["unit"]
        points.append({"key": p["key"] if same else key_for(label, taken), "label": label, "path": r["path"], "unit": r["unit"] or unit, "said": r["unit"], "type": r["type"]})
    print("Some devices only pass on what others have measured, and go on showing the last value when one of those is silent.")
    fresh = ask("Does this device measure all of these itself, each time or all the time? (yes, or no if you don't know): ", yes_or_no)
    if not fresh:
        print("  Then the hub shows that the age of these readings is not known.")
    d = {"id": old["id"] if old else "%s_%s" % (key_for(name, set())[:30].strip("_"), secrets.token_hex(4)), "name": name, "host": host, "page": page, "who": who, "fresh": fresh, "points": points}
    if old:
        devices[devices.index(old)] = d
    else:
        devices.append(d)
    print("  %s: %d %s" % (clean(name), len(points), "reading" if len(points) == 1 else "readings"))


def set_up(folder, ask, old):
    devices = list(old["devices"]) if old else []
    if devices:
        print("\nThese addresses are read:")
        for i, d in enumerate(devices, 1):
            print("  %d  %s at %s" % (i, d["name"], d["host"]))
        gone = ask("Numbers of those to forget (empty to keep all): ", numbers(len(devices)))
        devices = [d for i, d in enumerate(devices, 1) if i not in gone]
    print("\nMany other devices show their readings in JSON at a web address, such as weather stations, solar gateways or a program of your own.\n"
          "Its manual says which address. This program will open it every few seconds, so give one that only shows something.")
    while len(devices) < MOST_PAGES:
        page = ask("Such an address, like http://192.168.1.50/status.json (empty if %s): " % ("that is all" if devices else "you have none"), lambda a: page_from(a) if a else None)
        if not page:
            break
        add(ask, devices, *page)
    return {"devices": devices} if devices else None
