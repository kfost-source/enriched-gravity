# SPDX-License-Identifier: AGPL-3.0-or-later
"""Home Assistant as a source: the sensors it knows for home.py, and its switches for the driver homeassistant_switch.

It uses Home Assistant's documented REST interface and an access token that the owner makes there. The connection is
made from here, only on your own network or with https, and the token goes nowhere else. It is never printed.
NEVER RUN WITH A REAL Home Assistant by this project. See DEVICES.md, "Home Assistant".
"""
import collections
import datetime
import email.utils
import getpass
import http.client
import json
import os
import re
import secrets
import socket
import ssl
import threading
import time
import urllib.parse

from eg_devices import DeviceError, clean
from eg_find import class_of
from eg_mqtt import at_home
from eg_topics import as_number

KEY = "homeassistant"
TITLE = "the sensors that Home Assistant knows"
MORE = "Those that you don't need can be disabled in Home Assistant, in the settings of each entity. Or let it send single ones to a secret address: see Connect equipment on the Hardware tab"
LOOK_LIMIT = 20            # seconds for one look, all of it
SWITCH_PAUSE = 10          # like REFUSED_SECONDS, for switches: they may have to go off
SILENT_SECONDS = 8         # longer than this, it says nothing at all
LARGEST = 8 * 1024 * 1024  # bytes in an answer
ROUND_SECONDS = 5          # between looks at the sensors that were picked
LOOK_SECONDS = 60          # between looks at everything there is
GAP_SECONDS = 120          # not looked for longer than this: what happened meanwhile is not known
WANTED_SECONDS = 60        # a sensor that was not asked for in this time was given up
GONE_SECONDS = 30          # without an answer from Home Assistant, a reading counts for this long
MOST_KEPT = 10_000         # names of what is gone
IDLE_SECONDS = 10          # a connection that was not used for longer may be dead
ENOUGH_FLAPS = 3           # after so many, a state that keeps "changing" to the same is one that goes to and fro
SINGLE = 20                # with more sensors than this, one request for all is less work
MEMORY_SECONDS = 600       # after its start, Home Assistant repeats old states from its memory as if they were new
REFUSED_SECONDS = 300      # it can lock out an address that tries a wrong token too often
LESS = ("battery", "signal_strength", "duration", "data_size", "data_rate", None)  # what a device tells about itself, or what nobody named. These go last
SWITCHES = ("switch", "light", "fan")
ENTITY = re.compile(r"[a-z0-9_]{1,60}\.[a-z0-9_]{1,200}")
ID = re.compile(r"[0-9a-f]{6}")
TOKEN = re.compile(r"[A-Za-z0-9._~+/=-]{1,2000}")


def check_settings(value):
    """"homeassistant" in home.json. Its "id" is part of the names of the sensors: another Home Assistant gets another one, so
    that the hub never takes a sensor there for one that was picked here."""
    if not isinstance(value, dict) or not isinstance(value.get("id"), str) or not ID.fullmatch(value["id"]):
        raise ValueError("homeassistant.id is not one that this program made")
    return dict(check_server({k: v for k, v in value.items() if k != "id"}), id=value["id"])


def check_server(value):
    """io.homeassistant in devices.json. The token is in a file of its own."""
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
    wrong = ValueError("homeassistant.url must look like http://192.168.1.10:8123 or https://YOUR-ADDRESS")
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


class Gone(OSError):
    """The connection ended before there was an answer."""


class WrongToken(OSError):
    pass


class WrongFile(OSError):
    """The certificate of the own authority can't be used."""


