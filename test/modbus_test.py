# SPDX-License-Identifier: AGPL-3.0-or-later
"""Modbus: reading, SunSpec, the listed devices and the questions, against pretend devices on this computer."""
import contextlib
import copy
import io
import json
import os
import re
import socket
import sys
import time
import unittest
import unittest.mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [os.path.join(HERE, "..", "hardware"), os.path.join(HERE, "support")]
sys.dont_write_bytecode = True

import eg_modbus  # noqa: E402
import eg_modbus_home as source  # noqa: E402
import eg_modbus_types  # noqa: E402
import eg_sunspec  # noqa: E402
import home  # noqa: E402
from modbus_home import Modbus, common, inverter, meter, model, neg, pack, sunspec, text  # noqa: E402

HOUSE = (common("Sunny", "Roof 5", "S1"), inverter(), common("Sunny", "Meter", "S2"), meter())


def until(check, seconds=8):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        with contextlib.suppress(OSError):
            if check():
                return True
        time.sleep(0.01)
    return False


class Case(unittest.TestCase):
    def device(self, units, stranger=11, **more):
        device = Modbus(units, stranger, **more)
        self.addCleanup(device.close)
        self.addCleanup(lambda: self.assertEqual(device.others, [], "nothing but reading"))
        return device

    def bus(self, device, seconds=1):
        bus = eg_modbus.Modbus("127.0.0.1", device.port, seconds)
        self.addCleanup(bus.close)
        return bus

    def found(self, device, unit=1):
        (d, *_), _ = source.look(("127.0.0.1", device.port, unit))
        with contextlib.redirect_stdout(io.StringIO()):
            source.try_out(d)
        return dict(d, id="roof")

    def running(self, *settings):
        self.log = []
        source.check_settings({"devices": list(settings)})
        it = source.start({"devices": list(settings)}, ".", self.log.append)
        self.addCleanup(it.close)
        return it

    def soon(self, **values):
        for name, value in values.items():
            self.addCleanup(setattr, source, name, getattr(source, name))
            setattr(source, name, value)


class Reading(Case):
    def test_what_goes_out_and_what_comes_back(self):
        device = self.device({7: {5: 0x1234, 6: 0xFFFF}}, functions=(4,))
        bus = self.bus(device)
        self.assertEqual(bus.read(7, 4, 5, 2), b"\x12\x34\xff\xff")
        self.assertEqual(device.asked, [(7, 4, 5, 2)])
        for wrong in ((7, 6, 5, 1), (7, 16, 5, 1), (7, 4, 5, 0), (7, 4, 5, 126), (7, 4, 65535, 2), (256, 4, 5, 1), (7, 4, -1, 1)):
            self.assertRaises(ValueError, bus.read, *wrong)
        with self.assertRaises(eg_modbus.Refused) as e:
            bus.read(7, 4, 4, 2)
        self.assertTrue(e.exception.no_such)
        self.assertEqual((bus.read(7, 4, 5, 1), bus.count), (b"\x12\x34", 1), "a refusal does not end the connection")

    def test_odd_answers_are_never_a_reading(self):
        device = self.device({1: {0: 1, 1: 2}})
        bus = self.bus(device, 0.3)
        for spoil in (lambda d: b"\xff\xff" + d[2:], lambda d: d[:2] + b"\0\1" + d[4:], lambda d: d[:6] + b"\2" + d[7:], lambda d: d[:7] + b"\4" + d[8:], lambda d: d[:8] + b"\2" + d[9:],
                      lambda d: d[:5] + b"\x05" + d[6:], lambda d: d[:-1], lambda d: d[:5], lambda d: b"HTTP/1.1 400 Bad Request\r\n\r\n", lambda d: b""):
            device.spoil = spoil
            self.assertRaises(OSError, bus.read, 1, 3, 0, 2)
            self.assertIsNone(bus.sock, "a late rest must not be taken for the next answer")
        device.spoil = None
        self.assertEqual(bus.read(1, 3, 0, 2), b"\0\1\0\2")

    def test_a_slow_drip_has_an_end(self):
        device = self.device({1: {0: 1}})
        device.silent = True
        started = time.monotonic()
        self.assertRaisesRegex(OSError, "no answer", self.bus(device, 0.3).read, 1, 3, 0, 1)
        self.assertLess(time.monotonic() - started, 2)

    def test_only_at_home(self):
        device = self.device({1: {0: 1}})
        with unittest.mock.patch.object(eg_modbus, "at_home", lambda address: False):
            self.assertRaisesRegex(OSError, "own network", self.bus(device).read, 1, 3, 0, 1)
        self.assertEqual(device.asked, [])

    def test_a_name_with_several_addresses(self):
        device = self.device({1: {0: 7}})
        def places(*addresses):
            return lambda host, port, **_: [(eg_modbus.socket.AF_INET, eg_modbus.socket.SOCK_STREAM, 6, "", (a, port)) for a in addresses]
        with unittest.mock.patch.object(eg_modbus.socket, "getaddrinfo", places("8.8.8.8", "127.0.0.9", "127.0.0.1")):
            self.assertEqual(self.bus(device).read(1, 3, 0, 1), b"\0\7")
        with unittest.mock.patch.object(eg_modbus.socket, "getaddrinfo", places("8.8.8.8")):
            self.assertRaisesRegex(OSError, "own network", self.bus(device).read, 1, 3, 0, 1)

    def test_numbers(self):
        raw = bytes.fromhex("43664000")
        self.assertEqual((eg_modbus.number(raw, "float32"), eg_modbus.number(raw[2:] + raw[:2], "float32", True)), (230.25, 230.25))
        self.assertEqual(eg_modbus.number(b"\x43\x66\x19\x9a", "float32"), 230.1)
        for nothing in ("7fc00000", "7f800000", "ff800000", "ffffffff"):
            self.assertIsNone(eg_modbus.number(bytes.fromhex(nothing), "float32"))
        self.assertEqual([eg_modbus.shifted(5003, -1), eg_modbus.shifted(3, 2), eg_modbus.shifted(-7, 0)], [500.3, 300, -7])


