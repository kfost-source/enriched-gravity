# SPDX-License-Identifier: AGPL-3.0-or-later
"""Finds Wi-Fi devices in the home network, only when the owner asks for it.

It tries port 80 of each address in the owner's own network once, a few at a time, and asks those that answer a handful of
harmless questions. No password goes out before a device has said what it is and the owner has typed one.
"""
import getpass
import ipaddress
import os
import queue
import re
import socket
import threading
import time

from eg_devices import DeviceError, clean, fits
from eg_mqtt import at_home
from eg_wifi import KINDS, Device, Locked, load_passwords, place, save_passwords
from eg_wifi_kinds import ODD, NotUsable

AT_ONCE = 16            # addresses tried at the same time
CONNECT_SECONDS = 0.6
FIND_SECONDS = 6        # for all questions to one address
MOST_DEVICES = 60
MOST_POINTS = 100       # of one device
MOST_TYPED = 30


def own_network():
    """The 256 addresses around this computer's own, or None. Nothing is sent for this."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.connect(("192.0.2.1", 9))  # an address for documents: it only makes the computer choose its own
        own = sock.getsockname()[0]
    except OSError:
        return None
    finally:
        sock.close()
    ip = ipaddress.ip_address(own)
    return ipaddress.ip_network(own + "/24", strict=False) if at_home(own) and not ip.is_loopback and not ip.is_unspecified else None


def side_by_side(function, items):
    """function(item) for each, a few at a time. The results, in the same order."""
    waiting, out = queue.Queue(), [None] * len(items)
    for item in enumerate(items):
        waiting.put(item)

    def work():
        while True:
            try:
                i, item = waiting.get_nowait()
            except queue.Empty:
                return
            out[i] = function(item)

    threads = [threading.Thread(target=work, daemon=True) for _ in range(min(AT_ONCE, len(items)))]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    return out


def is_open(address):
    try:
        socket.create_connection(place(address), timeout=CONNECT_SECONDS).close()
        return True
    except (OSError, ValueError):
        return False


def identify(address):
    """{kind, address, id, name, locked} of what is there, or None. A "problem" says why a known device can't be used."""
    end, silent = time.monotonic() + FIND_SECONDS, 0
    for kind in KINDS:
        started = time.monotonic()
        try:
            device = Device(kind, address, None)
            found = KINDS[kind].find(lambda path, login=False: device.ask(path, login=False, end=end))
            if found:
                return dict(found, kind=kind, address=address)
        except (OSError,) + ODD:
            silent += time.monotonic() - started > 1
            if silent > 1 or time.monotonic() > end:
                break  # something that has no time for this
    try:
        if b"tasmota" in Device("tasmota", address, None).fetch(address, "GET", "/", {}, None, 2)[2].lower():
            return {"kind": "tasmota", "address": address, "id": None, "name": "Tasmota", "locked": False, "problem": KINDS["tasmota"].CLOSED}
    except OSError:
        pass
    return None


def describe(found, login):
    """All that a device offers: adds "points" and "outputs", or a "problem". Raises Locked if the password is wrong."""
    kind, device = KINDS[found["kind"]], Device(found["kind"], found["address"], found["id"], login)
    out = dict(found, points={}, outputs={})
    out.pop("problem", None)
    try:
        ask = device.asking(8)
        if login and kind.login == "basic":
            device.before_password(ask)
        if out["id"] is None:  # it says who it is only after the password
            data = kind.look(ask)
            out["id"] = data["id"]
        else:
            data = device.look(ask)
        names = kind.names(ask, data)
        given = names.get("name") if isinstance(names, dict) else None
        if isinstance(given, str) and given.strip():
            out["name"] = given
        out["name"] = clean(str(out["name"])[:40]).strip() or kind.title
        for key, (label, unit, value, _) in kind.points(data, names).items():
            if len(out["points"]) < MOST_POINTS and isinstance(value, (bool, int, float)) and value - value == 0 and fits(key, {"type": "text"}) and len(key) <= 60:
                out["points"][key] = {"label": clean(str(label)[:60]), "unit": clean(str(unit)[:12]), "type": "boolean" if isinstance(value, bool) else "number"}
        out["outputs"] = {n: clean(str(label)[:60]) for n, (label, on, _) in kind.outputs(data, names).items() if isinstance(on, bool)}
        if not out["points"] and not out["outputs"]:
            out["problem"] = "it has nothing that this program can read"
    except Locked:
        raise
    except NotUsable as e:
        out["problem"] = str(e)
    except (OSError,) + ODD as e:
        out["problem"] = kind.CLOSED if found["kind"] == "homewizard" and "HTTP 403" in str(e) else str(e) if isinstance(e, OSError) else "it gives no proper answer"
    return out


