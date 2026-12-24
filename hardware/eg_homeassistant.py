# SPDX-License-Identifier: AGPL-3.0-or-later
"""Home Assistant as a source: the sensors it knows for home.py, and its switches for the driver homeassistant_switch.

It uses Home Assistant's documented REST interface and an access token that the owner makes there. The connection is
made from here, only on your own network or with https, and the token goes nowhere else. It is never printed.
NEVER RUN WITH A REAL Home Assistant by this project. See DEVICES.md, "Home Assistant".
"""
import datetime
import email.utils
import getpass
import http.client
import json
import os
import re
import socket
import ssl
import threading
import time
import urllib.parse

from eg_devices import DeviceError, clean
from eg_mqtt import at_home
from eg_topics import as_number

KEY = "homeassistant"
TITLE = "the sensors that Home Assistant knows"
TOKEN_FILE = "homeassistant-token.txt"
SECONDS = 3                # for connecting, and for an answer
LIST_SECONDS = 15          # for the whole list
LARGEST = 32 * 1024 * 1024  # bytes in an answer
ROUND_SECONDS = 5          # between looks at the sensors that were picked
LOOK_SECONDS = 60          # between looks at everything there is
WANTED_SECONDS = 60        # a sensor that was not asked for in this time was given up
GONE_SECONDS = 30          # without an answer from Home Assistant, a reading counts for this long
SINGLE = 20                # with more sensors than this, one request for all is less work
MEMORY_SECONDS = 600       # after its start, Home Assistant repeats old states from its memory as if they were new
REFUSED_SECONDS = 300      # it can lock out an address that tries a wrong token too often
LESS = ("battery", "signal_strength", "duration", "data_size", "data_rate", None)  # what a device tells about itself, or what nobody named. These go last
SWITCHES = ("switch", "light", "fan")
ENTITY = re.compile(r"[a-z0-9_]{1,60}\.[a-z0-9_]{1,200}")
TOKEN = re.compile(r"[A-Za-z0-9._~+/=-]{1,2000}")


def check_settings(value):
    """io.homeassistant in devices.json, and "homeassistant" in home.json. The token is in a file of its own."""
    if not isinstance(value, dict) or any(k not in ("url", "token_file", "ca_file") for k in value) or not all(isinstance(value.get(k), str) for k in ("url", "token_file")):
        raise ValueError("homeassistant needs \"url\" and \"token_file\", and may have \"ca_file\"")
    if any(not isinstance(v, str) or not v or len(v) > 300 or any(ord(c) < 32 for c in v) for v in value.values()):
        raise ValueError("homeassistant: every value must be plain text")
    tls, _, _ = place(value["url"])
    if "ca_file" in value and not tls:
        raise ValueError("homeassistant.ca_file has no effect without https")
    return dict(value)


def place(url):
    """(with TLS?, host, port) of an address without anything behind it."""
    wrong = ValueError("homeassistant.url must look like http://192.168.1.10:8123 or https://home.example.org")
    try:
        parts = urllib.parse.urlsplit(url)
        host, port = parts.hostname, parts.port
    except ValueError:
        raise wrong
    if not re.fullmatch(r"https?://[!-~]+", url) or not host or port == 0 or "@" in parts.netloc or parts.path not in ("", "/") or "?" in url or "#" in url:
        raise wrong
    return parts.scheme == "https", host, port or (443 if parts.scheme == "https" else 80)


def address_from(answer):
    """The address in a form for the settings: as typed, or as copied from the browser."""
    if "://" not in answer:
        answer = "http://" + ("[%s]" % answer if answer.count(":") > 1 and answer[:1] != "[" else answer)
    try:
        parts = urllib.parse.urlsplit(answer)
        port = parts.port
    except ValueError:
        raise ValueError("An address such as homeassistant.local or http://192.168.1.10:8123.")
    url = "%s://%s" % (parts.scheme.lower(), parts.netloc)
    if parts.scheme.lower() == "http" and not port:
        url = url.rstrip(":") + ":8123"
    place(url)
    return url