class Describing(Case):
    """The models follow the SunSpec Alliance's published files. None was recorded from a real device."""

    def read(self, *blocks, **more):
        device = self.device({1: sunspec(*blocks, **more)})
        d = self.found(device)
        return {key: value for key, (_, _, value, _) in source.made(d).fetch(self.bus(device)).items()}, d

    def test_an_inverter_with_a_meter(self):
        got, d = self.read(*HOUSE)
        self.assertEqual(got, {"1.ac.power": 432.1, "1.ac.energy": 12345.678, "1.ac.voltage_l1": 230.4, "1.ac.current": 1.88, "1.ac.current_l1": 1.88, "1.ac.frequency": 49.98, "1.ac.temperature": 41.5,
                               "2.meter.power": -1500, "2.meter.imported": 25, "2.meter.exported": 7, "2.meter.voltage_l1": 230.1, "2.meter.voltage_l2": 230.2, "2.meter.voltage_l3": 230.3,
                               "2.meter.current": 6.5, "2.meter.frequency": 50})
        self.assertEqual((d["name"], [p["serial"] for p in d["parts"]]), ("Sunny Roof 5", ["S1", "S2"]))
        self.assertIn(["1.ac.energy", "Inverter energy produced", "kWh"], d["points"])

    def test_at_each_of_the_three_places(self):
        for base in (0, 40000, 50000):
            self.assertEqual(self.read(*HOUSE, base=base)[0]["1.ac.power"], 432.1)

    def test_floats_batteries_and_inputs(self):
        f = lambda *v: pack(">f", *v)  # noqa: E731
        nan = [0x7FC0, 0]
        got, _ = self.read(common("A", "B", "C"),
                           model(113, 60, **{**{"r%d" % i: nan for i in range(2, 48, 2)}, "r22": f(3500.5), "r32": f(1500)}),
                           model(103, 50, r14=[1, 0]),  # the same once more, as some devices have it: read once
                           model(802, 62, r11=[875], r13=[0xFFFF], r34=[512], r44=neg(-30), r47=neg(-1536), r56=neg(-1), r58=[0], r59=neg(-1), r61=neg(-1), r63=[0]),
                           model(124, 24, r8=[50], r22=[0]),
                           model(160, 48, r2=neg(-2) + neg(-1) + [0] + [0], r8=[2], r10=[1] + text("String 1", 8) + [512, 4000, 2048] + pack(">I", 9000), r30=[2] + text("", 8) + [0xFFFF, 0xFFFF, 0xFFFF, 0, 0]))
        self.assertEqual(got, {"1.ac.power": 3500.5, "1.ac.energy": 1.5, "1.battery.charge": 87.5, "1.battery.power": -1536, "1.battery.voltage": 51.2, "1.battery.current": -3,
                               "1.dc.1_power": 2048, "1.dc.1_voltage": 400, "1.dc.1_current": 5.12, "1.dc.1_energy": 9})

    def test_the_newer_models(self):
        got, _ = self.read(common("A", "B", "C"), model(701, 153, r10=[250], r14=[11], r17=pack(">I", 5001), r19=pack(">Q", 7_000_000), r23=[0xFFFF] * 4, r47=[2300], r113=[0], r114=neg(-1), r115=neg(-2), r116=[1], r120=[0]),
                           model(713, 7, r2=[100, 55, 610, 0xFFFF], r7=[2] + neg(-1)))
        self.assertEqual({k: v for k, v in got.items() if "l2" not in k and "l3" not in k and k != "1.ac.temperature"}, {"1.ac.power": 2500, "1.ac.current": 11, "1.ac.frequency": 50.01, "1.ac.energy": 7000, "1.ac.voltage_l1": 230, "1.battery.charge": 61, "1.battery.left": 5.5})

    def test_a_scale_that_is_missing_or_impossible_gives_no_reading(self):
        for scale in (0x8000, 11, 0xFFF5):
            got, _ = self.read(common("A", "B", "C"), model(101, 50, r14=[100, scale], r16=[50, 0]))
            self.assertEqual(got, {"1.ac.frequency": 50})

    def test_long_models_are_read_in_pieces(self):
        rows = [w for i in range(9) for w in [i] + text("", 8) + [100, 100, i] + [0, 0, 0, 0, 0, 0, 0, 0]]
        got, _ = self.read(common("A", "B", "C"), model(160, 8 + 180, r2=[0, 0, 0, 0], r8=[9], r10=rows))
        self.assertEqual([got["1.dc.%d_power" % i] for i in range(1, 10)], list(range(9)))

    def test_strange_chains_end(self):
        for odd in ({40000: 0x5375, 40001: 0x6E53}, sunspec([5, 0]), sunspec(*[[2, 1, 0]] * 500), sunspec(common("A", "B", "C")), sunspec(common("A\x1b[2J", "B", "C"), [101, 65000]), sunspec(inverter()),
                    sunspec(common("A", "B", "C"), [101, 3, 1, 1, 1])):
            device = self.device({1: odd})
            found, modbus = source.look(("127.0.0.1", device.port, 1))
            self.assertTrue(modbus)
            for d in found:
                self.assertNotIn("\x1b", d["name"])
                with contextlib.redirect_stdout(io.StringIO()):
                    source.try_out(d)
            self.assertLess(len(device.asked), 100)

    def test_one_that_answers_to_every_number_counts_once(self):
        registers = sunspec(*HOUSE)
        found, _ = source.look(("127.0.0.1", self.device({n: registers for n in range(256)}).port))
        self.assertEqual(len(found), 1)
        found, _ = source.look(("127.0.0.1", self.device({1: registers, 200: sunspec(common("Sunny", "Meter", "S9"), meter())}, stranger=11).port))
        self.assertEqual([d["unit"] for d in found], [1, 200])


