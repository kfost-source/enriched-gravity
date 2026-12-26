#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Sets up an ESP32 or a Raspberry Pi Pico W as a controller of your hub, over its USB cable.

    python3 board.py https://hub.example.org CODE

The app shows the address and the one-time code: project, Hardware tab, "My own controller board",
"Set up a small board". Everything else is asked. See micropython/README.md.

NEVER TRIED WITH A REAL BOARD by this project, only with a pretend one.

The Wi-Fi password and the key go to the board and nowhere else: this program keeps them in memory only, and
hides them in everything it prints. The board's program for the hub starts nothing before the owner has approved it,
and the approval is the first thing that is removed and the last that is written: whenever this program is cut
off, that program starts with nothing approved, and then it touches no pin. A boot.py of the owner's still runs.
"""
import argparse
import base64
import getpass
import hashlib
import http.client
import json
import math
import os
import re
import socket
import ssl
import sys
import time
from urllib.parse import urlparse

import devices as approved
import eg_node
import eg_serial
from eg_devices import INTERFACE, DeviceError, check_declaration, clean, fill_settings, fits, is_name, parse
from home import pair, yes_or_no

HERE = os.path.dirname(os.path.abspath(__file__))
DRIVERS = os.path.join(HERE, "drivers")
HTTPS_ONLY = True  # a board can only reach a hub with a certificate. The tests of this program use one on this computer
LINE_SECONDS = 20
START_SECONDS = 120
PROGRAM = {"eg_devices.py": "eg_devices.py", "eg_limits.py": "micropython/eg_limits.py", "eg_board.py": "micropython/eg_board.py", "main.py": "micropython/main.py"}
SETTINGS = ("devices.json", "approved.json", "node.env", "ca.der", "limits.a", "limits.b")
RECORD = "eg_setup.json"              # on the board: the start of the SHA-256 of every file that this program wrote there
TEMPORARY = "eg_new.tmp"
ON_A_BOARD = {"gpio", "i2c", "onewire", "pulses"}  # what BoardIO in eg_board.py has
LEFT_OUT = ("template", "simulated")  # not parts that one can buy
ADDRESSES = {"scd4x": 98}             # of drivers that have no setting for it
FAILED = "[fail-safe] FAILED"           # eg_board.py says this when an output does not go off
SHORT = "The board has too little memory for this. micropython/README.md says under \"MemoryError\" what helps."
BANNER = b"raw REPL; CTRL-B to exit\r\n"

NO_PORT = """No board found on the USB ports of this computer.
- Is it plugged in, with a cable that also carries data? Many are only for charging.
- A new Raspberry Pi Pico W needs MicroPython first:
%s
- For some ESP32 boards, Windows needs a driver for their USB chip, CP210x or CH340. The seller's page names it."""
NEW_PICO = """    1. Download the newest .uf2 file from https://micropython.org/download/RPI_PICO_W/ (for a Pico 2 W: RPI_PICO2_W).
    2. Hold the button BOOTSEL on the board while you plug it in. It appears as a USB drive.
    3. Copy the file onto that drive. The board restarts by itself."""
NEW_ESP32 = """    1. Find your board on https://micropython.org/download/?port=esp32 and download its newest .bin file. For most it is ESP32_GENERIC.
    2. Install the maker's tool, esptool, and copy its two lines from that page: one erases the board, the other writes the file. They
       differ from board to board."""
NO_ANSWER = """The board does not answer as one with MicroPython does.
- If MicroPython is not on it yet, install it, and then start this program again. That erases what is on the board.
  Raspberry Pi Pico W:
%s
  ESP32:
%s
- If it is there, unplug the board, plug it in again and start this program once more.""" % (NEW_PICO, NEW_ESP32)

# What runs on the board. It keeps to what both MicroPython and ordinary Python have, for the tests.
TOOLS = '''
import binascii, gc, hashlib, json, os, sys, time
def eg_sha(path):
    try:
        with open(path, "rb") as fh:
            whole = hashlib.sha256()
            while True:
                part = fh.read(512)
                if not part:
                    break
                whole.update(part)
        return binascii.hexlify(whole.digest()).decode()
    except OSError:
        return None
def eg_there(path):
    try:
        os.stat(path)
        return True
    except OSError:
        return False
def eg_kept():
    if hasattr(os, "sync"):
        os.sync()
def eg_aside(path):
    n = 1
    while eg_there("%s.before%s" % (path, n if n > 1 else "")):
        n += 1
    new = "%s.before%s" % (path, n if n > 1 else "")
    os.rename(path, new)
    eg_kept()
    print(json.dumps(new))
def eg_remove(paths):
    for path in paths:
        if eg_there(path):
            os.remove(path)
    eg_kept()
    print(json.dumps([path for path in paths if eg_there(path)]))
def eg_place(new, path):
    if eg_there(path):
        os.remove(path)
    os.rename(new, path)
    eg_kept()
def eg_wlan():
    import network
    wlan = network.WLAN(network.IF_STA if hasattr(network, "IF_STA") else network.STA_IF)
    wlan.active(True)
    return wlan
def eg_join(name, password):
    import network
    wlan = eg_wlan()
    try:
        wlan.disconnect()
    except Exception:
        pass
    try:
        wlan.config(reconnects=2)  # an ESP32 tries for ever, and then cannot even look for networks
    except Exception:
        pass
    wlan.connect(name, password)
    for _ in range(80):
        if wlan.isconnected():
            break
        time.sleep(0.25)
    status, good = wlan.status(), wlan.isconnected()
    if not good:
        try:
            wlan.disconnect()
        except Exception:
            pass
    print(json.dumps([good, [s for s in ("STAT_WRONG_PASSWORD", "STAT_NO_AP_FOUND") if getattr(network, s, None) == status]]))
def eg_free(*pins):
    from machine import Pin
    for pin in pins:
        Pin(pin, Pin.IN, None)  # something else may be connected there, so nothing holds it up or down
def eg_i2c(bus, scl, sda):
    from machine import I2C, Pin
    try:
        print(json.dumps(I2C(bus, scl=Pin(scl), sda=Pin(sda), freq=100000).scan()))
    finally:
        eg_free(scl, sda)
def eg_onewire(pin):
    import ds18x20, onewire
    from machine import Pin
    try:
        print(json.dumps(["%02x-%s" % (r[0], binascii.hexlify(bytes([r[i] for i in range(6, 0, -1)])).decode()) for r in ds18x20.DS18X20(onewire.OneWire(Pin(pin))).scan()]))
    finally:
        eg_free(pin)
'''
# Loaded into a board that has just started, so that there is as much room as when it runs by itself.
READ = '''
import gc, json
def eg_open(approval):
    global eg_sensors
    for name in ("eg_devices", "eg_limits", "eg_board"):
        __import__(name)
        gc.collect()
    import eg_board, eg_devices
    read = eg_board.read_file
    items, io = eg_devices.load(read("devices.json"), approval, lambda name, file: read("drivers/%s/%s" % (name, file)), eg_board.local_modules(""))
    # Only parts without outputs: those must not move before the board's own program watches over them.
    items = [i for i in items if all(p["kind"] == "sensor" for p in i["points"].values())]
    eg_sensors = eg_devices.Devices(items, eg_board.BoardIO(**io), buses=io)
def eg_read():
    values, problems = {}, {}
    for channel, read in eg_sensors.read().items():
        try:
            value = read()
            value, age = value if isinstance(value, tuple) else (value, 0)
            if age is None:
                raise OSError("nobody knows how old this reading is")
            values[channel] = [value, age]
        except Exception as e:
            problems[channel] = "%s: %s" % (type(e).__name__, e)
    print(json.dumps([values, problems]))
'''
# It waits a moment, so that the sign that it was taken in still gets out.
# Nor does a Ctrl+C that comes meanwhile, which is not an Exception, keep the board from starting afresh.
RESET = "import machine\ntry:\n    import time\n    time.sleep(0.2)\nexcept BaseException:\n    pass\nmachine.reset()"
# How MicroPython tells of an error: with a trace, or in short if memory is short. It can come right after what something else
# has printed on the same line.
ERROR = re.compile(rb"(Error|Exception|Interrupt|Exit)(:|\r?$)", re.M)
LOOK = '''
def eg_look(names):
    try:
        import ssl
        safe = hasattr(ssl.SSLContext, "load_verify_locations")
    except (ImportError, AttributeError):
        safe = False
    try:
        import network
        wifi = hasattr(network, "WLAN")
    except ImportError:
        wifi = False
    main, start, link = b"", b"", {}
    if eg_there("main.py"):
        with open("main.py", "rb") as fh:
            main = fh.read(4000)
    if eg_there("boot.py"):
        with open("boot.py", "rb") as fh:
            start = fh.read(4000)
    if eg_there("node.env"):
        with open("node.env", "rb") as fh:
            for line in fh.read(4000).split(b"\\n"):
                name, _, value = line.strip().partition(b"=")
                if name in (b"EG_URL", b"EG_NODE_ID"):
                    try:
                        link[name.decode()] = value.decode()
                    except ValueError:  # MicroPython's UnicodeError is one
                        link[name.decode()] = "?"
    record = None
    try:
        with open("eg_setup.json", "rb") as fh:
            record = json.loads(fh.read(4000))
        if not isinstance(record, list) or not all(isinstance(r, str) for r in record):
            record = None
    except (OSError, ValueError):
        pass
    room = os.statvfs("/") if hasattr(os, "statvfs") else None
    print(json.dumps({
        "name": sys.implementation[0], "version": list(sys.implementation[1])[:3], "platform": sys.platform, "machine": getattr(sys.implementation, "_machine", ""),
        "safe": safe, "wifi": wifi, "ours": b"eg_board" in main, "record": record, "start": any(line.strip() and line.strip()[:1] != b"#" for line in start.split(b"\\n")),
        "link": link, "root": os.listdir(), "room": room and room[0] * room[3],
        "files": {n: eg_sha(n) for n in names if eg_there(n)}}))
'''