def moment(text):
    """Seconds since 1970, or None."""
    try:
        at = datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))
        return at.timestamp() if at.tzinfo else None
    except (AttributeError, ValueError, OverflowError, OSError):
        return None


class Server:
    """Asks Home Assistant. Each `with server.connection()` is a connection of its own, so nothing here waits for a lock."""

    def __init__(self, settings, folder=".", token=True):
        self.settings, self.refused, self.token = check_settings(settings), None, self.read_token(settings, folder) if token else None
        self.secure, self.host, self.port = place(self.settings["url"])
        self.tls = ssl.create_default_context(cafile=os.path.join(folder, self.settings["ca_file"]) if "ca_file" in self.settings else None) if self.secure else None

    @staticmethod
    def read_token(settings, folder):
        path = os.path.join(folder, settings["token_file"])
        with open(path, encoding="utf-8", errors="replace") as fh:
            token = fh.read(5000).strip()
        if not TOKEN.fullmatch(token):
            raise ValueError("%s does not hold an access token" % path)
        if os.name == "posix" and os.stat(path).st_mode & 0o077:
            raise ValueError("%s can be read by others: chmod 600 it" % path)
        return token

    def connection(self):
        if self.refused is not None and time.monotonic() - self.refused < REFUSED_SECONDS:
            raise OSError("Home Assistant does not accept the access token")
        return Connection(self)


class Connection:
    def __init__(self, server):
        self.server = server
        kind = {"context": server.tls} if server.secure else {}
        self.http = (http.client.HTTPSConnection if server.secure else http.client.HTTPConnection)(server.host, server.port, timeout=SECONDS, **kind)
        self.http.auto_open = 0  # a new connection could lead somewhere else, and is not checked below
        try:
            self.http.connect()
            if not server.secure and not at_home(self.http.sock.getpeername()[0]):
                raise OSError("%s is not on your own network, so it needs https" % server.host)
        except BaseException:
            self.http.close()
            raise

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.http.close()

    def ask(self, path, body=None, seconds=SECONDS):
        """(status, the answer, Home Assistant's own time or None). No error here holds what was sent."""
        end = time.monotonic() + seconds
        try:
            if self.http.sock is None:
                raise OSError("Home Assistant closed the connection")
            self.http.sock.settimeout(seconds)
            self.http.request("GET" if body is None else "POST", path, None if body is None else json.dumps(body).encode(),
                              {"Authorization": "Bearer " + self.server.token, "Content-Type": "application/json", "User-Agent": "enriched-gravity"})
            response = self.http.getresponse()
            raw, size = [], 0
            while True:
                data = response.read(65536)  # not read1: Python 3.8 would go on waiting after the last byte
                if not data:
                    break
                size += len(data)
                raw.append(data)
                if size > LARGEST or time.monotonic() > end:
                    raise OSError("Home Assistant's answer is too long, or takes too long")
            if response.length:
                raise OSError("Home Assistant's answer was cut off")
        except http.client.HTTPException:
            raise OSError("this is not Home Assistant, or it broke off")
        if response.status in (401, 403):
            self.server.refused = time.monotonic()
            raise OSError("Home Assistant does not accept the access token" if response.status == 401 else "Home Assistant has shut this computer out")
        self.server.refused = None
        if response.status in (301, 302, 303, 307, 308):
            raise OSError("Home Assistant is at another address")
        try:
            answer = json.loads(b"".join(raw).decode()) if response.status == 200 else None
        except (ValueError, RecursionError):
            raise OSError("this is not Home Assistant")
        try:
            at = email.utils.parsedate_to_datetime(response.headers.get("Date")).timestamp()
        except (TypeError, ValueError, IndexError, AttributeError, OverflowError, OSError):
            at = None
        return response.status, answer, at

    def running(self):
        """While it starts, its states come from its memory."""
        status, config, _ = self.ask("/api/config")
        if status != 200 or not isinstance(config, dict):
            raise OSError("this is not Home Assistant")
        if config.get("state", "RUNNING") != "RUNNING":
            raise OSError("Home Assistant is still starting")

    def states(self):
        status, states, at = self.ask("/api/states", seconds=LIST_SECONDS)
        if status != 200 or not isinstance(states, list):
            raise OSError("Home Assistant did not send its list (HTTP %d)" % status)
        return [s for s in states if isinstance(s, dict)], at

    def state(self, entity):
        """(the state or None if there is no such thing, the time)."""
        if not ENTITY.fullmatch(entity):
            raise ValueError("not the name of an entity")
        status, state, at = self.ask("/api/states/" + entity)
        if status == 404:
            return None, at
        if status != 200 or not isinstance(state, dict) or state.get("entity_id") != entity:
            raise OSError("Home Assistant did not send the state of %s (HTTP %d)" % (entity, status))
        return state, at


