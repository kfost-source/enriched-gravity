# SPDX-License-Identifier: AGPL-3.0-or-later
"""Home Assistant: the connection, against a small pretend one on this computer, and what is found there."""
import contextlib
import datetime
import http.server
import importlib.util
import io
import json
import os
import sys
import tempfile
import threading
import time
import unittest
import unittest.mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "hardware"))
sys.path.insert(0, HERE)
sys.dont_write_bytecode = True

import eg_devices  # noqa: E402
import eg_ha  # noqa: E402
import eg_topics  # noqa: E402
import home  # noqa: E402
from mqtt_test import until  # noqa: E402

TOKEN = "a-secret.token_1"


class Pretend:
    """Just enough of Home Assistant's REST interface. Written apart from the client, from its documentation."""

    def __init__(self, token=TOKEN):
        self.token, self.states, self.asked, self.calls = token, {}, [], []
        self.obeys, self.slow, self.instead, self.ahead, self.late = True, 0, None, 0, 0
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def answer(self, status, body, headers=()):
                raw = body if isinstance(body, bytes) else json.dumps(body).encode()
                self.send_response(status)
                for item in headers:
                    self.send_header(*item)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                with contextlib.suppress(OSError):
                    self.wfile.write(raw)

            def date_time_string(self, timestamp=None):
                return super().date_time_string(time.time() + outer.ahead)

            def handle_one(self):
                outer.asked.append((self.command, self.path))
                if outer.instead:
                    return self.answer(*outer.instead)
                if self.headers["Authorization"] != "Bearer " + outer.token:
                    return self.answer(401, {"message": "401: Unauthorized"})
                if self.command == "POST":
                    body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                    _, _, _, domain, service = self.path.split("/")
                    outer.calls.append((domain, service, body["entity_id"]))
                    time.sleep(outer.slow)
                    if outer.obeys:
                        threading.Timer(outer.late, outer.set, (body["entity_id"], service[5:])).start()
                    return self.answer(200, [])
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

    def set(self, entity_id, state, age=0, **attributes):
        at = datetime.datetime.fromtimestamp(time.time() + self.ahead - age, datetime.timezone.utc).isoformat()
        attributes = attributes or self.states.get(entity_id, {}).get("attributes", {})
        self.states[entity_id] = {"entity_id": entity_id, "state": state, "attributes": attributes, "last_changed": at, "last_reported": at, "last_updated": at, "context": {}}

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def driver(name):
    spec = importlib.util.spec_from_file_location("driver_" + name, os.path.join(HERE, "..", "hardware", "drivers", name, "driver.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.Driver


class WithPretend(unittest.TestCase):
    def setUp(self):
        self.there = Pretend()
        self.addCleanup(self.there.close)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder, self.said = folder.name, []
        home.write_private(os.path.join(self.folder, "token.txt"), TOKEN + "\n")
        self.enterPatch(eg_ha, "EVERY_SECONDS", 0.2)

    def enterPatch(self, where, name, value):
        patch = unittest.mock.patch.object(where, name, value)
        patch.start()
        self.addCleanup(patch.stop)

    def client(self, ready=True):
        client = eg_ha.HomeAssistant({"url": self.there.url, "token_file": "token.txt"}, self.folder, self.said.append)
        self.addCleanup(client.close)
        if ready:
            self.assertTrue(client.wait(8), client.problem)
        return client

    def found(self, client, entity_id):
        return next(f for f in client.results() if f["name"] == "home-assistant:%s#state" % entity_id)

    def drive(self, client, entity_id):
        """The driver that was found for this entity, as devices.py would start it."""
        f = self.found(client, entity_id)
        with open(os.path.join(HERE, "..", "hardware", "drivers", f["driver"], "driver.json"), encoding="utf-8") as fh:
            settings = eg_devices.fill_settings(json.load(fh), f["settings"], "test")
        net = eg_ha.Network(None, client)
        access = unittest.mock.Mock(mqtt=lambda: eg_topics.Claimed(net, lambda topic: None), clock_ms=net.clock_ms, sleep=time.sleep)
        return driver(f["driver"])(settings, access)


class Readings(WithPretend):
    def test_numbers_and_contacts(self):
        self.there.set("sensor.tank", "19.5", unit_of_measurement="°C", friendly_name="Tank Temperature")
        self.there.set("binary_sensor.door", "on", device_class="door")
        client = self.client()
        tank, door = self.drive(client, "sensor.tank"), self.drive(client, "binary_sensor.door")
        self.assertTrue(until(lambda: tank.read() == {"value": 19.5} and door.read() == {"on": True}))
        self.there.set("sensor.tank", "20.25")
        self.assertTrue(until(lambda: tank.read() == {"value": 20.25}))
        for word in ("unavailable", "unknown", "warm", "", "nan", None, 5, ["on"]):
            self.there.set("sensor.tank", word)
            self.there.set("binary_sensor.door", word)
            time.sleep(0.5)
            with self.subTest(word), self.assertRaises((OSError, ValueError)):
                door.read()
            if word != 5:
                with self.subTest(word), self.assertRaises((OSError, ValueError)):
                    tank.read()
        self.there.set("sensor.tank", "21")
        self.assertTrue(until(lambda: tank.read() == {"value": 21}))
        del self.there.states["sensor.tank"]
        time.sleep(0.5)
        self.assertRaises(OSError, tank.read)

    def test_an_old_reading_does_not_count(self):
        self.there.set("sensor.tank", "19.5", age=25 * 3600 + 60, unit_of_measurement="°C")
        client = self.client()
        tank = self.drive(client, "sensor.tank")
        time.sleep(0.5)
        with self.assertRaisesRegex(OSError, "no new message"):
            tank.read()
        self.there.set("sensor.tank", "19.5", age=24 * 3600)
        self.assertTrue(until(lambda: tank.read() == {"value": 19.5}))

    def test_ages_are_measured_with_its_own_clock(self):
        self.there.ahead = -40 * 86400  # a small computer without a battery for its clock
        self.there.set("sensor.tank", "19.5", unit_of_measurement="°C")
        client = self.client()
        tank = self.drive(client, "sensor.tank")
        self.assertTrue(until(lambda: tank.read() == {"value": 19.5}))
        self.there.ahead -= 86400  # it goes back: nobody knows how old the reading is
        time.sleep(0.5)
        self.assertRaises(OSError, tank.read)
        self.there.states["sensor.tank"]["last_reported"] = self.there.states["sensor.tank"]["last_updated"] = "yesterday"
        time.sleep(0.5)
        self.assertRaises(OSError, tank.read)

    def test_a_lost_connection_ends_every_reading_and_comes_back(self):
        self.there.set("sensor.tank", "19.5", unit_of_measurement="°C")
        client = self.client()
        tank = self.drive(client, "sensor.tank")
        self.assertTrue(until(lambda: tank.read()))
        for instead in ((500, {}), (200, b"[" * 100_000), (200, b"<html>"), (200, {}), (200, b"\xff"), (404, {}), (200, b"[1]", [("Transfer-Encoding", "chunked")])):
            self.there.instead = instead
            with self.subTest(instead[:1]):
                self.assertTrue(until(lambda: not client.ready.is_set()))
                with self.assertRaisesRegex(OSError, "no connection to Home Assistant"):
                    tank.read()
                self.there.instead = None
                self.assertTrue(until(lambda: tank.read() == {"value": 19.5}, 20))
        with unittest.mock.patch.object(eg_ha, "OLD_SECONDS", -1), self.assertRaisesRegex(OSError, "silent"):
            tank.read()
        self.there.instead = (200, [None, 5, {}, {"entity_id": "../../x"}, {"entity_id": "sensor.a", "attributes": 5, "state": {}}])
        time.sleep(0.5)
        self.assertTrue(client.ready.is_set())
        self.assertRaises(OSError, tank.read)

    def test_an_answer_that_is_too_long(self):
        self.enterPatch(eg_ha, "LARGEST", 1000)
        self.there.set("sensor.tank", "x" * 2000)
        self.assertFalse(self.client(False).wait(0.6))
        self.assertIn("too long", self.said[0])


class Trust(WithPretend):
    def test_a_wrong_token_is_not_tried_again_and_again(self):
        self.there.token = "another"
        client = self.client(False)
        self.assertFalse(client.wait(2.5))
        self.assertEqual(len(self.there.asked), 1, "it warns its owner about each try")
        self.assertIn("token", client.problem)
        self.assertNotIn(TOKEN, str(self.said) + client.problem)

    def test_the_token_goes_nowhere_else(self):
        other = Pretend()
        self.addCleanup(other.close)
        self.there.instead = (307, {}, [("Location", other.url + "/api/states")])
        self.assertFalse(self.client(False).wait(0.6))
        self.assertEqual(other.asked, [])
        with unittest.mock.patch.dict(os.environ, {"http_proxy": other.url, "no_proxy": ""}):
            self.there.instead = None
            self.client()
        self.assertEqual(other.asked, [])

    def test_without_encryption_only_at_home(self):
        with unittest.mock.patch.object(eg_ha, "at_home", lambda address: False):
            self.assertFalse(self.client(False).wait(0.6))
        self.assertIn("https", self.said[0])
        self.assertEqual(self.there.asked, [])

    def test_settings_with_mistakes(self):
        good = {"url": "http://ha.local", "token_file": "token.txt"}
        self.assertEqual(eg_ha.check_settings(good), good)
        for url, parts in (("http://ha.local", (False, "ha.local", 8123)), ("http://192.168.1.5:80/", (False, "192.168.1.5", 80)), ("https://ha.example", (True, "ha.example", 443)), ("http://[::1]:9", (False, "::1", 9))):
            self.assertEqual(eg_ha.address_of(url), parts)
        for change in ({"url": "ha.local"}, {"url": "ftp://ha.local"}, {"url": "http://"}, {"url": "http://a:b@ha.local"}, {"url": "http://ha.local/lovelace"}, {"url": "http://ha.local:x"},
                       {"url": "http://ha.local\r\nX: y"}, {"url": 5}, {"token": "x"}, {"token_file": ""}, {"ca_file": "x"}):
            with self.subTest(change), self.assertRaises(ValueError):
                eg_ha.check_settings({**good, **change})
        self.assertRaises(ValueError, eg_ha.check_settings, [])
        for text in ("", "two words", "a\nb"):
            home.write_private(os.path.join(self.folder, "token.txt"), text)
            with self.subTest(text), self.assertRaisesRegex(ValueError, "nothing else"):
                self.client(False)


class Switches(WithPretend):
    def setUp(self):
        super().setUp()
        self.there.set("switch.pump", "off", friendly_name="Pump")

    def test_it_counts_only_what_is_reported(self):
        client = self.client()
        self.there.set("switch.pump", "on")
        pump = self.drive(client, "switch.pump")  # begins by making it safe
        self.assertEqual(self.there.states["switch.pump"]["state"], "off")
        begun = time.monotonic()
        pump.write("on", True)
        self.assertLess(time.monotonic() - begun, 1.5, "the answer is not waited for in the usual rhythm")
        self.assertEqual(pump.state(), {"on": True})
        self.assertEqual(self.there.calls[-1], ("switch", "turn_on", "switch.pump"))
        pump.safe()
        self.assertEqual(pump.state(), {"on": False})
        self.there.obeys = False
        self.assertRaises(OSError, pump.write, "on", True)
        self.there.obeys, self.there.late = True, 0.8  # a radio that is slow to report
        pump.write("on", True)

    def test_a_call_that_hangs_ends(self):
        pump = self.drive(self.client(), "switch.pump")
        self.there.slow = 6
        begun = time.monotonic()
        self.assertRaises(OSError, pump.write, "on", True)
        self.assertLess(time.monotonic() - begun, 4.9)

    def test_switched_on_by_somebody_else(self):
        pump = self.drive(self.client(), "switch.pump")
        self.there.set("switch.pump", "on")

        def noticed():
            try:
                pump.state()
            except OSError as e:
                return "something else" in str(e)
        self.assertTrue(until(noticed))
        self.assertTrue(until(lambda: self.there.states["switch.pump"]["state"] == "off"))

    def test_out_of_reach_is_never_off(self):
        pump = self.drive(self.client(), "switch.pump")
        self.there.set("switch.pump", "unavailable")
        self.there.obeys = False
        time.sleep(0.5)
        self.assertRaises(OSError, pump.state)
        self.assertRaises(OSError, pump.safe)

    def test_an_answer_that_was_overtaken_is_dropped(self):
        client = self.client()
        self.drive(client, "switch.pump")
        client.close()
        time.sleep(0.5)
        old, new = client.begin(), client.begin()
        self.there.set("switch.pump", "on")
        client.take(self.there.states["switch.pump"], time.time(), new)
        self.there.set("switch.pump", "off")
        client.take(self.there.states["switch.pump"], time.time(), old)
        self.assertIn(b'"on"', client.messages["home-assistant:switch.pump"][0])

    def test_only_switches_can_be_switched(self):
        client = self.client()
        for topic, payload in (("home-assistant:lock.door", "on"), ("home-assistant:switch.pump", "toggle"), ("home-assistant:switch.pump/../x", "on"), ("plug/set", "on"), ("home-assistant:all", "on")):
            with self.subTest(topic), self.assertRaises(ValueError):
                client.publish(topic, payload)
        self.assertEqual(self.there.calls, [])


class Finding(WithPretend):
    def test_what_is_offered(self):
        for entity_id, state, attributes in (
                ("sensor.battery", "80", {"unit_of_measurement": "%", "device_class": "battery", "friendly_name": "A Battery"}),
                ("sensor.water", "19.5", {"unit_of_measurement": "°C", "device_class": "temperature", "friendly_name": "Water\x1b[2J"}),
                ("sensor.count", "3", {"state_class": "measurement"}), ("sensor.phase", "rinsing", {"friendly_name": "Phase"}), ("weather.home", "sunny", {}),
                ("binary_sensor.leak", "off", {}), ("light.lamp", "off", {}), ("switch.guess", "off", {"assumed_state": True}), ("switch.pump", "off", {"friendly_name": 5})):
            self.there.set(entity_id, state, **attributes)
        client = self.client()
        found = client.results()
        self.assertEqual([(f["label"], f["unit"], f["type"], f["output"], "problem" in f) for f in found],
                         [("leak", "", "boolean", False, False), ("Water?[2J", "°C", "number", False, False), ("A Battery", "%", "number", False, False), ("count", "", "number", False, False),
                          ("5", "", "boolean", True, False), ("lamp", "", "boolean", True, False), ("guess", "", "boolean", True, True)])
        for f in found:
            if "problem" not in f:
                with open(os.path.join(HERE, "..", "hardware", "drivers", f["driver"], "driver.json"), encoding="utf-8") as fh:
                    declared = json.load(fh)
                eg_devices.fill_settings(declared, f["settings"], "test")
                self.assertIn(f["point"], declared["points"])
        self.assertTrue(client.fresh())
        self.assertFalse(client.fresh())
        self.there.states["sensor.water"].update(state="unavailable", attributes={})  # as after a restart
        del self.there.states["binary_sensor.leak"]
        time.sleep(0.5)
        self.assertEqual(client.results(), found, "what is away for a while stays in the list")

    def test_a_flood_costs_little(self):
        self.enterPatch(eg_ha, "MOST", 50)
        for i in range(300):
            self.there.set("sensor.s%d" % i, "1", unit_of_measurement="x" * 5000)
        client = self.client()
        self.assertEqual(len(client.results()), 50)
        self.assertEqual(client.messages, {}, "only what a driver uses is kept")


class AtHome(WithPretend):
    def test_together_with_mqtt(self):
        self.there.set("sensor.air", "20.5", unit_of_measurement="°C", friendly_name="Air")
        self.there.set("sensor.tank", "19.5", unit_of_measurement="°C", friendly_name="Tank")
        self.there.set("switch.pump", "off", friendly_name="Pump")
        it = home.Home(True, self.said.append)
        it.home_assistant = self.client()
        mqtt = eg_topics.Topics(lambda: int(time.monotonic() * 1000))
        it.network = eg_ha.Network(mqtt, it.home_assistant)
        it.feed("homeassistant/sensor/air/config", json.dumps({"stat_t": "air", "unit_of_meas": "°C", "avty_t": "air/online", "name": "Air"}).encode())
        mqtt.deliver("air", b"20.4")
        mqtt.deliver("air/online", b"online")
        out = it.outgoing()
        names = {f["name"]: f["label"] for f in out["found"]}
        self.assertEqual(names, {"air": "Air", "home-assistant:sensor.air#state": "Air (Home Assistant)", "home-assistant:sensor.tank#state": "Tank"})
        it.incoming({"picked": ["air", "home-assistant:sensor.tank#state", "home-assistant:switch.pump#state"]}, out)

        def next_one():
            sent = it.outgoing()
            it.incoming({}, sent)
            return sent
        self.assertTrue(until(lambda: next_one() == {"readings": {"air": 20.4, "home-assistant:sensor.tank#state": 19.5}}))
        self.there.set("sensor.new", "1", unit_of_measurement="V")
        time.sleep(0.5)
        it.looked = 0
        self.assertEqual(len(it.outgoing()["found"]), 4)

    def test_the_questions(self):
        self.there.set("sensor.tank", "19.5", unit_of_measurement="°C", friendly_name="Tank")
        answers, secrets = [self.there.url + "/x", self.there.url, self.there.url, "", "yes"], ["wrong", TOKEN]

        def asked(question, check=lambda answer: answer):
            return check(answers.pop(0))
        out = io.StringIO()
        with unittest.mock.patch.object(home, "ask", asked), unittest.mock.patch.object(home.getpass, "getpass", lambda q: secrets.pop(0)), contextlib.redirect_stdout(out):
            kept = home.set_up(self.folder)
        self.assertEqual(kept, {"mqtt": None, "home_assistant": {"url": self.there.url, "token_file": "home-assistant-token.txt"}, "share": True})
        self.assertIn("Tank (°C)", out.getvalue())
        self.assertIn("does not accept the token", out.getvalue())
        self.assertNotIn(TOKEN, out.getvalue())
        with open(os.path.join(self.folder, "home-assistant-token.txt"), encoding="utf-8") as fh:
            self.assertEqual(fh.read(), TOKEN + "\n")


if __name__ == "__main__":
    unittest.main()