WHO = '''
import binascii, json
try:
    import machine
    eg_id = binascii.hexlify(machine.unique_id()).decode()
except (ImportError, AttributeError):
    eg_id = ""
print(json.dumps(eg_id))
'''


class Help(Exception):
    """What went wrong and what to do about it, on several lines. All of it is this program's own text."""


class NoAnswer(Help):
    """The board says nothing, or something else than it should."""


class OtherBoard(DeviceError):
    """Not the board that the owner agreed to."""


def is_text(answer):
    return isinstance(answer, str)


def is_sha(answer):
    return answer is None or is_text(answer)


def is_yes_or_no(answer):
    return isinstance(answer, bool)


def list_of(kind):
    return lambda answer: isinstance(answer, list) and all(type(one) is kind for one in answer)


def is_look(info):
    """What eg_look() prints, as the rest of this program needs it."""
    texts = lambda d: isinstance(d, dict) and all(isinstance(v, str) for v in d.values())
    return (isinstance(info, dict) and all(isinstance(info[k], str) for k in ("name", "platform", "machine")) and list_of(int)(info["version"]) and texts(info["link"])
            and list_of(str)(info["root"]) and (info["record"] is None or list_of(str)(info["record"])) and (info["room"] is None or type(info["room"]) is int)
            and isinstance(info["files"], dict) and all(v is None or isinstance(v, str) for v in info["files"].values()) and all(type(info[k]) is bool for k in ("safe", "wifi", "ours", "start")))


def are_networks(seen):
    return isinstance(seen, list) and all(isinstance(n, list) and len(n) == 2 and re.fullmatch("([0-9a-f]{2})*", n[0]) and type(n[1]) is int for n in seen)


def are_readings(answer):
    """[{channel: [value, age]}, {channel: what went wrong}]"""
    good, bad = answer
    number = lambda v: type(v) in (int, float) and math.isfinite(v)
    return (isinstance(answer, list) and all(isinstance(v, list) and len(v) == 2 and (type(v[0]) is bool or number(v[0])) and number(v[1]) for v in good.values())
            and all(isinstance(v, str) for v in bad.values()))


class Board:
    """A board on the other end of the cable, through MicroPython's raw REPL."""

    def __init__(self, open_port, sleep=time.sleep):
        self.open_port, self.sleep, self.port = open_port, sleep, None
        self.buffer, self.secrets = b"", []
        self.taken = False  # has the board taken in the code that was sent last, as a whole?
        self.heard = ""  # what it said while it was stopped, until the owner has seen a warning in it
        self.id = None  # of the board that the owner agreed to
        self.port = open_port()

    def hide(self, text):
        """Safe to print: no key, no password and no codes that a terminal obeys."""
        for secret in self.secrets:
            for form in (secret, ascii(secret)[1:-1], repr(secret)[1:-1]):
                text = text.replace(form, "(hidden)")
        return clean(text)

    def close(self):
        if self.port:
            port, self.port = self.port, None
            port.close()

    # ----- bytes -----

    def fill(self):
        got = self.port.read()
        self.buffer += got
        return got

    def drop(self, quiet=0.3, most=5):
        """Everything up to a short silence. Returns it."""
        begun = heard = time.monotonic()
        while time.monotonic() - heard < quiet and time.monotonic() - begun < most:
            if self.fill():
                heard = time.monotonic()
        said, self.buffer = self.buffer, b""
        return said

    def until(self, mark, seconds):
        end = time.monotonic() + seconds
        while mark not in self.buffer:
            if time.monotonic() > end:
                raise NoAnswer("the board stopped answering")
            self.fill()
        found, _, self.buffer = self.buffer.partition(mark)
        return found

    def take(self, count, seconds=5):
        end = time.monotonic() + seconds
        while len(self.buffer) < count:
            if time.monotonic() > end:
                raise NoAnswer("the board stopped answering")
            self.fill()
        found, self.buffer = self.buffer[:count], self.buffer[count:]
        return found

    # ----- code -----

    def enter(self, seconds=21):
        """Stop what runs on the board, and be ready to run something there. Returns what it said."""
        self.heard += self.buffer.decode("utf-8", "replace")  # a warning may be in it
        self.buffer, said = b"", b""
        begun = time.monotonic()
        asked = None
        try:
            while time.monotonic() - begun < seconds:
                # A controller that is stopped first makes its outputs safe. A second Ctrl+C would stop that too, so
                # the next one comes only after the time in which its watchdog would have restarted it.
                if asked is None or time.monotonic() - asked > 9:
                    asked = time.monotonic()
                    self.port.write(b"\r\x03")
                self.port.write(b"\r\x01")
                try:
                    said += self.until(BANNER, 1)
                except NoAnswer:
                    continue
                said += self.drop()
                self.port.write(b"\r\x01")  # once more, because several may have been waiting
                self.until(BANNER, 5)
                self.until(b">", 5)
                return said.decode("utf-8", "replace")
            raise NoAnswer(NO_ANSWER)
        finally:  # also when this is broken off: a warning may be in it
            self.heard += (said + self.buffer).decode("utf-8", "replace")

    def run(self, code, seconds=LINE_SECONDS):
        """Run it, and return what it printed. The code is never in a message: it can hold a password."""
        data, self.taken = code.encode(), False
        self.port.write(b"\x05A\x01")
        end = time.monotonic() + 5
        while b"R\x01" not in self.buffer:  # something on the board may have printed a line before
            if b"R\x00" in self.buffer or BANNER in self.buffer:
                raise Help("The board's MicroPython is too old. Install a current one:\n%s\n%s" % (NEW_PICO, NEW_ESP32))
            if time.monotonic() > end:
                raise NoAnswer("the board stopped answering")
            self.fill()
        before, _, self.buffer = self.buffer.partition(b"R\x01")
        self.heard += before.decode("utf-8", "replace")
        window = left = int.from_bytes(self.take(2), "little")
        sent, end = 0, time.monotonic() + 30
        while sent < len(data):
            if time.monotonic() > end:
                raise NoAnswer("the board does not take in what it is sent")
            if self.buffer or not left:
                sign = self.take(1)
                if sign == b"\x01":
                    left += window
                    continue
                if sign == b"\x04":
                    break  # it cannot take in this code, and says why
                continue  # something else on the board has printed a line
            piece = data[sent:sent + min(left, 256)]
            self.port.write(piece)
            sent, left = sent + len(piece), left - len(piece)
        whole = sent == len(data)
        self.port.write(b"\x04")
        if whole:
            self.until(b"\x04", 10)
            self.taken = True
        out = self.until(b"\x04", seconds)
        self.taken = False  # it has ended, so if it was to start the board afresh, it did not
        wrong = self.until(b"\x04", 5)
        self.until(b">", 5)
        if wrong and (ERROR.search(wrong) or b"Traceback (" in wrong or not whole):  # and not only a line of something else on the board
            lines = wrong.strip(b"\r\n").split(b"\n")
            line = next((line for line in reversed(lines) if ERROR.search(line)), lines[-1]).decode("utf-8", "replace")
            raise DeviceError("the board says: " + self.hide(line).strip()[:300])  # hidden first: a password can end in a space
        return out.decode("utf-8", "replace")

    def ask(self, code, seconds=LINE_SECONDS, proper=lambda answer: True):
        """Run it, and return the JSON it printed: the last line that is a `proper` answer. The board can say anything."""
        lines = self.run(code, seconds).strip("\r\n").split("\n")
        for line in reversed(lines):
            try:
                answer = json.loads(line)
                if proper(answer):
                    return answer
            except (AttributeError, IndexError, KeyError, RecursionError, TypeError, ValueError):
                continue
        raise DeviceError("the board answered something unexpected: " + self.hide(lines[-1]).strip()[:200])

    def check(self):
        """Is it still the board that the owner agreed to? Another one may be on the same port by now."""
        found = self.ask(WHO, proper=is_text)
        if self.id is not None and found != self.id:
            certain = self.reset()  # its own program goes on
            self.close()
            raise OtherBoard("this is another board than the one that this program looked at. Nothing was changed on it. %sConnect only one board, and start again" % (
                "" if certain else "But its program may be stopped, and an output that was on may still be on: unplug it and plug it in again. "))
        return found

    def reset(self):
        """Tell the board to start afresh. Returns whether it certainly does: no answer can also mean that it hangs. The port of
        some boards goes away for a moment, and is closed then."""
        self.taken = False
        try:
            self.run(RESET, 1)
        except DeviceError:
            return False
        except NoAnswer:
            return self.taken
        except eg_serial.Gone:
            self.close()
            return self.taken
        return False

    def reopen(self):
        self.close()
        self.heard += self.buffer.decode("utf-8", "replace")  # a warning may be in it
        self.buffer = b""
        self.sleep(1)
        end = time.monotonic() + 20
        while True:
            try:
                self.port = self.open_port()
                return
            except eg_serial.SerialError:
                if time.monotonic() > end:
                    raise
                self.sleep(0.5)

    # ----- files -----

    def write(self, path, data, sha=None):
        """Write a file and check it on the board. Until it is there as a whole, it has another name."""
        sha = sha or hashlib.sha256(data).hexdigest()
        for last in (False, True):
            self.run("eg_file = open(%a, 'wb')" % TEMPORARY)
            for n in range(0, len(data), 1024):
                self.run("_ = eg_file.write(binascii.a2b_base64(%r))" % base64.b64encode(data[n:n + 1024]))
            self.run("eg_file.close()\neg_kept()")
            if self.ask("print(json.dumps(eg_sha(%a)))" % TEMPORARY, proper=is_sha) == sha:
                self.run("eg_place(%a, %a)" % (TEMPORARY, path))
                return
            if last:
                raise DeviceError("%s did not arrive whole on the board. Try another cable or another USB port" % path)