class Server:
    """An address and its token. `pause` is how long it asks nothing after a refusal."""

    def __init__(self, settings, folder=".", token=None, pause=REFUSED_SECONDS):
        self.settings, self.refused, self.pause = check_server({k: v for k, v in settings.items() if k != "id"}), None, pause
        self.token = self.read_token(settings, folder) if token is None else token
        self.secure, self.host, self.port = place(self.settings["url"])
        self.tls = self.trust(folder) if self.secure else None
        self.known, self.looking = None, None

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

    def trust(self, folder):
        if "ca_file" not in self.settings:
            return ssl.create_default_context()
        path = os.path.join(folder, self.settings["ca_file"])
        try:
            return ssl.create_default_context(cafile=path)
        except (OSError, ValueError) as e:
            raise WrongFile("%s can't be used as the certificate of an authority: %s" % (path, getattr(e, "strerror", None) or type(e).__name__))

    def addresses(self, seconds):
        """Looking up a name has no time limit of its own. A late answer is there for the next try."""
        known, looking = self.known, self.looking
        if known:
            return known
        if not looking or not looking.is_alive():
            looking = self.looking = threading.Thread(target=self.look_up, daemon=True)
            looking.start()
        looking.join(max(0, seconds))
        if not self.known:
            raise OSError("%s is not found on the network" % self.host)
        return self.known

    def look_up(self):
        try:
            found = [f[4] for f in socket.getaddrinfo(self.host, self.port, 0, socket.SOCK_STREAM)][:4]
            # A link-local address is only complete with its interface.
            self.known = [(a[0] + "%%%d" % a[3] if len(a) == 4 and a[3] and "%" not in a[0] else a[0], a[1]) for a in found]
        except (OSError, UnicodeError):
            pass

    def connection(self, seconds):
        """Open, for one use that takes no longer than this."""
        if self.refused is not None and time.monotonic() - self.refused < self.pause:
            raise WrongToken("Home Assistant does not accept the access token")
        connection = Connection(self)
        connection.limit(seconds)
        try:
            connection.open()
        except BaseException:
            connection.close()
            raise
        return connection


class Connection:
    """One use at a time, with one time limit for all of it, however slowly the answers trickle in."""

    def __init__(self, server):
        self.server, self.end, self.late, self.timer, self.sock, self.used = server, 0, False, None, None, 0
        self.http = http.client.HTTPSConnection(server.host, server.port, context=server.tls) if server.secure else http.client.HTTPConnection(server.host, server.port)
        self.http.auto_open = 0  # only open() makes a connection, because it looks where that leads

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def limit(self, seconds):
        self.late = False
        self.end = time.monotonic() + seconds
        self.timer = threading.Timer(seconds, self.stop)
        self.timer.daemon = True
        self.timer.start()

    def rest(self):
        """Ready for another use?"""
        self.timer.cancel()
        self.used = time.monotonic()
        return not self.late and self.http.sock is not None

    def stop(self):
        self.late, sock = True, self.sock  # not http.sock: that is None as soon as the last answer has begun
        try:
            if sock:
                socket.socket.shutdown(sock, socket.SHUT_RDWR)  # whoever waits for it gets an error at once
        except OSError:
            pass

    def close(self):
        self.timer.cancel()
        self.http.close()

    def left(self):
        left = self.end - time.monotonic()
        if left <= 0 or self.late:
            raise socket.timeout("Home Assistant takes too long to answer")
        return left

    def open(self):
        server, problem = self.server, None
        for address in server.addresses(self.left()):
            if not server.secure and not at_home(address[0]):
                problem = OSError("%s is not on your own network, so it needs https" % server.host)
                continue
            try:
                self.http.sock = self.sock = sock = socket.create_connection(address, timeout=self.left())
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                if server.secure:
                    self.http.sock = self.sock = sock = server.tls.wrap_socket(sock, server_hostname=server.host, do_handshake_on_connect=False)
                    self.left()
                    sock.do_handshake()
                self.left()  # the limit may have passed before there was anything to stop
                return
            except OSError as e:
                self.http.close()
                problem = e
        server.known = None  # it may have moved
        self.left()
        raise problem or OSError("cannot reach Home Assistant")

    def ask(self, path, body=None):
        """(status, the answer, Home Assistant's own time or None). No error here holds what was sent."""
        if self.http.sock is None:
            self.open()  # some servers end the connection after each answer
        try:
            self.http.sock.settimeout(min(SILENT_SECONDS, self.left()))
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
                self.left()
                if size > LARGEST:
                    raise OSError("Home Assistant's answer is too long")
            if response.length:
                raise Gone("Home Assistant's answer was cut off")
        except (http.client.HTTPException, OSError, ValueError, AttributeError) as e:  # the last two: it was closed meanwhile
            self.http.close()
            self.left()
            if isinstance(e, (ConnectionError, http.client.NotConnected)) or getattr(e, "winerror", None) == 10058:  # Windows: already shut
                raise Gone("Home Assistant closed the connection")
            raise e if type(e) in (OSError, Gone, socket.timeout) else OSError("this is not Home Assistant, or it broke off")
        if response.status in (401, 403):
            if path != "/api/config":  # everybody may see that one, so only there it is about the token
                raise OSError("Home Assistant does not allow this user to do that")
            self.server.refused = time.monotonic()
            raise WrongToken("Home Assistant does not accept the access token" if response.status == 401 else "Home Assistant has shut this computer out")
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
        status, states, at = self.ask("/api/states")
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
    out = {"name": "%s:%s" % (KEY, entity), "less": False, "label": clean(str(label or entity)[:80]), "unit": "", "type": "boolean", "output": kind in SWITCHES, "device": "Home Assistant"}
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
    elif class_of(about.get("device_class")):
        out["class"] = about["device_class"]
    if len(out["name"]) > 120 - 7:  # an "id" comes into it too
        out["problem"] = "its name is too long"
    return out