class Listed(Case):
    def test_each_type(self):
        for key, kind in eg_modbus_types.TYPES.items():
            with self.subTest(key):
                registers, expected = {}, {}
                for i, (point, _, _, register, form, tens) in enumerate(kind["points"], 1):
                    words = pack(eg_modbus.FORMATS[form][1], i * 10)
                    for j, w in enumerate(reversed(words) if kind.get("swapped") else words):
                        self.assertNotIn(register + j, registers, "two readings in one register")
                        registers[register + j] = w
                    expected[point] = eg_modbus.shifted(i * 10, tens)
                functions = {kind["function"]}
                if "is_it" in kind:
                    functions.add(kind["is_it"][0])
                    registers[kind["is_it"][1]] = kind["is_it"][2][0]
                device = self.device({kind["unit"]: registers}, functions=functions, most=2 if kind.get("single") else 125)
                d = {"id": "x", "name": "X", "host": "127.0.0.1", "port": device.port, "unit": kind["unit"], "type": key}
                source.check_settings({"devices": [d]})
                with unittest.mock.patch.object(source.time, "sleep"):
                    got = source.made(d).fetch(self.bus(device))
                self.assertEqual({k: v[2] for k, v in got.items()}, expected)
                self.assertTrue(kind["source"] and len(expected) == len(kind["points"]))
                if "is_it" in kind:
                    self.assertEqual(source.look(("127.0.0.1", device.port))[0][0]["type"], key)
                    registers[kind["is_it"][1]] = 5
                    with self.assertRaisesRegex(OSError, "another kind"):
                        source.made(d).fetch(self.bus(device))

    def test_nothing_is_no_reading(self):
        device = self.device({1: {**{0x5B00 + i: 0xFFFF for i in range(0x30)}, 0x5B14: 0x7FFF, **{0x5000 + i: 0xFFFF for i in range(8)}, 0x5B2C: 5000}})
        got = source.made({"unit": 1, "type": "abb_b21"}).fetch(self.bus(device))
        self.assertEqual({k: v[2] for k, v in got.items()}, {"frequency": 50})

    def test_registers_of_the_owner(self):
        point = {"key": "tank", "label": "Tank", "unit": "L", "function": 4, "register": 12, "format": "int16", "swapped": False, "factor": -0.5}
        device = self.device({3: {12: 65535, 20: 1}}, functions=(4,))
        d = {"id": "x", "name": "X", "host": "127.0.0.1", "port": device.port, "unit": 3, "type": "own", "points": [point, dict(point, key="other", register=13)]}
        source.check_settings({"devices": [d]})
        self.assertRaises(eg_modbus.Refused, source.made(d).fetch, self.bus(device), {"other"})
        d["points"][1]["register"] = 20
        self.assertEqual({k: v[2] for k, v in source.made(d).fetch(self.bus(device)).items()}, {"tank": 0.5, "other": -0.5})


