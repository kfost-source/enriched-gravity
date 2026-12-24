# SPDX-License-Identifier: AGPL-3.0-or-later
"""The hub's limits and emergency stop on a small board (hardware/micropython/eg_limits.py), with
ordinary Python and pretend parts. No hardware is touched.
Run with: npm test   (or: python3 test/board_limits_test.py [cases.json])
"""
import builtins
import datetime
import hashlib
import hmac
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [HERE, os.path.join(HERE, "..", "hardware"), os.path.join(HERE, "..", "hardware", "micropython")]
import eg_board  # noqa: E402
import eg_limits  # noqa: E402
import eg_node  # noqa: E402
from board_test import BoardRig  # noqa: E402
from devices_test import FAN, PH, RELAY  # noqa: E402

RANDOM = sys.argv.pop(1) if len(sys.argv) > 1 and sys.argv[1].endswith(".json") else None
KEY, NODE = "simulated-key", "n_test"
PUMP = dict(RELAY, limits={"on": {"maxOnSec": None}})
CHANNELS = [{"key": "pump_on", "kind": "actuator", "type": "boolean", "min": 0, "max": 1},
            {"key": "fan_on", "kind": "actuator", "type": "boolean", "min": 0, "max": 1},
            {"key": "far_away", "kind": "actuator", "type": "number", "min": 0, "max": 100},
            {"key": "ph", "kind": "sensor", "type": "number", "min": 0, "max": 14},
            {"key": "level", "kind": "sensor", "type": "number", "min": 0, "max": 100}]
WATER = {"id": "water", "driver": "ds18b20", "settings": {"serial": "28-0123456789ab"}, "channels": {"temperature": "water_temp"}}
ACID = {"sensor": "ph", "block": "below", "at": 5, "clear": 5.5}
DAY = {"date": "2026-03-10", "left": 40_000}


def hub_set(limits=None, revision=5, **more):
    return dict({"version": 1, "project": "p_1", "revision": revision, "stop": False, "timeZone": "UTC",
                 "channels": CHANNELS, "sensors": {}, "limits": limits or {}}, **more)


def signed(data, key=KEY, node=NODE):
    text = data if isinstance(data, str) else json.dumps(data)
    message = "v1:limits:%s:%s" % (node, hashlib.sha256(text.encode()).hexdigest())
    return {"set": text, "signature": hmac.new(key.encode(), message.encode(), hashlib.sha256).hexdigest()}


def from_nothing(data):
    """As if every output had been off for long, which is where the shared cases begin."""
    eg_limits.check_set(data)
    rules = eg_limits.Rules(data)
    for o in rules.state.values():
        o.update(run=0, off=None)
    return rules


class SameDecisions(unittest.TestCase):
    def test_the_shared_cases(self):
        with open(os.path.join(HERE, "limits-cases.json"), encoding="utf-8") as fh:
            shared = json.load(fh)
        kinds = {c["key"]: c for c in shared["channels"]}
        channels = [{k: c[k] for k in ("key", "kind", "type", "min", "max")} for c in shared["channels"]]
        self.assertGreater(len(shared["cases"]), 15)
        for case in shared["cases"]:
            with self.subTest(case["name"]):
                hub = from_nothing(hub_set(case["limits"], channels=channels, sensors=case.get("sensors", {})))
                start = datetime.datetime.strptime(case.get("start", "2026-03-10T10:00:00Z"), "%Y-%m-%dT%H:%M:%SZ")
                zone = datetime.timedelta(hours={"UTC": 0, "Europe/Berlin": 1}[case.get("timeZone", "UTC")])  # in winter
                values, silent, before = {}, {}, 0
                for step in case["steps"]:
                    at = step["at"]
                    for key, value in step.get("set", {}).items():
                        if value is None:
                            silent[key] = before
                        else:
                            silent.pop(key, None)
                            values[key] = value
                    for key, value in step.get("send", {}).items():
                        hub.sent(key, value)
                        hub.state[key]["ending"] = False
                        if case.get("follow", True):
                            values[key] = value
                    when = datetime.datetime.strptime(step["clock"], "%Y-%m-%dT%H:%M:%SZ") if "clock" in step else start + datetime.timedelta(seconds=at)
                    hub.stop = step.get("stop", False)
                    readings = {k: (v, int((at - silent[k]) * 1000) if k in silent else 0) for k, v in values.items()}
                    result = hub.step(int((at - before) * 1000), (when + zone).strftime("%Y-%m-%d"), readings)
                    for key in result:
                        hub.sent(key, hub.safe[key])
                        if case.get("follow", True):
                            values[key] = hub.safe[key]
                    for key, value in step.get("expect", {}).items():
                        self.assertEqual(hub.safe[key] if key in result else None, value, "%s at %s s" % (key, at))
                    for key, value in step.get("refused", {}).items():
                        run = 1 if kinds[key]["type"] == "boolean" else 50
                        self.assertEqual(hub.refusal(key, run) is not None, value, "%s refused at %s s" % (key, at))
                    before = at

    def test_a_condition_that_does_not_fit_its_sensor_blocks_like_in_the_hub(self):
        channels = [{"key": "pump", "kind": "actuator", "type": "boolean", "min": 0, "max": 1},
                    {"key": "vent", "kind": "actuator", "type": "boolean", "min": 0, "max": 1},
                    {"key": "leak", "kind": "sensor", "type": "boolean", "min": 0, "max": 1},
                    {"key": "level", "kind": "sensor", "type": "number", "min": 0, "max": 100}]
        limits = {"pump": {"interlocks": [{"sensor": "leak", "block": "above", "at": 80, "clear": 70}]},
                  "vent": {"interlocks": [{"sensor": "level", "block": "off"}]}}
        data = hub_set(limits, channels=channels, sensors={})
        clients = [(1000, from_nothing(data))]
        if hasattr(eg_node, "HubLimits"):  # the tests under MicroPython have no Python client
            clients.append((1, eg_node.HubLimits(data)))
        for scale, rules in clients:
            for _ in range(3):
                rules.step(60 * scale, "2026-03-10", {"leak": (0, 0), "level": (50, 0)})
            for key in ("pump", "vent"):
                self.assertIn("no longer fits", rules.refusal(key, 1) or "")

    if RANDOM:  # only npm test gives it something to compare with
        def test_random_cases_from_the_hub(self):
            """Both Python clients against server/limits.js. They may be stricter in one way only (see `told`)."""
            with open(RANDOM, encoding="utf-8") as fh:
                cases = json.load(fh)
            for told in (False, True):
                stricter = 0
                for n, case in enumerate(cases):
                    clients = [(1000, from_nothing(case["set"])), (1, eg_node.HubLimits(eg_node.check_set(case["set"])))]
                    for step in case["steps"]:
                        answers = []
                        for scale, rules in clients:
                            rules.stop = step["stop"]
                            if not told:
                                for o in rules.state.values():
                                    o["told"] = -(10 ** 12)
                            elapsed, readings = step["ms"] * scale / 1000, {k: (v, age * scale / 1000) for k, (v, age) in step["readings"].items()}
                            result = rules.step(elapsed, step["date"], readings)
                            answers.append(({k: (rules.safe[k], why) for k, why in result.items()}, {k: rules.refusal(k, v) for k, (v, _) in step["refused"].items()}))
                        self.assertEqual(*answers, "case %d: the two clients" % n)
                        due, refused = answers[0]
                        if due != {k: tuple(v) for k, v in step["due"].items()} or refused != {k: why for k, (_, why) in step["refused"].items()}:
                            self.assertTrue(told, "case %d: %s %s, but the hub: %s %s" % (n, due, refused, step["due"], step["refused"]))
                            self.assertLessEqual(set(step["due"]), set(due), "case %d: never looser" % n)
                            self.assertFalse([k for k, (_, why) in step["refused"].items() if why and not refused[k]], "case %d: never looser" % n)
                            stricter += 1
                            break
                        for key, value, new in step["sent"]:
                            for _, rules in clients:
                                rules.sent(key, value)
                                if new:
                                    rules.state[key]["ending"] = False
                self.assertEqual(stricter > 0, told)

    def test_without_a_safe_value_it_is_the_one_closest_to_0(self):
        for low, high, safe in ((-100, 100, 0), (-5, 20, 0), (5, 20, 5), (-20, -5, -5), (0, 100, 0)):
            channel = {"key": "motor", "kind": "actuator", "type": "number", "min": low, "max": high}
            self.assertEqual(from_nothing(hub_set(channels=[channel])).safe["motor"], safe)

    def test_the_next_day(self):
        day = datetime.date(2099, 1, 1)
        for start in (datetime.date(2027, 1, 1), datetime.date(2028, 2, 1), datetime.date(2100, 2, 1)):
            for n in range(370):
                day = start + datetime.timedelta(days=n)
                self.assertEqual(eg_limits.next_day(day.isoformat()), (day + datetime.timedelta(days=1)).isoformat())