def describe(state):
    """What can be used of a state, as the finder for MQTT says it, or None for what is neither a reading nor a switch."""
    entity, about = state.get("entity_id"), state.get("attributes")
    if not isinstance(entity, str) or not ENTITY.fullmatch(entity) or not isinstance(about, dict):
        return None
    kind = entity.split(".")[0]
    label = about.get("friendly_name")
    out = {"name": "%s:%s" % (KEY, entity), "less": False, "label": clean(str(label or entity)[:80]), "unit": "", "type": "boolean", "output": kind in SWITCHES}
    if kind == "sensor":
        unit = about.get("unit_of_measurement")
        if not unit and not about.get("state_class"):
            return None  # words, or a moment
        out.update(type="number", less=about.get("device_class") in LESS if isinstance(about.get("device_class"), (str, type(None))) else True, unit=clean(str(unit or "")[:12]))
    elif kind in SWITCHES:
        out.update(driver="homeassistant_switch", point="on", settings={"entity": entity})
        if about.get("assumed_state"):
            out["problem"] = "Home Assistant only assumes its state, so nobody could tell that it is off"
    elif kind != "binary_sensor":
        return None
    if len(out["name"]) > 120:
        out["problem"] = "its name is too long"
    return out


def reading(state, kind):
    """A number, or on or off. Never a guess."""
    word = state.get("state")
    if kind == "number":
        return as_number(word)
    if word not in ("on", "off"):
        raise ValueError("neither on nor off")
    return word == "on"


def found_in(states):
    """Everything that can be used, each name once, in order."""
    found = {}
    for state in states:
        item = describe(state)
        if item:
            found[item["name"]] = item
    return sorted(found.values(), key=order)


def order(f):
    return "problem" in f, f["output"], f["less"], f["label"].lower(), f["name"]


def reported(state):
    """When the device last said it. Older versions of Home Assistant only know when it last said something new."""
    return moment(state.get("last_reported") or state.get("last_updated"))