def reading(state, kind):
    """A number, or on or off, or None. Never a guess."""
    word = state.get("state")
    if not isinstance(word, str) or len(word) > 255:  # Home Assistant has none that is longer
        return None
    if kind == "boolean":
        return {"on": True, "off": False}.get(word)
    try:
        return as_number(word)
    except ValueError:
        return None


def name_of(state):
    return "%s:%s" % (KEY, state.get("entity_id"))


def is_away(state):
    return state.get("state") in ("unavailable", "unknown")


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


# The last one of a sensor. `real` is the time of the report that its age goes by, and `since` when this program first saw that one.
Report = collections.namedtuple("Report", "word changed said real since known flaps")


class Source:
    """What home.py uses, see eg_sources.py. A thread of its own asks Home Assistant, so that nobody waits for it."""

    def __init__(self, settings, folder, log):
        self.server, self.log, self.problem = Server(settings, folder), log, "Home Assistant has not answered yet"
        self.prefix = "%s:%s:" % (KEY, settings["id"])
        self.found, self.given, self.offered = None, None, {}
        self.heard, self.wanted, self.listed, self.known_from = {}, {}, None, None
        self.before = {}    # name -> Report
        self.returned = {}  # those that were away: None, or when the first report after that was made
        self.gap = False    # was there no look for a while before the last one?
        self.closing, self.hurry = threading.Event(), threading.Event()
        threading.Thread(target=self.run, name=KEY, daemon=True).start()

    # -- for home.py -------------------------------------------------------- #

    def results(self):
        found = self.found
        if found is None or found == self.given:
            return None
        self.given, self.offered = found, {f["name"]: f for f in found}
        return [dict(f, name=self.prefix + f["name"][len(KEY) + 1:]) for f in found]

    def value(self, name):
        if not name.startswith(self.prefix):
            raise ValueError("a sensor of another Home Assistant")
        name = "%s:%s" % (KEY, name[len(self.prefix):])
        if name not in self.wanted:
            self.hurry.set()
        self.wanted[name] = time.monotonic()
        f, heard = self.offered[name], self.heard.get(name)
        if heard is None:
            raise OSError(self.problem or "not asked yet")
        kind, unit, value, age, at, clock = heard
        # The larger one: one of the two clocks stops while the computer sleeps, the other can be set.
        since = max(time.monotonic() - at, time.time() - clock)
        if since > GONE_SECONDS:
            raise OSError(self.problem or "Home Assistant has not answered for %d seconds" % since)
        if (kind, unit) != (f["type"], f["unit"]):
            raise ValueError("it has another unit now")  # until the hub has been told
        if value is None:
            raise ValueError("not a reading")
        return value, None if age is None else age + since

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
        now, clock = time.monotonic(), time.time()
        wanted = [name for name, at in list(self.wanted.items()) if now - at < WANTED_SECONDS]
        # By both clocks: one of them stops while the computer sleeps.
        passed = max(now - self.listed[0], abs(clock - self.listed[1])) if self.listed else GAP_SECONDS  # also after an error
        due = passed >= LOOK_SECONDS or len(wanted) > SINGLE
        with self.server.connection(LOOK_LIMIT) as connection:
            connection.running()
            if due:
                self.gap = passed >= GAP_SECONDS
                self.take_all(*connection.states(), now, clock)
                self.listed, self.gap = (now, clock), False
                return
            for name in wanted:
                at, clock = time.monotonic(), time.time()
                state, their_time = connection.state(name[len(KEY) + 1:])
                f = describe(state) if state else None
                if not state or is_away(state):
                    self.returned[name] = None
                if f:
                    self.heard[name] = self.hear(f, state, their_time, at, clock)
                else:
                    self.heard.pop(name, None)

    def take_all(self, states, their_time, at, clock):
        # Home Assistant makes all its states anew when it starts, and many of them never change again.
        times = [t for t in (moment(s.get("last_changed")) for s in states) if t is not None]
        self.known_from = min(times) + MEMORY_SECONDS if times else None
        here = {name_of(s) for s in states if not is_away(s)}
        for name in list(self.before):
            if name not in here:
                self.returned[name] = None
        self.found = [f for f in self.with_those_away(found_in(states), states) if not f["output"]]
        known = {f["name"] for f in self.found}
        self.heard = {f["name"]: self.hear(f, s, their_time, at, clock) for f, s in ((describe(s), s) for s in states) if f and f["name"] in known}
        for kept in (self.before, self.returned):
            if len(kept) > MOST_KEPT:
                for name in set(kept) - known - set(self.wanted):
                    del kept[name]

    def with_those_away(self, found, states):
        """While a device is away, Home Assistant may leave out what it is. So what was known stays."""
        away = {name_of(s) for s in states if is_away(s)}
        known = {f["name"]: f for f in self.found or () if f["name"] in away}
        now = {f["name"]: known.get(f["name"], f) for f in found}
        return sorted({**known, **now}.values(), key=order)

    def hear(self, f, state, their_time, at, clock):
        """(type, unit, value or None, its age when it was asked for or None, and when that was, by two clocks). Ages go by Home Assistant's own time."""
        said, name, word, changed = reported(state), f["name"], state.get("state"), state.get("last_changed")
        value = reading(state, f["type"])
        entry = lambda age: (f["type"], f["unit"], value, age, at, clock)
        if is_away(state):
            self.returned[name] = None
            return entry(None)
        if value is None:
            return entry(None)
        # When a device or its integration comes back, the first state may be an old one from memory, with a new time.
        ok = None not in (said, their_time, self.known_from) and self.known_from <= said <= their_time + 5
        real, since, known, flaps, before = said, at, ok, 0, self.before.get(name)
        if before and before.said == said:
            real, since, flaps = before.real, before.since, before.flaps
            known = ok and (before.known or not 0 < flaps < ENOUGH_FLAPS)
        elif before and before.word == word and before.changed != changed:
            # The same state has "changed" again. Either it was another one for a moment, or the device was away for a moment
            # and this is from memory. So it counts as old as the report before, unless this goes on and on.
            flaps = before.flaps + 1
            if flaps < ENOUGH_FLAPS:
                real, since, known = before.real, before.since, ok and before.known
        if (self.gap or not before) and not (before and before.said == said) and real == said and ok and moment(changed) == said and their_time - said < MEMORY_SECONDS:
            self.returned[name] = None  # it may have been away and come back while nobody looked
        if known:
            since = min(since, at - max(0, their_time - real))  # how old it was already
        first = name in self.returned and self.returned[name] in (None, said)  # after it was away
        self.before[name] = Report(word, changed, said, real, since, known and not first, flaps)
        if name in self.returned:
            if self.returned[name] is None or self.returned[name] == said:
                self.returned[name] = said
                return entry(None)
            del self.returned[name]
        return entry(max(0, their_time - real, at - since) if known else None)  # by both clocks: its clock can go back, and this one can stop


