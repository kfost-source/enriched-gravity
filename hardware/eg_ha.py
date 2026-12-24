# SPDX-License-Identifier: AGPL-3.0-or-later
"""Devices that Home Assistant knows, for the same drivers as MQTT, with the standard library only.

It asks Home Assistant for the states of everything every few seconds, and only connects from here to there.
A driver sees each one as a topic: "home-assistant:sensor.tank" with {"state": "19.5", "available": true}.
NEVER RUN WITH A REAL HOME ASSISTANT by this project. See DEVICES.md, "Home Assistant".
"""
import datetime
import email.utils
import http.client
import json
import os
import re
import ssl
import threading
import time
from urllib.parse import urlsplit

from eg_find import short
from eg_mqtt import at_home, read_secret
from eg_topics import Topics

PREFIX = "home-assistant:"
ENTITY = re.compile(r"[a-z0-9_]{1,40}\.[a-z0-9_]{1,140}")
SWITCHED = ("switch", "light", "fan")   # those with turn_on and turn_off, and "on" or "off" as their state
EVERY_SECONDS = 5
FOLLOW_SECONDS = 2.3       # after a command, the one device is asked again and again
ANSWER_SECONDS = 8
COMMAND_SECONDS = 2.5
OLD_SECONDS = 25           # without an answer, nothing counts any more
WRONG_TOKEN_SECONDS = 300  # Home Assistant warns its owner about each try, and may shut this computer out
LARGEST = 16 * 1024 * 1024
MOST = 5000                # entities
LESS = ("battery", "signal_strength", "duration", "data_size", "data_rate", None)  # kinds that a device tells about itself, or that nobody named
STALE_SECONDS = 25 * 3600  # some devices report only what has changed


def check_settings(value):
    """io.home_assistant in devices.json. The token is in a file of its own, so that nobody shares it by mistake."""
    if not isinstance(value, dict) or not {"url", "token_file"} <= set(value) <= {"url", "token_file", "ca_file"}:
        raise ValueError("io.home_assistant needs \"url\" and \"token_file\", and may have \"ca_file\"")
    for key, text in value.items():
        if not isinstance(text, str) or not 0 < len(text) <= 300 or any(ord(c) < 32 for c in text):
            raise ValueError("io.home_assistant.%s must be plain text" % key)
    address_of(value["url"])
    if "ca_file" in value and value["url"][:6] != "https:":
        raise ValueError("io.home_assistant.ca_file has no effect without https")
    return dict(value)


def address_of(url):
    """(with TLS?, host, port)."""
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        parts = port = None
    if not parts or not re.fullmatch(r"https?://[!-~]+", url) or not parts.hostname or parts.path not in ("", "/") or parts.query or parts.fragment or parts.username is not None:
        raise ValueError("the address of Home Assistant looks like http://homeassistant.local:8123")
    tls = parts.scheme == "https"
    return tls, parts.hostname, port or (443 if tls else 8123)


def seconds(text):
    """A time such as 2026-01-02T03:04:05.678+00:00, or 0."""
    try:
        at = datetime.datetime.fromisoformat(text)
        return at.timestamp() if at.tzinfo else 0
    except (TypeError, ValueError, OverflowError):
        return 0


def describe(entity_id, attributes):
    """One entity in the form that eg_find.py uses, or None if it is not for this program."""
    domain, name = entity_id.split(".")
    out = {"name": PREFIX + entity_id + "#state", "label": short(attributes.get("friendly_name") or name.replace("_", " "), 80), "unit": "", "type": "boolean", "output": domain in SWITCHED}
    settings = {"online": PREFIX + entity_id + "#available=true"}
    if out["output"]:
        if attributes.get("assumed_state"):
            out["problem"] = "Home Assistant only assumes its state, so nobody could tell that it is off"
            return out
        out.update(driver="mqtt_switch", point="on", settings=dict(settings, state=out["name"], state_on="on", state_off="off", command=PREFIX + entity_id, command_on="on", command_off="off"))
        return out
    settings.update(value=out["name"], stale_after=STALE_SECONDS)
    out["less"] = attributes.get("device_class") in LESS
    if domain == "binary_sensor":
        out.update(driver="mqtt_contact", point="on", settings=dict(settings, on="on", off="off"))
        return out
    unit = attributes.get("unit_of_measurement")
    if domain != "sensor" or not (unit or attributes.get("state_class")):
        return None  # words, or something that is no device
    out.update(type="number", unit=short(unit or "", 12), driver="mqtt_sensor", point="value", settings=settings)
    return out


