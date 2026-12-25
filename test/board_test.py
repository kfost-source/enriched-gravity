# SPDX-License-Identifier: AGPL-3.0-or-later
"""The MicroPython client (hardware/micropython), run with ordinary Python and pretend
MicroPython modules. This shows that its logic is right, not that it works on a board.
Run with: npm test   (or: python3 test/board_test.py)
"""
import ast
import contextlib
import io
import json
import os
import socket
import ssl
import sys
import threading
import types
import unittest
from unittest import mock

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
HARDWARE = os.path.join(HERE, "..", "hardware")
sys.path[:0] = [HERE, HARDWARE, os.path.join(HARDWARE, "micropython")]
import eg_board  # noqa: E402
import eg_devices  # noqa: E402
import eg_node  # noqa: E402
from devices_test import FAN, PH, RELAY, Rig  # noqa: E402
from node_link_test import KEY, OK, Hub, reply  # noqa: E402

DEVICES = ("eg_devices.py", "micropython/eg_board.py", "micropython/eg_limits.py", "micropython/main.py")


class PlainSocket:
    """MicroPython's sockets have read() and write()."""

    def __init__(self, *args):
        self.s = socket.socket(*args)
        self.settimeout, self.connect, self.close = self.s.settimeout, self.s.connect, self.s.close
        self.write, self.read = self.s.send, self.s.recv


SOCKETS = types.SimpleNamespace(socket=PlainSocket, getaddrinfo=socket.getaddrinfo, SOCK_STREAM=socket.SOCK_STREAM)


class LinkTest(unittest.TestCase):
    def setUp(self):
        patch = mock.patch.object(eg_board, "socket", SOCKETS)
        patch.start()
        self.addCleanup(patch.stop)

    def link(self, hub, now=lambda: 1_800_000_000_000):
        return eg_board.Link(hub.url, "n_test", KEY, None, now)

    def test_signatures_are_the_same_as_in_the_python_client(self):
        node = eg_node.Node("http://localhost:1", "n", KEY)
        for text in ("", "v1:x", "ü" * 200):
            self.assertEqual(eg_board.hmac_hex(KEY.encode(), text.encode()), node._sign(text))
        node.key = b"k" * 100
        self.assertEqual(eg_board.hmac_hex(b"k" * 100, b"x"), node._sign("x"))
        self.assertTrue(eg_board.same_text("ab", "ab"))
        for other in ("", "a", "abc", "ac", "é"):
            self.assertFalse(eg_board.same_text("ab", other))

    def test_a_good_exchange(self):
        with Hub(OK) as hub:
            self.assertEqual(self.link(hub).sync({"ph": 7.1, "on": True}, ["c1"])["commands"], [])
            self.link(hub).sync({}, [], 7)
        request = hub.requests[0]
        self.assertEqual(request["body"], {"values": {"ph": 7.1, "on": True}, "acks": ["c1"]})
        self.assertEqual(hub.requests[1]["body"], {"values": {}, "acks": [], "limits": 7})
        self.assertNotIn(KEY, str(request["headers"]) + request["raw"].decode())

    def test_answers_that_are_not_from_the_hub_are_ignored(self):
        good = {"ok": True, "commands": [{"id": "c"}]}
        cases = [reply(good, key="other"), reply(good, nonce="0" * 24), lambda r: (200, b"{}", None), lambda r: (200, b"{}", ""), lambda r: None,
                 lambda r: (500, b"no", None), lambda r: (200, b"x" * 40000, None), lambda r: (302, b"", None)]
        for n, answer in enumerate(cases):
            with self.subTest(n), Hub(answer) as hub, self.assertRaises(eg_board.LinkError):
                self.link(hub).sync({}, [])

    def test_it_takes_the_time_only_from_the_real_hub_and_only_once(self):
        skew = {"error": "clock_skew", "serverTime": 5_000}
        with Hub(reply(skew, status=401), OK) as hub:
            link = self.link(hub, lambda: 1_000)
            link.sync({}, [])
            self.assertEqual(link.offset, 4_000)
            self.assertEqual(hub.requests[1]["headers"]["X-EG-Timestamp"], "5000")
        with Hub(reply(skew, status=401)) as hub, self.assertRaises(eg_board.LinkError):
            self.link(hub).sync({}, [])
        self.assertEqual(len(hub.requests), 2)
        with Hub(reply(skew, status=401, key="other")) as hub:
            link = self.link(hub)
            self.assertRaises(eg_board.LinkError, link.sync, {}, [])
            self.assertIsNone(link.offset)

    def test_a_hub_that_drips_is_given_up(self):
        clock = [0]

        class Drip(PlainSocket):
            def __init__(self):
                self.settimeout = self.connect = self.close = lambda *a: None
                self.write = len

            def read(self, _):
                clock[0] += 4_000
                return b"x"

        with Hub(OK) as hub, mock.patch.object(eg_board, "socket", types.SimpleNamespace(socket=Drip, getaddrinfo=socket.getaddrinfo, SOCK_STREAM=1)):
            with self.assertRaisesRegex(eg_board.LinkError, "too slow"):
                self.link(hub, lambda: clock[0]).sync({}, [])

    def test_only_https_with_a_checked_certificate(self):
        for url in ("http://hub.example.org", "http://localhost.example.org:80", "ftp://x", "hub.example.org", ""):
            self.assertRaises(eg_board.LinkError, eg_board.Link, url, "n", KEY, b"ca", int)
        self.assertRaises(eg_board.LinkError, eg_board.Link, "https://hub.example.org", "n", KEY, b"", int)
        with mock.patch.object(ssl.SSLContext, "load_verify_locations") as trusted:
            link = eg_board.Link("https://hub.example.org:8443/", "n", KEY, b"authority", int)
        trusted.assert_called_once_with(cadata=b"authority")
        self.assertEqual((link.tls.verify_mode, link.tls.check_hostname), (ssl.CERT_REQUIRED, True))
        self.assertEqual((link.name, link.port, link.host), ("hub.example.org", 8443, "hub.example.org:8443"))
        wrapped = []

        class Tls:
            def wrap_socket(self, s, server_hostname=None):
                wrapped.append(server_hostname)
                raise OSError("stop here")

        link.tls = Tls()
        fake = types.SimpleNamespace(settimeout=lambda s: None, connect=lambda a: None, close=lambda: None)
        with mock.patch.object(eg_board, "socket", types.SimpleNamespace(socket=lambda: fake, getaddrinfo=lambda *a: [(0, 0, 0, "", ("x", 1))], SOCK_STREAM=1)):
            self.assertRaises(eg_board.LinkError, link.sync, {}, [])
        self.assertEqual(wrapped, ["hub.example.org"], "the name in the certificate is checked")


