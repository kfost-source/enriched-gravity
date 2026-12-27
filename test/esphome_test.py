# SPDX-License-Identifier: AGPL-3.0-or-later
"""ESPHome devices for the program at home, with pretend devices on this computer, written from ESPHome's own documentation."""
import base64
import contextlib
import hashlib
import io
import json
import os
import re
import socket
import sys
import tempfile
import threading
import time
import unittest
import unittest.mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [os.path.join(HERE, "..", "hardware"), os.path.join(HERE, "support")]
sys.dont_write_bytecode = True

import eg_esphome as it  # noqa: E402
from devices import DeviceError  # noqa: E402


def sensor(name, state, value, **more):
    return dict({"id": "sensor/" + name, "state": state, "value": value}, **more)


CELLAR = [sensor("Outside Temperature", "19.8 °C", 19.76666, uom="°C", icon=""), sensor("Humidity", "NA", None, uom="%"), {"id": "binary_sensor/Tank Low", "state": "OFF", "value": False},
          {"id": "switch/Fan", "state": "ON", "value": True}, {"id": "switch/Guess", "state": "ON", "value": True, "assumed_state": True}, {"id": "text_sensor/Version", "state": "7", "value": "7"},
          {"id": "number/Target", "state": "5 °C", "value": "5"}]