class Source:
    """What home.py uses, see eg_sources.py. A thread of its own asks Home Assistant, so that nobody waits for it."""

    def __init__(self, settings, folder, log):
        self.server, self.log, self.problem = Server(settings, folder), log, "Home Assistant has not answered yet"
        self.found, self.given, self.offered = None, None, {}
        self.heard, self.wanted, self.listed, self.known_from = {}, {}, None, None
        self.returned = {}  # those that were away: None, or when the first report after that was made
        self.closing, self.hurry = threading.Event(), threading.Event()
        threading.Thread(target=self.run, name=KEY, daemon=True).start()

    # -- for home.py -------------------------------------------------------- #

    def results(self):
        found = self.found
        if found is None or found == self.given:
            return None
        self.given, self.offered = found, {f["name"]: f for f in found}
        return [dict(f) for f in found]

    def value(self, name):
        if name not in self.wanted:
            self.hurry.set()
        self.wanted[name] = time.monotonic()
        f, heard = self.offered[name], self.heard.get(name)
        if heard is None:
            raise OSError(self.problem or "not asked yet")
        state, age, at, clock = heard
        # The larger one: one of the two clocks stops while the computer sleeps, the other can be set.
        since = max(time.monotonic() - at, time.time() - clock)
        if since > GONE_SECONDS:
            raise OSError(self.problem or "Home Assistant has not answered for %d seconds" % since)
        now = describe(state)
        if not now or (now["type"], now["unit"]) != (f["type"], f["unit"]):
            raise ValueError("it has another unit now")  # until the hub has been told
        return reading(state, f["type"]), None if age is None else age + since

    def close(self):
        self.closing.set()
        self.hurry.set()

    # -- the thread --------------------------------------------------------- #

    def run(self):
        told = None
        while not self.closing.is_set():
            self.hurry.clear()
            try:
                self.round()
                if told is not None or self.problem:
                    self.say("[homeassistant] connected")
                self.problem = told = None
            except Exception as e:  # whatever it was, it goes on
                self.problem, self.listed, self.heard = clean(str(e) or type(e).__name__)[:200], None, {}  # nobody knows what was missed
                if self.problem != told:
                    self.say("[homeassistant] no readings: %s" % self.problem)
                told = self.problem
            # A new sensor is asked for at once, but nothing is asked for in a hurry when the last answer was an error.
            if self.problem or not self.hurry.wait(ROUND_SECONDS):
                self.closing.wait(ROUND_SECONDS if self.problem else 0)

    def say(self, line):
        try:
            self.log(line)
        except Exception:
            pass  # nobody is reading

    def round(self):
        now = time.monotonic()
        wanted = [name for name, at in list(self.wanted.items()) if now - at < WANTED_SECONDS]
        with self.server.connection() as connection:
            connection.running()
            if self.listed is None or now - self.listed >= LOOK_SECONDS or len(wanted) > SINGLE:
                at, clock = time.monotonic(), time.time()
                states, their_time = connection.states()
                # Home Assistant makes all its states anew when it starts, and many of them never change again.
                times = [t for t in (moment(s.get("last_changed")) for s in states) if t is not None]
                self.known_from = min(times) + MEMORY_SECONDS if times else None
                found = [f for f in self.with_those_away(found_in(states), states) if not f["output"]]
                self.heard = {f["name"]: self.hear(s, their_time, at, clock) for f, s in ((describe(s), s) for s in states) if f and not f["output"]}
                self.found, self.listed = found, now
                return
            for name in wanted:
                at, clock = time.monotonic(), time.time()
                state, their_time = connection.state(name[len(KEY) + 1:])
                if state is None:
                    self.heard.pop(name, None)
                    self.returned[name] = None
                else:
                    self.heard[name] = self.hear(state, their_time, at, clock)

    def with_those_away(self, found, states):
        """While a device is away, Home Assistant may leave out what it is. So what was known stays."""
        away = {"%s:%s" % (KEY, s.get("entity_id")) for s in states if s.get("state") in ("unavailable", "unknown")}
        known = {f["name"]: f for f in self.found or () if f["name"] in away}
        now = {f["name"]: known.get(f["name"], f) for f in found}
        return sorted({**known, **now}.values(), key=order)

    def hear(self, state, their_time, at, clock):
        """(state, its age when it was asked for or None, and when that was, by two clocks). All by Home Assistant's own time."""
        said, name = reported(state), "%s:%s" % (KEY, state.get("entity_id"))
        # When a device or its integration comes back, the first state may be an old one from memory, with a new time.
        if state.get("state") in ("unavailable", "unknown"):
            self.returned[name] = None
        elif name in self.returned:
            if self.returned[name] in (None, said):
                self.returned[name], said = said, None
            else:
                del self.returned[name]
        if None in (said, their_time, self.known_from) or said < self.known_from or said > their_time + 5:
            age = None
        else:
            age = max(0, their_time - said)
        return state, age, at, clock