def start(settings, folder, log):
    return Source(settings, folder, log)


class Switches:
    """What the driver homeassistant_switch uses, through eg_io.py. Each call ends after `seconds`."""

    def __init__(self, settings, folder="."):
        self.server, self.idle = Server(settings, folder, pause=SWITCH_PAUSE), []

    def use(self, seconds, what):
        """what(connection), through one that is open already if there is one. No lock: each is taken by one thread only."""
        end = time.monotonic() + seconds
        connection = self.spare()
        if connection:
            try:
                connection.limit(seconds)
                return self.used(connection, what)
            except Gone:
                pass  # nobody had used it for a while, or Home Assistant has started anew
        connection = self.server.connection(max(0.05, end - time.monotonic()))
        try:
            connection.running()  # that stays true as long as the connection does
        except BaseException:
            connection.close()
            raise
        return self.used(connection, what)

    def spare(self):
        while True:
            try:
                connection = self.idle.pop()
            except IndexError:
                return None
            if time.monotonic() - connection.used < IDLE_SECONDS:
                return connection
            connection.close()

    def used(self, connection, what):
        done = False
        try:
            answer = what(connection)
            done = connection.rest()
            return answer
        finally:
            if done and len(self.idle) < 4:
                self.idle.append(connection)
            else:
                connection.close()
            while not done and self.idle:  # what ended this one has ended the others too, or Home Assistant is starting anew
                try:
                    self.idle.pop().close()
                except IndexError:
                    pass

    def state(self, entity, seconds=3):
        """(its state as a word, when it was reported)."""
        state, _ = self.use(seconds, lambda connection: connection.state(entity))
        if state is None:
            raise OSError("Home Assistant does not know %s" % entity)
        about = state.get("attributes")
        if isinstance(about, dict) and about.get("assumed_state"):
            raise OSError("Home Assistant only assumes the state of %s" % entity)
        return str(state.get("state"))[:40], reported(state)

    def turn(self, entity, on, seconds=3):
        if not ENTITY.fullmatch(entity) or entity.split(".")[0] not in SWITCHES:
            raise ValueError("not something that can be switched")

        def send(connection):
            try:
                return connection.ask("/api/services/%s/turn_%s" % (entity.split(".")[0], "on" if on else "off"), {"entity_id": entity})[0]
            except socket.timeout:
                return 200  # it answers when the device is done, and may still be at it. The driver looks at the state in any case
        status = self.use(seconds, send)
        if status != 200:
            raise OSError("Home Assistant did not switch %s (HTTP %d)" % (entity, status))