def addresses(answer):
    """"yes", "no" or a list of addresses."""
    if answer.lower() in ("yes", "y", "no", "n", ""):
        return answer.lower()[:1] or "n"
    typed = re.split(r"[\s,]+", answer.strip(" ,"))
    if len(typed) > MOST_TYPED:
        raise ValueError("Not more than %d addresses." % MOST_TYPED)
    for address in typed:
        try:
            place(address)
        except ValueError:
            raise ValueError("Please type yes, no, or addresses in your own network such as 192.168.1.20.")
    return list(dict.fromkeys(typed))


def search(folder, ask, answer=None):
    """Ask where to look, look, and print what is there. Returns the devices, or None if the owner doesn't want this."""
    network = own_network()

    def possible(typed):
        where = addresses(typed)
        if where == "y" and not network:
            raise ValueError("This computer's network is not known. Type the addresses of the devices.")
        return where
    if answer is None:
        print("\nWi-Fi plugs, meters and sensors that answer in your own network, without a server: Shelly, Tasmota, HomeWizard, AirGradient, Awair, WLED.")
        if network:
            print("To find them, this computer tries each address in %s once." % network)
            answer = ask("Look for them now? (yes, no, or their addresses): ", possible)
        else:
            answer = ask("Their addresses, such as 192.168.1.20 (empty if you have none): ", possible)
    if answer == "n":
        return None
    if answer == "y":
        if not network:
            raise OSError("this computer is in no home network, or its network can't be told. Type the addresses of the devices instead")
        print("Looking in %s ..." % network, flush=True)
        every = [str(ip) for ip in network.hosts()]
        there = [address for address, is_there in zip(every, side_by_side(is_open, every)) if is_there]
    else:
        there = answer
    seen, found = set(), []
    for address, device in zip(there, side_by_side(identify, there)):
        if device is None:
            if answer != "y":
                print("  %s: no device that this program knows" % address)
        elif device["id"] is None or device["id"] not in seen:
            seen.add(device["id"])
            found.append(device)
    logins = load_passwords(folder)
    out = open_up(found[:MOST_DEVICES], logins)
    kept = {d["id"]: logins[d["id"]] for d in out if d["id"] in logins}
    if any(load_passwords(folder).get(number) != login for number, login in kept.items()):
        save_passwords(folder, dict(load_passwords(folder), **kept))
        print("The passwords stay on this computer, in wifi-passwords.json in %s" % (os.path.abspath(folder)))
    for d in out:
        print("  %s (%s, %s)%s" % (d["name"], KINDS[d["kind"]].title, d["address"], ": not usable: " + d["problem"] if "problem" in d else ""))
        for p in d.get("points", {}).values():
            print("      %s%s" % (p["label"], " (%s)" % p["unit"] if p["unit"] else ""))
    if not out:
        print("No Wi-Fi devices found that this program knows.")
    return out


def open_up(found, logins):
    """Describe each device, and ask for passwords where they are needed. `logins` gets those that worked. A Tasmota with a
    password doesn't say who it is, so that one is asked for each time: a kept password goes only to a device that is known."""
    out, last = [], None
    for d in found:
        d = dict(d, name=clean(str(d["name"])[:40]))
        if "problem" in d:
            out.append(d)
            continue
        login = logins.get(d["id"])
        while True:
            try:
                if not d["locked"] or login:
                    one = describe(d, login)
                    if login and one["id"]:
                        logins[one["id"]], last = login, login
                    out.append(one)
                    break
            except Locked:
                d = dict(d, locked=True)
                if login:
                    print("  %s does not accept that password." % d["address"])
            question = "Password of %s at %s (it is not shown; %sempty to leave this device out): " % (d["name"], d["address"], "= for the same as before, " if last else "")
            try:
                password = getpass.getpass(question)
            except EOFError:
                raise DeviceError("no answer, so nothing was written")
            if password == "=" and last:
                login = last  # only when told to: nobody else should get to see it
                continue
            if not password:
                out.append(dict(d, problem="it wants a password"))
                break
            login = ("admin", password)
    return out


def offers(devices):
    """For devices.py find: each reading and each switch, with the driver that fits."""
    out = []
    for d in devices:
        if "problem" in d:
            out.append({"label": "%s at %s" % (d["name"], d["address"]), "unit": "", "type": "number", "output": False, "problem": d["problem"]})
            continue
        base = {"kind": d["kind"], "address": d["address"], "device": d["id"]}
        for key, p in d["points"].items():
            on_off = p["type"] == "boolean"
            out.append({"label": "%s %s" % (d["name"], p["label"]), "unit": p["unit"], "type": p["type"], "output": False, "driver": "wifi_contact" if on_off else "wifi_sensor",
                        "point": "on" if on_off else "value", "settings": dict(base, point=key)})
        for n, label in d["outputs"].items():
            out.append({"label": ("%s %s" % (d["name"], label)).strip(), "unit": "", "type": "boolean", "output": True, "driver": "wifi_switch", "point": "on", "settings": dict(base, number=n)})
    return out