class LimitsRig(BoardRig):
    """A board that keeps its limits in `path`. `extra` is what the hub adds to its next replies."""

    def __init__(self, path, *entries, extra=(), day=None):
        self.extra, self.held, self.more = [], [], {"day": day} if day else {}
        super().__init__(*entries)
        self.quiet(lambda: self.controller.keep_limits(NODE, KEY, path))
        self.extra, self.held = list(extra), []

    def sync(self, values, acks=(), limits=None, refused=None):
        self.held.append(limits)
        reply = super().sync(values, acks)
        reply.update(self.more)
        extra = self.extra.pop(0) if self.extra else {}
        if limits is not None:
            reply.setdefault("day", DAY)
        if limits is not None or "limits" not in extra:
            reply.update(extra)
        return reply

    def on(self, pin=17):
        return self.io.levels[pin]

    def wait(self, seconds, *commands, every=1):
        """Time passes, with a sync every few seconds."""
        for _ in range(int(seconds / every)):
            self.now += every * 1000
            self.cycle(*commands)
            for said in (self.values, self.acks, self.held):
                del said[:-200]  # hours of it would fill the memory of a real MicroPython


class OnABoard(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = os.path.join(folder.name, "limits")

    def rig(self, *entries, limits=None, start=True, day=None, **more):
        """With the set in force and every break over."""
        rig = LimitsRig(self.path, *entries, day=day, extra=[{"limits": signed(hub_set(limits, **more)), "day": DAY}] if start else [])
        rig.cycle()
        if start:
            rig.wait(70)
        return rig

    def test_a_set_is_used_saved_and_not_asked_for_again(self):
        rig = self.rig(PUMP, limits={"pump_on": {"maxOnSec": 30}})
        self.assertEqual(rig.held[:2], [0, 5])
        self.assertNotIn("far_away", json.dumps(rig.controller.hub.rules.data), "only what concerns this board is kept")
        again = self.rig(PUMP, start=False)
        self.assertEqual(again.held, [5])
        for file in (self.path + ".a", self.path + ".b"):
            if os.path.exists(file):
                with open(file, encoding="utf-8") as fh:
                    self.assertNotIn(KEY, fh.read())

    def test_run_time_and_break_without_the_hub(self):
        rig = self.rig(PUMP, limits={"pump_on": {"maxOnSec": 30, "restSec": 90}})
        rig.wait(30)  # the break after the start
        rig.cycle(("pump_on", 1))
        self.assertTrue(rig.on())
        rig.sync = mock.Mock(side_effect=eg_board.LinkError("no hub"))
        with mock.patch.object(eg_board, "FAIL_SAFE_AFTER", 1000):
            rig.wait(29)
            self.assertTrue(rig.on())
            rig.wait(2)
        self.assertFalse(rig.on())
        del rig.sync
        rig.wait(85, ("pump_on", 1))
        self.assertFalse(rig.on(), "a break")
        rig.wait(8, ("pump_on", 1))
        self.assertTrue(rig.on())

    def test_a_restart_begins_with_the_break(self):
        self.rig(PUMP, limits={"pump_on": {"maxOnSec": 30, "restSec": 90}})
        rig = self.rig(PUMP, start=False)
        rig.wait(80, ("pump_on", 1))
        self.assertFalse(rig.on())
        rig.wait(20, ("pump_on", 1))
        self.assertTrue(rig.on())

    def test_a_condition_stops_the_pump(self):
        rig = self.rig(PUMP, PH, limits={"pump_on": {"interlocks": [ACID]}})
        rig.cycle(("pump_on", 1))
        self.assertTrue(rig.on())
        rig.devices.devices[1].read = lambda: {"ph": 4.0}
        rig.wait(1)
        self.assertFalse(rig.on())
        rig.wait(2, ("pump_on", 1))
        self.assertIn("ph is too low", rig.log)
        self.assertFalse(rig.on())

    def test_a_condition_that_comes_and_goes_stops_the_pump_each_time_at_once(self):
        rig = self.rig(PUMP, PH, limits={"pump_on": {"interlocks": [ACID]}})
        ph = [7.0]
        rig.devices.devices[1].read = lambda: {"ph": ph[0]}
        real = rig.devices.read
        rig.devices.read = lambda: dict(real(), pump_on=lambda: False)  # it reports off, whatever it does
        for _ in range(3):
            ph[0] = 7.0
            rig.wait(1)
            rig.wait(1, ("pump_on", 1))
            self.assertTrue(rig.on(), rig.log)
            ph[0] = 4.0
            rig.wait(1)
            self.assertFalse(rig.on())

    def test_a_condition_on_a_sensor_that_is_not_here_keeps_it_off_and_says_so(self):
        rig = LimitsRig(self.path, PUMP, extra=[{"limits": signed(hub_set({"pump_on": {"interlocks": [dict(ACID, sensor="level", at=10, clear=20)]}}))}])
        rig.cycle()
        self.assertIn("pump_on stays off: it depends on level, which this board does not read", rig.log)
        rig.wait(80, ("pump_on", 1))
        self.assertFalse(rig.on())

    def test_a_broken_sensor_matters_only_to_outputs_that_depend_on_it_or_say_nothing(self):
        for limits, runs in (({"pump_on": {"maxOnSec": 500}}, False), ({"pump_on": {"interlocks": [ACID]}}, False), ({"pump_on": {"interlocks": [dict(ACID, sensor="water_temp")]}}, True), ({"pump_on": {"safe": 0}}, False), ({}, False)):
            with self.subTest(limits):
                rig = self.rig(PUMP, PH, WATER, limits=limits, revision=100 + len(str(limits)), channels=CHANNELS + [{"key": "water_temp", "kind": "sensor", "type": "number", "min": 0, "max": 50}])
                rig.io.parts.clear()
                rig.wait(3)
                rig.cycle(("pump_on", 1))
                self.assertIs(rig.on(), runs, rig.log)
                for end in ".a", ".b":
                    if os.path.exists(self.path + end):
                        os.remove(self.path + end)

    def test_emergency_stop_outlasts_a_restart_and_only_a_newer_set_ends_it(self):
        rig = self.rig(PUMP, FAN)
        rig.cycle(("pump_on", 1), ("fan_on", 0))
        self.assertEqual((rig.on(), rig.on(18)), (True, False))
        rig.extra = [{"limits": signed(hub_set(revision=6, stop=True))}]
        rig.cycle(("pump_on", 1), ("fan_on", 0))
        self.assertEqual((rig.on(), rig.on(18)), (False, True), "each at its own safe value")
        self.assertIn("emergency stop", rig.log)
        again = self.rig(PUMP, FAN, start=False)
        again.extra = [{"limits": signed(hub_set(revision=5))}]
        again.wait(100, ("pump_on", 1))
        self.assertEqual((again.held[0], again.on()), (6, False))
        again.extra = [{"limits": signed(hub_set(revision=7))}]
        again.wait(100, ("pump_on", 1))
        self.assertTrue(again.on())

    def test_during_a_stop_an_output_that_reports_on_is_switched_off_again(self):
        rig = self.rig(PUMP, stop=True)
        rig.io.levels[17] = True  # by hand
        rig.wait(12)
        self.assertFalse(rig.on())

    def test_a_set_cannot_change_what_is_safe_here(self):
        rig = self.rig(PUMP, limits={"pump_on": {"safe": 1}}, stop=True)
        rig.wait(30)
        self.assertFalse(rig.on())

    def test_a_new_safe_value_in_the_hub_moves_nothing_here(self):
        for limits in ({}, {"maxOnSec": 60}):
            with self.subTest(limits):
                def motor(revision, low):
                    return hub_set({"motor": dict(limits, safe=low)}, revision, channels=[{"key": "motor", "kind": "actuator", "type": "number", "min": low, "max": 100}])
                rules = eg_limits.Rules(motor(1, 0), None, {"motor": 0}, {"motor": 0})
                rules.sent("motor", 0)
                rules = eg_limits.Rules(motor(2, 10), rules, {"motor": 0}, {"motor": 0})
                due = [rules.step(1000, "2026-03-10", {"motor": (0, 0)}) for _ in range(400)]
                self.assertEqual((rules.safe, [d for d in due if d]), ({"motor": 0}, []))

    def test_a_first_set_also_limits_what_runs_already(self):
        rig = LimitsRig(self.path, PUMP)
        rig.cycle(("pump_on", 1))
        self.assertTrue(rig.on())
        rig.extra = [{"limits": signed(hub_set({"pump_on": {"maxOnSec": 30}}))}]
        rig.wait(35)
        self.assertFalse(rig.on())

    def test_the_longest_run_holds_if_the_output_always_reports_off(self):
        rig = self.rig(PUMP, limits={"pump_on": {"maxOnSec": 30}})
        real = rig.devices.read
        rig.devices.read = lambda: dict(real(), pump_on=lambda: False)
        rig.cycle(("pump_on", 1))
        self.assertTrue(rig.on())
        rig.wait(32)
        self.assertFalse(rig.on())

    def test_the_time_used_today_outlasts_restarts_and_power_cuts(self):
        limits, total = {"pump_on": {"maxDailySec": 200}}, 0
        self.rig(PUMP, limits=limits)
        for clean in (True, False, False, True, False, False, False, False):
            rig = self.rig(PUMP, start=False)
            rig.more = {"day": DAY}
            rig.wait(61)
            rig.cycle(("pump_on", 1))
            for _ in range(40):
                rig.wait(1)
                total += rig.on()
            if clean:
                rig.quiet(lambda rig=rig: (rig.controller.make_safe("stopping"), rig.controller.step()))
        self.assertLess(total, 203)
        self.assertGreater(total, 100, "an unclean end may cost up to a minute, not more")
        rig = self.rig(PUMP, start=False)
        rig.more = {"day": {"date": "2026-03-10", "left": 5}}
        rig.cycle()
        rig.more = {"day": {"date": "2026-03-11", "left": 86_000}}
        rig.wait(70, ("pump_on", 1))
        self.assertTrue(rig.on(), "a new day")

    def test_what_is_not_accepted(self):
        rig = self.rig(PUMP)
        for name, sent in {"altered": dict(signed(hub_set(revision=9)), set=json.dumps(hub_set(revision=8))),
                           "another key": signed(hub_set(revision=9), key="other"), "another node": signed(hub_set(revision=9), node="n_other"),
                           "older": signed(hub_set(revision=4)), "the same": signed(hub_set(revision=5)), "another project": signed(hub_set(revision=9, project="p_2")),
                           "nonsense": {"set": 5, "signature": None}, "nothing in it": {"x": 1}, "a word": "x"}.items():
            with self.subTest(name):
                rig.extra = [{"limits": sent}]
                rig.cycle()
                self.assertIn("ignored limits from the hub", rig.log)
                self.assertEqual(rig.controller.hub.revision, 5)
        rig.cycle(("pump_on", 1))
        self.assertTrue(rig.on(), "it goes on with the ones it has")

    def test_what_it_does_not_understand_lets_nothing_run(self):
        bad = {"a newer version": hub_set(revision=9, version=2), "an unknown field": hub_set(revision=9, programs=[]), "no JSON": "{",
               "an unknown limit": hub_set({"pump_on": {"maxOnSecs": 5}}, revision=9), "a limit of a sensor": hub_set({"ph": {"maxOnSec": 5}}, revision=9),
               "text": hub_set({"pump_on": {"maxOnSec": "5"}}, revision=9), "no dead band": hub_set({"pump_on": {"interlocks": [dict(ACID, clear=5)]}}, revision=9),
               "conditions that are no list": hub_set({"pump_on": {"interlocks": {}}}, revision=9), "a list": "[]", "too high": hub_set(revision=2 ** 53),
               "no channels": hub_set(revision=9, channels=None), "infinite": json.dumps(hub_set({"pump_on": {"maxOnSec": 5}}, revision=9)).replace("5}", "1e999}")}
        rig = self.rig(PUMP)
        rig.cycle(("pump_on", 1))
        for name, data in bad.items():
            with self.subTest(name):
                rig.now += 61_000
                rig.extra = [{"limits": signed(data)}]
                rig.cycle()
                self.assertIn("not understood", rig.controller.hub.problem)
                self.assertIsNone(rig.controller.hub.revision, "so the hub does not count this board as protected")
                self.assertTrue(rig.on(), "what runs goes on under the limits it has")
                rig.cycle(("pump_on", 1))
                self.assertIn("refused command for pump_on: the hub's limits are not understood", rig.log)
        rig.cycle(("pump_on", 0))
        self.assertFalse(rig.on())
        rig.now += 61_000
        rig.extra = [{"limits": signed(hub_set(revision=10))}]
        rig.cycle(("pump_on", 1))
        self.assertTrue(rig.on())

    def test_limits_that_are_too_large_let_nothing_run_but_readings_go_on(self):
        for error in (eg_board.TooLarge("the answer is too long"), MemoryError()):
            with self.subTest(repr(error)):
                rig = self.rig(PUMP)
                real, large, told = rig.sync, [True], []

                def sync(values, acks=(), limits=None, refused=None, real=real, large=large, error=error, told=told):
                    if limits is not None and large[0]:
                        raise error
                    told.append(refused)
                    return real(values, acks, limits)

                rig.sync = sync
                rig.cycle()
                before = len(rig.values)
                rig.wait(300, ("pump_on", 1), every=5)
                self.assertFalse(rig.on())
                self.assertGreater(len(rig.values) - before, 50)
                self.assertEqual(told[-1], "too_large", "the hub hears why")
                large[0] = False
                rig.wait(130, ("pump_on", 1), every=5)
                self.assertTrue(rig.on(), "once they fit again")
                self.assertIsNone(told[-1])
                os.remove(self.path + ".a")
                if os.path.exists(self.path + ".b"):
                    os.remove(self.path + ".b")

    def test_memory_that_is_short_once_blocks_nothing(self):
        rig = self.rig(PUMP)
        with mock.patch.object(rig, "sync", side_effect=MemoryError):
            rig.cycle()
        self.assertIsNone(rig.controller.hub.problem)
        with mock.patch.object(rig, "sync", side_effect=OSError("the hub is away")):
            rig.cycle()
        with mock.patch.object(rig, "sync", side_effect=MemoryError):
            rig.cycle()
        self.assertIsNone(rig.controller.hub.problem, "not twice in a row")
        rig.cycle(("pump_on", 1))
        self.assertTrue(rig.on())

    def test_a_board_with_little_memory_takes_only_answers_that_fit(self):
        if hasattr(eg_board.gc, "mem_free"):  # the real MicroPython, whose gc module cannot be changed
            small = eg_board.gc.mem_free() + eg_board.gc.mem_alloc() < eg_board.ROOM
            self.assertEqual(eg_board.Link("http://localhost:1", "n", "k", None, lambda: 0).largest, eg_board.SMALL_REPLY if small else eg_board.LARGEST_REPLY)
            return
        for free, largest in ((100_000, eg_board.SMALL_REPLY), (400_000, eg_board.LARGEST_REPLY)):
            with mock.patch.object(eg_board.gc, "mem_free", lambda free=free: free, create=True), \
                    mock.patch.object(eg_board.gc, "mem_alloc", lambda: 80_000, create=True):
                link = eg_board.Link("http://localhost:1", "n", "k", None, lambda: 0)
            self.assertEqual(link.largest, largest)

    def test_a_date_that_cannot_be_right_changes_nothing(self):
        rig = self.rig(PUMP, limits={"pump_on": {"maxDailySec": 50}})
        held = rig.controller.hub.calendar.today()
        for day in ({"date": "9999-12-31", "left": 1}, {"date": "0001-01-01", "left": 1}, {"date": "2026-03-11", "left": -1}, {"date": "2026-03-11", "left": 1e300}, {"date": 5, "left": 5}, None, 7, {}):
            rig.extra = [{"day": day}]
            rig.cycle()
            self.assertIn("ignored the date", rig.log)
            self.assertEqual(rig.controller.hub.calendar.today(), held)

    def test_a_limit_on_one_output_does_not_hold_up_a_command_for_another(self):
        rig = self.rig(PUMP, FAN, limits={"pump_on": {"maxOnSec": 60}})
        rig.cycle(("pump_on", 1))
        rig.now += 58_000
        rig.slow = 3_000  # the pump's time runs out while the reply is on its way
        rig.cycle(("fan_on", 0), ("pump_on", 1))
        self.assertEqual((rig.on(), rig.on(18)), (False, False), rig.log)

    def test_an_error_in_the_limits_themselves_makes_safe_and_the_board_goes_on(self):
        rig = self.rig(PUMP)
        rig.cycle(("pump_on", 1))
        self.assertTrue(rig.on())
        with mock.patch.object(eg_limits.Rules, "step", side_effect=ValueError("simulated")):
            rig.wait(1)
            self.assertFalse(rig.on())
            before = rig.controller.interventions
            for _ in range(5):
                rig.wait(1, ("pump_on", 1))
                self.assertFalse(rig.on())
            self.assertEqual(rig.controller.interventions, before, "it does not go on making safe")
        rig.wait(5)
        rig.wait(1, ("pump_on", 1))
        self.assertFalse(rig.on(), "not at once: the error may come back")
        rig.wait(30)
        rig.wait(1, ("pump_on", 1))
        self.assertTrue(rig.on())

    def test_an_error_while_taking_up_a_stop_makes_safe(self):
        real = eg_limits.Limits.accept

        def boom(*_):
            raise RuntimeError("simulated")

        def half(limits, sent):
            real(limits, sent)
            raise ValueError("simulated")

        for name, what in (("check_set", eg_limits), ("only", eg_limits), ("Rules", eg_limits), ("accept", eg_limits.Limits)):
            with self.subTest(name):
                rig = self.rig(PUMP, revision=100 + len(name))
                rig.cycle(("pump_on", 1))
                self.assertTrue(rig.on())
                rig.extra = [{"limits": signed(hub_set(revision=200, stop=True))}]
                with mock.patch.object(what, name, half if name == "accept" else boom):
                    rig.cycle()
                self.assertFalse(rig.on(), rig.log)
                rig.wait(3, ("pump_on", 1))
                self.assertFalse(rig.on(), "nothing may run without them")
                for end in ".a", ".b":
                    if os.path.exists(self.path + end):
                        os.remove(self.path + end)

    def test_an_error_while_noting_what_was_switched_leaves_nothing_on(self):
        rig = self.rig(PUMP, FAN, limits={"pump_on": {"maxOnSec": 60}})
        rig.cycle(("pump_on", 1), ("fan_on", 0))
        with mock.patch.object(eg_limits.Limits, "sent", side_effect=ValueError("simulated")):
            rig.wait(70)
            self.assertEqual((rig.on(), rig.on(18)), (False, True), "the fan is safe when it is on")
            before = rig.controller.interventions
            rig.wait(10)
            self.assertEqual(rig.controller.interventions, before, "it does not go on making safe")
        rig.wait(120)
        rig.cycle(("pump_on", 1))
        self.assertTrue(rig.on(), "the limits have heard that it was off")

    def test_a_stop_is_saved_later_if_there_was_no_memory_for_it(self):
        class Full:
            def items(self):
                raise MemoryError()

        rig = self.rig(PUMP)
        rig.extra = [{"limits": signed(hub_set(revision=9, stop=True))}]
        rig.controller.hub.save_due = lambda: False
        rig.cycle()
        hub = rig.controller.hub
        gone, hub.rules.gone = hub.rules.gone, Full()
        hub.save()
        self.assertTrue(hub.unsaved)
        hub.rules.gone = gone
        rig.now += 60_000
        self.assertTrue(eg_limits.Limits.save_due(hub))
        hub.save()
        self.assertTrue(LimitsRig(self.path, PUMP).controller.hub.rules.stop)

    def test_a_date_far_ahead_does_not_use_up_a_day_for_good(self):
        rules = eg_limits.Rules(hub_set({"pump_on": {"maxDailySec": 20}}), None, {"pump_on": 0}, {"pump_on": 0})
        rules.sent("pump_on", 1)
        used = []
        for date in ("2099-12-31", "2099-12-31", "2026-03-10", "2026-03-11"):
            rules.step(10_000, date, {})
            used.append(rules.state["pump_on"]["daily"])
            rules.sent("pump_on", 1 if date[:4] == "2099" else 0)
        self.assertEqual(used, [0, 10_000, 20_000, 10_000], "kept until midnight, then it starts over")

    def test_a_date_that_goes_back_frees_nothing_over_restarts_and_without_the_hub(self):
        limits, old, right = {"pump_on": {"maxDailySec": 30}}, {"date": "2024-06-01", "left": 40_000}, {"date": "2026-03-10", "left": 30_000}

        def runs(rig, day, seconds=70):
            """Does it run at all, if it is told to all the time?"""
            rig.more = {"day": day}
            ran = False
            for _ in range(seconds):
                rig.wait(1, ("pump_on", 1))
                ran = ran or rig.on()
            return ran

        rig = self.rig(PUMP, limits=limits)
        rig.wait(40, ("pump_on", 1))
        self.assertFalse(rig.on(), "used up")
        for name, day in (("the old date", old), ("the old date again", old), ("a step", {"date": "2025-06-01", "left": 40_000}), ("the right one", right), ("the right one again", right)):
            self.assertFalse(runs(self.rig(PUMP, start=False, day=day), day), name)
        rig = self.rig(PUMP, start=False, day=old)
        self.assertFalse(runs(rig, old))
        with mock.patch.object(rig, "sync", side_effect=eg_board.LinkError("no hub")):
            rig.wait(600, every=10)
        self.assertFalse(runs(rig, right), "the date was set right while it was offline")
        self.assertTrue(runs(rig, {"date": "2026-03-11", "left": 80_000}), "the next day")

    def test_an_uncertain_date_holds_the_time_for_a_day_at_most_also_over_restarts(self):
        limits = {"pump_on": {"maxDailySec": 30}}
        rig = self.rig(PUMP, limits=limits)
        rig.more = {"day": {"date": "2099-01-01", "left": 80_000}}
        rig.wait(40, ("pump_on", 1))
        rig.more = {"day": {"date": "2026-03-10", "left": 80_000}}
        rig.wait(10, ("pump_on", 1))
        self.assertFalse(rig.on())
        for n in range(1, 6):  # 8 hours on every second day, ended by a power cut
            rig = self.rig(PUMP, start=False, day={"date": "2026-03-%02d" % (10 + 2 * n), "left": 80_000})
            rig.wait(8 * 3600, every=30)
            if not rig.controller.hub.refusal("pump_on", 1, False):
                break
        self.assertIn(n, (3, 4))

    def test_a_date_that_goes_back_before_anything_has_run_today(self):
        limits, old = {"pump_on": {"maxDailySec": 30}}, {"date": "2024-06-01", "left": 40_000}
        self.rig(PUMP, limits=limits)  # nothing runs, and then the power fails
        rig = self.rig(PUMP, start=False, day=old)
        rig.wait(61)
        rig.wait(10, ("pump_on", 1))
        self.assertTrue(rig.on(), "nothing is used yet")
        rig.wait(40)
        rig.more = {"day": DAY}
        for _ in range(80):
            rig.wait(1, ("pump_on", 1))
            self.assertFalse(rig.on(), "that was today")
        self.assertIn("used up", rig.controller.hub.refusal("pump_on", 1, False))

    def test_an_uncertain_day_is_kept_while_there_is_no_daily_limit(self):
        limits, old, right = {"pump_on": {"maxDailySec": 30}}, {"date": "2024-06-01", "left": 40_000}, {"date": DAY["date"], "left": 30_000}
        rig = self.rig(PUMP, limits=limits)
        rig.more = {"day": old}
        rig.wait(5)
        rig.extra = [{"limits": signed(hub_set({}, revision=6))}]
        rig.wait(5)
        rig = self.rig(PUMP, start=False, day=old)
        rig.extra = [{"limits": signed(hub_set(limits, revision=7))}]
        rig.wait(61)
        rig.wait(40, ("pump_on", 1))
        self.assertFalse(rig.on(), "used up")
        rig.more = {"day": right}
        for _ in range(80):
            rig.wait(1, ("pump_on", 1))
            self.assertFalse(rig.on(), "that was today")

    def test_time_used_without_a_date_counts_for_the_first_one(self):
        rules = eg_limits.Rules(hub_set({"pump_on": {"maxDailySec": 20}}), None, {"pump_on": 0}, {"pump_on": 0})
        rules.sent("pump_on", 1)
        for date, used in (("", 0), ("", 10_000), ("2026-03-10", 20_000), ("2026-03-11", 10_000)):
            rules.step(10_000, date, {})
            self.assertEqual(rules.state["pump_on"]["daily"], used)

    def test_a_file_from_before_and_one_for_an_older_program(self):
        limits = {"pump_on": {"maxDailySec": 30}}
        rig = self.rig(PUMP, limits=limits)
        rig.wait(40, ("pump_on", 1))
        store = rig.controller.hub.store
        kept = store.load()
        self.assertEqual(sorted(kept), ["back", "count", "own", "set", "used"])
        self.assertEqual([len(v) for v in kept["used"].values()], [2], "an older program expects these two")
        del kept["back"]
        store.save(kept)
        store.save(kept)
        rig = self.rig(PUMP, start=False)
        rig.more = {"day": DAY}
        rig.wait(70, ("pump_on", 1))
        self.assertFalse(rig.on(), "the time used is still known")
        self.assertIsNone(rig.controller.hub.problem)

    def test_no_memory_for_the_set_itself(self):
        rig = self.rig(PUMP)
        rig.extra = [{"limits": signed(hub_set(revision=9))}]
        with mock.patch.object(eg_limits, "check_set", side_effect=MemoryError):
            rig.cycle(("pump_on", 1))
        self.assertFalse(rig.on())
        self.assertIn("too large", rig.controller.hub.problem)

    def test_an_output_added_to_the_board_waits_for_a_new_set(self):
        self.rig(PUMP, stop=True)
        rig = self.rig(PUMP, FAN, start=False)
        self.assertEqual(rig.held, [0])
        rig.cycle(("fan_on", 0), ("pump_on", 1))
        self.assertEqual((rig.on(18), rig.on()), (True, False), "the stop still holds")
        rig.extra = [{"limits": signed(hub_set(stop=False))}]
        rig.cycle()
        rig.cycle(("fan_on", 0), ("pump_on", 1))
        self.assertEqual((rig.on(18), rig.on()), (False, True))

    def test_a_power_cut_at_any_moment_of_a_write_leaves_the_last_good_set(self):
        def cut_at(limit, real=open):
            written = [0]

            class Cut:
                def __init__(self, fh):
                    self.fh = fh

                def __enter__(self):
                    return self

                def __exit__(self, *_):
                    self.fh.close()

                def write(self, data):
                    self.fh.write(data[:limit])
                    if len(data) > limit:
                        raise KeyboardInterrupt  # the power is gone
                    written[0] = 1

            return lambda path, mode="r", **k: Cut(real(path, mode, **k)) if mode == "wb" else real(path, mode, **k)

        sign = hashlib.sha256
        store = eg_limits.Store(lambda text: sign(text.encode()).hexdigest(), self.path)
        store.save({"set": {"revision": 1}, "used": "first"})
        size = os.path.getsize(self.path + ".a")
        good = "first"
        for n, limit in enumerate(range(0, size + 4)):
            store = eg_limits.Store(lambda text: sign(text.encode()).hexdigest(), self.path)
            self.assertEqual(store.load()["used"], good)
            new = "%05d" % n
            with mock.patch.object(builtins, "open", cut_at(limit)):
                try:
                    store.save({"set": {"revision": 1}, "used": new})
                    good = new
                except KeyboardInterrupt:
                    pass
        self.assertNotEqual(good, "first", "the last ones were whole")

    def test_damaged_files_let_nothing_run_until_the_hub_sends_the_limits_again(self):
        self.rig(PUMP, limits={"pump_on": {"maxOnSec": 60}})
        with open(self.path + ".a", "rb") as fh:
            whole = fh.read()
        for damaged in (whole.replace(b"60", b"61"), whole[:50], b"", b"[]\n", b"\xff\x00", whole[:-1] + b"x"):
            with self.subTest(damaged[:20]):
                for end in ".a", ".b":
                    with open(self.path + end, "wb") as fh:
                        fh.write(damaged)
                rig = self.rig(PUMP, start=False)
                rig.wait(3, ("pump_on", 1))
                self.assertFalse(rig.on())
                self.assertIn("damaged", rig.log)
                self.assertEqual(rig.held[-1], 0)
                rig.extra = [{"limits": signed(hub_set({}, revision=6))}]
                rig.wait(2, ("pump_on", 1))
                self.assertTrue(rig.on())

    def test_an_output_that_is_gone_from_the_project_is_switched_off(self):
        limits = {"pump_on": {"maxDailySec": 100}}
        rig = self.rig(PUMP, limits=limits)
        rig.cycle(("pump_on", 1))
        rig.wait(50)
        real, tries = rig.devices.apply, []

        def stuck(channel, value):
            tries.append(value)
            if len(tries) < 3:
                raise OSError("stuck")
            real(channel, value)

        rig.devices.apply = stuck
        rig.devices.safe = mock.Mock(side_effect=OSError("stuck"))
        rig.extra = [{"limits": signed(hub_set(revision=6, channels=CHANNELS[1:]))}]
        rig.wait(1)
        self.assertTrue(rig.on())
        rig.wait(15)
        self.assertFalse(rig.on(), "tried again until it worked")
        self.assertIn(0, tries)
        rig = self.rig(PUMP, limits=limits, revision=7)
        rig.wait(20)
        rig.cycle(("pump_on", 1))
        rig.wait(60)
        self.assertFalse(rig.on(), "the time it ran today still counts when it comes back")

    def test_it_is_switched_off_by_itself_first(self):
        rig = self.rig(PUMP)
        rig.cycle(("pump_on", 1))
        rig.devices.safe = mock.Mock()
        rig.extra = [{"limits": signed(hub_set(revision=6, channels=CHANNELS[1:]))}]
        rig.cycle()
        self.assertFalse(rig.on())
        rig.devices.safe.assert_not_called()

    def test_if_a_limit_cannot_switch_it_off_everything_is_made_safe(self):
        rig = self.rig(PUMP, limits={"pump_on": {"maxOnSec": 30}})
        rig.cycle(("pump_on", 1))
        rig.devices.apply = mock.Mock(side_effect=OSError("stuck"))
        rig.wait(31)
        self.assertFalse(rig.on(), "by safe()")

    def test_an_on_from_before_a_limit_of_the_hub_does_not_count(self):
        rig = self.rig(PUMP, PH, limits={"pump_on": {"interlocks": [ACID]}})
        rig.cycle(("pump_on", 1))
        sensor, real = rig.devices.devices[1], rig.devices.devices[1].read
        sensor.read = lambda: {"ph": 4.0}
        rig.wait(1)
        self.assertFalse(rig.on())
        sensor.read = real
        rig.wait(2)
        rig.sync = lambda values, acks=(), limits=None, refused=None: {"serverTime": rig.now, "commands": [{"id": "x", "channel": "pump_on", "value": 1, "issued": rig.now - 10_000}]}
        rig.cycle()
        self.assertFalse(rig.on())
        self.assertIn("before the output was made safe", rig.log)

    def test_a_first_set_knows_what_runs_even_if_it_reports_off(self):
        rig = LimitsRig(self.path, PUMP)
        real = rig.devices.read
        rig.devices.read = lambda: dict(real(), pump_on=lambda: False)
        rig.cycle(("pump_on", 1))
        rig.extra = [{"limits": signed(hub_set({"pump_on": {"maxOnSec": 30}}))}]
        rig.wait(35)
        self.assertFalse(rig.on())

    def test_a_command_the_driver_refuses_changes_nothing(self):
        rig = self.rig(PUMP, limits={"pump_on": {"maxOnSec": 30}})
        before = dict(rig.controller.hub.rules.state["pump_on"])
        with mock.patch.object(rig.devices, "apply", side_effect=eg_board.Refused("no")):
            rig.cycle(("pump_on", 1))
        self.assertEqual(rig.controller.hub.rules.state["pump_on"], before)

    def test_a_reply_to_a_request_without_a_revision_settles_nothing(self):
        rig = self.rig(PUMP)
        rig.extra = [{"limits": signed(hub_set(revision=9, version=2))}]
        rig.cycle()
        self.assertIsNotNone(rig.controller.hub.problem)
        rig.now += 59_000
        rig.slow = 2_000  # the request goes out before the minute is over, and the reply comes after it
        rig.cycle(("pump_on", 1))
        self.assertEqual((rig.held[-1], rig.on()), (None, False))

    def test_a_stop_switches_off_before_it_is_saved(self):
        rig = self.rig(PUMP)
        rig.cycle(("pump_on", 1))
        seen, real = [], rig.controller.hub.store.save
        rig.controller.hub.store.save = lambda data: (seen.append(rig.on()), real(data))
        rig.extra = [{"limits": signed(hub_set(revision=6, stop=True))}]
        rig.cycle()
        self.assertEqual(seen, [False], "and at once")
        for end in ".a", ".b":
            os.remove(self.path + end)
        rig = self.rig(PUMP)
        rig.cycle(("pump_on", 1))
        rig.controller.hub.store.save = lambda data: seen.append(rig.on())
        rig.extra = [{"limits": signed(hub_set(revision=6))}]
        rig.cycle(("fan_on", 1), ("pump_on", 0))
        self.assertEqual(seen[1:], [False], "also after an \"off\" that came in the same reply")

    def test_saving_is_tried_again_and_no_daily_limit_runs_without_it(self):
        rig = self.rig(PUMP, FAN, limits={"pump_on": {"maxDailySec": 500}})
        real, tries = rig.controller.hub.store.save, []

        def full(data):
            tries.append(rig.now)
            raise OSError(28, "no space")

        rig.controller.hub.store.save = full
        rig.extra = [{"limits": signed(hub_set({"pump_on": {"maxDailySec": 400}}, revision=6))}]
        rig.wait(1)
        rig.wait(3, ("pump_on", 1), ("fan_on", 0))
        self.assertEqual((rig.on(), rig.on(18), len(tries)), (False, False, 1), rig.log)
        self.assertIn("cannot save how long it ran", rig.log)
        rig.wait(60)
        self.assertEqual(len(tries), 4)
        rig.controller.hub.store.save = real
        rig.wait(25)
        rig.cycle(("pump_on", 1))
        self.assertTrue(rig.on())
        self.assertEqual(self.rig(PUMP, FAN, start=False).held, [6])

    def test_a_full_flash_is_noticed_at_the_start(self):
        self.rig(PUMP, limits={"pump_on": {"maxDailySec": 500}})
        with mock.patch.object(eg_limits.Store, "save", side_effect=OSError(28, "no space")):
            rig = self.rig(PUMP, start=False)
            rig.wait(90, ("pump_on", 1))
        self.assertFalse(rig.on())

    def test_with_one_damaged_copy_it_waits_for_the_hub(self):
        rig = self.rig(PUMP)
        rig.extra = [{"limits": signed(hub_set(revision=6, stop=True))}]
        rig.wait(1)
        for end in ".a", ".b":
            with open(self.path + end, "r+b") as fh:
                if b'"revision": 6' in fh.read():
                    fh.seek(0)
                    fh.write(b"X")
        rig = LimitsRig(self.path, PUMP)
        self.assertEqual((rig.controller.hub.revision, rig.controller.hub.rules.stop), (5, False), "the older one")
        self.assertIn("one copy", rig.controller.hub.refusal("pump_on", 1, False))
        rig.wait(70)
        self.assertIsNone(rig.controller.hub.problem, "the hub had no newer one")
        self.assertEqual(LimitsRig(self.path, PUMP).controller.hub.problem, None, "both are whole again")

    def test_it_goes_on_waiting_after_another_restart_without_the_hub(self):
        rig = self.rig(PUMP)
        for end in ".a", ".b":  # one of them, whichever there is
            if os.path.exists(self.path + end):
                with open(self.path + end, "rb") as fh:
                    good = fh.read()
                with open(self.path + (".b" if end == ".a" else ".a"), "wb") as fh:
                    fh.write(b"X" + good)
                break
        for _ in range(3):
            rig = LimitsRig(self.path, PUMP)
            rig.sync = mock.Mock(side_effect=eg_board.LinkError("no hub"))
            rig.wait(30)
            self.assertIn("one copy", str(rig.controller.hub.problem))
        rig = LimitsRig(self.path, PUMP)
        real = rig.sync
        rig.sync = lambda *a, **k: {"serverTime": 0, "mode": "simulation", "commands": []}
        rig.wait(2)
        self.assertIn("one copy", str(rig.controller.hub.problem), "Simulation says nothing about limits")
        rig.sync = real
        rig.wait(2)
        self.assertIsNone(rig.controller.hub.problem)

    def test_a_stop_saved_after_files_could_not_be_read_wins_over_them(self):
        real = open
        for n, (error, cut) in enumerate((e, c) for e in (OSError(5, "I/O error"), MemoryError()) for c in (False, True)):
            for extra in (0, 1):  # so that each of the two files is the newest once
                with self.subTest(error=error, cut=cut, extra=extra):
                    first = 100 * n + 50 * extra + 10
                    rig = self.rig(PUMP, revision=first)
                    for more in range(1, 8 + extra):
                        rig.extra = [{"limits": signed(hub_set(revision=first + more))}]
                        rig.wait(1)
                    writes = []

                    def broken(path, mode="r", writes=writes, error=error, cut=cut, **more):
                        if str(path).startswith(self.path):
                            if mode == "rb" and not writes:
                                raise error
                            writes.append(mode)
                            if cut and writes.count("wb") == 2:
                                raise KeyboardInterrupt  # the power is gone between the two
                        return real(path, mode, **more)

                    with mock.patch.object(builtins, "open", broken):
                        rig = LimitsRig(self.path, PUMP)
                        self.assertIn("damaged", rig.controller.hub.problem)
                        rig.extra = [{"limits": signed(hub_set(revision=first + 30, stop=True))}]
                        try:
                            rig.wait(2)
                        except KeyboardInterrupt:
                            pass
                    self.assertEqual(writes.count("wb"), 2)
                    again = LimitsRig(self.path, PUMP)
                    self.assertEqual((again.controller.hub.revision, again.controller.hub.rules.stop), (first + 30, True))

    def test_a_stop_from_a_restored_hub_survives_a_restart(self):
        self.rig(PUMP, revision=9)
        rig = self.rig(PUMP, FAN, start=False)  # another output: the board asks for a new set
        rig.extra = [{"limits": signed(hub_set(revision=4, stop=True))}]
        rig.cycle()
        self.assertTrue(rig.controller.hub.rules.stop)
        again = self.rig(PUMP, FAN, start=False)
        self.assertTrue(again.controller.hub.rules.stop)

    def test_a_file_that_can_be_read_the_second_time_is_fine(self):
        rig = self.rig(PUMP, limits={"pump_on": {"maxDailySec": 50}})
        rig.cycle(("pump_on", 1))
        rig.wait(60)
        real, tries = open, []

        def flaky(path, mode="r", **more):
            if str(path).startswith(self.path) and mode == "rb":
                tries.append(path)
                if tries.count(path) == 1:
                    raise MemoryError
            return real(path, mode, **more)

        with mock.patch.object(builtins, "open", flaky):
            hub = LimitsRig(self.path, PUMP).controller.hub
        self.assertIsNone(hub.problem)
        self.assertGreaterEqual(hub.rules.state["pump_on"]["daily"], 50_000)

    def test_a_stop_is_saved_after_switching_off_even_if_that_takes_a_while(self):
        for heals in (True, False):
            with self.subTest(heals):
                rig = self.rig(PUMP, revision=100 if heals else 200)
                rig.cycle(("pump_on", 1))
                seen, apply, safe = [], rig.devices.apply, rig.devices.safe
                rig.controller.hub.store.save = lambda data, rig=rig, seen=seen: seen.append((rig.now, rig.on()))
                rig.devices.apply = rig.devices.safe = mock.Mock(side_effect=OSError("stuck"))
                rig.extra = [{"limits": signed(hub_set(revision=300, stop=True))}]
                start = rig.now
                rig.wait(3)
                self.assertEqual(seen, [])
                if heals:
                    rig.devices.apply, rig.devices.safe = apply, safe
                rig.wait(6)
                self.assertEqual([on for _, on in seen], [not heals])
                self.assertLess(seen[0][0] - start, 9_000)

    def test_during_a_stop_an_output_without_a_reading_is_told_again_every_ten_seconds(self):
        rig = self.rig(PUMP, stop=True)
        real = rig.devices.read
        rig.devices.read = lambda: {k: v for k, v in real().items() if k != "pump_on"}
        rig.controller.readings.clear()
        with mock.patch.object(rig.devices, "apply", wraps=rig.devices.apply) as applied:
            rig.wait(35)
        self.assertTrue(3 <= applied.call_count <= 4, applied.call_count)

    def test_a_write_that_does_not_stick_is_noticed(self):
        store = eg_limits.Store(str, self.path)
        real = open

        def lossy(path, mode="r", **more):
            fh = real(path, mode, **more)
            if "w" in mode:
                write = fh.write
                fh = mock.MagicMock(wraps=fh)
                fh.__enter__.return_value.write = lambda raw: write(raw[:-3])
                fh.__exit__.side_effect = lambda *_: fh.close()
            return fh

        with mock.patch.object(builtins, "open", lossy):
            self.assertRaises(OSError, store.save, {"set": 1})

    def test_a_file_that_cannot_be_read_is_not_a_missing_one(self):
        self.rig(PUMP)

        def broken(path, *args, **more):
            raise OSError(5, "I/O error")

        with mock.patch.object(builtins, "open", broken):
            hub = eg_limits.Limits({"pump_on": 0}, lambda: 0, NODE, str, eg_limits.Store(str, self.path), lambda text: None)
        self.assertIn("damaged", hub.problem)

    def test_a_saved_set_stays_marked_as_made_for_other_outputs(self):
        self.rig(PUMP)
        rig = self.rig(PUMP, FAN, start=False)
        rig.wait(5)  # it saves
        rig = self.rig(PUMP, FAN, start=False)
        self.assertEqual(rig.held, [0])
        rig.extra = [{"limits": signed(hub_set(revision=6))}]
        rig.wait(2)
        self.assertEqual(rig.held[-1], 6)

    def test_what_the_hub_says_about_sensors_counts_too(self):
        lock = {"sensor": "ph", "block": "above", "at": 9, "clear": 8.5}
        rig = self.rig(PUMP, PH, limits={"pump_on": {"interlocks": [lock]}}, sensors={"ph": {"max": 8}})
        rig.cycle(("pump_on", 1))
        self.assertTrue(rig.on())
        rig.devices.devices[1].read = lambda: {"ph": 8.2}
        rig.wait(1)
        self.assertFalse(rig.on(), "a reading that cannot be right")
        data = hub_set(sensors={"pump_on": {"maxAgeSec": 5}})
        self.assertEqual(eg_limits.only(data, eg_limits.check_set(data), {"pump_on": 0})["sensors"], {"pump_on": {"maxAgeSec": 5}})

    def test_a_date_that_is_not_one_costs_nothing_else(self):
        rig = self.rig(PUMP)
        rig.cycle(("pump_on", 1))
        for n, date in enumerate(("2026-13-05", "2026-01-45", "2026-00-10", "today", None, 5)):
            rig.extra = [{"limits": signed(hub_set(revision=6 + n, stop=True)), "day": {"date": date, "left": 1}}]
            rig.wait(3)
            self.assertEqual((rig.on(), rig.held[-1]), (False, 6 + n))

    def test_after_an_off_it_may_be_switched_on_by_hand_again(self):
        rig = self.rig(PUMP, limits={"pump_on": {"maxOnSec": 30, "restSec": 30}})
        rig.cycle(("pump_on", 1))
        rig.wait(32)
        self.assertFalse(rig.on())
        rig.cycle(("pump_on", 0))
        rig.wait(65)
        rig.io.levels[17] = True
        rig.wait(12)
        self.assertTrue(rig.on())

    def test_a_long_run_is_saved_every_minute(self):
        rig = self.rig(PUMP, limits={"pump_on": {"maxDailySec": 1000}})
        rig.cycle(("pump_on", 1))
        rig.wait(200)
        again = self.rig(PUMP, start=False)
        used = again.controller.hub.rules.state["pump_on"]["daily"]
        self.assertTrue(200_000 <= used <= 270_000, used)

    def test_limits_that_cannot_be_saved_still_hold(self):
        self.path = os.path.join(self.path, "no such folder")
        rig = self.rig(PUMP, stop=True)
        rig.cycle(("pump_on", 1))
        self.assertEqual((rig.on(), rig.held[-1]), (False, 5))

    def test_switching_off_comes_before_saving(self):
        rig = self.rig(PUMP, limits={"pump_on": {"maxDailySec": 20}})
        rig.cycle(("pump_on", 1))
        seen, real = [], rig.controller.hub.store.save
        rig.controller.hub.store.save = lambda data: (seen.append(rig.on()), real(data))
        rig.wait(25)
        self.assertFalse(rig.on())
        self.assertFalse(seen[-1])


if __name__ == "__main__":
    unittest.main()