class BoardRig(Rig):
    """The same pretend parts as in devices_test.py, behind the board's loop."""

    def __init__(self, *entries):
        super().__init__(*entries)
        self.devices = eg_devices.Devices(self.items, self.io)
        self.now, self.fed, self.restarts, self.slow = 0, 0, 0, 0
        self.more = {}  # what else the hub says
        self.controller = eg_board.Board(self, self.devices, lambda: self.now, self.feed, self.restart)
        self.quiet(lambda: self.controller.make_safe("starting"))
        self.cycle()  # from now on the hub knows about the safe state at the start
        self.now = 60_000  # rested

    def feed(self):
        self.fed += 1

    def restart(self):
        self.restarts += 1

    def quiet(self, function):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            result = function()
            eg_board.show(-1)
        self.log = out.getvalue()
        return result

    def sync(self, values, acks=(), limits=None, refused=None):
        self.now += self.slow
        self.controller.step()
        return dict(super().sync(values, acks), **self.more)

    def cycle(self, *commands):
        self.hub = list(commands)
        return self.quiet(self.controller.cycle)


class Loop(unittest.TestCase):
    def test_a_reading_from_a_shared_measurement(self):
        """The device gives (value, seconds) for it. The limits need the plain value. An older hub takes no ages, and must not take it for new."""
        rig = BoardRig(RELAY, FAN, PH)
        rig.devices.read = lambda: {"damp": lambda: (60.0, 3)}
        for ages, sent in ((True, None), (True, [60.0, 3])):
            rig.more = {"ages": ages}
            rig.cycle()
            self.assertEqual(rig.values[-1], {"damp": sent} if sent else {})
            self.assertEqual(rig.controller.readings["damp"], (60.0, rig.now - 3000))

    def test_a_slow_round_sends_how_old_its_first_readings_are(self):
        rig = BoardRig(RELAY, FAN, PH)

        def after(ms, value):
            def read():
                rig.now += ms
                return value
            return read

        readings = [("first", after(0, 1.5)), ("pump_on", after(0, False)), ("ph", after(4000, 7.5)), ("last", after(4000, 3))]
        rig.devices.read = lambda: types.SimpleNamespace(items=lambda: readings)  # a dict of MicroPython does not keep its order
        plain = {"first": 1.5, "pump_on": False, "ph": 7.5, "last": 3}
        for more, sent in (({}, plain), ({"ages": True}, plain), ({}, dict(plain, first=[1.5, 8], ph=[7.5, 4])), ({}, plain)):
            rig.more = more  # an older hub does not say this, and would leave such readings out
            rig.cycle()
            self.assertEqual(rig.values[-1], sent)

    def test_a_reading_of_an_unknown_age_is_none(self):
        rig = BoardRig(RELAY, FAN, PH)
        rig.devices.read = lambda: {"damp": lambda: (60.0, None)}
        rig.cycle()
        self.assertEqual(rig.values[-1], {})
        self.assertNotIn("damp", rig.controller.readings)
        self.assertIn("damp", rig.controller.faults)

    def test_readings_commands_and_acknowledgements(self):
        rig = BoardRig(RELAY, FAN, PH)
        self.assertEqual((rig.io.levels[17], rig.io.levels[18]), (False, True))
        self.assertTrue(rig.cycle(("pump_on", 1), ("fan_on", 0)))
        self.assertEqual((rig.io.levels[17], rig.io.levels[18]), (True, False))
        rig.cycle(("pump_on", 0))
        self.assertEqual(rig.acks[-1], ["c0", "c1"])
        self.assertFalse(rig.io.levels[17])
        self.assertGreater(rig.fed, 6)

    def test_any_fault_makes_every_output_safe(self):
        def unplug(rig):
            rig.io.parts.clear()

        def dead(rig):
            rig.sync = mock.Mock(side_effect=eg_board.LinkError("no hub"))
            for _ in range(4):
                rig.cycle()
                self.assertTrue(rig.io.levels[17])

        def stuck_relay(rig):
            rig.devices.devices[0].handle.write = lambda point, value: None
            rig.now += 1

        for fault, command in ((unplug, 1), (dead, 1), (stuck_relay, 0)):
            with self.subTest(fault.__name__):
                rig = BoardRig(RELAY, FAN, PH)
                rig.cycle(("pump_on", 1), ("fan_on", 0))
                fault(rig)
                self.assertFalse(rig.cycle(("pump_on", command)))
                self.assertEqual((rig.io.levels[17], rig.io.levels[18]), (False, True), rig.log)
                rig.cycle()
                if fault is not dead:
                    self.assertEqual(rig.acks[-1], [])

    def test_nothing_starts_while_a_sensor_is_broken(self):
        rig = BoardRig(RELAY, PH)
        rig.io.parts.clear()
        for _ in range(3):
            rig.cycle(("pump_on", 1))
            self.assertFalse(rig.io.levels[17])

    def test_run_time_break_and_restart(self):
        rig = BoardRig(RELAY)
        rig.cycle(("pump_on", 1))
        for _ in range(5):  # repeating the command does not extend it
            rig.now += 11_000
            rig.cycle(("pump_on", 1))
        self.assertTrue(rig.io.levels[17])
        rig.now += 5_000
        rig.cycle(("pump_on", 1))
        self.assertFalse(rig.io.levels[17])
        rig.now += 59_000
        rig.cycle(("pump_on", 1))
        self.assertFalse(rig.io.levels[17], "still resting")
        rig.now += 1_000
        rig.cycle(("pump_on", 1))
        self.assertTrue(rig.io.levels[17])
        fresh = BoardRig(RELAY)
        fresh.now = 59_000
        fresh.cycle(("pump_on", 1))
        self.assertFalse(fresh.io.levels[17], "a restart does not give a new run time")

    def test_the_time_can_run_out_during_a_slow_sync(self):
        rig = BoardRig(RELAY)
        rig.cycle(("pump_on", 1))
        rig.slow = 61_000
        rig.cycle(("pump_on", 1))
        self.assertFalse(rig.io.levels[17], "and the command that came with it is not obeyed")

    def test_minimum_break(self):
        rig = BoardRig(dict(RELAY, limits={"on": {"maxOnSec": None, "minOffSec": 30}}))
        rig.cycle(("pump_on", 1))
        rig.cycle(("pump_on", 0))
        rig.now += 29_000
        rig.cycle(("pump_on", 1))
        self.assertFalse(rig.io.levels[17])
        rig.now += 1_000
        rig.cycle(("pump_on", 1))
        self.assertTrue(rig.io.levels[17])

    def test_bad_and_old_commands_are_refused(self):
        rig = BoardRig(RELAY, PH)
        for channel, value in (("pump_on", 0.5), ("pump_on", 2), ("pump_on", None), ("pump_on", "1"), ("ph", 7), ("other", 1)):
            rig.cycle((channel, value))
            self.assertFalse(rig.io.levels[17])
            self.assertIn("refused", rig.log)
        rig.sync = lambda values, acks, limits=None, refused=None: {"serverTime": 30_001, "commands": [{"id": "c", "channel": "pump_on", "value": 1, "issued": 0}]}
        rig.cycle()
        self.assertFalse(rig.io.levels[17])

    def test_it_restarts_when_the_safe_state_cannot_be_reached(self):
        rig = BoardRig(RELAY)
        rig.io.broken = True
        for seconds in range(20):
            rig.now += 1_000
            rig.cycle(("pump_on", 1))
            self.assertEqual(rig.restarts > 0, seconds > 14, seconds)
        rig.io.broken = False
        rig.cycle()
        self.assertTrue(rig.controller.is_safe)

    def test_a_failed_switch_off_is_tried_again_within_a_second_or_so(self):
        rig = BoardRig(RELAY)
        rig.cycle(("pump_on", 1))
        rig.now += 59_000
        rig.io.broken = True
        off_at = None
        for _ in range(16):  # the board waits, or is in the middle of a slow sync
            rig.now += 250
            rig.io.broken = rig.now < 122_000
            rig.quiet(rig.controller.step)
            if not rig.io.levels[17] and off_at is None:
                off_at = rig.now
        self.assertLessEqual(off_at, 123_000)
        self.assertTrue(rig.controller.is_safe)

    def test_when_the_hub_does_not_know_what_is_safe_the_own_safe_value_counts(self):
        rig = BoardRig(FAN)
        rig.sync = lambda values, acks=(), limits=None, refused=None: {"serverTime": rig.now, "commands": [{"id": "x", "channel": "fan_on", "value": 0, "safe": True, "issued": rig.now}]}
        rig.cycle()
        self.assertTrue(rig.io.levels[18])
        self.assertEqual(rig.controller.acks, ["x"])

    def test_a_repeated_command_cannot_undo_a_safe_state(self):
        rig = BoardRig(RELAY, FAN, PH)
        issued = [rig.now]
        rig.sync = lambda values, acks=(), limits=None, refused=None: {"serverTime": rig.now, "commands": [{"id": "x", "channel": "fan_on", "value": 0, "issued": issued[0]}]}
        rig.cycle()
        self.assertFalse(rig.io.levels[18], "the fan is switched off")
        parts = dict(rig.io.parts)
        rig.io.parts.clear()
        rig.now += 1_000
        rig.cycle()
        self.assertTrue(rig.io.levels[18], "a sensor failed, so it is safe: on")
        rig.io.parts.update(parts)
        for _ in range(4):
            rig.now += 1_000
            rig.cycle()
            self.assertTrue(rig.io.levels[18], "the hub repeats the command, because it never got an answer")
        self.assertIn("given before", rig.log)
        issued[0] = rig.now
        rig.cycle()
        self.assertFalse(rig.io.levels[18], "a new one counts")

    def test_a_slow_request_after_a_safe_state_costs_one_press_at_most(self):
        rig = BoardRig(RELAY, FAN)  # the pump is safe when it is off, the fan when it is on
        rig.cycle(("fan_on", 0))
        rig.quiet(lambda: rig.controller.make_safe("test"))
        rig.cycle()  # now the hub knows
        rig.controller.safe_at = rig.now - 100
        given = [{"id": "p", "channel": "pump_on", "value": 1}, {"id": "f", "channel": "fan_on", "value": 1}]

        def sync(values, acks=(), limits=None, refused=None, slow=3_000):
            rig.now += slow  # given on the way, so really after the safe state, but nobody can be sure
            rig.acks.append(list(acks))
            return {"serverTime": rig.now, "commands": [dict(c, issued=rig.now - 1_000) for c in given]}

        rig.sync = sync
        rig.cycle()
        self.assertFalse(rig.io.levels[17])
        self.assertIn("given before", rig.log)
        self.assertEqual(rig.controller.acks, ["f"], "the safe value always counts, and the hub hears only of what was done")
        rig.now += 2_000
        rig.sync = lambda *a: sync(*a, slow=0)
        rig.cycle()
        self.assertTrue(rig.io.levels[17], "the next press counts")

    def test_commands_from_before_the_start_are_refused(self):
        rig = BoardRig(RELAY)
        rig.quiet(lambda: rig.controller.make_safe("starting"))
        rig.sync = lambda values, acks=(), limits=None, refused=None: {"serverTime": rig.now, "commands": [{"id": "x", "channel": "pump_on", "value": 1, "issued": 59_999}]}
        for _ in range(3):
            rig.cycle()
            self.assertFalse(rig.io.levels[17])
            rig.now += 1_000

    def test_after_a_limit_only_that_output_ignores_older_commands(self):
        rig = BoardRig(RELAY, FAN)
        rig.cycle(("pump_on", 1))
        rig.now += 60_000
        rig.quiet(rig.controller.step)
        self.assertFalse(rig.io.levels[17])
        rig.cycle()  # now the hub knows
        rig.controller.outputs["pump_on"].used = 0  # not the run time, but the age is tested
        rig.now += 1_000
        old = [{"id": c, "channel": c, "value": v, "issued": rig.now - 5_000} for c, v in (("pump_on", 1), ("fan_on", 0))]
        rig.sync = lambda values, acks=(), limits=None, refused=None: {"serverTime": rig.now, "commands": old}
        rig.cycle()
        self.assertEqual((rig.io.levels[17], rig.io.levels[18]), (False, False))

    def test_an_on_from_before_a_safe_state_is_held_back(self):
        for when in ("in the pause", "during the sync"):
            with self.subTest(when):
                rig = BoardRig(RELAY)
                if when == "in the pause":
                    rig.quiet(lambda: rig.controller.make_safe("test"))
                else:
                    real, rig.sync = rig.sync, lambda *a: (rig.controller.make_safe("test"), real(*a))[1]
                rig.cycle(("pump_on", 1))
                self.assertFalse(rig.io.levels[17])
                self.assertIn("could know", rig.log)
                if when == "during the sync":
                    rig.sync = real
                    rig.cycle(("pump_on", 1))
                    self.assertFalse(rig.io.levels[17], "that request was the first to tell the hub")
                rig.cycle(("pump_on", 1))
                self.assertTrue(rig.io.levels[17], rig.log)

    def test_simulation_mode_makes_safe_and_lets_nothing_run(self):
        rig = BoardRig(RELAY)
        rig.cycle(("pump_on", 1))
        real = rig.sync
        rig.sync = lambda *a: dict(real(*a), mode="simulation")
        rig.cycle(("pump_on", 1))
        self.assertFalse(rig.io.levels[17])
        count = rig.controller.interventions
        for _ in range(3):
            rig.cycle(("pump_on", 1))
            self.assertFalse(rig.io.levels[17])
        self.assertEqual(rig.controller.interventions, count, "only once")
        rig.cycle(("pump_on", 0))
        self.assertEqual(len(rig.controller.acks), 1)

    def test_an_off_that_comes_again_is_done_and_confirmed_again(self):
        rig = BoardRig(RELAY)
        rig.cycle(("pump_on", 1))
        for _ in range(2):
            with mock.patch.object(rig.devices, "apply", wraps=rig.devices.apply) as applied:
                rig.cycle(("pump_on", 0))
            applied.assert_called_once_with("pump_on", 0)
            self.assertEqual(len(rig.controller.acks), 1)

    def test_a_failed_on_gets_its_own_off(self):
        rig = BoardRig(RELAY)
        rig.devices.safe = mock.Mock(side_effect=OSError("no"))
        real, tried = rig.devices.apply, []

        def late(channel, value):
            tried.append(value)
            real(channel, value)
            if value:
                raise OSError("no answer in time")

        rig.devices.apply = late
        rig.cycle(("pump_on", 1))
        self.assertEqual(tried[:2], [1, 0])
        self.assertFalse(rig.io.levels[17])

    def test_off_is_always_accepted(self):
        def old(rig):
            rig.sync = lambda values, acks, limits=None, refused=None: {"serverTime": 90_000, "commands": [{"id": "c", "channel": "pump_on", "value": 0, "issued": 0}]}

        def broken_sensor(rig):
            rig.io.parts.clear()

        def broken_safe(rig):
            rig.devices.safe = mock.Mock(side_effect=OSError("no"))
            rig.controller.is_safe = False

        for problem in (old, broken_sensor, broken_safe):
            with self.subTest(problem.__name__):
                rig = BoardRig(RELAY, PH)
                rig.cycle(("pump_on", 1))
                problem(rig)
                with mock.patch.object(rig.devices, "apply", wraps=rig.devices.apply) as applied:
                    rig.cycle(("pump_on", 0))
                self.assertEqual(applied.call_args, mock.call("pump_on", 0))
                self.assertEqual(len(rig.controller.acks), 1, rig.log)
                self.assertFalse(rig.io.levels[17])

    def test_a_slow_answer_makes_a_command_older(self):
        rig = BoardRig(RELAY)
        for slow, runs in ((25_000, False), (5_000, True)):
            def sync(values, acks, limits=None, refused=None, slow=slow):
                rig.now += slow
                return {"serverTime": 10_000, "commands": [{"id": "c", "channel": "pump_on", "value": 1, "issued": 0}]}
            rig.sync = sync
            rig.cycle()
            self.assertIs(rig.io.levels[17], runs)

    def test_without_fail_safe_each_output_is_switched_by_itself(self):
        rig = BoardRig(RELAY, FAN)
        rig.cycle(("pump_on", 1), ("fan_on", 0))
        rig.devices.safe = mock.Mock(side_effect=OSError("no"))
        rig.quiet(lambda: rig.controller.make_safe("test"))
        self.assertEqual((rig.io.levels[17], rig.io.levels[18]), (False, True))
        self.assertFalse(rig.controller.is_safe)
        rig.cycle()
        self.assertEqual(rig.devices.safe.call_count, 2, "it keeps trying")

    def test_an_output_that_does_not_switch_off_does_not_delay_the_others(self):
        second = dict(RELAY, id="second", settings=dict(RELAY["settings"], pin=19), channels={"on": "second_on"})
        for bad, good in ((0, 19), (1, 17)):
            rig = BoardRig(RELAY, second)
            rig.cycle(("pump_on", 1), ("second_on", 1))
            rig.devices.devices[bad].handle.write = mock.Mock(side_effect=OSError("stuck"))
            order = []
            rig.devices.safe = lambda: order.append(rig.io.levels[good])
            rig.now += 60_000
            rig.quiet(rig.controller.step)
            self.assertEqual(order, [False], "already off before anything else is tried")

    def test_the_break_begins_when_it_is_really_off(self):
        rig = BoardRig(RELAY)
        rig.cycle(("pump_on", 1))
        rig.io.broken = True
        rig.now += 60_000
        rig.quiet(rig.controller.step)
        rig.now += 60_000
        self.assertTrue(rig.io.levels[17], "stuck")
        rig.io.broken = False
        rig.cycle(("pump_on", 1))
        self.assertFalse(rig.io.levels[17], "off at last")
        rig.now += 59_000
        rig.cycle(("pump_on", 1))
        self.assertFalse(rig.io.levels[17], "still resting")
        rig.now += 1_000
        rig.cycle(("pump_on", 1))
        self.assertTrue(rig.io.levels[17])

    def test_the_first_break_begins_when_it_is_really_off_too(self):
        output = eg_board.Output({"safe": 0, "min": 0, "max": 1, "maxOnSec": 60, "restSec": 60}, 0)
        output.stop(40_000)  # a relay board that kept its state through the restart, and answered only now
        with self.assertRaises(eg_board.Refused):
            output.start(99_000)
        output.start(100_000)

    def test_the_first_broken_sensor_makes_safe_before_the_next_is_read(self):
        rig = BoardRig(RELAY, FAN, PH)
        rig.cycle(("pump_on", 1))
        seen = []

        def broken():
            raise OSError("gone")

        rig.devices.read = lambda: {"a": broken, "b": lambda: seen.append(rig.io.levels[17]) or 1, "c": broken}
        before = rig.controller.interventions
        rig.cycle()
        self.assertEqual((seen, rig.controller.interventions - before), ([False], 1))

    def test_messages_wait_and_are_limited(self):
        with contextlib.redirect_stdout(io.StringIO()) as out:
            for n in range(100):
                eg_board.log(n)
            self.assertEqual(out.getvalue(), "")
            eg_board.show(-1)
        self.assertEqual(out.getvalue().split(), [str(n) for n in range(60, 100)])