class HomeAssistant(Topics):
    """One connection for all devices, looked after by a thread of its own."""

    def __init__(self, settings, folder=".", log=print):
        super().__init__(lambda: int(time.monotonic() * 1000))
        self.settings, self.log = check_settings(settings), log
        self.tls, self.host, self.port = address_of(self.settings["url"])
        self.token = read_secret(os.path.join(folder, self.settings["token_file"]))
        if not re.fullmatch(r"[!-~]+", self.token):
            raise ValueError("%s must hold the token and nothing else" % self.settings["token_file"])
        self.context = ssl.create_default_context(cafile=os.path.join(folder, self.settings["ca_file"]) if "ca_file" in self.settings else None) if self.tls else None
        self.wanted, self.told, self.about, self.news = set(), {}, {}, False
        self.lock, self.number, self.refused = threading.Lock(), 0, False
        self.ready, self.closing, self.problem, self.answered = threading.Event(), threading.Event(), "not connected yet", 0
        self.soon = threading.Event()
        threading.Thread(target=self.run, name="home-assistant", daemon=True).start()

    # -- for drivers -------------------------------------------------------- #

    def there(self):
        if not self.ready.is_set():
            raise OSError("no connection to Home Assistant: %s" % self.problem)
        if time.monotonic() - self.answered > OLD_SECONDS:
            raise OSError("Home Assistant has gone silent")

    def last(self, topic):
        self.there()
        return self.messages.get(topic)

    @staticmethod
    def entity_of(topic):
        entity_id = topic[len(PREFIX):]
        if not topic.startswith(PREFIX) or not ENTITY.fullmatch(entity_id):
            raise ValueError("%r is not the name of one entity, such as %ssensor.tank" % (topic, PREFIX))
        return entity_id

    def subscribe(self, topic):
        self.entity_of(topic)
        if topic not in self.wanted:
            self.wanted.add(topic)
            self.soon.set()

    def publish(self, topic, payload):
        self.there()
        entity_id = self.entity_of(topic)
        domain = entity_id.split(".")[0]
        if domain not in SWITCHED or payload not in ("on", "off"):
            raise ValueError("only on and off, for %s" % ", ".join(SWITCHED))
        # The answer comes when the device has done it. What counts is what it reports then.
        self.ask("POST", "/api/services/%s/turn_%s" % (domain, payload), COMMAND_SECONDS, {"entity_id": entity_id})
        threading.Thread(target=self.follow, args=(topic, payload), daemon=True).start()

    def wait(self, seconds):
        return self.ready.wait(seconds)

    def close(self):
        self.closing.set()
        self.soon.set()

    # -- for finding devices ------------------------------------------------ #

    def fresh(self):
        """Has anything new been found since the last time?"""
        news, self.news = self.news, False
        return news

    def results(self):
        with self.lock:
            about = list(self.about.values())
        return sorted(about, key=lambda f: ("problem" in f, f["output"], f.get("less", False), f["label"].lower(), f["name"]))

    # -- the connection ----------------------------------------------------- #

    def ask(self, method, path, limit, body=None):
        """(the answer as JSON, Home Assistant's own time in seconds or 0). A redirect is an error: the token goes nowhere else."""
        end = time.monotonic() + limit
        link = http.client.HTTPSConnection(self.host, self.port, timeout=limit, context=self.context) if self.tls else http.client.HTTPConnection(self.host, self.port, timeout=limit)
        try:
            link.connect()
            if not self.tls and not at_home(link.sock.getpeername()[0]):
                raise OSError("%s is not on your own network, so it needs https" % self.host)
            headers = {"Authorization": "Bearer " + self.token, "Accept": "application/json", "User-Agent": "enriched-gravity"}
            if body is not None:
                headers["Content-Type"] = "application/json"
            link.request(method, path, None if body is None else json.dumps(body).encode(), headers)
            link.sock.settimeout(max(0.1, end - time.monotonic()))
            answer = link.getresponse()
            if answer.status not in (200, 201):
                self.refused = self.refused or answer.status in (401, 403)
                raise OSError({401: "it does not accept the token", 403: "it has shut this computer out", 404: "there is no such thing there"}.get(answer.status, "it answered with HTTP %d" % answer.status))
            parts, size = [], 0
            while True:
                part = answer.read1(65536)
                if not part:
                    break
                size += len(part)
                if size > LARGEST or time.monotonic() > end:
                    raise OSError("its answer is too long, or takes too long")
                parts.append(part)
            if answer.length:
                raise OSError("its answer was cut off")
            date = email.utils.parsedate_to_datetime(answer.headers["Date"]).timestamp() if answer.headers["Date"] else 0
            return json.loads(b"".join(parts).decode()), date
        except (http.client.HTTPException, TypeError, RecursionError) as e:
            raise OSError("this is not Home Assistant (%s)" % type(e).__name__)
        finally:
            link.close()

    def begin(self):
        with self.lock:
            self.number += 1
            return self.number

    def take(self, state, now, number):
        """One state. `number` says when it was asked for: an answer that was overtaken by a later one is dropped."""
        topic = PREFIX + state["entity_id"]
        if topic not in self.wanted:
            return
        reported = max(seconds(state.get(k)) for k in ("last_reported", "last_updated"))
        age = now - reported
        word = state["state"]
        there = isinstance(word, str) and word not in ("unavailable", "unknown") and reported > 0 and now > 0 and age > -60
        mark = (word, state.get("last_reported"), state.get("last_updated"))
        with self.lock:
            before = self.told.get(topic, (0, None))
            if number < before[0]:
                return
            self.told[topic] = (number, mark)
            self.messages[topic] = (json.dumps({"state": word, "available": there}).encode(), self.clock_ms() - int(max(0, age if there else 0) * 1000), False)
            if mark != before[1]:
                self.counts[topic] = self.counts.get(topic, 0) + 1

    def look(self):
        number = self.begin()
        states, now = self.ask("GET", "/api/states", ANSWER_SECONDS)
        if not isinstance(states, list):
            raise OSError("this is not Home Assistant")
        here = set()
        for state in states:
            if not isinstance(state, dict) or not isinstance(state.get("entity_id"), str) or not ENTITY.fullmatch(state["entity_id"]):
                continue
            here.add(PREFIX + state["entity_id"])
            self.take(state, now, number)
            self.learn(state)
        with self.lock:
            for topic in self.wanted - here:  # removed, or Home Assistant is still starting
                if number >= self.told.get(topic, (0,))[0]:
                    self.messages.pop(topic, None)
                    self.told[topic] = (number, None)

    def learn(self, state):
        """What it is. While it is away, some of that is missing, so what was known stays."""
        entity_id, attributes = state["entity_id"], state.get("attributes")
        if not isinstance(attributes, dict) or (entity_id in self.about and state.get("state") in ("unavailable", "unknown")):
            return
        found = describe(entity_id, attributes)
        if found == self.about.get(entity_id) or (entity_id not in self.about and len(self.about) >= MOST):
            return
        with self.lock:
            if found:
                self.about[entity_id] = found
            else:
                self.about.pop(entity_id, None)
        self.news = True

    def follow(self, topic, wanted):
        end = time.monotonic() + FOLLOW_SECONDS
        while time.monotonic() < end and not self.closing.is_set():
            number = self.begin()
            try:
                state, now = self.ask("GET", "/api/states/" + self.entity_of(topic), 1)
                if isinstance(state, dict) and PREFIX + str(state.get("entity_id")) == topic:
                    self.take(state, now, number)
                    if state.get("state") == wanted:
                        return
            except (OSError, ValueError, KeyError):
                pass  # the thread below says what is wrong
            time.sleep(0.15)

    def say(self, line):
        try:
            self.log(line)
        except Exception:
            pass  # nobody is reading

    def run(self):
        pause, told = 1, None
        while not self.closing.is_set():
            self.soon.clear()
            self.refused = False
            try:
                self.look()
                self.answered = time.monotonic()
                if not self.ready.is_set():
                    self.ready.set()
                    self.say("[home assistant] connected to %s" % self.host)
                pause, told = 1, None
                self.soon.wait(EVERY_SECONDS)
                self.closing.wait(0.1)  # several drivers may begin at once
            except Exception as e:  # whatever it was: without this thread, nothing could be switched off again
                self.problem = short(str(e) or type(e).__name__, 200)
                self.ready.clear()
                with self.lock:
                    self.messages.clear()
                if self.problem != told and not self.closing.is_set():
                    self.say("[home assistant] no connection: %s" % self.problem)
                told = self.problem
                self.closing.wait(WRONG_TOKEN_SECONDS if self.refused else pause)
                pause = min(30, pause * 2)


class Network(Topics):
    """What drivers get: MQTT, Home Assistant or both, told apart by the name of the topic."""

    def __init__(self, mqtt=None, home_assistant=None):
        super().__init__(lambda: int(time.monotonic() * 1000))
        self.both = mqtt, home_assistant

    def of(self, topic):
        client = self.both[topic.startswith(PREFIX)]
        if client is None:
            raise OSError("devices.json does not say where %s is: see DEVICES.md" % ("Home Assistant" if topic.startswith(PREFIX) else "the MQTT server"))
        return client

    def last(self, topic):
        return self.of(topic).last(topic)

    def count(self, topic):
        return self.of(topic).count(topic)

    def subscribe(self, topic):
        self.of(topic).subscribe(topic)

    def publish(self, topic, payload):
        self.of(topic).publish(topic, payload)

    def wait(self, seconds):
        end = time.monotonic() + seconds
        return all([client.wait(max(0, end - time.monotonic())) for client in self.both if client])