# --------------------------------------------------------------------------- #
# Questions
# --------------------------------------------------------------------------- #

def ask(question, check=lambda answer: answer):
    return approved.ask(question, check)


def secret(question):
    """An answer that does not appear on the screen."""
    if sys.stdin.isatty():
        return getpass.getpass(question)
    print("(This window cannot hide what you type.) " + question, end="", flush=True)
    line = sys.stdin.readline()
    if not line:
        raise DeviceError("no answer, so nothing was written")
    return line.rstrip("\r\n")  # spaces can belong to it


def one_of(most, others=()):
    """A number from a list, or one of the other answers."""
    def check(answer):
        if answer in others:
            return answer
        if not answer.isdigit() or not 1 <= int(answer) <= most:
            raise ValueError("A number from the list, please.")
        return int(answer)
    return check


def opener(device):
    """Opens this port again each time, also when the board comes back under another name after a restart, as on Linux."""
    name = next((n for d, n, _ in eg_serial.ports() if d == device), "")

    def open_port():
        same = [d for d, n, _ in eg_serial.ports() if n == name] if name else [device]
        if device not in same and len(same) != 1:
            raise eg_serial.Gone(eg_serial.GONE)
        return eg_serial.Port(device if device in same else same[0])
    return open_port


def choose_port(wanted):
    while True:
        found = eg_serial.ports()
        if wanted:
            return wanted
        if found:
            break
        print(NO_PORT % NEW_PICO)
        ask("\nPlug the board in, then press Enter: ")
        time.sleep(1)
    print("Devices on the USB ports:")
    for n, (device, name, maker) in enumerate(found, 1):
        print("%4d  %s  %s%s" % (n, device, clean(name), "  (Raspberry Pi)" if maker == "2E8A" else ""))
    n = ask("Which one is the board? What runs on it is stopped for a moment. Number: ", one_of(len(found)))
    return found[n - 1][0]


# --------------------------------------------------------------------------- #
# The hub
# --------------------------------------------------------------------------- #

def trusted():
    """The authorities that this computer trusts."""
    found = set(ssl.create_default_context().get_ca_certs(binary_form=True))
    # Python does not list those in a folder, and many Linux computers have them only there. OpenSSL uses the files with such names.
    folder = ssl.get_default_verify_paths().capath
    for name in os.listdir(folder) if folder and os.path.isdir(folder) else ():
        if re.fullmatch(r"[0-9a-f]{8}\.[0-9]+", name):
            try:
                with open(os.path.join(folder, name), encoding="latin-1") as fh:
                    these = re.findall(r"-----BEGIN CERTIFICATE-----.+?-----END CERTIFICATE-----", fh.read(), re.S)
                for one in these:
                    ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT).load_verify_locations(cadata=one)  # a damaged one would spoil the others
                    found.add(ssl.PEM_cert_to_DER_cert(one))
            except (OSError, ValueError):
                continue
    return sorted(found)  # each once, in a fixed order, so that the same hub gives the same one