class Pretend:
    """One device. `kind`: None, "basic" or "digest"; chunked as on the ESP32, or plain as on the ESP8266."""

    def __init__(self, entities, title="Cellar", kind=None, chunked=True, first=None):
        self.entities, self.title, self.kind, self.chunked, self.first = entities, title, kind, chunked, first
        self.asked, self.live, self.down, self.lock = [], [], False, threading.Lock()  # it says all it has before anything else happens
        self.server = socket.create_server(("127.0.0.1", 0))
        self.address = "127.0.0.1:%d" % self.server.getsockname()[1]
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while True:
            try:
                sock, _ = self.server.accept()
            except OSError:
                return
            threading.Thread(target=self.one, args=(sock,), daemon=True).start()

    def one(self, sock):
        with contextlib.suppress(OSError):
            text = b""
            while b"\r\n\r\n" not in text:
                got = sock.recv(4096)
                if not got:
                    return
                text += got
            head = text.decode().split("\r\n")
            headers = dict(line.split(": ", 1) for line in head[1:] if line)
            self.asked.append((head[0], headers.get("Authorization")))
            if self.down:
                return sock.close()
            if self.kind and not self.lets_in(headers.get("Authorization") or ""):
                wants = 'Basic realm="Login Required"' if self.kind == "basic" else 'Digest realm="Login Required", qop="auth", nonce="abc123", opaque="xyz"'
                sock.sendall(("HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: %s\r\nContent-Length: 0\r\nConnection: close\r\n\r\n" % wants).encode())
                return sock.close()
            if head[0] != "GET /events HTTP/1.1":
                sock.sendall(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
                return sock.close()
            sock.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n" + (b"Transfer-Encoding: chunked\r\n" if self.chunked else b"Connection: keep-alive\r\n") + b"\r\n")
            with self.lock:
                if self.first is not None:
                    sock.sendall(self.first)
                else:
                    self.write(sock, "ping", json.dumps({"title": self.title, "comment": "", "ota": True, "log": True, "lang": "en"}))
                    for e in self.entities:
                        self.write(sock, "state", json.dumps(e, ensure_ascii=False))
                    self.write(sock, "log", "\033[0;36m[D][sensor:094]: state")
                self.live.append(sock)

    def lets_in(self, sent):
        if self.kind == "basic":
            return sent == "Basic " + base64.b64encode(b"admin:s3cret").decode()
        f = {k: a or b for k, a, b in re.findall(r'(\w+)=(?:"([^"]*)"|([^\s,"]+))', sent)}
        if not sent.startswith("Digest ") or f.get("nonce") != "abc123" or f.get("opaque") != "xyz":
            return False
        h = lambda s: hashlib.md5(s.encode()).hexdigest()  # noqa: E731
        return f["response"] == h(":".join((h("admin:Login Required:s3cret"), "abc123", f["nc"], f["cnonce"], "auth", h("GET:/events"))))

    def write(self, sock, event, text):
        data = ("id: 5\r\nretry: 30000\r\nevent: %s\r\ndata: %s\r\n\r\n" % (event, text)).encode()
        sock.sendall(b"%x\r\n%s\r\n" % (len(data), data) if self.chunked else data)

    def say(self, *entities, event="state"):
        with self.lock:
            live = list(self.live)
        for sock in live:
            for e in entities:
                with contextlib.suppress(OSError):
                    self.write(sock, event, e if isinstance(e, str) else json.dumps(e, ensure_ascii=False))

    def drop(self):
        with self.lock:
            for sock in self.live:
                with contextlib.suppress(OSError):
                    sock.shutdown(socket.SHUT_RDWR)
                sock.close()
            self.live = []

    def close(self):
        self.server.close()
        self.drop()


def answers(*given):
    left = list(given)

    def ask(question, check=lambda a: a):
        while True:
            if not left:
                raise DeviceError("no answer")
            try:
                return check(left.pop(0))
            except ValueError:
                pass
    return ask


class Esphome(unittest.TestCase):
    def setUp(self):
        self.out, self.log = io.StringIO(), []
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = folder.name
        for change in (contextlib.redirect_stdout(self.out), unittest.mock.patch.object(it, "STILL_SECONDS", 0.4), unittest.mock.patch.object(it, "ASK_SECONDS", 3)):
            change.__enter__()
            self.addCleanup(change.__exit__, None, None, None)
        # Between tries it waits 5 seconds and more: here a hundredth of that.
        wait = threading.Event.wait
        quick = unittest.mock.patch.object(threading.Event, "wait", lambda e, seconds=None: wait(e, None if seconds is None else seconds / 100))
        quick.__enter__()
        self.addCleanup(quick.__exit__, None, None, None)

    def device(self, *args, **more):
        device = Pretend(*args, **more)
        self.addCleanup(device.close)
        return device

    def add(self, device, picked="all", old=None, login=None, forget="", basic="yes"):
        given = ([forget] if old else []) + [device.address] + ([basic] if device.kind == "basic" else []) + [picked, ""]
        with unittest.mock.patch("builtins.input", lambda q: ""), unittest.mock.patch("getpass.getpass", lambda q: login or ""):
            settings = it.set_up(self.folder, answers(*given), old)
        if settings:
            it.check_settings(json.loads(json.dumps(settings)))
        return settings

    def source(self, settings, **more):
        source = it.Source(json.loads(json.dumps(settings)), self.folder, self.log.append, **more)
        self.addCleanup(source.close)
        return source, {f["label"]: f["name"] for f in source.results()}

    def until(self, what, good=lambda got: True):
        end, last = time.monotonic() + 20, None
        while time.monotonic() < end:
            try:
                last = what()
                if good(last):
                    return last
            except (OSError, ValueError) as e:
                last = e
            time.sleep(0.02)
        self.fail("%r, %s" % (last, self.log))

    def refused(self, what, why):
        end, last = time.monotonic() + 20, None
        while time.monotonic() < end:
            try:
                last = what()
            except (OSError, ValueError) as e:
                last = str(e)
                if why in last:
                    return
            time.sleep(0.02)
        self.fail("not %r but %r" % (why, last))

    def test_from_the_address_to_the_reading(self):
        for chunked in (True, False):
            device = self.device(CELLAR, chunked=chunked)
            settings = self.add(device)
            d = settings["devices"][0]
            self.assertEqual([(p["key"][:-9], p["entity"], p["unit"]) for p in d["points"]], [("outside_temperature", "sensor/Outside Temperature", "°C"), ("humidity", "sensor/Humidity", "%"),
                                                                                         ("tank_low", "binary_sensor/Tank Low", ""), ("fan", "switch/Fan", "")])
            self.assertRegex(d["id"], r"^cellar_[0-9a-f]{8}$")
            source, names = self.source(settings)
            self.assertEqual([(f["label"], f["unit"], f["type"], f["output"]) for f in source.found][:3], [("Cellar Outside Temperature", "°C", "number", False), ("Cellar Humidity", "%", "number", False), ("Cellar Tank Low", "", "boolean", False)])
            temperature = lambda: source.value(names["Cellar Outside Temperature"])  # noqa: E731
            # What it says at first is from its memory, so nobody knows how old it is.
            self.assertEqual(self.until(temperature), (19.76666, None))
            self.assertEqual(self.until(lambda: source.value(names["Cellar Tank Low"])), (False, None))
            self.assertRaisesRegex(ValueError, "no reading", source.value, names["Cellar Humidity"])
            device.say(sensor("Outside Temperature", "19.8 °C", 19.76666))  # the same value again is a new reading
            value, age = self.until(temperature, lambda got: got[1] is not None)
            self.assertTrue(value == 19.76666 and 0 <= age < 5, (value, age))
            device.say(sensor("Outside Temperature", "20.1 °C", 20.1), {"id": "binary_sensor/Tank Low", "state": "ON", "value": True}, sensor("Humidity", "44 %", 44))
            self.until(temperature, lambda got: got[0] == 20.1)
            self.until(lambda: source.value(names["Cellar Tank Low"]), lambda got: got[0] is True)
            self.until(lambda: source.value(names["Cellar Humidity"]), lambda got: got[0] == 44)
            device.say(sensor("Outside Temperature", "NA", None))
            self.refused(temperature, "no reading")
            device.say(sensor("Outside Temperature", "68 °F", 68))
            self.refused(temperature, "another unit")
            self.assertEqual({a[0] for a in device.asked}, {"GET /events HTTP/1.1"})  # it only ever reads that

    def test_the_connection_ends_and_comes_back(self):
        device = self.device([sensor("A", "1 V", 1), sensor("B", "2 V", 2)])
        source, names = self.source(self.add(device))
        a, b = (lambda: source.value(names["Cellar A"])), (lambda: source.value(names["Cellar B"]))
        self.until(a)
        device.say(sensor("A", "1 V", 1), sensor("B", "2 V", 2))
        self.until(b, lambda got: got[1] is not None)
        time.sleep(1.2)
        device.entities = [sensor("A", "1 V", 1), sensor("B", "3 V", 3)]
        device.drop()
        self.assertEqual(self.until(b, lambda got: got[0] == 3)[1], None)  # nobody knows since when
        self.assertGreater(self.until(a)[1], 1)  # the same as before: as old as before, never younger
        self.assertIn("[esphome] %s: answers again" % device.address, self.log)

    def test_silence_and_standing_still(self):
        now = [1000.0]
        device = self.device([sensor("A", "1 V", 1)])
        source, names = self.source(self.add(device), clock=lambda: now[0])
        a = lambda: source.value(names["Cellar A"])  # noqa: E731
        self.until(a)
        device.say(sensor("A", "2 V", 2))
        self.until(a, lambda got: got == (2, 0))
        now[0] += 20  # what comes after a silence can have been under way for as long
        device.say(sensor("A", "3 V", 3))
        self.until(a, lambda got: got == (3, 20))
        now[0] += 60
        self.assertRaises(OSError, a)
        asked = len(device.asked)
        device.say(sensor("A", "4 V", 4))  # this computer slept: what waited for it is not new
        self.until(lambda: len(device.asked), lambda n: n > asked)
        self.assertEqual(self.until(a, lambda got: got[0] != 3), (1, None))
        self.assertTrue(any("stood still" in line for line in self.log), self.log)

    def test_versions_name_things_in_two_ways(self):
        device = self.device([{"id": "sensor-outside_temperature", "state": "5.0 °C", "value": 5}])
        settings = self.add(device)
        self.assertEqual(settings["devices"][0]["points"][0]["label"], "outside temperature")
        source, names = self.source(settings)
        name = names["Cellar outside temperature"]
        self.until(lambda: source.value(name))
        for entities, value in (([{"id": "sensor-outside_temperature", "name_id": "sensor/Outside Temperature", "state": "6 °C", "value": 6}], 6), ([sensor("Outside Temperature", "7 °C", 7)], 7)):
            device.entities = entities
            device.drop()
            self.until(lambda: source.value(name), lambda got: got[0] == value)
        # Two that could both be it: neither is.
        device.entities = [sensor("Outside Temperature", "8 °C", 8), sensor("Shed/Outside Temperature", "9 °C", 9)]
        device.drop()
        self.refused(lambda: source.value(name), "has no")
        # Asked again, with the new names: the name for the hub stays where it is sure.
        device.entities = [sensor("Outside Temperature", "7 °C", 7), sensor("New", "1 V", 1)]
        again = self.add(device, old=settings)
        self.assertEqual([again["devices"][0]["id"]] + [p["key"] for p in again["devices"][0]["points"]], [settings["devices"][0]["id"], settings["devices"][0]["points"][0]["key"], again["devices"][0]["points"][1]["key"]])
        # A unit that changed makes it another reading, and two of the same name get names of their own.
        device.entities = [sensor("Outside Temperature", "45 °F", 45), sensor("Shed/Outside Temperature", "9 °C", 9)]
        third = self.add(device, old=again)
        self.assertEqual(len({p["key"] for x in (again, third) for p in x["devices"][0]["points"]}), 4)

    def test_passwords(self):
        for kind in ("basic", "digest"):
            device = self.device(CELLAR, kind=kind)
            self.assertIsNone(self.add(device, login="wrong"))
            self.assertIn("did not accept", self.out.getvalue())
            settings = self.add(device, login="s3cret")
            self.assertEqual(settings["devices"][0]["login"], kind)
            self.assertNotIn("s3cret", json.dumps(settings) + self.out.getvalue())
            path = os.path.join(self.folder, "esphome-passwords.json")
            if os.name == "posix":
                self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
            source, names = self.source(settings)
            self.until(lambda: source.value(names["Cellar Fan"]))
            # A second look after the password was changed: once, and not again and again.
            source.close()
            it.save_passwords(self.folder, {settings["devices"][0]["id"]: ("admin", "old")}, it.PASSWORDS)
            source, names = self.source(settings)
            self.refused(lambda: source.value(names["Cellar Fan"]), "did not accept the password. This is tried again after an hour")
            asked = len(device.asked)
            time.sleep(0.5)
            self.assertEqual(len(device.asked), asked)
            self.assertNotIn("old", "".join(self.log).replace("older", ""))
            self.assertIsNone(it.set_up(self.folder, answers("1", ""), settings))
            self.assertEqual(it.load_passwords(self.folder, it.PASSWORDS), {}, "a forgotten device leaves no password")

    def test_a_password_is_not_given_away(self):
        device = self.device(CELLAR, kind="digest")
        source, names = self.source(self.add(device, login="s3cret"))
        device.kind = "basic"  # somebody else has the address, and asks for the password itself
        self.refused(lambda: source.value(names["Cellar Fan"]), "was not sent")
        # Not even when it is added again: that is what somebody would provoke. And never without a yes.
        old = self.add(self.device(CELLAR, kind="digest"), login="s3cret")
        old["devices"][0]["host"] = device.address
        self.assertEqual(it.set_up(self.folder, answers("", device.address, ""), old), old)
        self.assertIn("did not do so before", self.out.getvalue())
        self.assertIsNone(it.set_up(self.folder, answers(device.address, "no", ""), None))
        # A damaged home.json opens no way either.
        for login in (None, "digest"):
            old["devices"][0]["login"] = login
            it.save_passwords(self.folder, {old["devices"][0]["id"]: ("admin", "s3cret")}, it.PASSWORDS)
            source, names = self.source(old)
            self.refused(lambda: source.value(names["Cellar Fan"]), "password")
        self.assertFalse([sent for _, sent in device.asked if sent and sent.startswith("Basic")])

    def test_a_password_in_its_answer_stays_here(self):
        for more in ({"title": "The s3cret cellar"}, {"entities": [sensor("S3CRET", "1 V", 1)]}, {"entities": [sensor("A", "1 s3cret", 1, uom="s3cret")]}):
            self.assertIsNone(self.add(self.device(more.get("entities", CELLAR), title=more.get("title", "Cellar"), kind="digest"), login="s3cret"))
            self.assertIn("a part of what it says", self.out.getvalue())

    def test_all_states_again_are_not_new(self):
        now, full = [1000.0], dict(sensor("A", "2 V", 2), name="A")
        device = self.device([dict(sensor("A", "1 V", 1), name="A")])
        source, names = self.source(self.add(device), clock=lambda: now[0])
        a = lambda: source.value(names["Cellar A"])  # noqa: E731
        self.until(a)
        device.say(sensor("A", "2 V", 2))
        self.until(a, lambda got: got == (2, 0))
        for _ in range(3):
            now[0] += 10
            device.say("{}", event="ping")
            self.until(lambda: source.listeners[0].heard, lambda at: at == now[0])
        device.say(full, sensor("B", "1 V", 1))  # a browser has opened its page
        self.until(lambda: source.listeners[0].states, lambda states: "sensor/B" in states)
        self.assertEqual(a(), (2, 30))
        device.say(dict(full, value=3, state="3 V"), sensor("C", "1 V", 1))  # something was missed
        self.until(lambda: source.listeners[0].states, lambda states: "sensor/C" in states)
        self.assertEqual(a(), (3, None))

    def test_a_late_burst_is_not_new(self):
        now = [1000.0]
        device = self.device([sensor("A", "1 V", 1)])
        source, names = self.source(self.add(device), clock=lambda: now[0])
        a = lambda: source.value(names["Cellar A"])  # noqa: E731
        self.until(a)
        now[0] += 29
        device.say(sensor("A", "2 V", 2), sensor("A", "3 V", 3))
        self.until(a, lambda got: got == (3, 29))
        now[0] += 9
        device.say(sensor("A", "4 V", 4))
        self.until(a, lambda got: got == (4, 0))

    def test_two_things_with_one_name(self):
        def two(one, other):
            return [dict({"id": "sensor-t", "state": "%d V" % v, "value": v}, name=n) for n, v in ((one, 1), (other, 50))] + [sensor("B", "1 V", 1)]
        device = self.device(two("T", "T"))
        settings = self.add(device)
        self.assertEqual([p["entity"] for p in settings["devices"][0]["points"]], ["sensor/B"])
        self.assertIn("calls two things the same: sensor-t", self.out.getvalue())
        device.entities = two("T", "T")[1:]
        source, names = self.source(self.add(device))
        t = lambda: source.value(names["Cellar t"])  # noqa: E731
        self.until(t)
        device.entities = two("А", "Б")
        device.drop()
        self.refused(t, "two things")

    def test_a_ping_without_data(self):
        now = [1000.0]
        device = self.device([sensor("A", "1 V", 1)])
        source, names = self.source(self.add(device), clock=lambda: now[0])
        self.until(lambda: source.value(names["Cellar A"]))
        for _ in range(5):
            now[0] += 10
            for sock in device.live:
                with contextlib.suppress(OSError):  # one is from the set-up
                    sock.sendall(b"16\r\nid: 5\r\nevent: ping\r\n\r\n\r\n")
            self.until(lambda: source.listeners[0].heard, lambda at: at == now[0])
        self.assertEqual((source.value(names["Cellar A"]), self.log), ((1, None), []))

    def test_an_impossible_length(self):
        device = self.device([], first=b"ffffffffffffffffffff\r\n")
        self.assertIsNone(self.add(device))
        self.assertIn("the connection broke off", self.out.getvalue())

    def test_a_switch_that_only_assumes(self):
        got = it.States()
        got.take("state", json.dumps({"id": "switch/F", "name": "F", "value": True, "state": "ON", "assumed_state": True}), 0)
        self.assertIsNone(it.reading_in("switch/F", got.take("state", json.dumps({"id": "switch/F", "value": False, "state": "OFF"}), 5)[1]))

    def test_another_device_at_the_address(self):
        device = self.device(CELLAR)
        source, names = self.source(self.add(device))
        self.until(lambda: source.value(names["Cellar Fan"]))
        device.title = "Garage"
        device.drop()
        self.refused(lambda: source.value(names["Cellar Fan"]), "another device")

    def test_odd_answers(self):
        ping = b'event: ping\r\ndata: {"title":"X"}\r\n\r\n'
        cases = {b"": "", b"event: ping\r\ndata: {}\r\n\r\n": "does not say its name", b'event: state\r\ndata: {"id":"sensor/A","state":"1","value":1}\r\n\r\n': "does not say its name",
                 b"x" * 40000: "no proper answer", b"event: ping\r\ndata: " + b"[" * 9000 + b"\r\n\r\n": "does not say its name", b"\xff\xfe\n\n" * 5: "", ping: "no sensor"}
        for first, why in cases.items():
            device = self.device([], chunked=False, first=first)
            if not first.startswith(b"x"):
                threading.Timer(0.3, device.drop).start()
            self.assertIsNone(self.add(device), first[:40])
            self.assertIn(why, self.out.getvalue().split("Asking")[-1])
        for odd in ({"id": "sensor/A", "value": True, "state": "1 V"}, {"id": "sensor/A", "value": "1", "state": "1 V"}, {"id": "sensor/A", "value": 1e99, "state": "1 V"}, {"id": "sensor/A", "value": 1, "state": ["1 V"]},
                    {"id": "sensor/A", "value": {"a": 1}}, {"id": ["sensor/A"], "value": 1, "state": "1 V"}, {"id": "sensor/\u202eA", "value": 1, "state": "1 V"}, {"id": "x" * 999, "value": 1, "state": "1"}):
            got = it.entity_of("state", json.dumps(odd))
            self.assertTrue(got is None or it.reading_in(*got) is None, odd)
        for word in ("NaN", "Infinity", "-Infinity"):
            self.assertIsNone(it.reading_in(*it.entity_of("state", '{"id":"sensor/A","state":"1 V","value":%s}' % word)))

    def test_too_much(self):
        device = self.device([sensor("A", "1 V", 1)])
        with unittest.mock.patch.object(it, "MOST_BYTES", 5000):
            source, names = self.source(self.add(device))
            self.until(lambda: source.value(names["Cellar A"]))
            for sock in device.live:
                with contextlib.suppress(OSError):
                    for _ in range(100):  # each is small
                        sock.sendall(b"65\r\n" + b"event: log\ndata: " + b"x" * 82 + b"\n\n" + b"\r\n")
            self.until(lambda: any("too much" in line for line in self.log), bool)
        many = self.device([sensor("S%d" % i, "1 V", 1) for i in range(500)])
        source, names = self.source(self.add(many, "1-60"))
        self.until(lambda: source.value(names["Cellar S1"]))
        self.assertLessEqual(len(source.listeners[0].states), it.MOST_ENTITIES)

    def test_the_address_and_the_settings(self):
        self.assertEqual([it.address_from(a) for a in ("192.168.1.60", "http://192.168.1.60:8080/")], ["192.168.1.60", "192.168.1.60:8080"])
        for bad in ("https://192.168.1.60", "192.168.1.60/switch/fan/turn_on", "8.8.8.8", "cellar.local", "me:pw@192.168.1.60", "192.168.1.60?x", "192.168.1.60\r\nHost: x", ""):
            self.assertRaises(ValueError, it.address_from, bad)
        good = self.add(self.device(CELLAR))
        d = good["devices"][0]
        for change in ({"host": "8.8.8.8"}, {"login": 0}, {"host": "192.168.1.1\r\nX: y"}, {"id": "A"}, {"login": "none"}, {"title": ""}, {"points": []}, {"points": [dict(d["points"][0], entity="fan/x")]}, {"points": [d["points"][0]] * 2}, {"points": [dict(d["points"][0], unit=None)]}, {"name": "\u202e"}):
            damaged = {"devices": [dict(d, **change), dict(d, id="other")]}
            self.assertRaises(ValueError, it.check_settings, damaged)
            self.assertEqual(it.repair(damaged), {"devices": [dict(d, id="other")]})
        self.assertRaises(ValueError, it.check_settings, {"devices": [{k: v for k, v in d.items() if k != "login"}]})

    def test_nobody_wants_it_any_more(self):
        device, now = self.device(CELLAR), [0.0]
        source, names = self.source(self.add(device), clock=lambda: now[0])
        self.assertEqual(len(device.asked), 1)  # nothing is asked before the owner has picked something
        self.until(lambda: source.value(names["Cellar Fan"]))
        for _ in range(31):
            now[0] += 30
            device.say("{}", event="ping")
            self.until(lambda: source.listeners[0].heard, lambda at: at >= now[0] or now[0] > 900)
        device.say("{}", event="ping")
        self.until(lambda: source.listeners[0].stream.sock.fileno(), lambda n: n == -1)
        asked = len(device.asked)
        time.sleep(0.3)
        self.assertEqual(len(device.asked), asked)
        self.assertEqual([line for line in self.log], [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
