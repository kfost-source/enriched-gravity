# SPDX-License-Identifier: AGPL-3.0-or-later
"""MQTT: the connection, against a small pretend server on this computer, and the finder."""
import concurrent.futures
import contextlib
import hashlib
import hmac
import http.server
import io
import io
import json
import os
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "hardware"))
sys.dont_write_bytecode = True

import devices  # noqa: E402
import eg_devices  # noqa: E402
import eg_find  # noqa: E402
import eg_mqtt  # noqa: E402
import eg_topics  # noqa: E402
import home  # noqa: E402


eg_mqtt.SETTLE_SECONDS = eg_mqtt.LONGEST_SETTLING = 0  # only the tests about it wait that long after connecting


class Broker:
    """Just enough of an MQTT 3.1.1 server. Written apart from the client, from the standard."""

    def __init__(self, refuse=0, user=None, forbidden=()):
        self.refuse, self.user, self.forbidden = refuse, user, forbidden
        self.kept, self.got, self.clients, self.asked, self.answers = {}, [], [], [], True
        self.awake = threading.Event()  # not set: it stands still, and what arrives waits
        self.awake.set()
        self.server = socket.create_server(("127.0.0.1", 0))
        self.port = self.server.getsockname()[1]
        threading.Thread(target=self.accept, daemon=True).start()

    def accept(self):
        while True:
            try:
                sock, _ = self.server.accept()
            except OSError:
                return
            threading.Thread(target=self.serve, args=(sock,), daemon=True).start()

    @staticmethod
    def exactly(sock, n):
        data = b""
        while len(data) < n:
            more = sock.recv(n - len(data))
            if not more:
                raise OSError("gone")
            data += more
        return data

    def packet(self, sock):
        kind, length, shift = self.exactly(sock, 1)[0], 0, 0
        while True:
            digit = self.exactly(sock, 1)[0]
            length += (digit % 128) << shift
            shift += 7
            if digit < 128:
                return kind, self.exactly(sock, length)

    @staticmethod
    def made(kind, body):
        size, n = b"", len(body)
        while n > 127:
            size += bytes([n % 128 + 128])
            n //= 128
        return bytes([kind]) + size + bytes([n]) + body

    @staticmethod
    def matches(pattern, topic):
        p, t = pattern.split("/"), topic.split("/")
        for i, part in enumerate(p):
            if part == "#":
                return True
            if i >= len(t) or part not in ("+", t[i]):
                return False
        return len(p) == len(t)

    def serve(self, sock):
        mine, client = [], {}
        try:
            kind, body = self.packet(sock)
            self.awake.wait()
            assert kind == 0x10 and body[:7] == b"\0\4MQTT\4", body[:7]
            flags, rest, texts = body[7], body[10:], []
            while rest:
                n = struct.unpack(">H", rest[:2])[0]
                texts.append(rest[2:2 + n].decode())
                rest = rest[2 + n:]
            client.update(flags=flags, texts=texts)
            self.asked.append(client)
            code = self.refuse or (4 if self.user and tuple(texts[1:]) != self.user else 0)
            if not code:
                self.clients.append((sock, mine))  # before the answer: a test may look at once
            sock.sendall(bytes([0x20, 2, 0, code]))
            if code:
                return sock.close()
            while True:
                kind, body = self.packet(sock)
                self.awake.wait()
                if kind == 0x82:
                    n = struct.unpack(">H", body[2:4])[0]
                    topic = body[4:4 + n].decode()
                    assert body[4 + n:] == b"\0"
                    bad = topic in self.forbidden
                    sock.sendall(b"\x90\3" + body[:2] + (b"\x80" if bad else b"\0"))
                    if not bad:
                        mine.append(topic)
                        for name, payload in self.kept.items():
                            if self.matches(topic, name):
                                sock.sendall(self.made(0x31, struct.pack(">H", len(name.encode())) + name.encode() + payload))
                elif kind & 0xF0 == 0x30:
                    n = struct.unpack(">H", body[:2])[0]
                    self.got.append((body[2:2 + n].decode(), body[2 + n:], kind))
                elif kind == 0xC0 and self.answers:
                    sock.sendall(b"\xD0\0")
        except (OSError, ValueError):
            pass
        finally:
            sock.close()

    def send(self, topic, payload, keep=False, pieces=1):
        payload = payload if isinstance(payload, bytes) else (payload if isinstance(payload, str) else json.dumps(payload)).encode()
        if keep:
            self.kept[topic] = payload
        data = self.made(0x30, struct.pack(">H", len(topic.encode())) + topic.encode() + payload)
        for sock, mine in list(self.clients):
            if any(self.matches(m, topic) for m in mine):
                with contextlib.suppress(OSError):
                    for i in range(0, len(data), max(1, len(data) // pieces)):
                        sock.sendall(data[i:i + max(1, len(data) // pieces)])

    def cut(self):
        for sock, _ in self.clients:
            with contextlib.suppress(OSError):
                sock.shutdown(socket.SHUT_RDWR)
        self.clients.clear()

    def close(self):
        self.server.close()
        self.cut()


def until(check, seconds=8):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        with contextlib.suppress(OSError, ValueError):
            if check():
                return True
        time.sleep(0.01)
    return False


class Connection(unittest.TestCase):
    def broker(self, **options):
        broker = Broker(**options)
        self.addCleanup(broker.close)
        return broker

    def client(self, broker, folder=".", **settings):
        self.log = []
        client = eg_mqtt.Mqtt({"host": "127.0.0.1", "port": broker.port, **settings}, folder, self.log.append)
        self.addCleanup(client.close)
        return client

    def test_messages_and_commands(self):
        broker = self.broker()
        broker.kept["home/status"] = b"online"
        client = self.client(broker)
        self.assertTrue(client.wait(5))
        air, status = client.source("home/air#climate.temperature"), client.source("home/status")
        self.assertTrue(until(lambda: status.get()))
        self.assertEqual((status.text(), status.get()[2]), ("online", True), "an old message is marked as one")
        self.assertRaises(OSError, air.get)
        broker.send("home/air", {"climate": {"temperature": 21.5}})
        self.assertTrue(until(lambda: air.get()))
        value, age, kept = air.get()
        self.assertEqual((value, kept, air.count()), (21.5, False, 1))
        self.assertLess(age, 5)
        client.online("home/status=online")()
        self.assertRaises(OSError, client.online("home/status=offline"))
        client.publish("home/plug/set", "ON")
        self.assertTrue(until(lambda: broker.got))
        self.assertEqual(broker.got, [("home/plug/set", b"ON", 0x30)], "never one that the server keeps")
        for wrong in ("home/#", "home/+/set", "", "a\0b"):
            self.assertRaises(ValueError, client.publish, wrong, "ON")

    def test_large_messages_in_pieces(self):
        broker = self.broker()
        client = self.client(broker)
        client.wait(5)
        source = client.source("big")
        self.assertTrue(until(lambda: broker.clients and broker.clients[0][1]))
        broker.send("big", "x" * 200_000, pieces=50)
        self.assertTrue(until(lambda: len(source.get()[0]) == 200_000))
        broker.send("big", "y" * 300_000)
        broker.send("big", "after")
        self.assertTrue(until(lambda: source.get()[0] == "after"), "a message that is too large is left out")
        self.assertEqual(source.count(), 2)

    def test_a_lost_connection_forgets_what_it_knew_and_comes_back(self):
        broker = self.broker()
        client = self.client(broker)
        client.wait(5)
        source = client.source("home/air")
        self.assertTrue(until(lambda: broker.clients[0][1]))
        broker.send("home/air", "20")
        self.assertTrue(until(source.get))
        broker.cut()
        self.assertTrue(until(lambda: not client.messages))
        self.assertRaises(OSError, source.get)
        self.assertTrue(until(lambda: broker.clients and broker.clients[0][1]), "it subscribes again")
        self.assertRaises(OSError, source.get)
        broker.send("home/air", "21")
        self.assertTrue(until(lambda: source.get()[0] == "21"))
        self.assertEqual(len([x for x in self.log if "no connection" in x]), 1, self.log)

    def test_after_the_computer_was_asleep_no_message_passes_for_a_new_one(self):
        for clocks in (("time",), ("time", "monotonic")):  # Linux and macOS, and a program that was frozen
            for when in ("waiting, the message is there", "waiting, the message comes later", "taking the message"):
                with self.subTest((clocks, when)):
                    self.sleep_while(clocks, when)

    def sleep_while(self, clocks, when):
        gone = [0]
        clock = {name: (lambda name=name: getattr(time, name)() + gone[0]) if name in clocks else getattr(time, name) for name in ("time", "monotonic")}
        with mock.patch.object(eg_mqtt, "time", mock.Mock(wraps=time, **clock)):
            broker = self.broker()
            client = self.client(broker)
            client.wait(5)
            source, other = client.source("home/air"), client.source("home/door")
            self.assertTrue(until(lambda: len(broker.clients[0][1]) == 2))
            broker.send("home/air", "20", keep=True)
            broker.send("home/door", "shut")
            self.assertTrue(until(lambda: client.last("home/door")))
            looks, take, slept = client.look_at_clocks, client.receive, threading.Event()

            def sleep():
                if not slept.is_set():
                    gone[0] = 7200
                    if when != "waiting, the message comes later":
                        broker.send("home/air", "21", keep=True)
                    slept.set()

            def look():
                if when != "taking the message":
                    sleep()
                looks()

            def receive(sock, first):
                sleep()
                return take(sock, first)

            if when == "taking the message":
                client.receive = receive
                broker.send("home/air", "20.5")
            client.look_at_clocks = look
            self.assertTrue(until(slept.is_set))
            if when == "waiting, the message comes later":
                broker.send("home/air", "21", keep=True)
            self.assertTrue(until(lambda: client.last("home/air") and source.text() == "21"))
            self.assertIsNone(source.age)
            self.assertRaises(OSError, other.get)

    def test_a_slow_line_or_a_slow_computer_is_no_pause(self):
        gone, spent = [0], [0]
        with mock.patch.object(eg_mqtt, "time", mock.Mock(wraps=time, monotonic=lambda: time.monotonic() + gone[0], time=lambda: time.time() + gone[0], thread_time=lambda: time.thread_time() + spent[0])):
            broker = self.broker()
            client = self.client(broker)
            client.wait(5)
            source, looks = client.source("home/air"), client.look_at_clocks

            def look():  # each piece of the message takes a second
                gone[0] += 0.5
                looks()

            def busy(topic, payload):  # and then the program works on it for 20
                gone[0] += 20
                spent[0] += 20

            client.look_at_clocks, client.watch = look, busy
            self.assertTrue(until(lambda: broker.clients[0][1]))
            broker.send("home/air", "x" * 200_000, pieces=12)
            self.assertTrue(until(lambda: client.last("home/air")))
            broker.send("home/air", "21")
            self.assertTrue(until(lambda: client.last("home/air") and source.text() == "21"))
            self.assertEqual([x for x in self.log if "no connection" in x], [])

    def test_a_server_that_goes_silent_counts_as_gone(self):
        broker = self.broker()
        broker.answers = False
        with mock.patch.object(eg_mqtt, "ASK_SECONDS", 1), mock.patch.object(eg_mqtt, "SILENT_SECONDS", 2):
            client = self.client(broker)
            client.wait(5)
            self.assertTrue(until(lambda: "silent" in client.problem))

    def test_a_slow_search_for_the_server_is_no_silence(self):
        create, gone = socket.create_connection, [0]

        def slow(*args, **more):
            gone[0] += 60
            return create(*args, **more)

        clock = mock.Mock(wraps=time, monotonic=lambda: time.monotonic() + gone[0], time=lambda: time.time() + gone[0])
        with mock.patch.object(eg_mqtt, "time", clock), mock.patch.object(eg_mqtt.socket, "create_connection", slow):
            client = self.client(self.broker())
            self.assertTrue(client.wait(5))
            time.sleep(1.5)
            self.assertEqual([x for x in self.log if "no connection" in x], [])

    def test_what_waited_in_a_server_that_stood_still_is_not_taken(self):
        client = self.client(self.broker())
        client.wait(5)
        quiet = mock.Mock(recv=lambda length: b"x")
        for silent, taken in ((8, True), (12, False)):
            client.close()
            client.clocks, client.heard = None, (time.monotonic() - silent, time.thread_time())
            if taken:
                self.assertEqual(client.take(quiet, 1), b"x")
                self.assertLess(time.monotonic() - client.heard[0], 1, "a sign of life")
            else:
                self.assertRaisesRegex(OSError, "silent", client.take, quiet, 1)

    def frozen(self, seconds):
        """The server stands still for so long. A device sends once a second for half that time, and is silent from then on: the server gets to
        its messages only when it wakes, and those of others first. Returns what the program makes of them: [(number, real age, stated age)]."""
        broker = self.broker()
        client = self.client(broker)
        self.assertTrue(client.wait(5))
        air = client.source("air")
        self.assertTrue(until(lambda: broker.clients[0][1]))
        broker.send("air", "0")
        self.assertTrue(until(lambda: air.get() and client.settling.over, 12))
        broker.awake.clear()
        sent, seen = [], []
        for _ in range(int(seconds / 2)):
            time.sleep(1)
            sent.append(time.monotonic())
        time.sleep(seconds - seconds // 2)
        broker.awake.set()
        # The worst case: the new connection comes first, and then the messages, some of them a while later.
        self.assertTrue(until(lambda: client.ready.is_set() and any(mine for _, mine in broker.clients[1:]), 15))
        for n, at in enumerate(sent, 1):
            broker.send("air", str(n))
            time.sleep(4 / len(sent))
            with contextlib.suppress(OSError):
                payload, _, kept = air.get()
                if payload != "0":
                    seen.append((int(payload), time.monotonic() - sent[int(payload) - 1], None if kept else air.age))
        self.assertTrue(seen)
        last = air.get()
        self.assertTrue(until(lambda: client.settling.over, seconds + 15))
        self.assertEqual(air.get()[2], last[2], "it does not become new by waiting")
        broker.send("air", "now")
        self.assertTrue(until(lambda: air.get()[0] == "now"))
        self.assertFalse(air.get()[2], "from then on, ages are known again")
        return seen

    def test_what_waited_in_a_frozen_server_does_not_look_new(self):
        with mock.patch.multiple(eg_mqtt, SETTLE_SECONDS=5, LONGEST_SETTLING=120):
            with concurrent.futures.ThreadPoolExecutor() as both:  # at once, to save time
                for seconds, seen in zip((12, 40), both.map(self.frozen, (12, 40))):
                    self.assertEqual([x for x in seen if x[2] is not None and x[1] - x[2] > 1], [], seconds)

    def test_the_first_seconds_of_a_connection(self):
        """How long they last: at least 5 s, as long as the silence before, and all of it with prompt answers."""
        clock = [1000.0]
        with mock.patch.multiple(eg_mqtt, SETTLE_SECONDS=5, LONGEST_SETTLING=120), mock.patch.object(eg_mqtt, "time", mock.Mock(monotonic=lambda: clock[0], time=lambda: clock[0], thread_time=lambda: 0)):
            def lasts(settling, delays=()):
                begun, delays = clock[0], list(delays)
                while not settling.over:
                    self.assertLess(clock[0] - begun, 1000)
                    if settling.ask():
                        clock[0] += delays.pop(0) if delays else 0.01
                        settling.heard = clock[0], clock[0]
                        settling.answered()
                    clock[0] += 0.05
                return round(clock[0] - begun)

            settling = eg_mqtt.Settling()
            self.assertIn(lasts(settling), (5, 6))
            for silent, seconds in ((3, 5), (40, 40), (3600, 120)):
                clock[0] += silent
                settling.connected()
                self.assertIn(lasts(settling), (seconds, seconds + 1, seconds + 2, seconds + 3), silent)
            settling.connected()
            self.assertIn(lasts(settling, [0.01, 0.01, 8]), range(17, 21), "it stood still once more, for 8 s")
            clock[0] += 40
            settling.connected()
            settling.heard = clock[0], clock[0]
            clock[0] += 1
            settling.connected()
            self.assertGreaterEqual(lasts(settling), 40, "a connection that broke at once does not make it shorter")

    def test_a_quiet_server_keeps_the_connection_and_one_that_is_back_is_found_soon(self):
        with mock.patch.object(eg_mqtt, "ASK_SECONDS", 1), mock.patch.object(eg_mqtt, "SILENT_SECONDS", 3), mock.patch.object(eg_mqtt, "LONGEST_WAIT", 2):
            broker = self.broker()
            client = self.client(broker)
            client.wait(5)
            time.sleep(5)
            self.assertEqual([x for x in self.log if "no connection" in x], [])
            broker.refuse = 3
            broker.cut()
            time.sleep(6)  # without a limit, the next attempt after this would come 7 seconds after the last
            broker.refuse = 0
            began = time.monotonic()
            self.assertTrue(client.wait(8))
            self.assertLess(time.monotonic() - began, 3)

    def test_what_the_server_refuses(self):
        client = self.client(self.broker(refuse=5))
        self.assertFalse(client.wait(0.5))
        self.assertRaisesRegex(OSError, "not allowed", client.publish, "a", "b")
        broker = self.broker(forbidden=("secret",))
        client = self.client(broker)
        client.wait(5)
        client.source("secret")
        self.assertTrue(until(lambda: any("does not let" in x and "secret" in x for x in self.log)))

    def test_name_and_password_from_a_file(self):
        broker = self.broker(user=("me", "a secret"))
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "mqtt.txt")
            with open(os.open(path, os.O_WRONLY | os.O_CREAT, 0o600), "w") as fh:
                fh.write("a secret\n")
            self.assertTrue(self.client(broker, folder, username="me", password_file="mqtt.txt").wait(5))
            self.assertFalse(self.client(broker, folder, username="other", password_file="mqtt.txt").wait(0.5))
            self.assertTrue(until(lambda: self.log))
            self.assertIn("wrong user name or password", self.log[0])
            self.assertNotIn("a secret", "".join(self.log))
            if os.name == "posix":
                os.chmod(path, 0o644)
                self.assertRaisesRegex(ValueError, "read by others", self.client, broker, folder, username="me", password_file="mqtt.txt")

    def test_without_encryption_only_at_home(self):
        for address, home in (("127.0.0.1", True), ("192.168.1.5", True), ("10.0.0.2", True), ("::1", True), ("fe80::1%eth0", True), ("fd12::1", True), ("::ffff:192.168.1.5", True),
                              ("8.8.8.8", False), ("2606:4700::1111", False), ("::ffff:8.8.8.8", False)):
            self.assertEqual(eg_mqtt.at_home(address), home, address)
        broker = self.broker()
        real, eg_mqtt.at_home = eg_mqtt.at_home, lambda address: False
        self.addCleanup(setattr, eg_mqtt, "at_home", real)
        client = self.client(broker, username="me")
        self.assertFalse(client.wait(0.5))
        self.assertIn("tls", client.problem)
        self.assertEqual(broker.asked, [], "it says nothing to such a server")

    def test_nothing_ends_the_connection_for_good(self):
        def broken(line):
            raise ValueError("I/O operation on closed file")
        broker = self.broker()
        client = eg_mqtt.Mqtt({"host": "127.0.0.1", "port": broker.port}, ".", broken)
        self.addCleanup(client.close)
        client.wait(5)
        source = client.source("a")
        for nonsense in (b"\x30\x01\x00", b"\x30\x02\x00\x09", b"\x90\xff\xff\xff\xff"):
            self.assertTrue(until(lambda: broker.clients and broker.clients[0][1]))
            sock = broker.clients.pop(0)[0]
            sock.sendall(nonsense)
        self.assertTrue(until(lambda: broker.clients and broker.clients[0][1], 20))
        broker.send("a", "1")
        self.assertTrue(until(source.get))

    def test_only_what_was_asked_for_is_kept(self):
        broker = self.broker()
        client = self.client(broker)
        client.wait(5)
        client.source("a")
        self.assertTrue(until(lambda: broker.clients[0][1]))
        broker.clients[0][1].append("#")
        broker.send("b", "x")
        broker.send("a", "x")
        self.assertTrue(until(lambda: client.messages))
        self.assertEqual((list(client.messages), list(client.counts)), (["a"], ["a"]))

    def test_settings_with_mistakes(self):
        for wrong in ({}, None, {"host": ""}, {"host": "a", "port": 0}, {"host": "a", "port": True}, {"host": "a", "tls": 1}, {"host": "a", "password": "x"},
                      {"host": "a", "password_file": "x"}, {"host": "a", "ca_file": "x"}, {"host": "a\n"}):
            self.assertRaises(ValueError, eg_mqtt.check_settings, wrong)
        self.assertEqual(eg_mqtt.check_settings({"host": "a", "tls": True})["port"], 8883)


class Values(unittest.TestCase):
    def test_no_guessing(self):
        for payload, path, number in ((b"21.5", "", 21.5), (b" -3 ", "", -3), (b'{"a": [1, {"b": "2e1"}]}', "a.1.b", 20)):
            self.assertEqual(eg_topics.as_number(eg_topics.pick(payload, path)), number)
        for payload, path in ((b"", ""), (b"unavailable", ""), (b"nan", ""), (b"1_000", ""), (b"\xff", ""), (b'{"a": true}', "a"), (b'{"a": null}', "a"), (b'{"a": NaN}', "a"),
                              (b'{"a": 1}', "b"), (b"[1]", "1"), (b"[1]", "-1"), (b"{", "a"), (b"1e999", "")):
            with self.subTest(payload), self.assertRaises(ValueError):
                eg_topics.as_number(eg_topics.pick(payload, path))
        self.assertEqual([eg_topics.as_text(v) for v in (True, "True", "true", 1, "ON")], ["true", "true", "true", "1", "ON"])


DEVICE = {"ids": ["x"], "name": "Kitchen"}
BRIDGE = [{"topic": "zigbee2mqtt/bridge/state", "value_template": "{{ value_json.state }}"}, {"topic": "zigbee2mqtt/kitchen/availability", "value_template": "{{ value_json.state }}"}]


class Finding(unittest.TestCase):
    """The descriptions follow the documentation of each program. None was recorded from a real device."""

    def find(self, messages):
        finder = eg_find.Finder()
        for topic, d in messages.items():
            finder.feed(topic, d if isinstance(d, bytes) else json.dumps(d).encode())
        return finder.results()

    def one(self, topic, d):
        found = self.find({topic: d})
        self.assertEqual(len(found), 1, found)
        return found[0]

    def test_a_zigbee_sensor(self):
        found = self.one("homeassistant/sensor/0x1/temperature/config", {"name": "Temperature", "unit_of_measurement": "°C", "state_class": "measurement", "state_topic": "zigbee2mqtt/kitchen",
                                                                       "value_template": "{{ value_json.temperature }}", "availability": BRIDGE, "availability_mode": "all", "device": DEVICE})
        self.assertEqual(found, {"name": "zigbee2mqtt/kitchen#temperature", "label": "Kitchen Temperature", "unit": "°C", "type": "number", "output": False, "device": "Kitchen", "driver": "mqtt_sensor", "point": "value",
                                 "settings": {"value": "zigbee2mqtt/kitchen#temperature", "online": "zigbee2mqtt/bridge/state#state=online", "online_too": "zigbee2mqtt/kitchen/availability#state=online", "stale_after": 0}})

    def test_a_contact_with_true_and_false(self):
        found = self.one("homeassistant/binary_sensor/0x2/contact/config", {"device_class": "door", "payload_on": False, "payload_off": True, "stat_t": "zigbee2mqtt/door", "val_tpl": "{{ value_json.contact }}", "avty": BRIDGE[:1], "dev": {"name": "Door"}})
        self.assertEqual((found["settings"]["on"], found["settings"]["off"], found["label"], found["driver"]), ("false", "true", "Door door", "mqtt_contact"))
        self.assertEqual(found["class"], "door")

    def test_esphome_with_short_names(self):
        found = self.one("homeassistant/switch/tank/pump/config", {"~": "tank", "name": "Pump", "stat_t": "~/switch/pump/state", "cmd_t": "~/switch/pump/command", "avty_t": "~/status", "dev": {"name": "Tank"}})
        self.assertEqual(found["settings"], {"online": "tank/status=online", "state": "tank/switch/pump/state", "state_on": "ON", "state_off": "OFF", "command": "tank/switch/pump/command", "command_on": "ON", "command_off": "OFF"})
        self.assertTrue(found["output"])

    def test_a_whole_device_in_one_message(self):
        found = self.find({"homeassistant/device/x/config": {"dev": DEVICE, "o": {"name": "own"}, "avty_t": "x/online", "pl_avail": "1", "stat_t": "x/state", "cmps": {
            "a": {"p": "sensor", "name": "Level", "unit_of_meas": "%", "val_tpl": "{{ value_json['tank']['level'] | float }}"}, "gone": {"p": "sensor"}, "b": {"p": "climate", "name": "Air"}}}})
        self.assertEqual([(f.get("name"), "problem" in f) for f in found], [("x/state#tank.level", False), (None, True)])
        self.assertEqual(found[0]["settings"]["online"], "x/online=1")

    def test_tasmota(self):
        config = {"dn": "Plug", "fn": ["Plug", None], "t": "plug_1", "ft": "%prefix%/%topic%/", "tp": ["cmnd", "stat", "tele"], "ofln": "Offline", "onln": "Online", "state": ["OFF", "ON", "TOGGLE", "HOLD"], "rl": [1, 0, 0], "ver": 1}
        found = self.find({"tasmota/discovery/AABB/config": config, "tasmota/discovery/AABB/sensors": {"sn": {"Time": "x", "ENERGY": {"Power": 12, "TotalStartTime": "y"}, "TempUnit": "C"}, "ver": 1}})
        self.assertEqual([(f["name"], f["label"], f["unit"]) for f in found], [("tele/plug_1/SENSOR#ENERGY.Power", "Plug ENERGY Power", "W"), ("stat/plug_1/POWER", "Plug", "")])
        self.assertEqual((found[1]["settings"]["command"], found[1]["settings"]["online"]), ("cmnd/plug_1/POWER", "tele/plug_1/LWT=Online"))

    def test_a_bridge_does_not_vouch_for_the_device(self):
        d = {"stat_t": "x", "unit_of_meas": "W", "avty": BRIDGE[:1]}
        self.assertEqual(self.one("homeassistant/sensor/x/config", d)["settings"]["stale_after"], 3 * 3600)
        self.assertEqual(self.one("homeassistant/binary_sensor/x/config", d)["settings"]["stale_after"], 25 * 3600)
        self.assertEqual(self.one("homeassistant/sensor/x/config", {**d, "avty": BRIDGE})["settings"]["stale_after"], 0)
        self.assertIn("never says", self.one("homeassistant/binary_sensor/x/config", {**d, "off_delay": 5})["problem"])

    def test_a_hostile_description_costs_little(self):
        started = time.perf_counter()
        for text in ("{{ value_json.a | round(" + " " * 30_000 + "x }}", "{{ value_json.a" + " | round( )" * 2500 + "x }}", "{{" + " " * 30_000 + "x"):
            self.assertIn("too long", self.one("homeassistant/sensor/x/config", {"stat_t": "x", "unit_of_meas": "W", "val_tpl": text})["problem"])
        for size in range(200, 300):
            self.assertIn("problem", self.one("homeassistant/sensor/x/config", {"stat_t": "x", "unit_of_meas": "W", "val_tpl": "{{ value_json.a | round(" + " " * (size - 30) + "x }}"}))
        self.assertLess(time.perf_counter() - started, 2)
        finder = eg_find.Finder()
        for i in range(3000):
            finder.feed("homeassistant/sensor/%d/config" % i, b"x" * 30_000)
        finder.feed("homeassistant/sensor/big/config", b"x" * 40_000)
        self.assertLessEqual(sum(map(len, finder.heard.values())), eg_find.LARGEST)
        for i in range(3000):
            finder.feed("homeassistant/sensor/%d/config" % i, b"")
        self.assertEqual((finder.heard, finder.size), ({}, 0))
        self.assertFalse(finder.feed("homeassistant/sensor/bed/state", b"20"), "a reading, not a description")

    def test_what_it_does_not_understand_it_says(self):
        base = {"name": "X", "stat_t": "x", "unit_of_meas": "W", "avty_t": "x/online"}
        for more, why in (({"val_tpl": "{{ value_json.a * 2 }}"}, "calculates"), ({"val_tpl": "{{ states('sensor.y') }}"}, "calculates"), ({"stat_t": "x/#"}, "topic"), ({"unit_of_meas": None}, "words"),
                          ({"stat_t": "küche"}, "simpler"), ({"avty": [{"t": str(i)} for i in range(3)]}, "two"), ({"exp_aft": "soon"}, "cannot use"), ({"stat_t": 5}, "topic")):
            with self.subTest(more):
                found = self.one("homeassistant/sensor/x/config", {**base, **more})
                self.assertIn(why, found["problem"])
                self.assertNotIn("settings", found)
        self.assertIn("nobody could tell", self.one("homeassistant/switch/x/config", {"stat_t": "x", "cmd_t": "y"})["problem"])
        for nonsense in (b"{", b"[]", b"5", b"\xff", {"dev": 5, "avty": 5}, b"[" * 30_000):
            with self.subTest(nonsense[:5] if isinstance(nonsense, bytes) else nonsense):
                self.assertIn("problem", self.one("homeassistant/sensor/x/config", nonsense))
                self.assertIn("problem", self.one("tasmota/discovery/A/config", nonsense))
                self.assertIn("problem", self.one("homeassistant/device/x/config", nonsense))
        self.assertEqual(self.find({"homeassistant/status": b"online", "homeassistant/sensor/x/config": b""}), [])
        self.assertNotIn("\x1b", self.one("homeassistant/sensor/x/config", {**base, "name": "\x1b[2J"})["label"])

    def test_every_suggestion_fits_its_driver(self):
        for topic, d in (("homeassistant/sensor/x/config", {"stat_t": "x", "unit_of_meas": "W"}), ("homeassistant/binary_sensor/x/config", {"stat_t": "x"}), ("homeassistant/switch/x/config", {"stat_t": "x", "cmd_t": "y", "avty_t": "z"})):
            found = self.one(topic, d)
            with open(os.path.join(HERE, "..", "hardware", "drivers", found["driver"], "driver.json"), encoding="utf-8") as fh:
                declared = json.load(fh)
            eg_devices.fill_settings(declared, found["settings"], "test")
            self.assertIn(found["point"], declared["points"])


class Hub(http.server.BaseHTTPRequestHandler):
    """Only the reply to a pairing code."""
    replies, asked = [], []

    def do_POST(self):
        self.asked.append((self.path, json.loads(self.rfile.read(int(self.headers["Content-Length"])))))
        status, headers, body = self.replies.pop(0)
        self.send_response(status)
        for item in headers.items():
            self.send_header(*item)
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

    def log_message(self, *args):
        pass


class SigningHub(http.server.BaseHTTPRequestHandler):
    """The hub's side of the link, from the description in hardware/README.md. The owner adds "air" at once."""
    syncs = []

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        headers = {}
        if self.path.endswith("/pair"):
            reply = {"node": "n_test", "key": "a-key", "url": "x"}
        else:
            nonce, digest = self.headers["X-EG-Nonce"], hashlib.sha256(body).hexdigest()
            expected = hmac.new(b"a-key", ("v1:n_test:%s:%s:%s" % (self.headers["X-EG-Timestamp"], nonce, digest)).encode(), "sha256").hexdigest()
            assert hmac.compare_digest(expected, self.headers["X-EG-Signature"])
            self.syncs.append(json.loads(body))
            reply = {"commands": [], "mode": "live", "picked": ["air"]}
            raw = json.dumps(reply).encode()
            headers["X-EG-Signature"] = hmac.new(b"a-key", ("v1:reply:%s:%s" % (nonce, hashlib.sha256(raw).hexdigest())).encode(), "sha256").hexdigest()
        self.send_response(200)
        for item in headers.items():
            self.send_header(*item)
        self.end_headers()
        self.wfile.write(json.dumps(reply).encode())

    def log_message(self, *args):
        pass


class AtHome(unittest.TestCase):
    def test_pairing(self):
        server = http.server.HTTPServer(("127.0.0.1", 0), Hub)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        url = "http://127.0.0.1:%d" % server.server_port
        Hub.asked.clear()
        Hub.replies[:] = [(200, {}, {"node": "n_1", "key": "k-2", "url": "https://elsewhere.example"})]
        self.assertEqual(home.pair(url + "/", "ABC", "den"), "EG_URL=%s\nEG_NODE_ID=n_1\nEG_NODE_KEY=k-2\n" % url)
        self.assertEqual(Hub.asked, [("/api/node/v1/pair", {"code": "ABC", "name": "den"})])
        with mock.patch.dict(os.environ, {"http_proxy": "http://127.0.0.1:9", "no_proxy": ""}):
            Hub.replies[:] = [(200, {}, {"node": "n", "key": "k"})]
            home.pair(url, "ABC", "den")
        for reply, why in (((307, {"Location": url + "/other"}, {}), "another address"), ((403, {}, {}), "did not accept"), ((429, {}, {}), "Wait"),
                           ((200, {}, {"node": "n_1\nEG_URL=https://x", "key": "k"}), "in order"), ((200, {}, {"node": "n"}), "in order"), ((200, {}, []), "in order")):
            Hub.replies[:] = [reply]
            with self.assertRaisesRegex(home.DeviceError, why):
                home.pair(url, "ABC", "den")
        self.assertEqual({path for path, _ in Hub.asked}, {"/api/node/v1/pair"}, "the code follows no redirect")
        with self.assertRaisesRegex(home.eg_node.NodeError, "https"):
            home.pair("http://hub.example", "ABC", "den")
        with self.assertRaisesRegex(home.DeviceError, "https"):
            home.pair("https://hub.example\nEG_NODE_KEY=x", "ABC", "den")

    def test_from_the_code_to_the_picked_readings(self):
        """home.py as a program: pairing, its questions, the list, and readings only of what was picked."""
        server = http.server.HTTPServer(("127.0.0.1", 0), SigningHub)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        broker = Broker()
        self.addCleanup(broker.close)
        broker.send("homeassistant/sensor/a/config", {"name": "Air", "stat_t": "air", "unit_of_meas": "°C", "avty_t": "air/online"}, True)
        broker.send("homeassistant/binary_sensor/d/config", {"name": "Door", "stat_t": "door", "avty_t": "air/online"}, True)
        for topic, text in (("air/online", "online"), ("air", "20.5"), ("door", "ON")):
            broker.send(topic, text, True)
        with tempfile.TemporaryDirectory() as folder:
            command = [sys.executable, os.path.join(HERE, "..", "hardware", "home.py"), "--folder", os.path.join(folder, "home"), "--interval", "0.2"]
            env = {k: v for k, v in os.environ.items() if not k.startswith("EG_")}
            env.update(PYTHONIOENCODING="utf-8", PYTHONUNBUFFERED="1")
            SigningHub.syncs.clear()
            for arguments, answers in ((["http://127.0.0.1:%d" % server.server_port, "ABCD-1234"], "127.0.0.1:%d\nno\nno\n\n\n\nyes\n" % broker.port), ([], "")):
                program = subprocess.Popen(command + arguments, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env)
                try:
                    program.stdin.write(answers.encode())
                    program.stdin.close()
                    before = len(SigningHub.syncs)
                    self.assertTrue(until(lambda: any(s.get("readings") for s in SigningHub.syncs[before:]), 25), SigningHub.syncs[-3:])
                finally:
                    program.kill()
                    said = program.stdout.read().decode()
                    program.stdout.close()
                    program.wait()
                self.assertNotIn("sync failed", said)
                self.assertNotIn("a-key", said)
            self.assertRegex(subprocess.run(command + ["http://127.0.0.1:%d" % server.server_port, "x"], env=env, capture_output=True).stderr.decode(), "connected already")
        first = next(s for s in SigningHub.syncs if "found" in s)
        self.assertEqual([f["name"] for f in first["found"]], ["air", "door"])
        self.assertNotIn("readings", first)
        self.assertEqual([s["readings"] for s in SigningHub.syncs if s.get("readings")][0], {"air": [20.5, None]}, "the server had kept it")
        self.assertFalse(any("door" in s.get("readings", {}) for s in SigningHub.syncs))

    def made(self, share=True):
        it = home.Home(share, lambda line: None)
        it.mqtt = eg_topics.Topics(lambda: int(time.monotonic() * 1000))
        self.say(it, "temp", {"stat_t": "air#t".split("#")[0], "val_tpl": "{{ value_json.t }}", "unit_of_meas": "°C", "avty_t": "air/online", "name": "Air"})
        self.say(it, "door", {"stat_t": "door", "avty_t": "door/online", "name": "Door"}, "binary_sensor")
        self.say(it, "plug", {"stat_t": "plug", "cmd_t": "plug/set", "avty_t": "plug/online", "name": "Plug"}, "switch")
        for topic, payload in (("air", b'{"t": 20.5}'), ("air/online", b"online"), ("door", b"ON"), ("door/online", b"online"), ("plug", b"ON"), ("plug/online", b"online")):
            it.mqtt.deliver(topic, payload)
        return it

    def say(self, it, name, d, kind="sensor"):
        it.feed("homeassistant/%s/%s/config" % (kind, name), json.dumps(d).encode())
        it.looked = 0

    def test_only_what_was_picked_is_read(self):
        it = self.made()
        out = it.outgoing()
        self.assertEqual(out, {"found": [{"name": "air#t", "label": "Air", "unit": "°C", "type": "number"}, {"name": "door", "label": "Door", "unit": "", "type": "boolean"}]})
        it.incoming({}, out)
        self.assertEqual(it.outgoing(), {"readings": {}}, "the list goes once, and no reading before one is picked")
        it.incoming({"picked": ["air#t", "plug", "plug/set", "nothing", 5, None, "x" * 500]}, {})
        self.assertEqual(it.outgoing(), {"readings": {"air#t": 20.5}}, "never a switch or anything that was not offered")
        it.mqtt.deliver("air/online", b"offline")
        self.assertEqual(it.outgoing(), {"readings": {}})
        it.incoming({"picked": ["door"], "find": True}, {})
        out = it.outgoing()
        self.assertEqual((len(out["found"]), "readings" in out), (2, False), "one of them at a time, or the message could be too long")
        it.incoming({}, out)
        self.assertEqual(it.outgoing(), {"readings": {"door": True}})
        for odd in ({"picked": {}}, {"picked": "door"}, {"find": 1}):
            it.incoming(odd, {})
        self.assertEqual(it.picked, ["door"])

    def test_every_reading_goes_with_its_age(self):
        it, now = self.made(), [1_000_000]
        it.mqtt.clock_ms = lambda: now[0]
        it.mqtt.deliver("air", b'{"t": 20.5}')
        it.incoming({"picked": ["air#t"]}, it.outgoing())
        it.outgoing()
        for later, sent in ((1900, 20.5), (100, [20.5, 2]), (73_000, [20.5, 75])):
            now[0] += later
            self.assertEqual(it.outgoing(), {"readings": {"air#t": sent}})
        it.mqtt.forget()  # the connection was lost
        self.assertEqual(it.outgoing(), {"readings": {}})
        it.mqtt.deliver("air/online", b"online", True)
        it.mqtt.deliver("air", b'{"t": 20.5}', True)
        self.assertEqual(it.outgoing(), {"readings": {"air#t": [20.5, 75]}}, "the kept one is not newer")
        it.mqtt.forget()
        it.mqtt.deliver("air/online", b"online", True)
        it.mqtt.deliver("air", b'{"t": 21.5}', True)
        self.assertEqual(it.outgoing(), {"readings": {"air#t": [21.5, None]}}, "nobody knows when it came")
        it.mqtt.deliver("air", b'{"t": 21.5}')
        self.assertEqual(it.outgoing(), {"readings": {"air#t": 21.5}})

    def test_a_kept_message_does_not_begin_the_time_again(self):
        now = [0]
        topics = eg_topics.Topics(lambda: now[0])
        reading = topics.reading("t", ["bridge=online"], 100)
        for _ in range(3):
            topics.deliver("bridge", b"online", True)
            topics.deliver("t", b"5", True)
            self.assertEqual((reading.get(), reading.source.age), ("5", None))
            now[0] += 40_000
            topics.forget()
        topics.deliver("bridge", b"online", True)
        topics.deliver("t", b"5", True)
        with self.assertRaisesRegex(OSError, "120 seconds"):
            reading.get()

    def test_no_message_can_break_the_link(self):
        it = self.made()
        it.incoming({"picked": ["air#t", "door"]}, it.outgoing())
        for payload in (b"[" * 100_000, b'{"t": ' + b"9" * 4000 + b"}", b'{"t": 1e300}', b'{"t": NaN}', b"\xff"):
            it.mqtt.deliver("air", payload)
            self.assertEqual(it.outgoing(), {"readings": {"door": True}}, payload[:20])
        node = home.eg_node.Node("http://127.0.0.1:1", "n", "k")
        node.extra = mock.Mock(outgoing=mock.Mock(side_effect=RecursionError("x")))
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaisesRegex(home.eg_node.NodeError, "cannot reach"):
            node.sync({})

    def test_no_empty_list_at_the_start_but_when_all_are_gone(self):
        it = home.Home(True, lambda line: None)
        it.mqtt = eg_topics.Topics(lambda: 0)
        self.assertEqual(it.outgoing(), {"readings": {}})
        it.feed("homeassistant/sensor/a/config", b'{"stat_t": "a", "unit_of_meas": "W"}')
        out = it.outgoing()
        self.assertEqual(len(out["found"]), 1, "found at once, not at the next look")
        it.incoming({}, out)
        it.outgoing()
        it.feed("homeassistant/sensor/a/config", b"")
        it.looked, it.confirmed = 0, None  # the hub has asked for it again
        self.assertEqual(it.outgoing(), {"found": []})
        it = home.Home(True, lambda line: None)
        it.mqtt = eg_topics.Topics(lambda: 0)
        it.started -= 31
        self.assertEqual(it.outgoing(), {"found": []}, "nothing was heard for a while after a restart")

    def test_picked_ones_are_never_cut_off(self):
        it = self.made()
        for i in range(300):
            self.say(it, "s%d" % i, {"stat_t": "s/%d" % i, "avty_t": "s/online", "unit_of_meas": "W", "name": "A %03d" % i})
        last = "s/299"
        it.mqtt.deliver(last, b"7")
        it.mqtt.deliver("s/online", b"online")
        out = it.outgoing()
        self.assertNotIn(last, [f["name"] for f in out["found"]])
        it.incoming({"picked": [last, "s/0"]}, out)  # the hub remembers it from before a restart
        self.assertEqual(it.outgoing()["readings"], {last: 7})
        for state in (b"offline", b"online"):
            it.mqtt.deliver("s/online", state)
            it.confirmed, it.sent_at, it.turn = None, None, True
            self.say(it, "new" + state.decode(), {"stat_t": "n", "unit_of_meas": "W", "name": "A 000"})
            names = [f["name"] for f in it.outgoing()["found"]]
            self.assertEqual((set(names[:2]), len(names) <= 200), ({last, "s/0"}, True))

    def test_lists_leave_room_for_readings(self):
        it = self.made()
        kinds = []
        for i in range(6):
            out = it.outgoing()
            kinds.append(next(iter(out)))
            it.incoming({"picked": ["door"], "find": True}, out)
        self.assertEqual(kinds, ["found", "readings"] * 3)

    def test_a_flood_of_descriptions_costs_little(self):
        it = self.made()
        d = json.dumps({"dev": {"name": "x"}, "avty": [{"t": "a"}] * 1230, "cmps": {str(i): {"p": "sensor"} for i in range(500)}}).encode()
        few = json.dumps({"dev": {"name": "x"}, "avty": [{"t": "a"}] * 1230, "cmps": {str(i): {"p": "sensor", "stat_t": "s"} for i in range(90)}}).encode()
        self.assertLess(max(len(d), len(few)), eg_find.LONGEST)
        for i in range(120):
            it.feed("homeassistant/device/%d/config" % i, few if i % 2 else d)
        started = time.perf_counter()
        it.outgoing()
        self.assertLess(time.perf_counter() - started, 4)
        it.looked, started = 0, time.perf_counter()
        it.outgoing()
        self.assertLess(time.perf_counter() - started, 0.2, "nothing new, so no work")

    def test_long_names_cost_little(self):
        parts = {str(i): {"p": "sensor", "stat_t": "s"} for i in range(80)}
        for more in ({"dev": {"name": "x" * 28_000}}, {"unit_of_meas": "W" * 28_000}, {"pl_avail": "x" * 28_000, "avty_t": "a"}):
            it = self.made()
            for i in range(130):
                it.feed("homeassistant/device/%d/config" % i, json.dumps({"dev": {"name": "x"}, "unit_of_meas": "W", "cmps": parts, **more}).encode())
            started = time.perf_counter()
            it.outgoing()
            self.assertLess(time.perf_counter() - started, 5, list(more))
        it.feed("homeassistant/%s/config" % ("x" * 5000), b"{}")
        self.assertFalse([t for t in it.finder.heard if len(t) > 300])

    def test_a_lost_list_goes_again(self):
        it = self.made()
        self.assertIn("found", it.outgoing())  # its answer never comes
        it.incoming({}, it.outgoing())
        it.sent_at -= 11
        self.assertIn("found", it.outgoing())

    def test_a_refused_list_does_not_keep_the_connection_down(self):
        it = self.made()
        self.assertIn("found", it.outgoing())
        self.assertNotIn("found", it.outgoing(), "no answer came, so the next message goes without it")
        it.sent_at -= 11
        self.assertIn("found", it.outgoing())

    def test_find_uses_the_certificate_file_that_was_named(self):
        with tempfile.TemporaryDirectory() as folder:
            args = types.SimpleNamespace(server="127.0.0.1", out=os.path.join(folder, "devices.json"), token_file=None, tls=True, user=None, password_file=None, ca_file="own.pem", seconds=0)
            with self.assertRaisesRegex(devices.DeviceError, "own.pem in "):
                devices.command_find(args)
            open(os.path.join(folder, "own.pem"), "w").close()
            with mock.patch.object(devices, "Mqtt", side_effect=OSError("enough")) as made, self.assertRaisesRegex(devices.DeviceError, "enough"):
                devices.command_find(args)
            self.assertEqual(made.call_args[0][:2], ({"host": "127.0.0.1", "tls": True, "ca_file": "own.pem"}, folder))

    def test_without_a_yes_nothing_goes_out(self):
        it = self.made(share=False)
        it.incoming({"picked": ["door"], "find": True}, {})
        self.assertEqual(it.outgoing(), {})

    def test_a_long_list_fits_in_a_message(self):
        it = self.made()
        for i in range(500):
            self.say(it, "s%d" % i, {"stat_t": "%s/%d" % ("a" * 100, i), "unit_of_meas": "W", "name": "é" * 60 + str(i)})
        out = it.outgoing()
        self.assertGreater(len(out["found"]), 20)
        self.assertLess(len(json.dumps(out)), 21 * 1024)

    def test_the_names_of_the_devices(self):
        it = self.made()
        for i, device in enumerate(("Tank\u202e " + "x" * 60, "", 5, None, {"a": 1})):
            self.say(it, "d%d" % i, {"stat_t": "d/%d" % i, "unit_of_meas": "W", "name": "Power", "dev": {"name": device}})
        devices = {f["name"]: f.get("device") for f in it.outgoing()["found"]}
        self.assertEqual((devices["d/0"], devices["d/1"], devices["d/2"], devices["d/3"], devices["door"]), ("Tank? " + "x" * 34, None, "5", None, None))
        for i in range(300):
            self.say(it, "s%d" % i, {"stat_t": "s/%d" % i, "unit_of_meas": "W", "name": "P", "dev": {"name": "\U0001f600" * 40}})
        it.look()
        listed = it.listed()
        self.assertEqual(len(listed), len(it.offered))
        self.assertTrue(0 < sum("device" in f for f in listed) < len(listed), "long names of devices take no sensor's place")
        self.assertLess(len(json.dumps({"found": listed})), 30 * 1024)

    def test_the_kind_can_change(self):
        it = self.made()
        it.incoming({"picked": ["door"]}, it.outgoing())
        self.assertEqual(it.outgoing()["readings"], {"door": True})
        self.say(it, "door", {"stat_t": "door", "avty_t": "door/online", "name": "Door", "pl_on": "OPEN", "pl_off": "ON"}, "binary_sensor")
        it.incoming({}, it.outgoing())
        self.assertEqual(it.outgoing()["readings"], {"door": False})

    def test_addresses(self):
        self.assertEqual([home.approved.server_from(a) for a in ("10.0.0.1", "nas:1884", "[::1]:1883", "fe80::1")], [{"host": "10.0.0.1"}, {"host": "nas", "port": 1884}, {"host": "::1", "port": 1883}, {"host": "fe80::1"}])
        for wrong in ("nas:x", "nas:0", "nas:99999", ":1883"):
            self.assertRaises(ValueError, home.approved.server_from, wrong)


if __name__ == "__main__":
    unittest.main()