def start(settings, folder, log):
    return Source(settings, folder, log)


class Switches:
    """What the driver homeassistant_switch uses, through eg_io.py."""

    def __init__(self, settings, folder="."):
        self.server = Server(settings, folder)

    def state(self, entity):
        """(its state as a word, when it was reported)."""
        with self.server.connection() as connection:
            connection.running()
            state, _ = connection.state(entity)
        if state is None:
            raise OSError("Home Assistant does not know %s" % entity)
        if (state.get("attributes") or {}).get("assumed_state"):
            raise OSError("Home Assistant only assumes the state of %s" % entity)
        return str(state.get("state")), reported(state)

    def turn(self, entity, on):
        if not ENTITY.fullmatch(entity) or entity.split(".")[0] not in SWITCHES:
            raise ValueError("not something that can be switched")
        with self.server.connection() as connection:
            try:
                status, _, _ = connection.ask("/api/services/%s/turn_%s" % (entity.split(".")[0], "on" if on else "off"), {"entity_id": entity})
            except socket.timeout:
                return  # it answers when the device is done, and may still be at it. The driver looks at the state in any case
        if status != 200:
            raise OSError("Home Assistant did not switch %s (HTTP %d)" % (entity, status))


# -- the questions, for home.py and devices.py ------------------------------ #

def look(settings, folder):
    """What Home Assistant has now, for a list on the screen."""
    with Server(settings, folder).connection() as connection:
        connection.running()
        return found_in(connection.states()[0])


def save_token(path, token):
    """Readable by this user only (on Windows, as private as its folder)."""
    if os.path.lexists(path + ".new"):
        os.unlink(path + ".new")  # left by a start that was cut off
    with open(os.open(path + ".new", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8", newline="\n") as fh:
        fh.write(token + "\n")
    os.replace(path + ".new", path)


def a_token(answer):
    if not TOKEN.fullmatch(answer):
        raise ValueError("That is not an access token. Copy all of it, without anything else.")
    return answer


def set_up(folder, ask, old):
    path = os.path.join(folder, TOKEN_FILE)
    while True:
        url = ask("\nAddress of your Home Assistant, such as homeassistant.local (empty if you have none): ", lambda answer: address_from(answer) if answer else None)
        if url is None:
            return old
        settings = {"url": url, "token_file": TOKEN_FILE}
        if old and old["url"] == url:
            settings = dict(old)
        elif os.path.exists(path):
            os.unlink(path)  # it belongs to another address
        try:
            if not os.path.exists(os.path.join(folder, settings["token_file"])):
                Server(settings, folder, token=False).connection().http.close()  # is anything there?
                print("It needs an access token. In Home Assistant, open your profile (your name, at the bottom left), then Security,\n"
                      "and make one under \"Long-lived access tokens\". Better: do that as a user of its own who is no administrator.")
                save_token(path, a_token(getpass.getpass("Access token (it is not shown): ").strip()))
            found = look(settings, folder)
        except EOFError:
            raise DeviceError("no answer, so nothing was written")
        except (OSError, ValueError) as e:
            print("  That did not work: %s" % clean(e))
            if "access token" in str(e) and os.path.exists(path):
                os.unlink(path)
            continue
        sensors = [f for f in found if not f["output"] and "problem" not in f]
        for f in sensors[:40]:
            print("  %s%s" % (f["label"], " (%s)" % f["unit"] if f["unit"] else ""))
        if len(sensors) > 40:
            print("  ... and %d more" % (len(sensors) - 40))
        if not sensors:
            print("No sensors found yet. They are added when they appear.")
        switches = sum(1 for f in found if f["output"] and "problem" not in f)
        if switches:
            print("%d switches were found too. For safety, those are approved on this computer: see DEVICES.md, \"Home Assistant\"." % switches)
        return settings