# -- the questions, for home.py and devices.py ------------------------------ #

def look(settings, folder, token=None):
    """What Home Assistant has now, for a list on the screen."""
    with Server(settings, folder, token).connection(LOOK_LIMIT) as connection:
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


def yes(answer):
    if answer.lower() not in ("yes", "y", "no", "n"):
        raise ValueError("Please type yes or no.")
    return answer.lower() in ("yes", "y")


def look_with_token(settings, folder, old, ask):
    """Asks for a token, and keeps it only once it has worked. Returns the settings that go with it, and what was found."""
    Server(settings, folder, "none").connection(5).close()  # is anything there?
    same = bool(old) and ask("Is this the same Home Assistant as before? After a no, its sensors count as new, and you add them again in the app (yes or no): ", yes)
    print("It needs an access token. In Home Assistant, open your profile (your name, at the bottom left), then Security,\n"
          "and make one under \"Long-lived access tokens\". Better: do that as a user of its own who is no administrator.")
    token = a_token(getpass.getpass("Access token (it is not shown): ").strip())
    found = look(settings, folder, token)
    if not same or settings["url"] != old["url"]:
        # A file of its own: devices.json may use the one before, and that token goes to no other place. It also makes no
        # difference then if the program ends before home.json is written.
        new = secrets.token_hex(3)
        settings = dict(settings, id=old["id"] if same else new, token_file="homeassistant-token-%s.txt" % new)
    save_token(os.path.join(folder, settings["token_file"]), token)
    return settings, found


def switches(settings, folder, ask):
    if not settings:
        return [], {}
    return [f for f in look(settings, folder) if f["output"] and "problem" not in f], {"homeassistant": {k: settings[k] for k in ("url", "token_file", "ca_file") if k in settings}}


def set_up(folder, ask, old):
    again = None  # the same address, with a file for its certificate
    while True:
        url, ca_file = again or (ask("\nAddress of your Home Assistant, such as homeassistant.local (empty if you have none): ", lambda answer: address_from(answer) if answer else None), None)
        again = None
        if url is None:
            if old and ask("Stop reading from %s? Its sensors then get no more readings (yes or no): " % old["url"], yes):
                print("Its access token is still in %s. Unless devices.json uses it, delete that file, and the token in Home Assistant too." % os.path.join(folder, old["token_file"]))
                return None
            return old
        here = bool(old) and old["url"] == url
        settings, found = dict(old) if here else {"url": url, "token_file": "none yet"}, None
        if ca_file is not None:
            settings.pop("ca_file", None)
        if ca_file:
            settings["ca_file"] = ca_file
        try:
            if here:
                try:
                    found = look(settings, folder)
                except (WrongToken, FileNotFoundError, ValueError) as e:
                    print("  %s" % clean(e))
            if found is None:
                settings, found = look_with_token(settings, folder, old, ask)
        except EOFError:
            raise DeviceError("no answer, so nothing was written")
        except (ssl.SSLCertVerificationError, WrongFile) as e:
            if ca_file is None and "ca_file" in settings:
                again = url, ""  # that file may be gone or damaged, or no longer needed
                continue
            if isinstance(e, WrongFile):
                print("  That did not work: %s" % clean(e))
                continue
            print("  Its certificate is not accepted: %s" % clean(e.verify_message))
            ca_file = ask("If it comes from a certificate authority of your own, put that one's certificate (PEM) into %s and type the name of the file (empty for another address): " % folder)
            again = (url, ca_file) if ca_file else None
            continue
        except (OSError, ValueError) as e:
            print("  That did not work: %s" % clean(e))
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
            print("Switches found too: %d. The hub can't add those. To choose and approve them on this computer, start this program once with --add switches. The token is in %s." % (switches, settings["token_file"]))
        if old and old["token_file"] != settings["token_file"]:
            print("If devices.json has switches of Home Assistant, they still use the address and the token from before. To change that, find and approve them again.")
        return settings