class Running(Case):
    def test_only_what_was_picked_is_fetched(self):
        device = self.device({1: sunspec(*HOUSE)})
        d = self.found(device)
        self.soon(EVERY=0.05)
        it = self.running(d)
        names = [f["name"] for f in it.results()]
        self.assertIn("modbus:roof/1.ac.power", names)
        self.assertNotRegex(json.dumps(names), "S1|S2|127", "neither serial numbers nor addresses")
        self.assertTrue(until(lambda: it.devices["roof"][1].looked))
        time.sleep(0.2)
        self.assertIsNone(it.lines[("127.0.0.1", device.port)].bus.sock, "nobody wants anything, so others can connect")
        before = len(device.asked)
        time.sleep(0.3)
        self.assertEqual(len(device.asked), before)
        self.assertTrue(until(lambda: it.value("modbus:roof/2.meter.power")[0] == -1500))
        time.sleep(0.2)
        at = 40000 + 2 + 68 + 52
        self.assertEqual({(a, n) for _, _, a, n in device.asked[-4:]}, {(at, 66), (at + 68, 55)}, "only the meter's model, and whose it is")
        self.assertIsNone(it.results(), "nothing new")

    def test_an_old_reading_never_looks_fresh(self):
        device = self.device({1: sunspec(*HOUSE)})
        d = self.found(device)
        self.soon(EVERY=0.05, LONGEST_PAUSE=0.2)
        it = self.running(d)
        it.results()
        name = "modbus:roof/1.ac.power"
        self.assertTrue(until(lambda: it.value(name)[1] < 1))
        device.silent = True
        device.cut()
        time.sleep(0.6)
        self.assertGreater(it.value(name)[1], 0.4)
        with unittest.mock.patch.object(source, "TOO_OLD", 0.3):
            self.assertRaises(OSError, it.value, name)
        whole, real = home.Home(True, lambda line: None), time.time
        whole.sources, whole.picked = {"modbus": it}, [name]
        it.lines[("127.0.0.1", device.port)].news = True
        whole.look()
        with unittest.mock.patch.object(home.eg_node, "SLEEPS", home.eg_node.Sleeps()):
            self.assertEqual(whole.value(name), 432.1)
            with unittest.mock.patch.object(time, "time", lambda: real() + 30_000):  # the computer slept
                self.assertEqual(whole.value(name), [432.1, None], "nobody knows how old it is")
                device.silent = False
                self.assertTrue(until(lambda: whole.value(name) == 432.1), "it comes back by itself")
        self.assertLess(it.value(name)[1], 0.3)

    def test_what_the_device_no_longer_has_goes_at_once(self):
        registers = sunspec(*HOUSE)
        device = self.device({1: registers})
        d = self.found(device)
        self.soon(EVERY=0.05)
        it = self.running(d)
        it.results()
        self.assertTrue(until(lambda: it.value("modbus:roof/1.ac.power")))
        registers[40002 + 68 + 14] = 0x8000
        time.sleep(0.3)
        self.assertRaises(OSError, it.value, "modbus:roof/1.ac.power")

    def test_another_device_at_the_address(self):
        device = self.device({1: sunspec(*HOUSE)})
        d = self.found(device)
        self.soon(EVERY=0.05, LONGEST_PAUSE=0.1)
        it = self.running(d)
        it.results()
        self.assertTrue(until(lambda: it.value("modbus:roof/1.ac.power")))
        device.units[1] = sunspec(common("Sunny", "Roof 5", "OTHER"), inverter(power=9))
        device.cut()
        self.assertTrue(until(lambda: "another device" in (it.devices["roof"][1].problem or "")))
        with unittest.mock.patch.object(source, "TOO_OLD", 0):
            self.assertRaisesRegex(OSError, "another device", it.value, "modbus:roof/1.ac.power")
        # After an update, the models are elsewhere, and the meter comes first.
        device.units[1] = sunspec(*HOUSE[2:], common("Sunny", "Roof 5", "S1"), model(120, 26), inverter(power=5000), base=0)
        self.assertTrue(until(lambda: it.value("modbus:roof/1.ac.power")[0] == 500))
        self.assertTrue(until(lambda: it.value("modbus:roof/2.meter.power")[0] == -1500))

    def test_another_device_behind_a_gateway(self):
        sdm = {**{i: 0 for i in range(0x160)}, 0x0C: 0x447A, 0xFC02: 0x20}  # 1000 W
        for before, after, kind, name, watts in ((sunspec(common("M", "X", "S1"), inverter()), sunspec(common("Other", "Y", "S9"), inverter(7777)), "sunspec", "1.ac.power", 432.1),
                                                 (sdm, {**sdm, 0x0C: 0x4479, 0xFC02: 0x99}, "eastron_sdm120", "power", 1000)):
            for away in (True, False):
                if kind != "sunspec" and not away:
                    continue  # nothing but the first look tells what it is, so only every tenth minute
                with self.subTest(kind=kind, away=away):
                    device = self.device({1: before}, functions=(3, 4))
                    d = self.found(device) if kind == "sunspec" else {"id": "roof", "name": "Meter", "host": "127.0.0.1", "port": device.port, "unit": 1, "type": kind}
                    self.soon(EVERY=0.05, LONGEST_PAUSE=0.1)
                    it = self.running(d)
                    it.results()
                    w = it.devices["roof"][1]
                    self.assertTrue(until(lambda: it.value("modbus:roof/" + name)[0] == watts))
                    if away:
                        del device.units[1]  # the gateway answers 11 for it
                        self.assertTrue(until(lambda: "behind the gateway" in (w.problem or "")))
                    device.units[1] = after
                    self.assertTrue(until(lambda: "another" in (w.problem or "")))
                    self.assertEqual(w.values.get(name, (0, 0, watts))[2], watts, "nothing of the other one was taken")
                    it.close()

    def test_a_slow_device_leaves_time_for_the_others(self):
        point = {"key": "a", "label": "A", "unit": "", "function": 3, "register": 0, "format": "uint16", "swapped": False, "factor": 1}
        device = self.device({1: sunspec(common("M", "X", "S1"), *[model(120, 26)] * 60, inverter()), 2: {0: 5}})
        base = {"host": "127.0.0.1", "port": device.port}
        slow = dict(base, id="slow", name="Slow", unit=1, type="sunspec", parts=[{"maker": "M", "model": "X", "serial": "S1"}], points=[["1.ac.power", "Inverter power", "W"]])
        device.refuse = lambda address, count: time.sleep(0.1 if address >= 40000 else 0) or 0
        self.soon(LOOK_SECONDS=0.5)
        it = self.running(slow, dict(base, id="there", name="There", unit=2, type="own", points=[point]))
        it.results()
        self.assertTrue(until(lambda: it.value("modbus:there/a")[0] == 5, 3))
        self.assertTrue(it.devices["slow"][1].fails)

    def test_a_slow_device_is_read_all_the_same(self):
        """Finding its models takes almost as long as the limit for one round, and so does reading them."""
        point = {"key": "a", "label": "A", "unit": "", "function": 3, "register": 0, "format": "uint16", "swapped": False, "factor": 1}
        device = self.device({1: sunspec(common("M", "X", "S1"), *[model(120, 26)] * 20, inverter()), 2: {i: i for i in range(0, 40)}})
        base = {"host": "127.0.0.1", "port": device.port}
        slow = dict(base, id="slow", name="Slow", unit=1, type="sunspec", parts=[{"maker": "M", "model": "X", "serial": "S1"}], points=[["1.ac.power", "Inverter power", "W"]])
        many = dict(base, id="many", name="Many", unit=2, type="own", points=[dict(point, key="a%d" % i, label="A %d" % i, register=i) for i in range(40)])
        device.refuse = lambda address, count: time.sleep(0.02) or 0
        self.soon(LOOK_SECONDS=0.4, EVERY=0.05)
        it = self.running(slow, many)
        it.results()
        self.assertTrue(until(lambda: it.value("modbus:slow/1.ac.power")))
        seen = set()

        def all_of_them():
            for i in range(40):
                with contextlib.suppress(OSError):
                    if it.value("modbus:many/a%d" % i)[0] == i:
                        seen.add(i)
            return len(seen) == 40
        self.assertTrue(until(all_of_them), "each has its turn: %s" % sorted(seen))
        self.assertLess(device.connections, 3, "too little time is no reason to begin anew")  # it ends once if the first look comes before anybody asks

    def test_something_missing_for_good_is_looked_for_less_and_less(self):
        device = self.device({1: sunspec(*HOUSE)})
        d = self.found(device)
        device.units[1] = sunspec(*HOUSE[:2])
        self.soon(EVERY=0.01, FIND_AGAIN=0.05, LOOK_EVERY=100)
        it = self.running(d)
        it.results()
        w = it.devices["roof"][1]
        self.assertTrue(until(lambda: w.again > 0.5))
        self.assertLess(device.connections, 8)
        self.assertTrue(until(lambda: it.value("modbus:roof/1.ac.power")))
        self.assertTrue(until(lambda: it.value("modbus:roof/1.ac.power") and w.device.again > 0.5), "nor is all of it searched all the time while something is picked")
        searched = len([1 for *_, count in device.asked if count == 2])
        time.sleep(0.3)
        self.assertLess(len([1 for *_, count in device.asked if count == 2]) - searched, 10)

    def test_silent_after_the_last_model(self):
        registers = sunspec(*HOUSE)
        end = max(registers) - 1
        device = self.device({1: registers})
        d = self.found(device)
        device.refuse = lambda address, count: time.sleep(0.4) or 0 if address >= end else 0
        self.soon(EVERY=0.05, FIND_AGAIN=100)
        with unittest.mock.patch.object(eg_modbus, "ANSWER_SECONDS", 0.2):
            it = self.running(d)
            it.devices["roof"][0].bus.seconds = 0.2
            it.results()
            self.assertTrue(until(lambda: it.value("modbus:roof/1.ac.power")))
            time.sleep(0.5)
            before = device.connections
            for _ in range(10):
                it.value("modbus:roof/1.ac.power")
                time.sleep(0.1)
            self.assertEqual(device.connections, before, "one connection is enough")

    def test_a_kind_that_was_exchanged_while_nobody_asked(self):
        sdm = {**{i: 0 for i in range(0x160)}, 0x0C: 0x447A, 0xFC02: 0x20}
        point = {"key": "a", "label": "A", "unit": "", "function": 3, "register": 0, "format": "uint16", "swapped": False, "factor": 1}
        device = self.device({1: sdm, 2: {0: 5}}, functions=(3, 4))
        base = {"host": "127.0.0.1", "port": device.port}
        self.soon(EVERY=0.05)
        it = self.running(dict(base, id="roof", name="Meter", unit=1, type="eastron_sdm120"), dict(base, id="there", name="There", unit=2, type="own", points=[point]))
        it.results()
        self.assertTrue(until(lambda: it.value("modbus:there/a")[0] == 5 and it.devices["roof"][1].looked))
        time.sleep(0.2)
        device.units[1] = {**sdm, 0xFC02: 0x99}
        with contextlib.suppress(OSError):
            it.value("modbus:roof/power")
        self.assertTrue(until(lambda: "another kind" in (it.devices["roof"][1].problem or "")))
        self.assertEqual(it.devices["roof"][1].values, {})

    def test_what_was_busy_is_looked_at_again_soon(self):
        device = self.device({1: sunspec(*HOUSE)})
        d = self.found(device)
        d["points"] = [p for p in d["points"] if not p[0].startswith("2.")]
        at = 40002 + 68 + 52 + 68
        device.refuse = lambda address, count: 6 if address == at else 0
        self.soon(EVERY=0.05, FIND_AGAIN=0.2)
        it = self.running(d)
        self.assertNotIn("modbus:roof/2.meter.power", [f["name"] for f in it.results()])
        self.assertTrue(until(lambda: it.devices["roof"][1].looked))
        device.refuse = None
        self.assertTrue(until(lambda: "modbus:roof/2.meter.power" in [f["name"] for f in it.results() or []]))

    def test_asleep_at_the_start(self):
        device = self.device({1: sunspec(*HOUSE)})
        d = self.found(device)
        device.silent = True
        self.soon(EVERY=0.05, LONGEST_PAUSE=0.1)
        it = self.running(d)
        self.assertEqual(len(it.results()), 15, "known from last time")
        self.assertRaises(OSError, it.value, "modbus:roof/1.ac.power")

    def test_new_readings_are_offered_later(self):
        registers = sunspec(common("Sunny", "Roof 5", "S1"), inverter(energy=0))
        device = self.device({1: registers})
        d = self.found(device)
        self.assertNotIn("1.ac.energy", [p[0] for p in d["points"]], "a counter at 0 has not counted, says the standard")
        self.soon(EVERY=0.05, LOOK_EVERY=0.1)
        it = self.running(d)
        self.assertNotIn("modbus:roof/1.ac.energy", [f["name"] for f in it.results()])
        registers[40002 + 68 + 25] = 1000
        self.assertTrue(until(lambda: "modbus:roof/1.ac.energy" in [f["name"] for f in it.results() or []]))

    def test_one_dead_device_behind_a_gateway(self):
        point = {"key": "a", "label": "A", "unit": "", "function": 3, "register": 0, "format": "uint16", "swapped": False, "factor": 1}
        device = self.device({1: {0: 5}}, stranger=11)
        self.soon(EVERY=0.05)
        base = {"name": "X", "host": "127.0.0.1", "port": device.port, "type": "own", "points": [point]}
        it = self.running(dict(base, id="dead", unit=2), dict(base, id="there", unit=1))
        it.results()
        with contextlib.suppress(OSError):
            it.value("modbus:dead/a")
        self.assertTrue(until(lambda: it.value("modbus:there/a")[0] == 5))
        self.assertTrue(until(lambda: "behind the gateway" in (it.devices["dead"][1].problem or "")))
        self.assertEqual(device.connections, 1, "one connection for both")

    def test_one_faulty_part_takes_no_other_with_it(self):
        battery = model(802, 62, r11=[80], r56=[0])
        registers = sunspec(common("Sunny", "Roof 5", "S1"), battery, inverter())
        device = self.device({1: registers})
        d = self.found(device)
        self.soon(EVERY=0.05, LOOK_EVERY=0.1, LONGEST_PAUSE=0.1)
        for code in (4, 6, 11):
            with self.subTest(code):
                place = 40002 + 68
                device.refuse = lambda address, count: code if address == place and count > 2 else 0
                got = source.made(d)
                bus = self.bus(device)
                for wanted, first in ((None, {"1.ac.power"}), ({"1.ac.power", "1.battery.charge"}, ())) * 2:
                    if (wanted is None) or code == 4 or got.failed:
                        self.assertEqual(got.fetch(bus, wanted, first)["1.ac.power"][2], 432.1)
                device.refuse = None
                self.assertEqual(got.fetch(bus)["1.battery.charge"][2], 80)

    def test_a_missing_part_is_looked_for_again(self):
        device = self.device({1: sunspec(*HOUSE)})
        d = self.found(device)
        got, bus = source.made(d), self.bus(device)
        device.refuse = lambda address, count: 6 if address > 40100 else 0  # busy
        self.assertEqual({k[:5] for k in got.fetch(bus)}, {"1.ac."}, "what is in front of the busy one")
        device.refuse, device.units[1] = None, sunspec(*HOUSE[:2])
        self.assertEqual(got.fetch(bus, {"1.ac.power"})["1.ac.power"][2], 432.1)
        device.units[1] = sunspec(*HOUSE)
        with unittest.mock.patch.object(got, "again", -1):
            self.assertEqual(got.fetch(bus, {"2.meter.power"})["2.meter.power"][2], -1500)

    def test_equal_parts_without_serial_numbers_are_never_mixed_up(self):
        two = [common("A", "Meter", ""), meter(power=100), common("A", "Meter", ""), meter(power=200)]
        device = self.device({1: sunspec(common("Sunny", "Roof 5", "S1"), inverter(), *two)})
        d = self.found(device)
        self.assertEqual([p[1] for p in d["points"] if p[0].endswith("meter.power")], ["Meter power", "Meter 2 power"])
        got = source.made(d).fetch(self.bus(device))
        self.assertEqual((got["2.meter.power"][2], got["3.meter.power"][2]), (100, 200))
        still, bus = source.made(d), self.bus(device)
        still.fetch(bus)
        at = 40002 + 68 + 52
        for change in (lambda: device.units.update({1: sunspec(common("Sunny", "Roof 5", "S1"), inverter(), *two[2:])}), lambda: setattr(device, "refuse", lambda address, count: 6 if address == at + 68 + 107 else 0)):
            change()
            for _ in range(3):
                with contextlib.suppress(OSError):
                    self.assertEqual(still.fetch(bus, {"2.meter.power"}), {}, "also over a connection that stays")
            device.units[1], device.refuse = sunspec(common("Sunny", "Roof 5", "S1"), inverter(), *two), None
            self.assertEqual(still.fetch(bus, {"2.meter.power"})["2.meter.power"][2], 100)
        device.units[1] = sunspec(common("Sunny", "Roof 5", "S1"), inverter(), *two[2:])
        got = source.made(d).fetch(self.bus(device))
        self.assertFalse([k for k in got if "meter" in k])

    def test_broken_pieces_take_turns(self):
        points = [{"key": k, "label": k, "unit": "", "function": 3, "register": r, "format": "uint16", "swapped": False, "factor": 1} for k, r in (("a", 0), ("b", 10), ("c", 20))]
        device = self.device({1: {0: 1, 10: 2, 20: 3}})
        got, bus = source.made({"unit": 1, "type": "own", "points": points}), self.bus(device)
        device.refuse = lambda address, count: 11
        for _ in range(4):
            self.assertRaises(eg_modbus.Refused, got.fetch, bus)
        device.refuse = lambda address, count: 11 if address == 0 else 0
        seen = set()
        for _ in range(4):
            with contextlib.suppress(OSError):
                seen |= set(got.fetch(bus))
        self.assertEqual(seen, {"b", "c"})
        self.assertEqual(set(got.fetch(bus)), {"b", "c"}, "and from then on always")

    def test_one_lost_answer_leaves_the_rest_with_its_age(self):
        device = self.device({1: sunspec(*HOUSE)})
        d = self.found(device)
        self.soon(EVERY=0.05)
        it = self.running(d)
        it.results()
        power, grid = "modbus:roof/1.ac.power", "modbus:roof/2.meter.power"
        for name in (power, grid):
            self.assertTrue(until(lambda: it.value(name)))
        at = 40002 + 68 + 52 + 68
        device.refuse = lambda address, count: 6 if address == at and count > 2 else 0
        time.sleep(0.5)
        self.assertLess(it.value(power)[1], 0.3)
        self.assertGreater(it.value(grid)[1], 0.3)

    def test_a_reading_wanted_while_others_are_read_keeps_its_value(self):
        device = self.device({1: sunspec(*HOUSE)})
        it = self.running(self.found(device))
        (line, w), = it.devices.values()
        it.close()
        line.join()  # from here on this test makes each round itself
        w.looked = None
        line.visit(w)
        it.results()
        power, grid, at = "modbus:roof/1.ac.power", "modbus:roof/2.meter.power", 40002 + 68 + 52 + 68
        it.value(power)
        real = w.device.fetch

        def fetch(bus, wanted=None, first=()):
            got = real(bus, wanted, first)
            it.value(grid)  # wanted for the first time while the round is under way
            return got

        w.device.fetch = fetch
        line.visit(w)
        w.device.fetch = real
        before = it.value(grid)[1]
        device.refuse = lambda address, count: 6 if address == at and count > 2 else 0
        time.sleep(0.05)
        line.visit(w)
        self.assertGreater(it.value(grid)[1], before, "the lost one stays, with its age")
        device.units[1], device.refuse = sunspec(*HOUSE[:2]), None
        w.looked = None
        line.visit(w)
        self.assertRaises(OSError, it.value, grid)

    def test_a_meter_that_comes_to_the_place_of_another(self):
        roof, a, b = [common("Sunny", "Roof 5", "S1"), inverter()], [common("A", "Meter", "SA"), meter(power=100)], [common("A", "Meter", "SB"), meter(power=200)]
        device = self.device({1: sunspec(*roof, *a, *b)})
        d = self.found(device)
        for before, after in (((*roof, *a, *b), (*roof, *b)), ((*roof, *b), (*roof, *a, *b))):
            device.units[1] = sunspec(*before)
            got, bus = source.made(d), self.bus(device)
            got.fetch(bus)
            device.units[1] = sunspec(*after)
            for wanted in ({"2.meter.power"}, {"3.meter.power"}, None, {"2.meter.power", "3.meter.power"}):
                for _ in range(3):
                    with contextlib.suppress(OSError):
                        for key, value in got.fetch(bus, wanted).items():
                            if key.endswith("meter.power"):
                                self.assertEqual(value[2], {"2": 100, "3": 200}[key[0]])
            self.assertEqual(got.fetch(bus)["3.meter.power"][:3], ("Meter 2 power", "W", 200), "and it is found again")

    def test_a_model_that_is_quite_dead(self):
        device = self.device({1: sunspec(*HOUSE)})
        d = self.found(device)
        at = 40002 + 68 + 52 + 68
        for code in (4, 6, 11):
            device.refuse = lambda address, count: code if address == at else 0
            got, bus = source.made(d), self.bus(device)
            self.assertEqual(got.fetch(bus)["1.ac.power"][2], 432.1)
            device.refuse = None
            with unittest.mock.patch.object(got, "again", -1):
                self.assertEqual(got.fetch(bus, {"2.meter.power"})["2.meter.power"][2], -1500)
            device.refuse = lambda address, count: code if address == 40002 + 68 else 0  # now the first model, while connected
            with contextlib.suppress(eg_modbus.Refused):
                got.fetch(bus)  # at worst one round without anything
            self.assertEqual(got.fetch(bus)["2.meter.power"][2], -1500)
            device.refuse = None

    def test_labels_tell_everything_apart(self):
        dc = model(160, 28, r2=[0, 0, 0, 0], r8=[1], r10=[1] + text("", 8) + [1, 2, 3])
        device = self.device({1: sunspec(*[b for s in "12" for b in (common("KOSTAL Solar Electric GmbH", "PLENTICORE plus", s), inverter(), dc)])})
        d = self.found(device)
        it = self.running(d, dict(d, id="second", name=d["name"][:36] + " 2"))
        labels = [f["label"] for f in it.results()]
        self.assertEqual(len(set(labels)), len(labels), labels)
        self.assertLess(max(map(len, labels)), 61)
        self.assertIn("Inverter 2 input 1 power", [p[1] for p in d["points"]])

    def test_in_the_program_at_home(self):
        device = self.device({1: sunspec(*HOUSE)})
        it = home.Home(True, lambda line: None)
        self.soon(EVERY=0.05)
        it.sources["modbus"] = self.running(self.found(device))
        out = it.outgoing()
        self.assertEqual(next(f for f in out["found"] if f["name"].endswith("ac.power")), {"name": "modbus:roof/1.ac.power", "label": "Sunny Roof 5 Inverter power", "unit": "W", "type": "number"})
        it.incoming({"picked": ["modbus:roof/1.ac.power"]}, out)
        self.assertTrue(until(lambda: it.outgoing().get("readings") == {"modbus:roof/1.ac.power": 432.1}))