class Pins:
    """Pretends to be MicroPython's `machine`."""

    def __init__(self):
        outer, self.log, self.levels, self.i2c = self, [], {}, []

        class Pin:
            OUT, IN, PULL_UP, PULL_DOWN, IRQ_RISING = "out", "in", "up", "down", "rising"

            def __init__(self, number, mode=None, pull=None, value=None):
                self.number = number
                outer.log.append((number, mode, pull, value))
                if value is not None:
                    outer.levels[number] = value

            def value(self, level=None):
                if level is None:
                    return outer.levels.get(self.number, 0)
                outer.levels[self.number] = level

            def irq(self, handler, trigger):
                outer.handler, outer.trigger = handler, trigger

        class I2C:
            def __init__(self, bus, scl, sda, freq):
                outer.i2c.append((bus, scl.number, sda.number))

            def writeto(self, address, data):
                return len(data) if address == 99 else 0

            def readfrom(self, address, length):
                return b"\x01" * length

        self.Pin, self.I2C = Pin, I2C
        self.fed, self.reset = 0, lambda: self.log.append("reset")

    def WDT(self, timeout):
        self.log.append(("watchdog", timeout))
        return types.SimpleNamespace(feed=lambda: setattr(self, "fed", self.fed + 1))


class OnTheBoard(unittest.TestCase):
    def setUp(self):
        self.machine, self.ticks = Pins(), [0]
        wrap = 1 << 30
        times = types.SimpleNamespace(ticks_ms=lambda: self.ticks[0] % wrap, ticks_diff=lambda a, b: (a - b + wrap // 2) % wrap - wrap // 2,
                                      sleep=self.sleep, time=lambda: 852_076_800, gmtime=lambda n: (2000,))
        self.wlan = types.SimpleNamespace(isconnected=lambda: True, active=lambda on: None, connect=mock.Mock())
        modules = {"machine": self.machine, "network": types.SimpleNamespace(WLAN=lambda n: self.wlan, IF_STA=0),
                   "ntptime": types.SimpleNamespace(settime=mock.Mock())}
        for patch in (mock.patch.dict(sys.modules, modules), mock.patch.object(eg_board, "time", times)):
            patch.start()
            self.addCleanup(patch.stop)

    def sleep(self, seconds):
        self.ticks[0] += int(seconds * 1000)

    def test_the_clock_never_starts_over(self):
        board = eg_board.BoardIO()
        for _ in range(40):
            self.ticks[0] += 400_000_000
            board.clock_ms()
        self.assertEqual(board.clock_ms(), 40 * 400_000_000)

    def test_pins_and_buses(self):
        board = eg_board.BoardIO(scl=5, sda=4)
        pin = board.output(17, True)
        self.assertEqual(self.machine.log[-1], (17, "out", None, 1), "the first level is set with the pin")
        pin.set(False)
        self.assertIs(pin.get(), False)
        board.input(3, "up")
        self.assertEqual(self.machine.log[-1], (3, "in", "up", None))
        counter = board.pulses(22)
        for _ in range(3):
            self.machine.handler(None)
        self.assertEqual((counter.count(), self.machine.trigger), (3, "rising"))
        device = board.i2c(99)
        device.write(b"R")
        self.assertEqual(device.read(2), b"\x01\x01")
        self.assertRaises(OSError, board.i2c(50).write, b"R")
        self.assertEqual(self.machine.i2c, [(0, 5, 4)])
        self.assertRaises(eg_devices.DeviceError, eg_board.BoardIO().i2c, 99)

    def test_a_thermometer_has_the_same_name_as_on_linux(self):
        rom = bytes([0x28, 0xAB, 0x89, 0x67, 0x45, 0x23, 0x01, 0x99])
        wire = types.SimpleNamespace(scan=lambda: [bytes(8), rom], convert_temp=lambda: None, read_scratch=lambda r: b"\x38\x01\x4b\x46\x7f\xff\x0c\x10\x00" if r == rom else None)
        self.assertEqual(eg_board.Thermometer(wire, "28-0123456789ab", self.sleep).celsius(), 19.5)
        self.assertRaises(OSError, eg_board.Thermometer(wire, "28-000000000000", self.sleep).celsius)
        wire.read_scratch = lambda r: b"\xe8\xff" + bytes(7)
        self.assertEqual(eg_board.Thermometer(wire, "28-0123456789ab", self.sleep).celsius(), -1.5)
        wire.read_scratch = lambda r: bytes(9)  # a shorted wire
        self.assertRaises(OSError, eg_board.Thermometer(wire, "28-0123456789ab", self.sleep).celsius)

    def folder(self, **changes):
        import devices
        import shutil
        import tempfile
        folder = tempfile.mkdtemp(prefix="eg-board-")
        self.addCleanup(shutil.rmtree, folder)
        shutil.copytree(os.path.join(HARDWARE, "drivers", "relay"), os.path.join(folder, "drivers", "relay"))
        files = {"devices.json": json.dumps({"interface": 1, "devices": [RELAY]}).encode(), "ca.der": b"authority",
                 "node.env": b"# mine\nEG_URL=https://hub.example.org\r\nEG_NODE_ID=n_test\nEG_NODE_KEY='%s'\nWIFI_SSID=My shop\nWIFI_PASSWORD=a=b\n" % KEY.encode()}
        files.update(changes)
        for name, content in files.items():
            with open(os.path.join(folder, name), "wb") as fh:
                fh.write(content)
        with mock.patch.object(sys, "argv", ["devices.py", "--drivers", os.path.join(folder, "drivers"), "approve", os.path.join(folder, "devices.json")]), \
                mock.patch.object(sys, "stdin", io.StringIO("yes\n")), contextlib.redirect_stdout(io.StringIO()) as out:
            out.reconfigure = lambda **_: None
            sys.stderr.reconfigure(errors="replace")
            self.assertEqual(devices.main(), 0)
        return folder + os.sep

    def run_main(self, folder, rounds=1, sync=None):
        out = io.StringIO()
        seen = []

        def synced(link, values, acks, limits=None, refused=None, retry=True):
            seen.append((link, values))
            return (sync or (lambda: {"serverTime": 0, "commands": []}))()

        with mock.patch.object(eg_board.Link, "sync", synced), mock.patch.object(ssl.SSLContext, "load_verify_locations"), contextlib.redirect_stdout(out):
            try:
                eg_board.main(folder, rounds)
            except KeyboardInterrupt:
                pass
        return out.getvalue(), seen

    def test_start_run_and_stop(self):
        log, seen = self.run_main(self.folder(), rounds=2)
        self.assertEqual(self.machine.log[:2], [("watchdog", 8000), (17, "out", None, 0)], "the output is made safe at once, under the watchdog")
        self.assertEqual([v for _, v in seen], [{"pump_on": False}] * 2)
        link = seen[0][0]
        self.assertEqual((link.name, link.node_id, link.key), ("hub.example.org", "n_test", KEY.encode()))
        self.assertAlmostEqual(link.offset, (852_076_800 + 946_684_800) * 1000, delta=1000)
        self.assertGreater(self.machine.fed, 16)
        self.assertNotIn(KEY, log)

    def test_ctrl_c_and_missing_files_leave_outputs_safe(self):
        def stop():
            self.machine.levels[17] = 1
            raise KeyboardInterrupt

        self.run_main(self.folder(), sync=stop)
        self.assertEqual(self.machine.levels[17], 0)
        self.machine.levels[17] = 1
        log, seen = self.run_main(self.folder(**{"node.env": b"EG_URL=https://x\n"}))
        self.assertEqual((self.machine.levels[17], seen), (0, []))
        self.assertIn("no connection to a hub", log)
        self.assertGreater(self.machine.fed, 8, "the watchdog is still fed")

    def test_without_settings_it_still_keeps_trying_to_reach_the_safe_state(self):
        folder, tries = self.folder(**{"node.env": b""}), []

        def make(number, *args, **kw):
            tries.append(number)
            if len(tries) < 3:
                raise OSError("pretend fault")
            return real(number, *args, **kw)

        real = self.machine.Pin
        self.machine.Pin = types.SimpleNamespace(OUT="out")
        with mock.patch.object(eg_board.BoardIO, "output", lambda io, pin, level: eg_board.Pin(make(pin, "out", value=int(level)))):
            log, _ = self.run_main(folder, rounds=4)
        self.assertGreaterEqual(len(tries), 3)
        self.assertEqual(self.machine.levels[17], 0)

    def test_a_relay_cannot_sit_on_a_bus_pin(self):
        folder = self.folder(**{"devices.json": json.dumps({"interface": 1, "devices": [RELAY], "io": {"scl": 17, "sda": 4}}).encode()})
        log, _ = self.run_main(folder)
        self.assertIn("already used by the bus", log)
        self.assertNotIn(17, [entry[0] for entry in self.machine.log if isinstance(entry, tuple)])

    def test_a_changed_driver_does_not_run(self):
        folder = self.folder()
        with open(folder + "drivers/relay/driver.py", "a") as fh:
            fh.write("\n")
        log, seen = self.run_main(folder)
        self.assertIn("approve again", log)
        self.assertEqual((self.machine.log, seen), ([], []))

    def test_a_driver_cannot_import_a_file_beside_the_controller(self):
        folder = self.folder()
        for name in ("struct.py", "math.mpy", "binascii"):
            with open(folder + name, "w"):
                pass
            log, seen = self.run_main(folder)
            self.assertIn("would come from the folders", log)
            self.assertEqual((self.machine.log, seen), ([], []))
            os.unlink(folder + name)

    def test_without_wifi_it_asks_again_and_sends_nothing(self):
        self.wlan.isconnected = lambda: False
        log, seen = self.run_main(self.folder(), rounds=20)  # 2 seconds each
        self.assertEqual(seen, [])
        self.assertEqual(self.wlan.connect.call_args_list, [mock.call("My shop", "a=b")] * 2)
        self.assertNotIn("a=b", log)


class Portable(unittest.TestCase):
    """The board has only a part of Python. This catches the likeliest slips, not all of them."""

    def test_board_files_use_only_modules_and_syntax_that_micropython_has(self):
        known = {"binascii", "struct", "gc", "hashlib", "json", "os", "socket", "ssl", "time", "machine", "network", "ntptime", "onewire", "ds18x20", "eg_board", "eg_devices", "eg_limits"}
        drivers = [os.path.join("drivers", n, "driver.py") for n in os.listdir(os.path.join(HARDWARE, "drivers"))]
        for name in [*DEVICES, *drivers]:
            with open(os.path.join(HARDWARE, name), encoding="utf-8") as fh:
                tree = ast.parse(fh.read(), feature_version=(3, 6))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    self.assertLessEqual({a.name for a in node.names}, known, name)
                elif isinstance(node, ast.ImportFrom):
                    self.assertIn(node.module, known, name)
                elif isinstance(node, ast.Attribute):
                    self.assertNotIn(node.attr, {"hexdigest", "isprintable", "removeprefix", "monotonic", "casefold", "isidentifier", "fromhex", "bit_count"}, name)


if __name__ == "__main__":
    unittest.main()