def root_for(url):
    """The one certificate the board has to trust: the authority behind the hub's, from those this computer trusts."""
    where = urlparse(url)
    if where.scheme != "https":
        return b""

    def answers(some):
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)  # it checks the name and the whole way up to an authority
        try:
            context.load_verify_locations(cadata=b"".join(some))
            with socket.create_connection((where.hostname, where.port or 443), timeout=15) as plain, context.wrap_socket(plain, server_hostname=where.hostname):
                return True
        except ssl.SSLCertVerificationError:
            return False

    try:
        left = trusted()
        if not left:
            raise DeviceError("this Python knows no certificate authorities. On a Mac, run Install Certificates.command in the folder of Python. On Linux, install the package ca-certificates")
        if not answers(left):
            raise DeviceError("this computer does not trust the hub's certificate, so the board cannot either. Is the address right? The hub's address for the home network does not work for small boards: they need a public one")
        while len(left) > 1:
            half = left[:len(left) // 2]
            left = half if answers(half) else left[len(half):]
        if not answers(left):
            raise DeviceError("the hub's web server does not send its whole chain of certificates. A board needs that")
    except (OSError, ValueError) as e:
        raise DeviceError("cannot reach the hub: %s" % clean(e))
    return left[0]


def name_of(certificate):
    """Whose certificate it is, for the owner to see."""
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_verify_locations(cadata=certificate)
    known = {k: v for part in (context.get_ca_certs() or [{}])[0].get("subject", ()) for k, v in part}
    return clean(", ".join(known[k] for k in ("organizationName", "commonName") if k in known) or "an authority without a name")


class Extra:
    """What goes along with a message to the hub, see eg_node.py."""

    def __init__(self):
        self.more = {}

    def outgoing(self):
        return self.more

    def incoming(self, _reply, _sent):
        pass


class Hub:
    def __init__(self, env):
        self.url, self.id, key = (env[k] for k in ("EG_URL", "EG_NODE_ID", "EG_NODE_KEY"))
        self.node = eg_node.Node(self.url, self.id, key)
        self.node.extra = Extra()

    def send(self, **more):
        """What is a function is asked again at each attempt, for readings that must be from now."""
        while True:
            self.node.extra.more = {name: value() if callable(value) else value for name, value in more.items()}
            try:
                reply = self.node.sync({}, describe=True)
                if not isinstance(reply, dict):
                    raise eg_node.NodeError("its answer is not in order")
                # Checked here, because they are shown.
                given = reply.get("channels")
                reply["channels"] = [c for c in given if isinstance(c, dict) and is_name(c.get("key"))] if isinstance(given, list) else []
                picked = reply.get("picked")
                reply["picked"] = [n for n in picked if isinstance(n, str)] if isinstance(picked, list) else []
                return reply
            except (eg_node.NodeError, http.client.HTTPException, AttributeError, KeyError, TypeError, ValueError, RecursionError) as e:
                # The others come from an answer that is none, such as from a web server whose hub restarts.
                print("The hub: %s" % (clean(e) if isinstance(e, eg_node.NodeError) else "its answer is not in order"))
                ask("Press Enter to try again: ")

    def channels(self):
        return self.send()["channels"]


# --------------------------------------------------------------------------- #
# Wi-Fi and parts
# --------------------------------------------------------------------------- #

def set_up_wifi(board):
    """Ask until the board gets in. Returns the two lines of node.env."""
    while True:
        print("\nLooking for Wi-Fi networks ...")
        try:
            seen, names = board.ask("print(json.dumps([[binascii.hexlify(n[0]).decode(), n[3]] for n in eg_wlan().scan()]))", 40, are_networks), []
        except DeviceError as e:
            print(e)
            ask("Press Enter to try again: ")
            continue
        for raw, _ in sorted(seen, key=lambda n: -n[1]):
            name = bytes.fromhex(raw).decode("utf-8", "replace").strip("\0")
            if name and "\ufffd" not in name and name not in names:
                names.append(name)
        for n, name in enumerate(names, 1):
            print("%4d  %s" % (n, clean(name)))
        print("Boards such as these use the 2.4 GHz band only.")
        answer = ask("Which one? Number, or type its name (Enter looks again): ")
        if not answer:
            continue
        name = names[int(answer) - 1] if answer.isdigit() and 1 <= int(answer) <= len(names) else answer
        password = secret("Password of %s: " % clean(name))
        if any(ord(c) < 32 for c in name + password):
            print("That cannot be a name or a password.")
            continue
        if password:
            board.secrets.append(password)
        print("The board tries it ...")
        try:
            good, why = board.ask("eg_join(%a, %a)" % (name, password), 40, lambda a: type(a[0]) is bool and list_of(str)(a[1]))
        except DeviceError as e:
            print(e)
            continue
        if good:
            print("Connected.")
            # In quotes, because the board takes away spaces at the ends, and one pair of quotes.
            return 'WIFI_SSID="%s"\nWIFI_PASSWORD="%s"\n' % (name, password)
        print({"STAT_WRONG_PASSWORD": "The password is wrong.", "STAT_NO_AP_FOUND": "The board does not see this network."}.get(
            why[0] if why else "", "The board could not connect. The password may be wrong, or the signal too weak."))


# {chip: (not free: memory, USB cable or not there at all; not for outputs: they decide how it starts, or it writes there while it starts)}
# From the makers' pages "GPIO & RTC GPIO" at docs.espressif.com, and the data sheets, "Boot Configurations".
NEWER_ESP32 = {"S2": ((19, 20) + tuple(range(22, 33)), (0, 43, 44, 45, 46)), "S3": ((19, 20) + tuple(range(22, 33)), (0, 3, 43, 44, 45, 46)),
               "C3": (tuple(range(11, 20)), (2, 8, 9, 20, 21)), "C6": ((12, 13) + tuple(range(24, 31)), (4, 5, 8, 9, 15, 16, 17))}


class Pins:
    """Which GPIO numbers may be used on this board, and what for."""

    def __init__(self, info):
        self.machine, self.pico, self.used = info["machine"], info["platform"] == "rp2", {}
        self.pico_w = "Pico W" in self.machine or "Pico 2 W" in self.machine
        # The first ESP32. Its successors have other pins, and MicroPython names them in one word.
        newer = re.search("ESP32([SCHP][0-9]+)", self.machine.upper().replace("-", "")) if info["platform"] == "esp32" else None
        self.esp32 = info["platform"] == "esp32" and not newer
        self.newer = newer and newer[1]
        self.fixed, self.moves = NEWER_ESP32.get(self.newer, ((), ()))
        if self.newer and self.newer not in NEWER_ESP32:
            print("\nThis program does not know which pins of an ESP32-%s are free. Look at the maker's page before you name one: some belong to its memory or to the USB cable," % self.newer)
            print("and some move by themselves when it is switched on.")

    def check(self, pin, output=False, wire=False):
        """Raises ValueError with the reason if it cannot be used."""
        if pin in self.used:
            raise ValueError("GPIO %d is already used: %s." % (pin, self.used[pin]))
        if self.pico_w and pin not in tuple(range(23)) + (26, 27, 28):
            raise ValueError("A Pico W has GPIO 0 to 22 and 26 to 28 for you. These are the GP numbers, not the places along the edge.")
        if pin in self.fixed or (self.fixed and pin > max(self.fixed + self.moves + (48 if self.newer == "S3" else 0,))):
            raise ValueError("GPIO %d of an ESP32-%s is not free: it belongs to the memory or to the USB cable, or does not exist." % (pin, self.newer))
        if self.newer == "S3" and 33 <= pin <= 37:
            raise ValueError("GPIO 33 to 37 belong to the memory on many ESP32-S3 boards, and this program cannot see whether they do on yours. Take another.")
        if self.newer == "S2" and pin == 46 and wire:
            raise ValueError("GPIO 46 of an ESP32-S2 can only read, not ask a thermometer.")
        if output and pin in self.moves:
            raise ValueError("GPIO %d of an ESP32-%s moves by itself, or decides how it starts, each time it is switched on. An output there could run for a moment. Take another." % (pin, self.newer))
        if self.esp32 and (pin > 39 or 6 <= pin <= 11 or pin in (1, 3, 20, 24, 28, 29, 30, 31)):
            raise ValueError("GPIO %d of an ESP32 is not free: it belongs to the memory or to the USB cable, or does not exist." % pin)
        if self.esp32 and "SPIRAM" in self.machine and pin in (16, 17):
            raise ValueError("GPIO %d of this ESP32 belongs to its memory." % pin)
        if self.esp32 and (output or wire) and pin >= 34:
            raise ValueError("GPIO %d of an ESP32 can only read, not %s." % (pin, "switch" if output else "ask a thermometer"))
        if self.esp32 and output and pin in (0, 2, 5, 12, 14, 15):
            raise ValueError("GPIO %d of an ESP32 moves by itself, or decides how it starts, each time it is switched on. An output there could run for a moment. Take 13, 16 to 19, 21 to 23, 25 to 27, 32 or 33." % pin)
        return pin

    def two(self, answer):
        """SDA and SCL. Returns {} for none, or the entries of "io"."""
        words = answer.replace(",", " ").split()
        if not words:
            return {}
        if len(words) != 2 or not all(w.isdigit() for w in words):
            raise ValueError("Two numbers, such as 4 5, or just Enter.")
        sda, scl = (self.check(int(w)) for w in words)
        if sda == scl:
            raise ValueError("Two different numbers, please.")
        bus = 0
        if self.pico:
            bus = sda // 2 % 2
            if sda % 2 or scl // 2 % 2 != bus or not scl % 2:
                raise ValueError("On a Pico W, SDA is an even GP number and SCL an odd one of the same bus, such as 4 and 5, or 2 and 3.")
        elif self.esp32 and max(sda, scl) >= 34:
            raise ValueError("GPIO 34 to 39 of an ESP32 cannot be used for this.")
        elif self.newer == "S2" and 46 in (sda, scl):
            raise ValueError("GPIO 46 of an ESP32-S2 cannot be used for this.")
        return {"i2c_bus": bus, "scl": scl, "sda": sda}

    def one(self, answer, output=False, wire=False):
        if not answer.isdigit():
            raise ValueError("A whole number, please.")
        return self.check(int(answer), output, wire)


def drivers_for_boards():
    """{name: declaration} of what a board can use."""
    out = {}
    for name in approved.drivers_in(DRIVERS):
        if name in LEFT_OUT:
            continue
        try:
            d = check_declaration(parse(approved.read_files(approved.folder_of(DRIVERS, name), "driver.json")[0], name), name)
        except DeviceError as e:
            print("Left out: %s" % e)
            continue
        if d["uses"] and set(d["uses"]) <= ON_A_BOARD and not d.get("imports"):
            out[name] = d
    return out


def fits_address(d, name, address):
    """How well: 0 not at all, 1 it can be set to this, 2 it is one of its few addresses, 3 its usual one."""
    if "i2c" not in d["uses"]:
        return 0
    s = d["settings"].get("address")
    if not s:
        return 3 if ADDRESSES.get(name) == address else 0
    if not fits(address, s):
        return 0
    few = s.get("max", 127) - s.get("min", 1) <= 16
    return 3 if s.get("default") == address else 2 if few else 0


def setting(spec, key, pins, output):
    """The question for one setting, and the check of its answer."""
    default = spec.get("default")
    shown = "" if default is None else " [%s]" % ({True: "yes", False: "no"}[default] if spec["type"] == "boolean" else default)

    def check(answer):
        if not answer and default is not None:
            return default
        if spec["type"] == "boolean":
            return yes_or_no(answer)
        value = answer
        if spec["type"] in ("integer", "number"):
            try:
                value = int(answer) if spec["type"] == "integer" or answer.lstrip("-").isdigit() else float(answer.replace(",", "."))
            except ValueError:
                raise ValueError("A number, please.")
        if not fits(value, spec):
            raise ValueError("One of: %s." % ", ".join(spec["choices"]) if "choices" in spec else "From %s to %s, please." % (spec.get("min"), spec.get("max")) if "min" in spec else "That does not fit.")
        return pins.check(value, output) if key == "pin" else value

    return ask("  %s%s%s: " % (spec.get("help", key), "? yes or no" if spec["type"] == "boolean" else "", shown), check)


def configure(name, d, pins, known):
    """The settings of one part."""
    output = any(p["kind"] == "actuator" for p in d["points"].values())
    print("\n%s" % clean(d["title"]))
    while True:
        given = dict(known)
        for key, spec in d["settings"].items():
            if key not in given:
                given[key] = setting(spec, key, pins, output)
        try:
            fill_settings(d, given, name)
        except DeviceError as e:
            print("  %s. Once more:" % e)
            continue
        if pins.esp32 and given.get("pin", 0) >= 34 and given.get("pull", "none") != "none":
            print("  GPIO %d of an ESP32 has no built-in resistor. Answer none and fit one yourself, or take another pin. Once more:" % given["pin"])
            continue
        if pins.newer == "S2" and given.get("pin") == 46 and given.get("pull") == "up":
            print("  GPIO 46 of an ESP32-S2 is always pulled down. Take another pin. Once more:")
            continue
        if "pin" in given:
            pins.used[given["pin"]] = d["title"]
        return {"driver": name, "settings": given, "declaration": d}


def another(d):
    return d.get("shares_address") and ask("  Is something else connected to another input of the same part? yes or no: ", yes_or_no)


def find_parts(board, pins):
    """What is connected. Returns the parts and "io" for devices.json."""
    offered, parts, io = drivers_for_boards(), [], {}
    print("\nWhich parts are connected? Numbers of pins are the GPIO numbers, on a Pico W the GP numbers.")
    while True:
        found = ask("\nI2C sensors: the pins for SDA and SCL, such as 4 5 (Enter: none): ", pins.two)
        if not found:
            break
        try:
            there = board.ask("eg_i2c(%d, %d, %d)" % (found["i2c_bus"], found["scl"], found["sda"]), 40, list_of(int))
        except DeviceError as e:
            print(e)
            continue
        if not there or len(there) > 40:
            print("No part answers on these pins. Check the wires: SDA and SCL may be swapped, or a part has no power.")
            continue
        io.update(found)
        pins.used.update({found["sda"]: "SDA of the I2C sensors", found["scl"]: "SCL of the I2C sensors"})
        for address in there:
            fitting = sorted(((fits_address(d, n, address), n) for n, d in offered.items() if fits_address(d, n, address)), key=lambda f: (-f[0], f[1]))
            if not fitting:
                print("\nAt address %d is something without a driver. It is left out." % address)
                continue
            print("\nA part answers at I2C address %d (0x%02x). What is it?" % (address, address))
            for n, (_, name) in enumerate(fitting, 1):
                print("%4d  %s" % (n, clean(offered[name]["title"])))
            n = ask("Number (Enter: something else, leave it out): ", one_of(len(fitting), ("",)))
            if n == "":
                continue
            name = fitting[n - 1][1]
            d, known = offered[name], {"address": address} if "address" in offered[name]["settings"] else {}
            parts.append(configure(name, d, pins, known))
            while another(d):
                parts.append(configure(name, d, pins, known))
        break
    while "ds18b20" in offered:
        def pin(answer):
            return None if not answer else pins.one(answer, wire=True)
        found = ask("\nDS18B20 thermometers: the pin of their data wire (Enter: none): ", pin)
        if found is None:
            break
        try:
            there = [s for s in board.ask("eg_onewire(%d)" % found, 40, list_of(str)) if s[:3] == "28-"]
        except DeviceError as e:
            print(e)
            continue
        if not there:
            print("No thermometer answers there. Check the wires, and the resistor of 4.7 kilo-ohms between data and 3.3 V.")
            continue
        io["onewire_pin"] = found
        pins.used[found] = "the data wire of the thermometers"
        print("Found: %s" % ", ".join(clean(s) for s in there))
        parts += [{"driver": "ds18b20", "settings": {"serial": s}, "declaration": offered["ds18b20"]} for s in there]
        break
    others = [n for n, d in offered.items() if "pin" in d["settings"]]
    while others:
        print("\nOther parts, each on a pin of its own:")
        for n, name in enumerate(others, 1):
            print("%4d  %s" % (n, clean(offered[name]["title"])))
        n = ask("Is one of these connected? Number (Enter: no, or no more): ", one_of(len(others), ("",)))
        if n == "":
            break
        parts.append(configure(others[n - 1], offered[others[n - 1]], pins, {}))
    return parts, io


def match(parts, hub):
    """Which reading goes to which sensor of the project, and which output is switched by what. Returns {name: channel} of the
    readings that the owner has added through the hub's list."""
    channels, taken, new, ids, labels = hub.channels(), set(), {}, set(), {}
    print("\nWhat they measure and switch in your project:")
    for part in parts:
        part["id"], part["channels"] = approved.key_for(part["driver"], ids), {}
        for point, p in part["declaration"]["points"].items():
            what = p.get("label", point)
            labels[what] = labels.get(what, 0) + 1
            label = what if labels[what] == 1 else "%s %d" % (what, labels[what])
            title = "%s: %s%s" % (part["id"], clean(label), " (%s)" % p["unit"] if "unit" in p else "")
            while True:
                fitting = [c["key"] for c in channels if c.get("kind") == p["kind"] and (c.get("type") == "boolean") == (p["type"] == "boolean") and c["key"] not in taken]
                if p["kind"] == "sensor" and not fitting:
                    answer = "new"
                    print("\n%s becomes a new sensor." % title)
                    break
                print("\n%s" % title)
                for n, key in enumerate(fitting, 1):
                    print("%4d  %s" % (n, key))
                if p["kind"] == "sensor":
                    answer = ask("Which sensor of the project is it? Number (Enter: a new one, -: leave it out): ", one_of(len(fitting), ("", "-"))) or "new"
                    break
                if not fitting:
                    print("The project has no free output for it. Add one in the app, or let your AI do it.")
                answer = ask("Which output of the project switches it? Number (Enter: look again, -: leave it out): ", one_of(len(fitting), ("", "-")))
                if answer != "":
                    break
                channels = hub.channels()
            if answer == "new":
                new["%s.%s" % (part["id"], point)] = (part, point, dict({"name": "%s.%s" % (part["id"], point), "type": p["type"], "label": label}, **({"unit": p["unit"]} if "unit" in p else {})))
            elif answer != "-":
                part["channels"][point] = fitting[answer - 1]
                taken.add(fitting[answer - 1])
                if p["kind"] == "actuator":
                    longest = ask("  The longest it may stay on, in seconds, or none for no limit: ", approved.longest_run)
                    part.setdefault("limits", {})[point] = {"maxOnSec": longest}
    if new:
        add_new(new, hub, channels, taken)
    return {name: part["channels"][point] for name, (part, point, _) in new.items() if point in part["channels"]}


def add_new(new, hub, channels, taken):
    """The hub lists the new readings, and the owner adds them in the app, as for other equipment."""
    before = {c["key"] for c in channels}
    found = [f for _, _, f in new.values()]
    hub.send(found=found)
    print("\nNow add the new sensors in the app: project, Hardware tab, Readings beside this board. They are:")
    for f in found:
        print("      %s" % clean(f["label"]))
    while True:
        answer = ask("Press Enter when they are added (skip: go on without those that are missing): ")
        reply = hub.send(readings={})
        if reply.get("find"):
            hub.send(found=found)
        picked = [n for n in reply.get("picked") or [] if n in new]
        now = [c for c in reply.get("channels") or [] if c.get("kind") == "sensor"]
        for name in picked:
            part, point, f = new[name]
            if point in part["channels"]:
                continue
            kind = [c["key"] for c in now if (c.get("type") == "boolean") == (f["type"] == "boolean") and c["key"] not in taken]
            # The hub makes the key from the label, and adds a number if there is one like it.
            word = approved.key_for(f["label"], set())
            fresh = [k for k in kind if k not in before]
            exact = [k for k in fresh if k == word] or [k for k in fresh if k.startswith(word + "_") and k[len(word) + 1:].isdigit()]
            if len(exact) == 1 or len(kind) == 1:
                key = (exact if len(exact) == 1 else kind)[0]
            else:
                print("\nTo which sensor of the project did you add %s?" % clean(f["label"]))
                for n, k in enumerate(kind, 1):
                    print("%4d  %s" % (n, k))
                n = ask("Number (Enter: leave it out): ", one_of(len(kind), ("",)))
                if n == "":
                    continue
                key = kind[n - 1]
            part["channels"][point] = key
            taken.add(key)
        missing = [f["label"] for part, point, f in new.values() if point not in part["channels"]]
        if not missing or answer.lower() == "skip":
            return
        print("Not there yet: %s" % ", ".join(clean(m) for m in missing))


# --------------------------------------------------------------------------- #
# The whole way
# --------------------------------------------------------------------------- #

class Setup:
    def __init__(self, args):
        self.args = args
        self.board = self.info = None
        self.state = "untouched"  # then "stopped", "clearing", "cleared", "approved", "started", "failed", "done"
        self.halted = False  # was the program on the board stopped, and the board not restarted since? Its pins stay as they were
        self.said = None  # what the board said when it was stopped, until the owner has seen a warning in it
        self.short = False  # was there too little memory at times?
        self.own = []     # programs of the owner that still start with the board
        self.paired = self.pairing = self.old = None
        self.wanted = {name: approved.read_file(os.path.join(HERE, *path.split("/"))) for name, path in PROGRAM.items()}

    def theirs(self):
        """Files on the board that are in the way, but that this program did not write, or that the owner has changed since."""
        info, out = self.info, []
        controller = info["ours"] or "EG_NODE_ID" in info["link"]
        for path, sha in info["files"].items():
            if path == "node.env":
                ours = "EG_NODE_ID" in info["link"]  # it holds an old key and an old password, so it must not stay
            elif path in (RECORD, TEMPORARY):
                ours = info["record"] is not None
            elif path in SETTINGS and path != "devices.json":
                ours = controller  # the program on the board writes some of them itself
            else:
                ours = bool(sha) and (sha == self.sha.get(path) or sha[:16] in (info["record"] or ()))
            if not ours:
                out.append(path)
        return sorted(out)

    def stop(self, tools=TOOLS):
        """Stop what runs on the board. From here until a restart, its pins stay as they were."""
        before, self.halted = self.halted, True
        self.said = (self.said or "") + self.board.enter()
        try:
            self.board.check()
        except OtherBoard:
            self.halted = before  # that one was restarted, but what holds for the first one still does
            raise
        self.board.run(tools)

    def restart(self, listen=False):
        """Start the board afresh. Returns only if it certainly did: its program goes on, and its pins are as at each start.
        `listen`: as far as its port stays, keep what it says from its first moment on."""
        for last in (False, True):
            certain = self.board.reset()
            if certain:
                self.halted = False
            if not (certain and listen and self.board.port):
                self.board.reopen()
            if certain:
                return
            if last:
                raise NoAnswer("the board does not start again")
            self.stop("pass")

    def look(self):
        """Is it a board with MicroPython that can do this, and what is on it?"""
        self.sha = {name: hashlib.sha256(data).hexdigest() for name, data in self.wanted.items()}
        for name in drivers_for_boards():
            for file, data in zip(("driver.json", "driver.py"), approved.read_files(approved.folder_of(DRIVERS, name), "driver.json", "driver.py")):
                self.sha["drivers/%s/%s" % (name, file)] = hashlib.sha256(data).hexdigest()
        self.state = "stopped"
        for last in (False, True):
            try:
                self.stop()
                self.board.id = self.board.check()
                self.board.run(LOOK)
                info = self.info = self.board.ask("eg_look(%r)" % (sorted(self.sha) + list(SETTINGS) + [RECORD, TEMPORARY]), 30, is_look)
                break
            except (NoAnswer, eg_serial.Gone):  # its watchdog may have restarted it in the middle
                if last or self.said is None:
                    raise
                self.board.reopen()
        self.own = (["boot.py"] if info["start"] else []) + (["main.py"] if "main.py" in self.theirs() else [])
        print("Found: %s, MicroPython %s" % (clean(info["machine"] or info["platform"]), clean(".".join(str(n) for n in info["version"]))))
        if info["name"] != "micropython":
            raise Help("It runs %s, not MicroPython. Install that:\n%s\n%s" % (clean(info["name"]), NEW_PICO, NEW_ESP32))
        if not info["wifi"]:
            raise DeviceError("this board has no Wi-Fi, or its MicroPython was made for another board. A Pico without W cannot be used")
        if not info["safe"]:
            raise DeviceError("its MicroPython cannot check the hub's certificate. Install a current one. An ESP8266 cannot do it at all")

    def agree(self):
        """Tell what is on the board, and ask before anything there changes."""
        info, theirs = self.info, self.theirs()
        self.old = info["link"].get("EG_NODE_ID")
        if self.old:
            print("\nThis board is a controller already, for the hub at %s." % clean(info["link"].get("EG_URL", "?")))
            if "approved.json" in info["files"]:
                print("It was stopped for this look, which put its outputs in their safe state. Now it starts again and works on until you say yes below.")
            else:
                print("Nothing on it is approved, so it does nothing now.")
            print("After your yes, its outputs go to their safe state once more, and its old key, its Wi-Fi password and the time that its outputs ran today are removed from it. The old key still works after that,")
            print("so remove its entry in the app too: Hardware tab, Controllers, the one with %s below its name." % clean(self.old))
        self.look_out()
        if theirs:
            print("\nThese files on the board are not from this program, or may have been changed:")
            for path in theirs:
                print("      %s" % clean(path))
            print("They are not deleted. Each one that is in the way is kept under a new name that ends in .before")
        mine = set(PROGRAM) | set(SETTINGS) | {"boot.py", "drivers", RECORD, TEMPORARY}
        rest = [n for n in info["root"] if n not in mine and not (info["ours"] and n[:-4] + ".py" in PROGRAM)]
        if rest and theirs:
            print("These stay as they are: %s" % ", ".join(clean(n) for n in sorted(rest))[:1000])
        if info["start"]:
            print("Its boot.py stays too. It runs before the controller at each start.")
        if info["room"] is not None and info["room"] < 200 * 1024 and (not info["ours"] or set(theirs) & set(PROGRAM)):
            raise DeviceError("the board has only %d KB free. It needs 200. Remove files that you no longer need" % (info["room"] // 1024))
        if self.old or info["ours"] or theirs or info["start"]:
            # An answer can take minutes, and a controller's watchdog restarts the board after seconds. So let it go on until then.
            self.restart()
            self.board.close()
            self.state = "untouched"
            if not ask("\nSet it up anew? From then on it does nothing until this is finished. yes or no: ", yes_or_no):
                raise DeviceError("nothing was changed on the board")

    def look_out(self):
        """Did the board say, when it was stopped, that an output may still be on?"""
        if FAILED in self.said + self.board.heard:
            print("\nATTENTION: the board says that it could not switch its outputs off. Switch off what is connected to them by hand, before you go on.")
            ask("Press Enter when that is done: ")
        self.said = self.board.heard = ""

    def clear(self):
        """First the approval goes. Without it, the program for the hub touches no pin when the board starts."""
        if self.state == "untouched":
            self.state = "stopped"
            self.board.reopen()
        controller, theirs = self.info["ours"] or self.old, self.theirs()
        for last in (False, False, True):
            try:
                self.stop()
                if self.state == "stopped":
                    self.state = "clearing"
                if "approved.json" in theirs and self.board.ask("print(json.dumps(eg_there('approved.json')))", proper=is_yes_or_no):
                    print("approved.json is now %s" % clean(self.board.ask("eg_aside('approved.json')", proper=is_text)))
                if self.board.ask("eg_remove(['approved.json'])", proper=list_of(str)):
                    raise DeviceError("the old approval cannot be removed from the board")
                self.state = "cleared"
                # A controller may have written these since the look. Its main.py comes last, because it shows that they are not the owner's.
                if self.board.ask("eg_remove(%r)" % (([] if "node.env" in theirs else ["node.env"]) + (["limits.a", "limits.b"] if controller else [])), proper=list_of(str)):
                    raise DeviceError("the old key cannot be removed from the board")
                for name in ("limits.a", "limits.b", "main.py"):
                    if name in theirs and self.board.ask("print(json.dumps(eg_there(%a)))" % name, proper=is_yes_or_no):
                        print("%s is now %s" % (name, clean(self.board.ask("eg_aside(%a)" % name, proper=is_text))))
                self.own = [name for name in self.own if name != "main.py"]
                break
            except (NoAnswer, eg_serial.Gone):  # its watchdog may have restarted it in the middle
                if last:
                    raise
                self.board.reopen()
        # The watchdog of a controller that ran goes on until the board restarts.
        self.restart()
        self.stop()
        self.halted = "boot.py" in self.own  # nothing else could have switched something on
        self.look_out()

    def copy(self, files):
        """All but the approval. What is the same already is left alone."""
        aside = self.theirs() + ["devices.json"]
        for path in (TEMPORARY, RECORD):
            if path in aside:
                print("  %s was kept as %s" % (path, clean(self.board.ask("eg_aside(%a)" % path, proper=is_text))))
        # Before the files, so that none of them is taken for the owner's after a run that breaks off.
        known = {hashlib.sha256(data).hexdigest()[:16] for path, data in files.items() if path not in SETTINGS or path == "devices.json"}
        self.board.write(RECORD, json.dumps(sorted(known) + sorted(set(self.info["record"] or ()) - known)[:100]).encode())
        for path, data in files.items():
            sha, there = hashlib.sha256(data).hexdigest(), self.board.ask("print(json.dumps(eg_sha(%a)))" % path, proper=is_sha)
            if there == sha:
                print("  %s is there already" % path)
                continue
            if path in aside and (there or self.board.ask("print(json.dumps(eg_there(%a)))" % path, proper=is_yes_or_no)):  # or a folder
                print("  %s was kept as %s" % (path, clean(self.board.ask("eg_aside(%a)" % path, proper=is_text))))
            folder = ""
            for name in path.split("/")[:-1]:
                folder += name
                self.board.run("if not eg_there(%a): os.mkdir(%a)" % (folder, folder))
                folder += "/"
            self.board.write(path, data, sha)
            print("  %s" % path)

    def first_readings(self, approval, channels):
        """What the sensors say, read on the board. Returns {channel: value}."""
        print("\nThe first readings:")
        self.restart()  # it has no approval yet, so its program only loads and ends
        self.stop(READ)
        self.halted = "boot.py" in self.own
        self.board.run("eg_open(%r)" % approval, 40)
        values, problems = {}, {}
        while True:
            for _ in range(5):
                values, problems = self.board.ask("eg_read()", 60, are_readings)
                if not problems:
                    break
                self.board.sleep(2)  # some need a while for the first one
            for channel, (value, _) in values.items():
                print("  %-32s %s" % (channel, {True: "on", False: "off"}.get(value, value) if isinstance(value, bool) else "%.6g %s" % (value, channels.get(channel, ""))))
            if not problems:
                return values
            for channel, why in problems.items():
                print("  %-32s no reading. %s" % (channel, self.board.hide(why)[:200]))
            print("Check the wires of these parts. While a sensor gives no reading, the board keeps its outputs safe.")
            if ask("Enter tries again, go goes on without: ").lower() == "go":
                return values

    def show_hub(self, hub, added):
        """Each new sensor twice, so that the hub sees how often they come, and does not wait for hours before it says that one is missing."""
        left = {name: 2 for name in added}

        def readings():
            """Only what is from now: these have no age."""
            values = self.board.ask("eg_read()", 60, are_readings)[0]
            sent.clear()
            sent.update({name: values[channel][0] for name, channel in added.items() if left[name] and channel in values and values[channel][1] < 2})
            return dict(sent)

        for _ in range(12):  # some have a new one only every 5 seconds
            sent = {}
            reply = hub.send(readings=readings)
            for name in sent:
                left[name] -= 1
            if not any(left.values()):
                break
            self.board.sleep(1)
        return reply

    def wait(self):
        """Listen to the starting board until it reports to the hub."""
        end, line, runs, boot = time.monotonic() + START_SECONDS, b"", False, "boot.py" in self.own
        while time.monotonic() < end:
            if not self.board.buffer:  # at first there may be what it said before anybody listened
                try:
                    self.board.fill()
                except eg_serial.Gone:
                    self.board.reopen()
                    line, runs, boot = b"", False, "boot.py" in self.own
                    continue
            self.board.heard += self.board.buffer.decode("utf-8", "replace")  # at once, because this can be broken off at any time
            line, self.board.buffer = line + self.board.buffer, b""
            *whole, line = line.split(b"\n")
            for one in whole:
                if b"[board] connected to the hub" in one:
                    return True
                text = self.board.hide(one.decode("utf-8", "replace")).strip()
                if text:
                    print("  the board: %s" % text[:300])
                # Its program goes on after most of these, and tries again by itself.
                self.short = self.short or "MemoryError" in text
                if text.startswith("File \"main.py\""):
                    boot = False  # what follows is not about the owner's boot.py
                if "[board] no connection to a hub" in text:  # it runs all the same, and keeps its outputs safe
                    raise DeviceError("the board cannot use what it was given to reach the hub")
                if "[board] not started" in text:
                    self.state = "failed"
                    raise DeviceError("the board does not start its program")
                if text.startswith("MemoryError") and not runs and not boot:  # it ended while it was loading
                    self.state = "failed"
                    raise DeviceError(text)
                runs = runs or any(sign in text for sign in ("[board] ", "[fail-safe] ", "[limits] "))
            line = line[-4096:]
        return False

    def run(self):
        args = self.args
        url = args.hub.rstrip("/")
        if HTTPS_ONLY and not url.startswith("https://"):
            raise DeviceError("a board needs a hub whose address begins with https://. It cannot reach one that runs only on this computer")
        authority = root_for(url)
        if authority:
            print("The certificate of your hub comes from: %s. The board will trust only hubs with one from there." % name_of(authority))
        device = choose_port(args.port)
        self.board = Board(opener(device))
        self.look()
        self.agree()
        name = args.name or clean(self.info["machine"].split(" with ")[0]) or "Board"
        self.pairing = name[:60]
        env = pair(url, args.code, name[:60])
        self.paired = name[:60]
        link = dict(line.split("=", 1) for line in env.strip().split("\n"))
        self.board.secrets.append(link["EG_NODE_KEY"])
        print("\nYour hub knows this board now, as \"%s\"." % self.paired)
        self.clear()
        hub = Hub(link)
        env += set_up_wifi(self.board)

        pins = Pins(self.info)
        while True:
            parts, io = find_parts(self.board, pins)
            if parts:
                break
            print("Without a part there is nothing to do.")
            pins.used.clear()
        added = match(parts, hub)
        listed = [dict({"id": p["id"], "driver": p["driver"], "settings": p["settings"], "channels": p["channels"]}, **({"limits": p["limits"]} if "limits" in p else {})) for p in parts if p["channels"]]
        if not listed:
            raise DeviceError("no part is connected to the project")
        config = (json.dumps({"interface": INTERFACE, "devices": listed, "io": io}, indent=2) + "\n").encode()
        items, io, drivers, record = approved.look_at(config, "devices.json", DRIVERS)
        print("\nThis is what the board will do:")
        print(approved.summary(items, io))
        print("\nThese drivers will run on the board. You can read them first:")
        for driver in sorted(drivers):
            print("  " + os.path.join(DRIVERS, driver, "driver.py"))
        if ask("\nType yes to approve exactly this: ").lower() != "yes":
            raise DeviceError("not approved")
        approval = (json.dumps(record) + "\n").encode()

        print("\nCopying:")
        files = dict(self.wanted)
        for driver, code in drivers.items():
            files.update({"drivers/%s/%s" % (driver, file): data for file, data in code.items()})
        files.update({"devices.json": config, "ca.der": authority, "node.env": env.encode()})
        self.copy(files)
        units = {c: i["points"][p].get("unit", "") for i in items for p, c in i["channels"].items()}
        values = self.first_readings(approval, units)
        reply = self.show_hub(hub, {name: channel for name, channel in added.items() if channel in values})
        self.restart()  # frees the memory that they took
        self.stop()
        self.halted = "boot.py" in self.own
        self.state = "approved"
        self.board.write("approved.json", approval)
        self.state = "started"
        print("\nThe board starts. It joins the Wi-Fi and calls your hub ...")
        self.restart(listen=True)
        good = self.wait()
        self.state = "done"
        self.look_back(sys.stdout)
        if good:
            print("\nDone: the board reports to your hub.")
            if any("limits" in p for p in listed):
                print("It cannot know how long an output ran before it started, so an output with a longest run begins with a break of about a minute.")
        else:
            print("\nThe board did not say that it reached the hub. Look at the Hardware tab of the project: if it is offline there, see micropython/README.md. Its program may not have started.")
            if self.short:
                print(SHORT)
        if reply.get("mode") == "simulation":
            print("The project is in Simulation, so the dashboard does not show the board's readings yet. Change that on the Hardware tab: Live hardware.")
        self.old_key()
        print("\nThe Wi-Fi password and the board's key are stored on the board, and anyone who has it can read them. If you lose it, remove \"%s\"" % self.paired)
        print("in the app (Hardware tab, Controllers), and change the Wi-Fi password.")
        return 0 if good else 1

    def old_key(self, to=None):
        if self.old:
            print("\nThe earlier key of this board still works. Remove it in the app at %s: Hardware tab, Controllers, the one with %s below its name." % (
                clean(self.info["link"].get("EG_URL", "the old hub")), clean(self.old)), file=to)

    def look_back(self, where):
        if FAILED in (self.said or "") + (self.board.heard + self.board.buffer.decode("utf-8", "replace") if self.board else ""):
            print("ATTENTION: the board said that it could not switch its outputs off. Switch off what is connected to them by hand.", file=where)

    def let_go(self):
        """Restart the board, so that its own program goes on. Returns whether that was done."""
        if not self.board.port:
            return False
        print("The board is started again. That can take 20 seconds ...", file=sys.stderr)
        try:
            self.said += self.board.enter()
        except (KeyboardInterrupt, DeviceError, Help, eg_serial.SerialError):
            return False
        same = False
        try:
            self.board.check()
            same = True
        except OtherBoard as e:
            print("Another board is connected now: %s." % e, file=sys.stderr)
            return False
        except KeyboardInterrupt:
            return False
        except (DeviceError, Help, eg_serial.SerialError):
            pass  # start it again all the same
        try:
            return self.board.reset() and same
        except (KeyboardInterrupt, DeviceError, Help, eg_serial.SerialError):
            return self.board.taken and same

    def give_up(self):
        """Something went wrong, or Ctrl+C. Leave the board in a state that is safe, and say which."""
        if self.state == "stopped" and self.said is None:
            print("If a program runs on that device, it may be stopped now. Unplug it and plug it in again.", file=sys.stderr)
        elif self.state == "stopped" and not self.board.port and not self.halted:
            print("The board was not changed. If it does not go on with its program, unplug it and plug it in again.", file=sys.stderr)
        elif self.state == "stopped":
            if self.let_go():
                print("The board was not changed. If it does not go on with its program, unplug it and plug it in again.", file=sys.stderr)
            else:
                print("The board was not changed, but its program may be stopped, and an output that was on may still be on. Unplug it and plug it in again.", file=sys.stderr)
        elif self.state == "untouched" and self.info:
            print("The board was not changed. It goes on with its own program.", file=sys.stderr)
        elif self.state == "clearing":
            print("The board may have lost its approval. Without it, the program for your hub touches no pin. With it, the board works as before. Nothing else on it was changed. Start this program again when you are ready.", file=sys.stderr)
        elif self.state == "cleared":
            print("Nothing on the board is approved, so the program for your hub touches no pin. Start this program again when you are ready.", file=sys.stderr)
        elif self.state == "approved":
            print("If the approval has arrived, the board begins when it is plugged in again, and may switch its outputs then.", file=sys.stderr)
        elif self.state == "started":
            print("The board runs whenever it has power, and may switch its outputs. To stop it, unplug it.", file=sys.stderr)
        elif self.state == "failed":
            print("The program for your hub does not run now. The board tries again at each start, and may switch its outputs then.", file=sys.stderr)
        if self.halted and self.state in ("approved", "started"):
            print("ATTENTION: a program on the board, such as your own boot.py, was stopped, and an output that it had switched on may still be on. Unplug the board to switch it off.", file=sys.stderr)
        if self.halted and self.state in ("clearing", "cleared") and not self.let_go():
            print("ATTENTION: an output that was on may still be on. Unplug the board and plug it in again.", file=sys.stderr)
        self.look_back(sys.stderr)
        if self.own and self.state in ("clearing", "cleared"):
            print("Your own %s may still be there and start with the board, with whatever pins it uses." % " and ".join(self.own), file=sys.stderr)
        if self.state in ("cleared", "approved", "started", "failed"):
            self.old_key(sys.stderr)
        if self.pairing and not self.paired:
            print("If \"%s\" is listed in the app all the same (Hardware tab, Controllers), remove it there and make a new code." % self.pairing, file=sys.stderr)
        if self.paired and self.state in ("approved", "started", "failed"):
            print("To set it up again, make a new code first, and remove \"%s\" in the app: Hardware tab, Controllers." % self.paired, file=sys.stderr)
        elif self.paired:
            print("The code is used up: make a new one. In the app, remove \"%s\" on the Hardware tab, under Controllers." % self.paired, file=sys.stderr)


def last_line(trace):
    """Where in this file it happened."""
    line = None
    while trace:
        if trace.tb_frame.f_code.co_filename == __file__:
            line = trace.tb_lineno
        trace = trace.tb_next
    return line


def main():
    ap = argparse.ArgumentParser(description="Sets up an ESP32 or a Raspberry Pi Pico W on the USB port as a controller of your hub")
    ap.add_argument("hub", help="the hub's address, from the Hardware tab")
    ap.add_argument("code", help="the one-time code from the Hardware tab")
    ap.add_argument("--name", help="how the hub calls this board (default: its own name)")
    ap.add_argument("--port", help="the USB port, such as COM5 or /dev/ttyACM0 (default: it asks)")
    args = ap.parse_args()
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(errors="replace")  # a console may not know every sign
    setup = Setup(args)
    try:
        return setup.run()
    except Help as e:
        print("\nStopped. %s" % e, file=sys.stderr)
        code = 1
    except (DeviceError, eg_node.NodeError, eg_serial.SerialError, OSError, ValueError) as e:
        print("\nStopped: %s" % (setup.board.hide(str(e)) if setup.board else clean(e)), file=sys.stderr)
        if "MemoryError" in str(e) or setup.short:
            print(SHORT, file=sys.stderr)
        code = 1
    except (KeyboardInterrupt, EOFError):
        print("\nStopped.", file=sys.stderr)
        code = 130
    except Exception as e:  # its text could hold anything, so only its kind is shown
        print("\nStopped by a mistake in this program (%s in line %s)." % (type(e).__name__, e.__traceback__ and last_line(e.__traceback__)), file=sys.stderr)
        code = 1
    finally:
        if setup.state not in ("done",):
            try:
                setup.give_up()
            except KeyboardInterrupt:
                pass
        if setup.board:
            setup.board.close()
    return code


if __name__ == "__main__":
    sys.exit(main())
