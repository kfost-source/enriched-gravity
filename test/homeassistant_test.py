# SPDX-License-Identifier: AGPL-3.0-or-later
"""Home Assistant as a source, against a small pretend one on this computer."""
import contextlib
import datetime
import http.server
import importlib.util
import io
import json
import os
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import unittest.mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "hardware"))
sys.dont_write_bytecode = True

import devices  # noqa: E402
import eg_homeassistant as ha  # noqa: E402
import eg_io  # noqa: E402
import home  # noqa: E402

TOKEN = "a-secret.token_1"
TOKEN_FILE = "homeassistant-token.txt"
DAY = 86400


class Pretend:
    """Just enough of Home Assistant's REST interface. Written apart from the client, from its documentation."""

    def __init__(self):
        self.token, self.states, self.asked, self.calls, self.running = TOKEN, {}, [], [], "RUNNING"
        self.obeys, self.slow, self.instead, self.ahead, self.late, self.dated = True, 0, None, 0, 0, True
        self.trickle, self.ends = None, False
        self.set("zone.home", "0", age=30 * DAY)
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def answer(self, status, body, headers=()):
                raw = body if isinstance(body, bytes) else json.dumps(body).encode()
                self.send_response(status)
                for item in headers:
                    self.send_header(*item)
                if not any(name == "Content-Length" for name, _ in headers):
                    self.send_header("Content-Length", str(len(raw)))
                else:
                    self.close_connection = True
                if outer.ends:
                    self.send_header("Connection", "close")
                self.end_headers()
                with contextlib.suppress(OSError):
                    self.wfile.write(raw)

            def send_header(self, name, value):
                if name != "Date" or outer.dated:
                    super().send_header(name, value)

            def date_time_string(self, timestamp=None):
                return super().date_time_string(time.time() + outer.ahead)

            def handle_one(self):
                outer.asked.append((self.command, self.path))
                self.close_connection = self.close_connection or outer.ends
                if outer.trickle is not None:
                    self.close_connection = True
                    with contextlib.suppress(OSError):
                        for i in range(400):
                            self.wfile.write(outer.trickle if not i else b"x")
                            time.sleep(0.1)
                    return None
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                if self.headers["Authorization"] != "Bearer " + outer.token:
                    return self.answer(401, {"message": "401: Unauthorized"})
                if outer.instead:
                    return self.answer(*outer.instead)
                if self.command == "POST":
                    _, _, _, domain, service = self.path.split("/")
                    entity = json.loads(body)["entity_id"]
                    outer.calls.append((domain, service, entity))
                    if outer.obeys:
                        timer = threading.Timer(outer.late, outer.set, (entity, service[5:]))
                        timer.start()
                        if not outer.late:
                            timer.join()
                    time.sleep(outer.slow)
                    return self.answer(200, [])
                if self.path == "/api/config":
                    return self.answer(200, {"state": outer.running, "version": "2026.12.3"})
                if self.path == "/api/states":
                    return self.answer(200, list(outer.states.values()))
                state = outer.states.get(self.path[len("/api/states/"):])
                return self.answer(200, state) if state else self.answer(404, {"message": "Entity not found."})

            do_GET = do_POST = handle_one

            def log_message(self, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.url = "http://127.0.0.1:%d" % self.server.server_port
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def stamp(self, age):
        return datetime.datetime.fromtimestamp(time.time() + self.ahead - age, datetime.timezone.utc).isoformat()

    def set(self, entity, state, age=0, **attributes):
        at = self.stamp(age)
        self.states[entity] = {"entity_id": entity, "state": state, "attributes": attributes or self.states.get(entity, {}).get("attributes", {}),
                               "last_changed": at, "last_reported": at, "last_updated": at, "context": {}}

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def until(check, seconds=10):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        with contextlib.suppress(OSError, ValueError, KeyError):
            if check():
                return True
        time.sleep(0.02)
    return False


class WithPretend(unittest.TestCase):
    def setUp(self):
        self.there, self.said = Pretend(), []
        self.addCleanup(self.there.close)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = folder.name
        ha.save_token(os.path.join(self.folder, TOKEN_FILE), TOKEN)
        self.settings = {"url": self.there.url, "token_file": TOKEN_FILE, "id": "0a1b2c"}
        self.patch(ha, "ROUND_SECONDS", 0.1)
        self.patch(ha, "LOOK_SECONDS", 0.3)
        self.patch(ha, "SILENT_SECONDS", 1)

    def patch(self, where, name, value):
        patch = unittest.mock.patch.object(where, name, value)
        patch.start()
        self.addCleanup(patch.stop)

    def source(self):
        source = ha.start(self.settings, self.folder, self.said.append)
        self.addCleanup(source.close)
        return source

    def ready(self):
        source = self.source()
        self.assertTrue(until(lambda: source.results() is not None), source.problem)
        return source

    def tank(self, state="19.5", age=0, steady=True, **more):
        """`steady`: it had reported this state for an hour already."""
        self.there.set("sensor.tank", state, age, **{"unit_of_measurement": "°C", "device_class": "temperature", "friendly_name": "Tank", **more})
        if steady:
            self.there.states["sensor.tank"]["last_changed"] = self.there.stamp(age + 3600)


class Readings(WithPretend):
    def test_what_is_offered(self):
        self.tank()
        self.there.set("sensor.phone", "80", unit_of_measurement="%", device_class="battery", friendly_name="A phone")
        self.there.set("binary_sensor.door", "on", friendly_name="Door", device_class="door")
        self.there.set("switch.pump", "off", friendly_name="Pump")
        self.there.set("sensor.words", "sunny", friendly_name="Weather")
        self.there.set("light.lamp", "off", assumed_state=True)
        self.there.states["odd"] = {"entity_id": "../../x", "attributes": {}}
        self.there.states["odd2"] = {"entity_id": "sensor.a", "attributes": 5}
        self.there.states["odd3"] = {"entity_id": "sensor.b", "attributes": {"state_class": "x", "device_class": ["x"], "friendly_name": "\x1b[2J"}}
        source = self.source()
        listed = []
        self.assertTrue(until(lambda: listed.extend(source.results() or ()) or listed))
        self.assertEqual([(f["name"], f["label"], f["unit"], f["type"], f["output"]) for f in listed], [
            ("homeassistant:0a1b2c:binary_sensor.door", "Door", "", "boolean", False), ("homeassistant:0a1b2c:sensor.tank", "Tank", "°C", "number", False),
            ("homeassistant:0a1b2c:sensor.b", "?[2J", "", "number", False), ("homeassistant:0a1b2c:sensor.phone", "A phone", "%", "number", False)])
        self.assertEqual([(f.get("class"), f["device"]) for f in listed[:2]], [("door", "Home Assistant"), (None, "Home Assistant")])
        self.assertIsNone(source.results(), "nothing new")
        found = {f["name"]: f for f in ha.look(self.settings, self.folder)}
        self.assertEqual(found["homeassistant:switch.pump"]["settings"], {"entity": "switch.pump"})
        self.assertIn("only assumes", found["homeassistant:light.lamp"]["problem"])

    def test_readings_and_their_age(self):
        self.tank(age=75)
        self.there.set("binary_sensor.door", "on", age=3 * DAY)
        source = self.ready()
        value, age = source.value("homeassistant:0a1b2c:sensor.tank")
        self.assertEqual(value, 19.5)
        self.assertTrue(74 <= age <= 80, age)
        value, age = source.value("homeassistant:0a1b2c:binary_sensor.door")
        self.assertIs(value, True)
        self.assertGreaterEqual(age, 3 * DAY - 1)
        self.tank("20.25")
        self.assertTrue(until(lambda: source.value("homeassistant:0a1b2c:sensor.tank")[0] == 20.25))
        self.assertLess(source.value("homeassistant:0a1b2c:sensor.tank")[1], 3)
        self.assertIn(("GET", "/api/states/sensor.tank"), self.there.asked)
        for word in ("unavailable", "unknown", "warm", "", "nan", None, ["on"], True):
            self.tank(word)
            with self.subTest(word):
                self.assertTrue(until(lambda: self.fails(source, "homeassistant:0a1b2c:sensor.tank")))
        self.tank("21")
        self.assertTrue(until(lambda: source.value("homeassistant:0a1b2c:sensor.tank")[0] == 21))
        del self.there.states["sensor.tank"]
        self.assertTrue(until(lambda: self.fails(source, "homeassistant:0a1b2c:sensor.tank")))
        self.assertRaises(KeyError, source.value, "homeassistant:0a1b2c:switch.none")

    def fails(self, source, name):
        try:
            source.value(name)
        except (OSError, ValueError, KeyError):
            return True

    def test_the_age_goes_on_while_nobody_answers(self):
        self.tank()
        source = self.ready()
        name = "homeassistant:0a1b2c:sensor.tank"
        inside = "homeassistant:sensor.tank"
        begin = source.heard[inside][:3]
        source.closing.set()
        time.sleep(0.6)
        source.heard[inside] = begin + (5, time.monotonic() - 20, time.time() - 20)
        self.assertGreaterEqual(source.value(name)[1], 25)
        source.heard[inside] = begin + (5, time.monotonic(), time.time() - 100)
        self.assertTrue(self.fails(source, name), "the computer has slept")

    def test_a_state_that_appeared_just_before_has_no_age_until_the_next_report(self):
        """It may have come from memory when an integration was loaded again."""
        self.tank(age=5, steady=False)
        source, name = self.ready(), "homeassistant:0a1b2c:sensor.tank"
        for _ in range(3):
            self.assertEqual(source.value(name), (19.5, None))
            time.sleep(0.3)
        self.there.states["sensor.tank"]["last_reported"] = self.there.stamp(0)
        self.assertTrue(until(lambda: source.value(name)[1] is not None))
        self.assertLess(source.value(name)[1], 3)

    def test_the_same_after_nobody_could_look_for_a_while(self):
        self.tank()
        source, name = self.ready(), "homeassistant:0a1b2c:sensor.tank"
        self.assertIsNotNone(source.value(name)[1])
        self.there.instead = (500, {})
        self.assertTrue(until(lambda: self.fails(source, name)))
        self.tank("20", steady=False)  # another state than before, from memory
        self.there.instead = None
        self.assertTrue(until(lambda: source.value(name)[0] == 20))
        for _ in range(3):
            self.assertEqual(source.value(name), (20, None))
            time.sleep(0.3)
        self.there.states["sensor.tank"]["last_reported"] = self.there.stamp(0)
        self.assertTrue(until(lambda: source.value(name)[1] is not None))
        self.tank("21", steady=False)  # while it is looked at, a new state is a new reading
        self.assertTrue(until(lambda: source.value(name)[0] == 21))
        self.assertIsNotNone(source.value(name)[1])

    def test_what_comes_from_its_memory_has_no_age(self):
        self.tank(steady=False)
        self.there.set("zone.home", "0", age=60)  # it started a minute ago
        source = self.ready()
        self.assertEqual(source.value("homeassistant:0a1b2c:sensor.tank"), (19.5, None))
        self.there.set("zone.home", "0", age=ha.MEMORY_SECONDS + 5)
        self.tank("20")
        self.assertTrue(until(lambda: source.value("homeassistant:0a1b2c:sensor.tank")[1] is not None))

    def test_the_first_state_after_being_away_has_no_age(self):
        self.tank()
        self.comes_back(self.ready())

    def test_the_same_when_all_are_asked_for_at_once(self):
        self.tank()
        self.patch(ha, "SINGLE", 0)
        self.comes_back(self.ready())

    def comes_back(self, source):
        name = "homeassistant:0a1b2c:sensor.tank"
        self.assertIsNotNone(source.value(name)[1])
        for away in ("unavailable", None):
            if away:
                self.tank(away)
            else:
                del self.there.states["sensor.tank"]
            self.assertTrue(until(lambda: self.fails(source, name)))
            self.tank("5")
            self.assertTrue(until(lambda: source.value(name)[0] == 5))
            time.sleep(0.5)
            self.assertIsNone(source.value(name)[1])
            self.there.states["sensor.tank"]["last_reported"] = self.there.stamp(0)
            self.assertTrue(until(lambda: source.value(name)[1] is not None))

    def test_a_state_that_changed_unseen_counts_as_old_as_before(self):
        """Away and back between two looks: the same state, but "changed" again."""
        self.tank(age=500)
        source, name = self.ready(), "homeassistant:0a1b2c:sensor.tank"
        self.assertGreaterEqual(source.value(name)[1], 498)
        self.tank()
        self.assertTrue(until(lambda: source.before["homeassistant:sensor.tank"].flaps == 1))
        time.sleep(0.5)
        self.assertGreaterEqual(source.value(name)[1], 498)
        self.tank()  # once more
        self.assertTrue(until(lambda: source.before["homeassistant:sensor.tank"].flaps == 2))
        self.assertGreaterEqual(source.value(name)[1], 498)
        self.there.states["sensor.tank"]["last_reported"] = self.there.stamp(0)  # another report: the device is there
        self.assertTrue(until(lambda: source.value(name)[1] < 5))
        for _ in range(30):  # one that goes to and fro all the time
            self.tank()
            time.sleep(0.05)
            self.assertLess(source.value(name)[1], 5)

    def test_ages_by_hand(self):
        """Without waiting: `look` is one answer of Home Assistant. Its time starts at 0, the clock here at `ran`."""
        source, f = self.ready(), {"name": "homeassistant:sensor.x", "type": "number", "unit": "W"}
        source.closing.set()
        time.sleep(0.6)
        source.known_from = 600
        text = lambda at: datetime.datetime.fromtimestamp(at, datetime.timezone.utc).isoformat()

        def look(now, ran, changed, said, word="5"):
            return source.hear(f, {"entity_id": "sensor.x", "state": word, "last_changed": text(changed), "last_reported": text(said)}, now, ran, 0)[3]
        self.assertEqual([look(540, 40, 1, 1), look(660, 160, 659, 659), look(665, 165, 659, 659)], [None] * 3, "from memory, then away for a moment")
        self.assertEqual(look(670, 170, 659, 669), 1, "reported again")
        self.assertEqual(look(29470, 175, 29469, 29469), 28801, "this computer slept, and the device was away for a moment")
        self.assertEqual([look(29480, 185, 29479, 29479), look(29485, 190, 29479, 29479)], [28811, 28816], "twice")
        self.assertEqual(look(29490, 195, 29489, 29489, "6"), 1)
        self.assertEqual([look(29500 + 5 * i, 205 + 5 * i, 29500 + 5 * i, 29500 + 5 * i, "6") for i in range(5)], [11, 16, 0, 0, 0], "to and fro")
        source.before.clear()
        self.assertEqual([look(5000, 0, 1400, 1400), look(3205, 5, 1400, 1400)], [3600, 3605], "its clock went back by half an hour")
        self.assertEqual(look(3310, 110, 3309, 3309), 3710, "and the device was away for a moment")
        source.before.clear()
        self.assertEqual([look(5000, 0, 4999, 4999, "unavailable"), look(5005, 5, 5004, 5004), look(5010, 10, 5009, 5009), look(5015, 15, 5009, 5009)], [None] * 4,
                         "away, from memory, and away again for a moment")
        self.assertEqual(look(5020, 20, 5009, 5019), 1)
        source.before.clear()
        self.assertEqual([look(9000 + 5 * i, 5 * i, 8000 + i, 8000 + i, "7") for i in range(3)], [1000, 1005, 1010], "to and fro twice")
        source.gap = True
        self.assertEqual(look(10000, 1000, 9990, 9990, "7"), None, "once more, while nobody looked")
        source.gap = False
        self.assertEqual([look(10005, 1005, 9990, 9990, "7"), look(10010, 1010, 9990, 10009, "7")], [None, 1])

    def test_after_sleep_everything_is_looked_at_again(self):
        self.tank()
        self.patch(ha, "LOOK_SECONDS", 60)
        source, name = self.ready(), "homeassistant:0a1b2c:sensor.tank"
        self.assertIsNotNone(source.value(name)[1])
        self.there.set("zone.home", "0", age=60)  # Home Assistant started anew meanwhile
        self.there.states["sensor.tank"]["last_changed"] = self.there.stamp(0)
        source.listed = (source.listed[0], source.listed[1] - 100)  # only one of the clocks went on
        self.assertTrue(until(lambda: source.value(name)[1] is None))

    def test_answers_that_trickle_in_end(self):
        self.tank()
        self.patch(ha, "LOOK_LIMIT", 1)
        source, name = self.ready(), "homeassistant:0a1b2c:sensor.tank"
        for more in (b"", b"Connection: close\r\n"):
            self.there.trickle = b"HTTP/1.1 200 OK\r\nContent-Length: 9000\r\n" + more + b"\r\n"
            self.assertTrue(until(lambda: self.fails(source, name) and "too long to answer" in source.problem))
            self.there.trickle = None
            self.assertTrue(until(lambda: source.value(name)[0] == 19.5))

    def test_a_server_that_ends_the_connection_after_each_answer(self):
        self.tank()
        self.there.ends = True
        source = self.ready()
        self.assertEqual(source.value("homeassistant:0a1b2c:sensor.tank")[0], 19.5)
        self.tank("20")
        self.assertTrue(until(lambda: source.value("homeassistant:0a1b2c:sensor.tank")[0] == 20))

    def test_while_it_starts_nothing_counts(self):
        self.tank()
        source = self.ready()
        before = source.found
        self.there.running = "NOT_RUNNING"
        self.there.states.clear()
        self.assertTrue(until(lambda: self.fails(source, "homeassistant:0a1b2c:sensor.tank")))
        self.assertIn("still starting", source.problem)
        self.assertEqual(source.found, before, "nothing is taken off the list meanwhile")

    def test_its_own_clock_counts(self):
        self.there.ahead = -40 * DAY
        self.there.set("zone.home", "0", age=30 * DAY)
        self.tank(age=50)
        source = self.ready()
        name = "homeassistant:0a1b2c:sensor.tank"
        self.assertTrue(48 <= source.value(name)[1] <= 56)
        self.there.ahead -= DAY  # it goes back
        self.assertTrue(until(lambda: source.value(name)[1] is None))
        self.there.ahead += DAY
        self.assertTrue(until(lambda: source.value(name)[1] is not None))
        self.tank("20")
        self.assertTrue(until(lambda: source.value(name) == (20, None) or source.value(name)[0] == 20 and source.value(name)[1] < 3))
        first = time.monotonic()
        self.there.ahead -= 2  # a small step back, and the old report must not be new again
        time.sleep(1.5)
        self.assertGreaterEqual(source.value(name)[1], time.monotonic() - first - 0.5)
        self.there.dated = False
        self.assertTrue(until(lambda: source.value(name)[1] is None))
        self.there.dated = True
        self.there.states["sensor.tank"]["last_reported"] = "yesterday"
        self.assertTrue(until(lambda: source.value(name)[1] is None))
        del self.there.states["sensor.tank"]["last_reported"]
        self.assertTrue(until(lambda: source.value(name)[1] is not None), "older versions only have last_updated")

    def test_a_new_unit_waits_until_the_hub_knows(self):
        self.tank()
        source, name = self.ready(), "homeassistant:0a1b2c:sensor.tank"
        self.tank("67", unit_of_measurement="°F")
        self.assertTrue(until(lambda: self.fails(source, name)))
        self.assertTrue(until(lambda: [f for f in source.results() or () if f["unit"] == "°F"]))
        self.assertEqual(source.value(name)[0], 67)

    def test_a_device_that_is_away_stays_in_the_list(self):
        self.tank()
        source = self.ready()
        self.there.states["sensor.tank"].update(state="unavailable", attributes={})
        time.sleep(0.8)
        self.assertIsNone(source.results())
        del self.there.states["sensor.tank"]
        self.assertTrue(until(lambda: source.results() == []))

    def test_a_lost_connection_ends_every_reading_and_comes_back(self):
        self.tank()
        source, name = self.ready(), "homeassistant:0a1b2c:sensor.tank"
        for instead in ((500, {}), (200, b"[" * 100_000), (200, b"<html>"), (200, []), (200, b"\xff"), (404, {}), (200, b"{}", [("Content-Length", "50")]), (200, b"[1]", [("Transfer-Encoding", "chunked")])):
            self.there.instead = instead
            with self.subTest(str(instead)[:60]):
                self.assertTrue(until(lambda: self.fails(source, name)))
                self.there.instead = None
                self.assertTrue(until(lambda: source.value(name)[0] == 19.5))
        self.patch(ha, "LARGEST", 1000)
        self.tank("1", friendly_name="x" * 2000)
        self.assertTrue(until(lambda: self.fails(source, name)))
        self.assertTrue(any("too long" in line for line in self.said))

    def test_many_are_asked_for_at_once(self):
        for i in range(30):
            self.there.set("sensor.s%d" % i, str(i), unit_of_measurement="W", device_class="power")
        self.patch(ha, "LOOK_SECONDS", 60)
        source = self.ready()
        for i in range(30):
            source.value("homeassistant:0a1b2c:sensor.s%d" % i)
        time.sleep(0.5)
        self.there.asked.clear()
        self.there.set("sensor.s29", "77")
        self.assertTrue(until(lambda: source.value("homeassistant:0a1b2c:sensor.s29")[0] == 77))
        self.assertLessEqual({path for _, path in self.there.asked}, {"/api/states", "/api/config"})


class Trust(WithPretend):
    def test_a_wrong_token_is_not_tried_again_and_again(self):
        self.there.token = "another"
        source = self.source()
        self.assertTrue(until(lambda: "token" in source.problem))
        time.sleep(0.6)
        self.assertEqual(len(self.there.asked), 1, "it warns its owner about each try")
        self.assertEqual(len(self.said), 1)
        self.assertNotIn(TOKEN, str(self.said))

    def test_the_token_goes_nowhere_else(self):
        other = Pretend()
        self.addCleanup(other.close)
        self.there.instead = (307, {}, [("Location", other.url + "/api/config")])
        source = self.source()
        self.assertTrue(until(lambda: "another address" in source.problem))
        self.there.instead = None
        with unittest.mock.patch.dict(os.environ, {"http_proxy": other.url, "no_proxy": ""}):
            self.assertTrue(until(lambda: source.results() is not None))
        self.assertEqual(other.asked, [])

    def test_without_encryption_only_at_home(self):
        self.patch(ha, "at_home", lambda address: False)
        source = self.source()
        self.assertTrue(until(lambda: "https" in source.problem))
        self.assertEqual(self.there.asked, [])

    def test_a_connection_that_ends_is_not_made_again_unseen(self):
        with ha.Server(self.settings, self.folder).connection(5) as connection:
            connection.http.close()
            self.patch(ha, "at_home", lambda address: False)
            self.assertRaisesRegex(OSError, "https", connection.ask, "/api/config")
        self.assertEqual(self.there.asked, [])

    def test_settings_with_mistakes(self):
        good = {"url": "http://ha.local:8123", "token_file": "t", "id": "0a1b2c"}
        self.assertEqual(ha.check_settings(good), good)
        for change in ({"url": "ha.local"}, {"url": "ftp://ha.local"}, {"url": "http://"}, {"url": "http://a:b@ha.local"}, {"url": "http://ha.local/lovelace"}, {"url": "http://ha.local:x"},
                       {"url": "http://ha.local\r\nX: y"}, {"url": "http://ha.local?x"}, {"url": 5}, {"token": "x"}, {"token_file": ""}, {"ca_file": "x"}):
            with self.subTest(change), self.assertRaises(ValueError):
                ha.check_settings({**good, **change})
        for wrong in (None, [], {}):
            self.assertRaises(ValueError, ha.check_settings, wrong)
        for typed, url in (("homeassistant.local", "http://homeassistant.local:8123"), ("10.0.0.2:80", "http://10.0.0.2:80"), ("fd12::1", "http://[fd12::1]:8123"),
                           ("http://ha.local:8123/lovelace/0", "http://ha.local:8123"), ("https://ha.example.org/", "https://ha.example.org")):
            self.assertEqual(ha.address_from(typed), url)
        for wrong in ("ftp://x", "a b", "http://a:b@c", "x:99999", "http://"):
            self.assertRaises(ValueError, ha.address_from, wrong)
        for text in ("", "two words", "a\nb", "é"):
            ha.save_token(os.path.join(self.folder, "bad"), text)
            with self.subTest(text), self.assertRaises(ValueError) as raised:
                ha.Server(dict(self.settings, token_file="bad"), self.folder)
            self.assertNotIn(text or "?", str(raised.exception))
        if os.name == "posix":
            os.chmod(os.path.join(self.folder, TOKEN_FILE), 0o644)
            self.assertRaisesRegex(ValueError, "read by others", ha.Server, self.settings, self.folder)

    def test_the_questions(self):
        self.tank()
        self.there.set("switch.pump", "off")
        os.unlink(os.path.join(self.folder, TOKEN_FILE))
        with socket.create_server(("127.0.0.1", 0)) as free:
            closed = free.getsockname()[1]
        answers, tokens = "127.0.0.1:%d\n%s/lovelace/0\n%s\n" % (closed, self.there.url, self.there.url), ["wrong", TOKEN]
        out = io.StringIO()
        with unittest.mock.patch("sys.stdin", io.StringIO(answers)), unittest.mock.patch.object(ha.getpass, "getpass", lambda text: tokens.pop(0)), contextlib.redirect_stdout(out):
            settings = ha.set_up(self.folder, home.ask, None)
        self.assertEqual(settings, {"url": self.there.url, "id": settings["id"], "token_file": "homeassistant-token-%s.txt" % settings["id"]})
        self.assertEqual(tokens, [], "no token is asked for before something answers there")
        said = out.getvalue()
        self.assertIn("Tank (°C)", said)
        self.assertIn("Switches found too: 1.", said)
        self.assertNotIn(TOKEN, said)
        path = os.path.join(self.folder, settings["token_file"])
        self.assertIn(settings["token_file"], said)
        self.settings = settings
        with open(path, encoding="utf-8") as fh:
            self.assertEqual(fh.read().strip(), TOKEN)
        if os.name == "posix":
            self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
        # A mistake later on leaves what works alone.
        answers = "127.0.0.1:%d\n%s/\nyes\n\nno\n" % (closed, self.there.url.replace("127.0.0.1", "localhost"))
        with unittest.mock.patch("sys.stdin", io.StringIO(answers)), unittest.mock.patch.object(ha.getpass, "getpass", lambda text: "wrong"), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(ha.set_up(self.folder, home.ask, self.settings), self.settings)
        self.assertEqual(ha.Server(self.settings, self.folder).token, TOKEN)
        with unittest.mock.patch("sys.stdin", io.StringIO(self.there.url + "\n")), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(ha.set_up(self.folder, home.ask, self.settings), self.settings, "the token that is there still works")
        with unittest.mock.patch("sys.stdin", io.StringIO("\n")), contextlib.redirect_stdout(io.StringIO()):
            self.assertIsNone(ha.set_up(self.folder, home.ask, None))
        with unittest.mock.patch("sys.stdin", io.StringIO("\nyes\n")), contextlib.redirect_stdout(io.StringIO()):
            self.assertIsNone(ha.set_up(self.folder, home.ask, self.settings), "it can be removed")
            self.assertIn(path, sys.stdout.getvalue(), "it says where the token still is")

    def set_up(self, answers, old):
        """What the questions come to, with a new token, kept the way home.py keeps it."""
        with unittest.mock.patch("sys.stdin", io.StringIO(answers)), unittest.mock.patch.object(ha.getpass, "getpass", lambda text: self.there.token), contextlib.redirect_stdout(io.StringIO()):
            return json.loads(json.dumps(ha.check_settings(ha.set_up(self.folder, home.ask, old))))

    def test_another_home_assistant_never_gets_the_names_of_the_one_before(self):
        self.tank()
        first, other = self.settings, self.there.url.replace("127.0.0.1", "localhost")
        moved = self.set_up(other + "\nyes\n", first)
        self.assertEqual((moved["url"], moved["id"]), (other, first["id"]), "it keeps its names when it moves")
        second = self.set_up(other + "\nno\n", first)
        again = self.set_up(self.there.url + "\n", None)  # home.json was deleted or damaged
        self.assertEqual(len({first["id"], second["id"], again["id"]}), 3)
        # The same address and token, so nothing is asked.
        self.assertEqual(self.set_up(self.there.url + "\n", first), first)

        name, picked = "homeassistant:%s:sensor.tank" % second["id"], []
        source = ha.start(second, self.folder, self.said.append)
        self.addCleanup(source.close)
        self.assertTrue(until(lambda: picked.extend(f["name"] for f in source.results() or ()) or picked))
        self.assertEqual(picked, [name])
        self.assertTrue(until(lambda: source.value(name)[0] == 19.5))
        for before in ("homeassistant:sensor.tank", "homeassistant:0a1b2c:sensor.tank"):
            self.assertRaises(ValueError, source.value, before)
        for wrong in ("", "ABCDEF", "abc", 5, None):
            self.assertRaises(ValueError, ha.check_settings, dict(first, id=wrong))

    @unittest.skipUnless(shutil.which("openssl"), "openssl makes the certificate")
    def test_a_certificate_of_your_own(self):
        self.tank()
        own, key = os.path.join(self.folder, "own.pem"), os.path.join(self.folder, "own.key")
        with open(os.path.join(self.folder, "own.cnf"), "w", encoding="utf-8") as fh:
            fh.write("[req]\ndistinguished_name=n\nx509_extensions=x\nprompt=no\n[n]\nCN=home\n[x]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:true\n")
        for name in ("other", "own"):
            subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-config", fh.name, "-keyout", key, "-out", os.path.join(self.folder, name + ".pem")],
                           check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(own, key)
        self.there.server.socket = context.wrap_socket(self.there.server.socket, server_side=True)
        url = self.there.url.replace("http:", "https:")
        kept = self.set_up("%s\n\n%s\nmissing.pem\n%s\nown.pem\n" % (url, url, url), None)
        self.assertEqual((kept["url"], kept["ca_file"]), (url, "own.pem"))
        self.assertEqual([f["label"] for f in ha.look(kept, self.folder)], ["Tank"])
        self.assertEqual(self.set_up(url + "\n", kept), kept)
        self.there.set("switch.pump", "off", friendly_name="Pump")
        out = os.path.join(self.folder, "devices.json")
        found = subprocess.run([sys.executable, os.path.join(HERE, "..", "hardware", "devices.py"), "find", url, "--token-file", kept["token_file"], "--ca-file", "own.pem", "--out", out],
                               input=b"all\n60\n", stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=dict(os.environ, PYTHONIOENCODING="utf-8"), timeout=60)
        self.assertEqual(found.returncode, 0, found.stdout.decode())
        with open(out, encoding="utf-8") as fh:
            self.assertEqual(json.load(fh)["io"]["homeassistant"]["ca_file"], "own.pem")
        self.assertRaisesRegex(ha.WrongFile, "own.cnf", ha.look, dict(kept, ca_file="own.cnf"), self.folder)
        # Later it has one that this computer accepts by itself, so the file is no longer needed.
        with unittest.mock.patch.dict(os.environ, SSL_CERT_FILE=own):
            for name in ("other.pem", "missing.pem", "own.cnf", "."):
                self.assertEqual(self.set_up(url + "\n", dict(kept, ca_file=name)), {k: v for k, v in kept.items() if k != "ca_file"})

    def test_a_token_goes_only_where_it_belongs(self):
        """devices.json may use the file of the token from before."""
        def kept(settings):
            with open(os.path.join(self.folder, settings["token_file"]), encoding="utf-8") as fh:
                return fh.read().strip()

        self.there.token = "another.token_2"  # at the same address, as after a new installation
        anew = self.set_up(self.there.url + "\nno\n", self.settings)
        moved = self.set_up(self.there.url.replace("127.0.0.1", "localhost") + "\nyes\n", self.settings)
        self.assertEqual([kept(self.settings), kept(anew), kept(moved)], [TOKEN, "another.token_2", "another.token_2"])
        self.assertRaises(ha.WrongToken, ha.look, {"url": self.there.url, "token_file": TOKEN_FILE}, self.folder)
        # A new token of the same one is for its switches too.
        self.assertEqual(self.set_up(self.there.url + "\nyes\n", self.settings), self.settings)
        self.assertEqual(kept(self.settings), "another.token_2")


class Switching(WithPretend):
    def setUp(self):
        super().setUp()
        self.there.set("switch.pump", "off", friendly_name="Pump")

    def pump(self):
        spec = importlib.util.spec_from_file_location("ha_switch", os.path.join(HERE, "..", "hardware", "drivers", "homeassistant_switch", "driver.py"))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        access = eg_io.NetworkIO(None, ha.Switches(self.settings, self.folder))
        return module.Driver({"entity": "switch.pump", "safe_on": False}, access)

    def test_it_counts_only_what_is_reported(self):
        self.there.set("switch.pump", "on")
        pump = self.pump()
        self.assertEqual(self.there.calls, [("switch", "turn_off", "switch.pump")], "it begins safe")
        pump.write("on", True)
        self.assertEqual(pump.state(), {"on": True})
        pump.safe()
        self.assertEqual(pump.state(), {"on": False})
        self.there.late = 0.8
        pump.write("on", True)
        self.there.late, self.there.obeys = 0, False
        self.assertRaisesRegex(OSError, "did not switch", pump.safe)

    def test_an_old_report_does_not_confirm_after_a_doubt(self):
        pump = self.pump()
        self.there.obeys = False
        self.assertRaises(OSError, pump.write, "on", True)  # perhaps still on its way
        self.assertRaisesRegex(OSError, "not confirmed", pump.safe)
        self.there.states["switch.pump"]["last_reported"] = self.there.stamp(0)
        self.assertRaisesRegex(OSError, "not confirmed", pump.safe)  # it said so before the command
        self.there.obeys = True
        pump.safe()

    def test_without_a_look_before_the_command_a_later_report_confirms(self):
        pump = self.pump()
        self.there.obeys = False
        self.assertRaises(OSError, pump.write, "on", True)
        self.there.obeys = True
        real, times = pump.home.state, []

        def state(seconds):
            times.append(seconds)
            if len(times) == 1:
                raise OSError("slow")
            if len(times) == 3:
                self.there.states["switch.pump"]["last_reported"] = self.there.stamp(0)
            return real(seconds)
        pump.home.state = state
        pump.safe()
        self.assertEqual(len(times), 3)

    def test_a_call_that_hangs_ends(self):
        pump = self.pump()
        self.there.slow, self.there.obeys = 6, False
        begun = time.monotonic()
        self.assertRaises(OSError, pump.write, "on", True)
        self.assertLess(time.monotonic() - begun, 8)

    def test_answers_that_trickle_in_do_not_keep_it_on(self):
        pump = self.pump()
        pump.write("on", True)
        for start in (b"HTTP/1.1 200 OK\r\nContent-Length: 9000\r\n\r\n", b"HTTP/1.0 200 OK\r\n\r\n", b"HTTP/1.1 200 OK\r\nX: ", b""):
            self.there.trickle = start
            begun = time.monotonic()
            self.assertRaises(OSError, pump.safe)
            self.assertLess(time.monotonic() - begun, 8)
        self.there.trickle = None
        pump.safe()
        self.assertEqual(self.there.states["switch.pump"]["state"], "off")

    def test_a_refusal_does_not_keep_it_on(self):
        pump = self.pump()
        pump.write("on", True)
        self.there.instead = (401, {})
        self.assertRaisesRegex(OSError, "does not allow", pump.safe)
        self.there.instead = None
        pump.safe()
        self.assertEqual(self.there.states["switch.pump"]["state"], "off")

    def test_a_name_that_is_slow_to_look_up(self):
        real, wait = socket.getaddrinfo, threading.Event()
        self.addCleanup(wait.set)
        self.patch(ha.socket, "getaddrinfo", lambda *args: (wait.wait(20), real(*args))[1])
        switches = ha.Switches(self.settings, self.folder)
        begun = time.monotonic()
        self.assertRaisesRegex(OSError, "not found", switches.state, "switch.pump", 2)  # not less: a busy computer may stand still for a while
        self.assertLess(time.monotonic() - begun, 10)
        wait.set()
        self.assertEqual(switches.state("switch.pump")[0], "off")

    def test_one_connection_is_used_again_and_a_dead_one_is_replaced(self):
        switches = ha.Switches(self.settings, self.folder)
        for _ in range(3):
            switches.state("switch.pump", 3)
        self.assertEqual([path for _, path in self.there.asked].count("/api/config"), 1)
        socket.socket.shutdown(switches.idle[0].http.sock, socket.SHUT_RDWR)
        self.assertEqual(switches.state("switch.pump", 3)[0], "off")
        self.assertEqual([path for _, path in self.there.asked].count("/api/config"), 2, "it may have started anew")
        spare = switches.server.connection(5)
        spare.rest()
        switches.idle.insert(0, spare)
        self.there.instead = (502, {})  # a proxy, while Home Assistant starts
        self.assertRaises(OSError, switches.state, "switch.pump", 3)
        self.assertEqual(switches.idle, [], "the others are no better")
        self.there.instead, self.there.running = None, "STARTING"
        self.assertRaisesRegex(OSError, "starting", switches.state, "switch.pump", 3)

    def test_switched_on_by_somebody_else(self):
        pump = self.pump()
        self.there.set("switch.pump", "on")
        self.assertRaisesRegex(OSError, "something else", pump.state)
        self.assertEqual(pump.state(), {"on": False})

    def test_out_of_reach_is_never_off(self):
        pump = self.pump()
        for word in ("unavailable", "unknown", "", None):
            self.there.set("switch.pump", word)
            self.assertRaises(OSError, pump.state)
        self.there.set("switch.pump", "off", assumed_state=True)
        self.assertRaisesRegex(OSError, "assumes", pump.state)
        self.there.set("switch.pump", "off", friendly_name="Pump")
        self.there.ends = True  # a start ends every connection
        pump.state()
        self.there.running = "STARTING"
        self.assertRaisesRegex(OSError, "starting", pump.state)
        self.there.running = "RUNNING"
        self.there.states.clear()
        self.assertRaises(OSError, pump.state)

    def test_only_switches_can_be_switched(self):
        switches = ha.Switches(self.settings, self.folder)
        for entity in ("lock.door", "homeassistant.restart", "switch.a/../../x", "switch"):
            self.assertRaises(ValueError, switches.turn, entity, True)
        self.assertEqual(self.there.calls, [])

    def test_find_approve_and_connect(self):
        config = os.path.join(self.folder, "devices.json")
        program = [sys.executable, os.path.join(HERE, "..", "hardware", "devices.py")]
        env = dict(os.environ, PYTHONIOENCODING="utf-8")
        found = subprocess.run(program + ["find", self.there.url, "--token-file", TOKEN_FILE, "--out", config], input=b"all\n60\n", stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env, timeout=60)
        self.assertEqual(found.returncode, 0, found.stdout.decode())
        shown = subprocess.run(program + ["approve", config], input=b"yes\n", stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env, timeout=60)
        self.assertEqual(shown.returncode, 0, shown.stdout.decode())
        self.assertIn("switched over the network", shown.stdout.decode())
        self.assertNotIn(TOKEN, (found.stdout + shown.stdout).decode())
        connected = devices.connect(config, os.path.join(HERE, "..", "hardware", "drivers"))
        connected.apply("pump", 1)
        self.assertEqual(self.there.states["switch.pump"]["state"], "on")
        connected.safe()
        self.assertEqual(self.there.states["switch.pump"]["state"], "off")


if __name__ == "__main__":
    unittest.main()