class Questions(Case):
    def ask(self, *answers):
        left = list(answers)

        def ask(question, check=lambda a: a):
            self.said.write(question)
            while left:
                try:
                    return check(left.pop(0))
                except ValueError as e:
                    self.said.write("! %s" % e)
            self.fail("one question too many: %s" % question)
        self.left = left
        return ask

    def set_up(self, *answers, old=None):
        self.said = io.StringIO()
        with contextlib.redirect_stdout(self.said):
            settings = source.set_up(".", self.ask(*answers), old)
        self.assertEqual(self.left, [], self.said.getvalue())
        if settings:
            source.check_settings(json.loads(json.dumps(settings)))
        return settings

    def test_not_wanted(self):
        self.assertIsNone(self.set_up(""))
        self.assertIsNone(self.set_up("no"))

    def test_a_scan_needs_a_yes_and_no_more(self):
        device = self.device({1: sunspec(*HOUSE)})
        with unittest.mock.patch.object(source, "own_network", lambda: "192.168.1"), unittest.mock.patch.object(source, "scan", lambda n: [("127.0.0.1", device.port)]):
            settings = self.set_up("yes", "")
        roof, = settings["devices"]
        self.assertRegex(roof["id"], "^sunny_roof_5_[0-9a-f]{8}$")
        self.assertEqual((roof["type"], len(roof["points"])), ("sunspec", 15))
        self.assertIn("Inverter power: 432.1 W", self.said.getvalue())
        device.close()
        # The same device at a new address keeps its name; another one of the same kind gets its own.
        moved = self.device({1: sunspec(*HOUSE)})
        other = self.device({1: sunspec(common("Sunny", "Roof 5", "S7"), inverter())})
        settings = self.set_up("", "127.0.0.1:%d" % moved.port, "127.0.0.1:%d" % other.port, "", old=settings)
        self.assertEqual([d["port"] for d in settings["devices"]], [moved.port, other.port])
        self.assertEqual(settings["devices"][0]["id"], roof["id"])
        second = settings["devices"][1]["id"]
        settings = self.set_up("1", "", old=settings)
        self.assertEqual([d["id"] for d in settings["devices"]], [second])
        self.assertIsNone(self.set_up("all", "no", old=settings))

    def test_no_device_gets_the_id_of_an_earlier_one(self):
        """The hub may still have its readings picked, and those of the new one would go out unasked."""
        device = self.device({1: sunspec(common("Sunny", "Roof 5", "S1"), inverter())})
        at = "127.0.0.1:%d" % device.port
        first = self.set_up(at, "")
        device.units[1] = sunspec(common("Sunny", "Roof 5", "S2"), inverter())
        for answers, old in (((at, ""), None), (("1", at, ""), first), ((at, ""), source.repair({"devices": [dict(first["devices"][0], unit=300)]}))):  # home.json deleted, forgotten, damaged
            again = self.set_up(*answers, old=old)
            self.assertEqual(len(again["devices"]), 1)
            it = home.Home(True, lambda line: None)
            it.sources = {"modbus": self.running(*again["devices"])}
            it.look()
            it.incoming({"picked": ["modbus:%s/1.ac.power" % first["devices"][0]["id"]]}, {})
            it.confirmed = [it.public(f) for f in it.offered.values()]
            self.assertTrue(until(lambda: it.sources["modbus"].devices[again["devices"][0]["id"]][1].looked))
            self.assertEqual(it.outgoing(), {"readings": {}})

    def running(self, *settings):
        it = source.start({"devices": list(settings)}, ".", lambda line: None)
        self.addCleanup(it.close)
        return it

    def test_a_part_that_is_away_keeps_its_number(self):
        device = self.device({1: sunspec(*HOUSE)})
        with contextlib.redirect_stdout(io.StringIO()):
            first = self.set_up("127.0.0.1:%d" % device.port, "")
            device.units[1] = sunspec(*HOUSE[2:])
            again = self.set_up("", "127.0.0.1:%d" % device.port, "", old=copy.deepcopy(first))
        self.assertEqual(sorted(again["devices"][-1]["points"]) if len(again["devices"]) == 1 else None, sorted(first["devices"][0]["points"]))

    def test_a_type_from_the_list(self):
        registers = {i: 0 for i in range(0x160)}
        registers.update({0x34: 0x42C8, 0x35: 0})
        device = self.device({4: registers}, functions=(4,), stranger=11)
        kinds = list(eg_modbus_types.TYPES)
        settings = self.set_up("127.0.0.1:%d" % device.port, "99", str(1 + kinds.index("eastron_sdm630")), "4", "yes", "")
        self.assertEqual([(d["type"], d["unit"], d["name"]) for d in settings["devices"]], [("eastron_sdm630", 4, "Eastron SDM630 power meter")])
        self.assertIn("Power: 100 W", self.said.getvalue())

    def test_victron(self):
        registers = {817: 640, 820: 0x10000 - 1500, 840: 523, 841: 0x10000 - 125, 842: 0x10000 - 650, 843: 81, 850: 2100}  # and nothing else: each is asked alone
        device = self.device({100: registers}, functions=(3,), stranger=11)
        kinds = list(eg_modbus_types.TYPES)
        settings = self.set_up("127.0.0.1:%d" % device.port, str(1 + kinds.index("victron_gx")), "", "yes", "")
        self.assertEqual([(d["type"], d["unit"], d["name"]) for d in settings["devices"]], [("victron_gx", 100, "Victron Cerbo GX")])
        for words in ("Battery charge: 81 %", "Battery power: -650 W", "Battery voltage: 52.3 V", "Battery current: -12.5 A", "Consumption L1: 640 W", "Grid L1: -1500 W", "solar chargers: 2100 W"):
            self.assertIn(words, self.said.getvalue())
        self.assertNotIn("Grid L2", self.said.getvalue())

    def test_two_of_a_kind_behind_a_gateway(self):
        def em24(watts):
            words = {i: 0 for i in range(0x60)}
            words.update({0x0B: 1648, 0x28: watts * 10})
            return words
        sdm = {i: 0 for i in range(0x160)}
        device = self.device({1: em24(10), 3: em24(30), 4: sdm, 5: sdm}, functions=(3, 4))
        at, number_ = "127.0.0.1:%d/" % device.port, str(1 + list(eg_modbus_types.TYPES).index("eastron_sdm630"))
        settings = self.set_up(at + "3", at + "1", at + "4", number_, "yes", at + "5", number_, "yes", "")
        self.assertEqual([(d["unit"], d["type"]) for d in settings["devices"]], [(3, "gavazzi_em24"), (1, "gavazzi_em24"), (4, "eastron_sdm630"), (5, "eastron_sdm630")])
        self.assertIn("Power: 30 W", self.said.getvalue())
        self.assertEqual(len(self.set_up("", at + "3", "", old=settings)["devices"]), 4, "again, it is the same one")

    def test_which_device_is_the_same(self):
        both, alone = sunspec(*HOUSE), sunspec(*HOUSE[2:])
        device = self.device({1: both, 2: alone, 3: sunspec(common("A", "B", ""), inverter())})
        at = "127.0.0.1:%d/" % device.port
        settings = self.set_up(at + "1", at + "2", at + "3", at + "3", "")
        self.assertEqual([d["unit"] for d in settings["devices"]], [1, 2, 3])

    def test_one_more_equal_part(self):
        plain_ = [common("A", "Meter", ""), meter(power=200)]
        device = self.device({1: sunspec(common("Sunny", "Roof 5", "S1"), inverter(), *plain_)})
        at = "127.0.0.1:%d/1" % device.port
        settings = self.set_up(at, "")
        device.units[1] = sunspec(common("Sunny", "Roof 5", "S1"), inverter(), common("A", "Meter", ""), meter(power=100), *plain_)
        self.assertFalse([k for k in source.made(settings["devices"][0]).fetch(self.bus(device)) if "meter" in k], "nobody knows which is which")
        settings = self.set_up("", at, "", old=settings)
        self.assertEqual((len(settings["devices"]), len(settings["devices"][0]["parts"])), (1, 3))
        self.assertIn(["3.meter.power", "Meter 2 power", "W"], settings["devices"][0]["points"])

    def test_the_file_always_fits(self):
        point = lambda i: ["1.dc.%d_power" % i, "X", "W"]  # noqa: E731
        d = {"id": "a", "name": "A", "host": "h", "port": 502, "unit": 1, "type": "sunspec", "parts": [{"maker": "A", "model": "B", "serial": "C"}], "points": [point(i) for i in range(1000)]}
        devices = [d]
        source.add(devices, dict(d, points=[point(i) for i in range(500, 1500)]))
        source.check_settings({"devices": devices})

    def test_registers_that_only_answer_alone(self):
        device = self.device({1: {0: 1, 1: 2, 2: 3}}, most=1)
        points = [{"key": "k%d" % i, "label": "K", "unit": "", "function": 3, "register": i, "format": "uint16", "swapped": False, "factor": 1} for i in range(3)]
        got = source.made({"unit": 1, "type": "own", "points": points}).fetch(self.bus(device))
        self.assertEqual([v[2] for v in got.values()], [1, 2, 3])

    def test_the_first_look_keeps_what_it_saw(self):
        device = self.device({1: sunspec(*HOUSE)})
        at, seen = 40002 + 68 + 52 + 68, []

        def busy(address, count):
            seen.extend([1] if address == at else [])
            return 6 if seen else 0
        device.refuse = busy
        found, _ = source.look(("127.0.0.1", device.port, 1))
        self.assertEqual([d["name"] for d in found], ["Sunny Roof 5"])

    def test_a_mistyped_address(self):
        self.assertIsNone(self.set_up("192.168.1..20", "no", ""))

    def test_a_device_that_never_ends(self):
        device = self.device({1: sunspec(*[common("A", "B", "C")] * 200)})
        device.spoil = lambda data: time.sleep(0.05) or data
        started = time.monotonic()
        with unittest.mock.patch.object(source, "LOOK_SECONDS", 1):
            source.look(("127.0.0.1", device.port))
        self.assertLess(time.monotonic() - started, 3)

    def test_registers_by_hand(self):
        device = self.device({1: {100: 0, 101: 215}})
        settings = self.set_up("127.0.0.1:%d/1" % device.port, str(len(eg_modbus_types.TYPES) + 1), "Boiler", "Water temperature", "holding", "words", "int32 swapped", "100", "0.1", "°C", "no",
                               "Water temperature", "holding", "int32", "100", "0.1", "°C", "yes", "", "")
        self.assertEqual(settings["devices"][0]["points"], [{"key": "water_temperature", "label": "Water temperature", "unit": "°C", "function": 3, "register": 100, "format": "int32", "swapped": False, "factor": 0.1}])
        self.assertIn("Water temperature: 21.5 °C", self.said.getvalue())

    def test_the_reason_is_that_of_the_right_port(self):
        silent = self.device({})
        silent.silent = True
        with socket.create_server(("127.0.0.1", 0)) as server:
            gone = server.getsockname()[1]
        self.assertIn("Port %d takes a connection" % silent.port, source.why_not("127.0.0.1", (gone, silent.port))[0])
        self.assertEqual(source.why_not("127.0.0.1", (gone, silent.port))[1], silent.port, "and that one is set up")
        self.assertIn("No connection on port %d" % gone, source.why_not("127.0.0.1", (gone,))[0])

    def test_addresses(self):
        self.assertEqual([source.place_from(a) for a in ("10.0.0.2", "roof.local:1502", "10.0.0.2:502/126", "10.0.0.2/3", "[fd12::1]:502")], [("10.0.0.2", None), ("roof.local", 1502), ("10.0.0.2", 502, 126), ("10.0.0.2", None, 3), ("fd12::1", 502)])
        for wrong in ("http://10.0.0.2", "a b", "10.0.0.2:0", "10.0.0.2:70000", "10.0.0.2/256", "fd12::1", "10.0.0.2\u200b"):
            self.assertRaises(ValueError, source.place_from, wrong)

    def test_settings_with_mistakes(self):
        device = self.device({1: sunspec(*HOUSE)})
        good = self.found(device)
        source.check_settings({"devices": [good]})
        for change in ({"id": "A"}, {"id": 5}, {"port": 0}, {"port": True}, {"unit": 256}, {"host": ""}, {"host": "a\n"}, {"name": None}, {"type": "x"}, {"type": []}, {"parts": []}, {"parts": [1]}, {"points": [["1.ac.x", "\x1b", ""]]}, {"points": [["x", "X", ""]]}, {"points": None}, {"points": [[1.5, "a", "b"]]}, {"points": [good["points"][0]] * 2},
                       {"type": "own", "points": [{"key": "a", "label": "A", "unit": "", "function": 3, "register": 0, "format": ["int16"], "swapped": False, "factor": 1}]}):
            with self.subTest(change), self.assertRaises(ValueError):
                source.check_settings({"devices": [dict(good, **change)]})
        for wrong in (None, [], {}, {"devices": 5}, {"devices": [good, good]}, {"devices": [5]}):
            self.assertRaises(ValueError, source.check_settings, wrong)


class Files(unittest.TestCase):
    def test_what_is_in_order_in_damaged_settings_stays(self):
        good = {"id": "a", "name": "A", "host": "h", "port": 502, "unit": 1, "type": "eastron_sdm630"}
        damaged = {"devices": [good, dict(good, id="b", unit=300), dict(good, id=["c"]), 5, dict(good)]}
        self.assertRaises(ValueError, source.check_settings, damaged)
        self.assertEqual(source.repair(damaged), {"devices": [good]})
        self.assertIsNone(source.repair({"devices": [5]}))

    def test_nothing_here_can_write(self):
        """The functions that write are 5, 6, 15, 16, 21, 22 and 23. Only one place makes a request, and it takes 3 and 4."""
        for name in ("eg_modbus.py", "eg_modbus_home.py", "eg_modbus_types.py", "eg_sunspec.py"):
            with open(os.path.join(HERE, "..", "hardware", name), encoding="utf-8") as fh:
                self.assertEqual(len(re.findall(r"send(all|to|msg)?\(", fh.read())), int(name == "eg_modbus.py"), name)
        self.assertEqual({k["function"] for k in eg_modbus_types.TYPES.values()} | {eg_modbus.HOLDING}, {3, 4})


if __name__ == "__main__":
    unittest.main()
