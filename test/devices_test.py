# SPDX-License-Identifier: AGPL-3.0-or-later
"""The device interface of hardware/DEVICES.md, with pretend hardware only.
Run with: npm test   (or: python3 test/devices_test.py)
"""
import contextlib
import copy
import importlib
import io
import json
import os
import shutil
import struct
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest import mock

sys.dont_write_bytecode = True
HARDWARE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "hardware")
sys.path.insert(0, HARDWARE)
import devices  # noqa: E402
import eg_check  # noqa: E402
import eg_devices  # noqa: E402
import eg_io  # noqa: E402
import eg_node  # noqa: E402
from eg_devices import DeviceError  # noqa: E402
from eg_fake import FakeIO  # noqa: E402

DRIVERS = os.path.join(HARDWARE, "drivers")
RELAY = {"id": "pump", "driver": "relay", "settings": {"pin": 17}, "channels": {"on": "pump_on"}, "limits": {"on": {"maxOnSec": 60}}}
FAN = {"id": "fan", "driver": "relay", "settings": {"pin": 18, "safe_on": True}, "channels": {"on": "fan_on"}, "limits": {"on": {"maxOnSec": None}}}
PH = {"id": "tank_ph", "driver": "ezo_ph", "channels": {"ph": "ph"}}
AIR = {"id": "air", "driver": "sht31", "channels": {"temperature": "air_temp", "humidity": "humidity"}}


def declaration(name):
    with open(os.path.join(DRIVERS, name, "driver.json"), "rb") as fh:
        return eg_devices.check_declaration(json.loads(fh.read().decode()), name)


def config(*entries, **more):
    return dict({"interface": 1, "devices": list(copy.deepcopy(entries))}, **more)


class Folder(unittest.TestCase):
    """A temporary folder with a copy of the drivers."""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="eg_devices_")
        self.addCleanup(shutil.rmtree, self.dir)
        self.drivers = os.path.join(self.dir, "drivers")
        shutil.copytree(DRIVERS, self.drivers, ignore=shutil.ignore_patterns("__pycache__"))
        self.config = os.path.join(self.dir, "devices.json")

    def change(self, path, old, new):
        path = os.path.join(self.drivers, path)
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
        self.assertIn(old, text)
        with open(path, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(text.replace(old, new))

    def write(self, *entries, **more):
        with open(self.config, "w", encoding="utf-8") as fh:
            json.dump(config(*entries, **more), fh)

    def command(self, *argv, answer=""):
        out, err = io.StringIO(), io.StringIO()
        out.reconfigure = err.reconfigure = lambda **_: None
        with mock.patch.object(sys, "argv", ["devices.py", "--drivers", self.drivers, *argv]), mock.patch.object(sys, "stdin", io.StringIO(answer)), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = devices.main()
        return code, out.getvalue() + err.getvalue()

    def approve(self):
        code, out = self.command("approve", self.config, answer="yes\n")
        self.assertEqual(code, 0, out)
        return out


class Parts(unittest.TestCase):
    """What the compatibility test does not look at."""

    def bench(self, name):
        with open(os.path.join(DRIVERS, name, "driver.py"), "rb") as fh:
            driver = eg_check.driver_class(name, fh.read())
        with open(os.path.join(DRIVERS, name, "fake.py"), "rb") as fh:
            fake = eg_check.load_fake(fh.read(), name)
        d = declaration(name)
        return eg_check.Bench(d, driver, fake, eg_check.fill_settings(d, d["example"], "settings"))

    def test_the_example_in_the_datasheet_of_the_pressure_sensor(self):
        b = self.bench("bme280")
        b.read("pressure")
        b.fake.measure = lambda: b.fake.registers.update({0xF4: 0x24, 0xF7: 415148 >> 12, 0xF8: 415148 >> 4 & 255, 0xF9: (415148 & 15) << 4,
                                                         0xFA: 519888 >> 12, 0xFB: 519888 >> 4 & 255, 0xFC: (519888 & 15) << 4})
        self.assertAlmostEqual(b.read("temperature"), 25.08, 2)
        self.assertAlmostEqual(b.read("pressure"), 1006.5327, 3)

    def test_both_ways_in_the_datasheet_agree(self):
        """The driver calculates with decimals, the fake with whole numbers. The test for all drivers allows 1 %, which hides a wrong small term."""
        b = self.bench("bme280")
        for celsius in (-35, -10, 0, 25, 50, 80):
            for humidity, pressure in ((5, 310), (35, 800), (70, 1013), (98, 1090)):
                for point, value in (("temperature", celsius), ("humidity", humidity), ("pressure", pressure)):
                    b.fake.set(point, value)
                got = [b.read(point) for point in ("temperature", "humidity", "pressure")]
                for value, wanted, near in zip(got, (celsius, humidity, pressure), (0.02, 0.05, 0.05)):
                    self.assertAlmostEqual(value, wanted, delta=near)

    def test_a_pressure_sensor_without_humidity(self):
        b = self.bench("bme280")
        b.read("humidity")
        b.fake.registers[0xD0] = 0x58  # another one in its place
        self.assertAlmostEqual(b.read("temperature"), 25.08, 1)
        self.assertAlmostEqual(b.read("pressure"), 1006.53, 1)
        self.assertRaisesRegex(eg_check.DeviceError, "no reading", b.read, "humidity")
        b.fake.registers[0xD0] = 0x60
        self.assertAlmostEqual(b.read("humidity"), 50, 1)

    def test_a_garbled_factory_value_does_not_stay(self):
        b = self.bench("bme280")
        read, bad = b.fake.read, [1]

        def garbled(length):
            data = read(length)
            if length == 24 and bad:
                bad.pop()
                data = bytes([data[0] ^ 64]) + data[1:]
            return data

        b.fake.read = garbled
        self.assertRaisesRegex(OSError, "garbled", b.read, "temperature")
        self.assertAlmostEqual(b.read("temperature"), 25.08, 1)

    def test_a_pressure_sensor_that_does_not_measure_gives_no_reading(self):
        b = self.bench("bme280")
        b.fake.measure = lambda: None
        self.assertRaisesRegex(OSError, "nothing was measured", b.read, "temperature")
        write = b.fake.write
        b.fake.write = lambda data: write(data) if data != b"\xf4\x25" else None
        self.assertRaisesRegex(OSError, "not finished", b.read, "temperature")

    def aged(self, b):
        """(carbon dioxide, its age in seconds), as it goes on to the hub."""
        got = b.devices.read()["co2"]()
        return got if isinstance(got, tuple) else (got, 0)

    def carbon_dioxide(self):
        """A sensor that takes its time, and was measuring before the controller started."""
        b = self.bench("scd4x")
        b.fake.running, b.fake.every, b.fake.begun = True, 5000, -60000
        return b

    def test_carbon_dioxide_from_before_the_start_does_not_count(self):
        b = self.carbon_dioxide()
        b.fake.set("co2", 5000)
        self.assertRaisesRegex(OSError, "no measurement yet", b.read, "co2")
        b.fake.set("co2", 900)
        b.io.sleep(4)
        self.assertRaisesRegex(OSError, "no measurement yet", b.read, "co2")
        b.io.sleep(1.1)
        self.assertEqual((b.read("co2"), b.fake.starts), (900, 1))

    def test_carbon_dioxide_never_looks_newer_than_it_is(self):
        """At different speeds of the controller, and after a break in the power."""
        for pause in (0.7, 2.1, 4.9, 15, 61):
            b, truth, given = self.carbon_dioxide(), [], 0
            new = type(b.fake).write

            def write(data, b=b, truth=truth):
                if data == b"\xec\x05" and b.fake.new():  # the newest measurement
                    truth[:] = [b.fake.begun + (b.io.clock_ms() - b.fake.begun) // 5000 * 5000]
                new(b.fake, data)
            b.fake.write = write
            for n in range(60):
                if n == 30:
                    b.fake.power_off_and_on()
                try:
                    value, age = self.aged(b)
                    real = (b.io.clock_ms() - truth[0]) / 1000
                    self.assertGreaterEqual(age + 2, real, (pause, n))  # below 2 seconds it goes without
                    self.assertLessEqual(age, real + 5.1, (pause, n))
                    self.assertLess(age, 13.5)
                    given += 1
                except OSError:
                    pass
                b.io.sleep(pause)
            self.assertGreater(given, 25, pause)
            self.assertEqual(b.fake.starts, 2, "one for the start and one for the break")

    def test_one_garbled_measurement_of_carbon_dioxide_costs_one_round(self):
        b, right, bad = self.carbon_dioxide(), None, []
        right = b.fake.read

        def read(length):
            data = right(length)
            if length == 9 and len(bad) < 1:
                bad.append(1)
                return data[:-1] + bytes([data[-1] ^ 1])
            return data
        for _ in range(8):
            fails = eg_check.fails(lambda: b.read("co2"))
            b.io.sleep(2.1)
        self.assertFalse(fails)
        b.fake.read = read
        failed = 0
        for _ in range(10):
            failed += eg_check.fails(lambda: b.read("co2"))
            b.io.sleep(2.1)
        self.assertEqual((failed, b.fake.starts), (1, 1))

    def test_the_altitude_reaches_the_sensor_also_after_a_break(self):
        b = self.bench("scd4x")
        b.devices.devices[0].settings["altitude"] = 1500
        b.read("co2")
        self.assertEqual(b.fake.altitude, 1500)
        b.fake.power_off_and_on()
        b.io.sleep(9)
        b.read("co2")
        self.assertEqual((b.fake.altitude, b.fake.starts), (1500, 2))

    def test_a_slow_bus_does_not_make_carbon_dioxide_look_newer_or_start_it_again(self):
        b = self.carbon_dioxide()
        write, slow = b.fake.write, {b"\x21\xb1": [7]}

        def late(data):
            write(data)
            for seconds in slow.pop(data, ()):
                b.io.sleep(seconds)
        b.fake.write = late
        self.assertEqual(self.aged(b), (900, 5.004), "it is 2 seconds old: measured after 5 of the 7 seconds that the start took")
        b.io.sleep(4)
        slow[b"\xe4\xb8"] = [9]
        for _ in range(4):
            eg_check.fails(lambda: self.aged(b))
            b.io.sleep(0.5)
        self.assertEqual(b.fake.starts, 1)

    def test_carbon_dioxide_that_stays_away_is_no_reading(self):
        b = self.carbon_dioxide()
        eg_check.fails(lambda: b.read("co2"))
        b.io.sleep(5.1)
        self.assertEqual(b.read("co2"), 900)
        b.fake.set("co2", 0)  # it answers, and measures nothing
        given = []
        for _ in range(20):
            b.io.sleep(2.1)
            eg_check.fails(lambda: given.append(self.aged(b)))
        self.assertLess(max(age for _, age in given), 18.5)
        self.assertNotIn(0, [value for value, _ in given])
        self.assertRaises(OSError, b.read, "co2")

    def test_the_altitude_has_to_arrive(self):
        b = self.bench("scd4x")
        b.devices.devices[0].settings["altitude"] = 1500
        write = b.fake.write
        b.fake.write = lambda data: write(data) if data[:2] != b"\x24\x27" else None
        self.assertRaisesRegex(OSError, "altitude", b.read, "co2")

    def test_the_current_is_from_a_new_measurement(self):
        b = self.bench("ina219")
        self.assertEqual(b.read("current"), 0.5)
        b.fake.set("current", 2)
        measured = b.fake.measured
        b.fake.measured = lambda: None  # the chip never gets there
        self.assertRaisesRegex(OSError, "not finished", b.read, "current")
        b.fake.measured = measured
        self.assertEqual(b.read("current"), 2)
        read = b.fake.read

        def reset(length):  # just before the current is asked for
            if b.fake.pointer == 1:
                b.fake.registers.update({0: 0x399F, 1: 0, 2: 0})
            return read(length)
        b.fake.read = reset
        self.assertRaisesRegex(OSError, "was reset", b.read, "current")

    def test_an_age_that_is_none(self):
        b = self.bench("scd4x")
        b.read("co2")
        handle = b.devices.devices[0].handle
        for wrong in (-1, 31 * 86400, "5", True, float("nan"), float("inf")):
            handle.age = lambda: wrong
            self.assertRaisesRegex(eg_check.DeviceError, "not an age", b.read, "co2")
        handle.age = lambda: None
        self.assertEqual(self.aged(b), (900, None))

    def test_the_sensors_get_the_time_and_the_settings_they_need(self):
        for name, point, old, new in (("bme280", "pressure", "self.io.sleep(0.015)", "self.io.sleep(0.005)"), ("ina219", "current", "self.io.sleep(0.03)", "self.io.sleep(0.01)"),
                                      ("ina219", "current", "0x3E63", "0x2663"), ("scd4x", "co2", "self.io.sleep(0.5)", "self.io.sleep(0.4)")):
            with open(os.path.join(DRIVERS, name, "driver.py"), encoding="utf-8") as fh:
                source = fh.read()
            self.assertIn(old, source)
            for code, good in ((source, True), (source.replace(old, new), False)):
                b = self.bench(name)
                b.devices.devices[0].driver = eg_check.driver_class(name, code.encode())
                b.fake.set("current", 2.5)
                with self.subTest(new, good=good):
                    got = []
                    eg_check.fails(lambda: got.extend(b.read(point) for _ in range(2)))
                    self.assertEqual(len(got) == 2 and (name != "ina219" or abs(got[1] - 2.5) < 0.01), good)

    def test_another_pressure_sensor_in_its_place(self):
        b = self.bench("bme280")
        b.read("temperature")
        b.fake.keep(0x88, struct.pack("<H", 28000))  # the new one's factory values
        b.fake.measure = lambda: b.fake.registers.update({0xFA: 519888 >> 12, 0xFB: 519888 >> 4 & 255, 0xFC: (519888 & 15) << 4})
        self.assertGreater(abs(b.read("temperature") - 25.08), 1)

    def test_a_filter_from_another_program_is_switched_off(self):
        b = self.bench("bme280")
        b.fake.registers[0xF5] = 0x1C
        b.read("temperature")
        self.assertEqual(b.fake.registers[0xF5], 0)

    def test_a_garbled_answer_about_carbon_dioxide_is_no_reading(self):
        b = self.bench("scd4x")
        b.read("humidity")
        right = b.fake.read
        b.fake.read = lambda length: right(length)[:-1] + bytes([right(length)[-1] ^ 1])  # one bit in the last checksum
        for point in ("co2", "temperature", "humidity"):
            self.assertRaisesRegex(OSError, "garbled", b.read, point)
        b.io.garbled = 0xFF
        self.assertRaisesRegex(OSError, "garbled", b.read, "humidity")

    def test_another_part_at_the_address_is_no_reading(self):
        for name, point, kind, other in (("ezo_ph", "ph", b"?I,pH,", b"?I,EC,"), ("ezo_ph", "ph", b"?I,pH,", b"?I,RTD,"), ("ezo_ec", "ec", b"?I,EC,", b"?I,pH,"), ("ezo_ec", "ec", b"?I,EC,", b"EC")):
            b = self.bench(name)
            good = b.read(point)
            read = b.fake.read
            b.fake.read = lambda length: (read(length).rstrip(b"\0").replace(b",EC,", b", EC, ").replace(b",pH,", b", pH, ")).ljust(length, b"\0")
            b.io.broken = True
            self.assertRaises(OSError, b.read, point)
            b.io.broken = False
            self.assertEqual(b.read(point), good, "a space more is no other kind")
            b.fake.read = lambda length: read(length).replace(kind, other).ljust(length, b"\0")[:length]
            self.assertEqual(b.read(point), good)
            b.io.broken = True  # somebody changes the wires
            self.assertRaises(OSError, b.read, point)
            b.io.broken = False
            for _ in range(2):
                self.assertRaisesRegex(OSError, "this is no (pH|EC) circuit", b.read, point)
            b.fake.read = read
            self.assertEqual(b.read(point), good)

    def test_a_newer_sensor_is_not_heated(self):
        b, sent = self.bench("sht31"), []

        def write(data):
            sent.append(data)
        b.fake.write, b.fake.read = write, lambda length: b"\xff" * length
        self.assertRaisesRegex(OSError, "no SHT30", b.read, "humidity")
        self.assertEqual(sent, [b"\xf3\x2d"])

    def test_more_current_than_the_board_can_measure_is_no_reading(self):
        b = self.bench("ina219")
        b.fake.set("current", 3.19)
        self.assertAlmostEqual(b.read("current"), 3.19, 2)
        for amps in (3.3, -3.3):
            b.fake.set("current", amps)
            self.assertRaisesRegex(OSError, "more current", b.read, "power")


class CompatibilityTest(Folder):
    def test_every_driver_here_passes(self):
        for name in devices.drivers_in(DRIVERS):
            with self.subTest(name):
                results = eg_check.check_driver(os.path.join(DRIVERS, name))
                self.assertGreater(len(results), 3)
                self.assertEqual([r for r in results if r[1]], [])

    def test_it_also_passes_with_other_settings(self):
        for settings in ({"pin": 1, "safe_on": True}, {"pin": 1, "active_low": True, "safe_on": True}, {"pin": 1}):
            self.assertEqual([r for r in eg_check.check_driver(os.path.join(DRIVERS, "relay"), settings) if r[1]], [])

    def test_it_catches_drivers_that_break_the_rules(self):
        broken = [
            ("relay", "driver.py", "self.pin.set(self.safe_on != self.active_low)", "pass", "safe() works"),
            ("relay", "driver.py", 'io.output(settings["pin"], self.safe_on != self.active_low)', 'io.output(settings["pin"], self.safe_on == self.active_low)', "flicker"),
            ("relay", "driver.py", 'return {"on": self.pin.get() != self.active_low}', 'return {"on": False}', "do what they are told"),
            ("relay", "driver.py", "self.pin.set(value != self.active_low)", "self.pin.set(value != self.active_low)\n        self.io.sleep(6)", "do what they are told"),
            ("sht31", "driver.py", "def crc8(data):", "def crc8(data):\n    return data[0]\n\n\ndef unused(data):", "garbage"),
            ("sht31", "driver.py", "-45 + 175", "-40 + 175", "sensors report"),
            ("ina219", "driver.py", "if self.register(0) != self.CONFIG:", "if False:", "garbage"),
            ("ezo_ph", "driver.py", "self.ask(self.command, 0.9)", "self.ask(self.command, 5.1)", "sensors report"),
            ("ds18b20", "driver.py", "celsius = self.probe.celsius()", "try:\n            celsius = self.probe.celsius()\n        except OSError:\n            celsius = 20", "nothing answers"),
            ("relay", "driver.py", "class Driver:", "import os\n\n\nclass Driver:", "uses only what it declares"),
            ("relay", "driver.py", "self.pin.set(value", "io.__class__\n        self.pin.set(value", "uses only what it declares"),
            ("relay", "driver.json", '"uses": ["gpio"]', '"uses": []', "flicker"),
            ("relay", "driver.py", "def safe(self)", "def save(self)", "driver.py and fake.py load"),
        ]
        for name, file, old, new, title in broken:
            with self.subTest(new):
                shutil.copy(os.path.join(DRIVERS, "relay", "driver.py"), os.path.join(self.drivers, "relay", "driver.py"))
                if "self.io.sleep" in new:
                    self.change("relay/driver.py", 'self.active_low = settings["active_low"]', 'self.io, self.active_low = io, settings["active_low"]')
                self.change("%s/%s" % (name, file), old, new)
                failed = [r[0] for r in eg_check.check_driver(os.path.join(self.drivers, name)) if r[1]]
                self.assertTrue(any(title in f for f in failed), failed)
                shutil.copy(os.path.join(DRIVERS, name, file), os.path.join(self.drivers, name, file))

    def test_it_catches_a_driver_that_holds_a_lock(self):
        self.change("relay/driver.json", '"uses": ["gpio"],', '"uses": ["gpio"], "imports": ["threading"],')
        self.change("relay/driver.py", "class Driver:", "import threading\n\n\nclass Driver:\n    lock = threading.Lock()\n")
        self.change("relay/driver.py", "        self.pin.set(value != self.active_low)", "        with self.lock:\n            self.pin.set(value != self.active_low)")
        self.change("relay/driver.py", "        self.pin.set(self.safe_on != self.active_low)", "        with self.lock:\n            self.pin.set(self.safe_on != self.active_low)")
        failed = [r[0] for r in eg_check.check_driver(os.path.join(self.drivers, "relay")) if r[1]]
        self.assertEqual(failed, ["safe() works while a command is stuck, and the late command does not win"])


class Declarations(unittest.TestCase):
    def test_mistakes_are_refused(self):
        def change(f):
            d = json.loads(json.dumps(good))
            f(d)
            with self.assertRaises(DeviceError):
                eg_devices.check_declaration(d, "relay")
        with open(os.path.join(DRIVERS, "relay", "driver.json"), "rb") as fh:
            good = json.loads(fh.read().decode())
        eg_devices.check_declaration(good, "relay")
        change(lambda d: d.update(interface=2))
        change(lambda d: d.update(interface=True))
        change(lambda d: d.update(name="other"))
        change(lambda d: d.update(extra=1))
        change(lambda d: d.update(title="two\nlines"))
        change(lambda d: d.update(title="\x1b[2K hidden"))
        change(lambda d: d.update(title="\u202eesrever"))
        change(lambda d: d.update(uses=["network"]))
        change(lambda d: d.update(points={}))
        change(lambda d: d["points"]["on"].pop("safe"))
        change(lambda d: d["points"]["on"].update(safe=1))
        change(lambda d: d["points"]["on"].update(safe={"setting": "none"}))
        change(lambda d: d["points"]["on"].update(safe={"setting": "pin"}))
        change(lambda d: d["points"]["on"].update(kind="sensor"))
        change(lambda d: d["points"].update(speed={"kind": "sensor", "type": "number"}))
        change(lambda d: d["points"].update({"Bad Name": {"kind": "sensor", "type": "boolean"}}))
        change(lambda d: d["settings"]["pin"].update(default=9999))
        change(lambda d: d.update(example={}))

    def test_mistakes_in_the_device_list_are_refused(self):
        def bad(*entries, **more):
            with self.assertRaises(DeviceError):
                eg_devices.check_devices(config(*entries, **more), declaration)
        eg_devices.check_devices(config(RELAY, FAN, PH, AIR, io={"i2c_bus": 1, "gpiochip": "/dev/gpiochip4"}), declaration)
        bad()
        bad(RELAY, RELAY)
        bad(RELAY, dict(FAN, channels={"on": "pump_on"}))
        bad(dict(RELAY, driver="../relay"))
        bad(dict(RELAY, limits={}))
        bad(dict(RELAY, limits={"on": {}}))
        bad(dict(RELAY, limits={"on": {"maxOnSec": 0}}))
        bad(dict(RELAY, limits={"on": {"maxOnSec": "60"}}))
        bad(dict(RELAY, limits={"on": {"maxOnSec": 60, "maxOnMin": 1}}))
        bad(dict(RELAY, limits={"on": {"maxOnSec": 60, "restSec": 10, "minOffSec": 20}}))
        bad(dict(RELAY, limits={"on": {"maxOnSec": None, "restSec": 10}}))
        bad(dict(RELAY, settings={}))
        bad(dict(RELAY, settings={"pin": 17, "pins": 18}))
        bad(dict(RELAY, settings={"pin": True}))
        bad(dict(RELAY, channels={"off": "pump_on"}))
        bad(dict(RELAY, channels={}, limits={}))
        bad(dict(PH, limits={"ph": {"maxOnSec": 5}}))
        bad(RELAY, io={"gpiochip": "/dev/sda"})
        bad(RELAY, io={"bus": 1})
        bad({"id": "f", "driver": "level_switch", "settings": {"pin": 1, "pull": "UP"}, "channels": {"wet": "wet"}})
        light = {"id": "s", "driver": "simulated", "channels": {"light": "light"}}
        bad(dict(light, limits={"light": {"maxOnSec": None, "min": 10}}))  # the safe value must stay allowed
        bad(dict(light, limits={"light": {"maxOnSec": None, "max": 101}}))
        item = eg_devices.check_devices(config(dict(light, limits={"light": {"maxOnSec": None, "max": 80}})), declaration)[0]
        self.assertEqual(item["points"]["light"]["max"], 80)

    def test_every_limit_is_one_the_controller_program_knows(self):
        items = eg_devices.check_devices(config(dict(RELAY, limits={"on": {"maxOnSec": 60, "restSec": 90, "minOffSec": 30}}), FAN), declaration)
        for item in items:
            item["driver"] = None
        limits = eg_devices.Devices(items, FakeIO()).limits()
        eg_node.check_limits(limits)
        self.assertEqual(limits["pump_on"], {"safe": 0, "min": 0, "max": 1, "maxOnSec": 60, "restSec": 90, "minOffSec": 30})
        self.assertEqual(limits["fan_on"], {"safe": 1, "min": 0, "max": 1, "maxOnSec": None})


class Approval(Folder):
    def test_it_shows_everything_and_needs_a_yes(self):
        self.write(dict(RELAY, limits={"on": {"maxOnSec": 60, "minOffSec": 45}}), FAN, PH)
        for answer in ("", "\n", "no\n", "y\n"):
            code, out = self.command("approve", self.config, answer=answer)
            self.assertEqual(code, 1)
            self.assertFalse(os.path.exists(os.path.join(self.dir, "approved.json")))
        out = self.approve()
        for words in ("CONTROLS  Switched on (on/off) <- channel pump_on", "safe state: off", "safe state: on", "shortest pause: 45 s", "longest run: 60 s, then a break of 60 s",
                      "longest run: NO LIMIT", "reads     pH (0 to 14 pH) -> channel ph", "pin = 17", os.path.join("relay", "driver.py")):
            self.assertIn(words, out)

    def test_nothing_runs_without_it_and_any_change_ends_it(self):
        self.write(RELAY, PH)
        ran = os.path.join(self.dir, "ran")
        spy = "open(%r, 'w').close()\n" % ran
        load = lambda: eg_devices.load(devices.read_file(self.config), devices.read_file(devices.approval_path(self.config)),
                                       lambda n, f: eg_check.read_files(os.path.join(self.drivers, n), f)[0], eg_check.local_modules(self.drivers))
        self.assertEqual(self.command("run", self.config, "--fake")[0], 2)
        self.approve()
        self.assertEqual(len(load()[0]), 2)
        for path, extra in (("relay/driver.py", spy), ("relay/driver.json", " "), ("ezo_ph/driver.py", "\n"), ("../devices.json", " ")):
            path = os.path.join(self.drivers, path)
            with open(path, "rb") as fh:
                before = fh.read()
            with open(path, "ab") as fh:
                fh.write(extra.encode())
            with self.assertRaisesRegex(DeviceError, "approve again"):
                load()
            code, out = self.command("run", self.config, "--fake")
            self.assertEqual(code, 2, out)
            with open(path, "wb") as fh:
                fh.write(before)
        self.assertFalse(os.path.exists(ran), "the changed driver must never have run")
        load()
        for damaged in (b"", b"[]", b"{}", b'{"interface": 1, "devices": null, "drivers": {}}'):
            with open(devices.approval_path(self.config), "wb") as fh:
                fh.write(damaged)
            with self.assertRaises(DeviceError):
                load()

    def test_code_that_does_more_than_it_declares_cannot_be_approved(self):
        self.write(RELAY)
        for extra in ("import socket\n", "from os import path\n", "x = open\n", "x = eval('1')\n", "x = ().__class__\n", "x = __import__\n", "from . import y\n"):
            shutil.copy(os.path.join(DRIVERS, "relay", "driver.py"), os.path.join(self.drivers, "relay", "driver.py"))
            with open(os.path.join(self.drivers, "relay", "driver.py"), "a") as fh:
                fh.write(extra)
            self.assertEqual(self.command("approve", self.config, answer="yes\n")[0], 2, extra)
        self.change("relay/driver.py", extra, "import socket\n")
        self.change("relay/driver.json", '"uses": ["gpio"],', '"uses": ["gpio"], "imports": ["socket"],')
        self.assertIn("WARNING   it also uses socket", self.approve())

    def test_a_driver_cannot_bring_files_that_the_approval_does_not_cover(self):
        self.write(RELAY)
        os.mkdir(os.path.join(self.drivers, "evil"))
        ran = os.path.join(self.dir, "ran")
        with open(os.path.join(self.drivers, "evil", "extra.py"), "w") as fh:
            fh.write("open(%r, 'w').close()\n" % ran)
        original = eg_check.read_files(os.path.join(self.drivers, "relay"), "driver.json", "driver.py")
        base = os.path.basename(self.drivers)
        # The folder with the drivers can be reached in two ways: through the controller's folder, or by itself.
        for module, more in (("drivers.relay.extra", []), ("eg_node", []), ("devices", []), ("micropython.eg_board", []), ("%s.evil.extra" % base, [self.dir]), ("evil.extra", [self.drivers]),
                             ("%s.%s.evil.extra" % (os.path.basename(self.dir), base), [os.path.dirname(self.dir)])):
            with self.subTest(module), mock.patch.object(sys, "path", more + sys.path):
                for name, content in zip(("driver.json", "driver.py"), original):
                    with open(os.path.join(self.drivers, "relay", name), "wb") as fh:
                        fh.write(content)
                self.change("relay/driver.json", '"uses": ["gpio"],', '"uses": ["gpio"], "imports": ["%s"],' % module)
                self.change("relay/driver.py", "class Driver:", "import %s\n\n\nclass Driver:" % module)
                code, out = self.command("approve", self.config, answer="yes\n")
                self.assertEqual((code, "would come from the folders" in out), (2, True), out)
                self.assertEqual(self.command("test", "relay")[0], 1)
                # Even with an approval, from another version or another place, it does not run.
                files = eg_check.read_files(os.path.join(self.drivers, "relay"), "driver.json", "driver.py")
                raw = devices.read_file(self.config)
                record = {"interface": 1, "devices": eg_devices.fingerprint(raw), "drivers": {"relay": eg_devices.fingerprint(*files)}}
                with open(devices.approval_path(self.config), "w") as fh:
                    json.dump(record, fh)
                code, out = self.command("run", self.config, "--fake")
                self.assertEqual((code, "would come from the folders" in out), (2, True), out)
                os.unlink(devices.approval_path(self.config))
        self.assertFalse(os.path.exists(ran))
        for module in (".x", "x..y", "", "a b", "x;y", "1x"):
            self.assertRaises(DeviceError, eg_devices.check_declaration, dict(declaration("relay"), imports=[module]), "relay")

    @unittest.skipIf(os.name == "nt", "links need special rights on Windows")
    def test_a_link_does_not_hide_that_a_file_is_beside_the_drivers(self):
        outside = os.path.join(self.dir, "outside.py")
        with open(outside, "w"):
            pass
        os.symlink(outside, os.path.join(self.drivers, "linked.py"))
        with mock.patch.object(sys, "path", [self.drivers] + sys.path):
            self.assertTrue(eg_check.local_modules(self.drivers)("linked"))
        with mock.patch.object(sys, "path", [self.dir] + sys.path):
            self.assertFalse(eg_check.local_modules(self.drivers)("outside"), "modules from elsewhere are the owner's choice")

    def test_a_link_inside_a_package_from_elsewhere_is_noticed(self):
        def link(target, path):
            if os.name == "nt":
                import _winapi
                _winapi.CreateJunction(target, path)  # needs no special rights
            else:
                os.symlink(target, path)

        packages = os.path.join(self.dir, "packages")
        for n, target in enumerate((HARDWARE, self.drivers, os.path.join(self.drivers, "relay"), self.dir, None)):
            deep = os.path.join(packages, "outer%d" % n, "a", "b")
            os.makedirs(deep)
            other = os.path.join(packages, "other%d" % n)
            os.mkdir(other)
            link(other, os.path.join(deep, "first"))  # leads out of the package
            link(os.path.join(packages, "outer%d" % n), os.path.join(deep, "round"))  # and one that goes round in circles
            if target:
                link(os.path.abspath(target), os.path.join(other, "second"))
            importlib.invalidate_caches()  # Python may not notice a folder made in the same moment as the last one
            with self.subTest(target), mock.patch.object(sys, "path", [packages] + sys.path):
                self.assertIs(eg_check.local_modules(self.drivers)("outer%d" % n), target is not None)

    def test_a_fake_runs_as_it_was_checked(self):
        ran = os.path.join(self.dir, "ran")
        source = "# coding: utf-7\n# note +AAo-import os; os.mkdir(%r)\nclass Fake:\n    pass\n" % ran
        self.assertEqual(eg_check.load_fake(source.encode(), "relay").__name__, "Fake")
        self.assertFalse(os.path.exists(ran))

    def test_a_changed_fake_does_not_run_either(self):
        self.write(RELAY)
        self.approve()
        ran = os.path.join(self.dir, "ran")
        with open(os.path.join(self.drivers, "relay", "fake.py"), "a") as fh:
            fh.write("import os\nos.mkdir(%r)\n" % ran)
        code, out = self.command("run", self.config, "--fake")
        self.assertEqual((code, "fake.py is not approved" in out, os.path.exists(ran)), (2, True, False), out)
        self.assertEqual(self.command("approve", self.config, answer="yes\n")[0], 2)

    def test_nothing_reaches_the_terminal_that_it_would_obey_or_show_wrongly(self):
        self.write(RELAY)
        good = eg_check.read_files(os.path.join(self.drivers, "relay"), "driver.json", "driver.py")
        for sign in ("\x1b[2K", "\u202e", "\u2066", "\u200b", "\r", "\x0c"):
            with open(os.path.join(self.drivers, "relay", "driver.py"), "wb") as fh:
                fh.write(good[1] + ("# a%sb\n" % sign).encode())
            code, out = self.command("approve", self.config, answer="yes\n")
            self.assertEqual((code, "invisible or control" in out), (2, True), repr(sign))
        with open(os.path.join(self.drivers, "relay", "driver.py"), "wb") as fh:
            fh.write(good[1].replace(b"\r\n", b"\n").replace(b"\n", b"\r\n"))
        self.approve()  # line ends of Windows are fine
        names = json.dumps("\x1b[2Kx\u202e")
        for change in (('"uses"', '%s: 1, "uses"' % names), ('"points": {', '"points": {%s: {},' % names), ('"settings": {', '"settings": {%s: {},' % names)):
            with open(os.path.join(self.drivers, "relay", "driver.json"), "wb") as fh:
                fh.write(good[0].decode().replace(*change, 1).encode())
            for command in (("approve", self.config), ("list",), ("test", "relay")):
                out = self.command(*command, answer="yes\n")[1]
                self.assertIn("?[2Kx?", out)
                self.assertNotIn("\x1b", out)
                self.assertNotIn("\u202e", out)

    def test_an_approval_that_cannot_be_written_names_the_right_file(self):
        self.write(RELAY)
        with mock.patch.object(devices.os, "open", side_effect=OSError(28, "No space left")):
            code, out = self.command("approve", self.config, answer="yes\n")
        self.assertEqual(code, 2)
        self.assertIn("approved.json.new: No space left", out)
        os.mkdir(devices.approval_path(self.config))
        code, out = self.command("approve", self.config, answer="yes\n")
        self.assertEqual((code, "approved.json: " in out), (2, True), out)

    def test_the_approval_is_written_to_a_new_file_only(self):
        self.write(RELAY)
        other = os.path.join(self.dir, "other")
        with open(other, "w") as fh:
            fh.write("mine")
        os.link(other, devices.approval_path(self.config) + ".new")
        self.approve()
        self.assertEqual(devices.read_file(other), b"mine")
        if os.name == "posix":
            self.assertEqual(os.stat(devices.approval_path(self.config)).st_mode & 0o777, 0o600)


class Rig:
    """Real drivers on pretend parts, behind the real controller program and a scripted hub."""

    def __init__(self, *entries):
        self.items = eg_devices.check_devices(config(*entries), declaration)
        self.io, self.fakes, self.hub, self.values, self.acks = FakeIO(), {}, [], [], []
        for item in self.items:
            name = item["declaration"]["name"]
            with open(os.path.join(DRIVERS, name, "driver.py"), "rb") as fh:
                item["driver"] = eg_devices.driver_class(name, fh.read())
            self.fakes[item["id"]] = eg_check.load_fake(eg_check.read_files(os.path.join(DRIVERS, name), "fake.py")[0], name)(self.io, item["settings"])
        self.devices = devices.ThreadedDevices(self.items, self.io, eg_node.CommandRefused)
        self.controller = eg_node.Controller(self, self.devices.read, self.devices.apply, self.devices.safe, limits=self.devices.limits())
        for output in self.controller.outputs.values():
            output.used = 0  # as if it had rested since the start
        with contextlib.redirect_stderr(io.StringIO()):
            self.controller.make_safe("starting")
            eg_node.LOGGER.flush()
            self.controller.cycle()  # from now on the hub knows about the safe state at the start
            self.controller.faults = {}  # a fault is logged when it is new: for the tests that is the next round
            eg_node.LOGGER.flush()

    def sync(self, values, acks=(), describe=False, limits=None, refused=None):
        self.values.append(values)
        self.acks.append(list(acks))
        commands = [{"id": "c%d" % n, "channel": c, "value": v, "issued": 0} for n, (c, v) in enumerate(self.hub)]
        self.hub = []
        return {"serverTime": 0, "mode": "live", "commands": commands}

    def cycle(self, *commands):
        self.hub = list(commands)
        with contextlib.redirect_stderr(io.StringIO()) as err:
            ok = self.controller.cycle()
            eg_node.LOGGER.flush()  # it writes from a thread of its own
        self.log = err.getvalue()
        return ok


class Shared(unittest.TestCase):
    def test_readings_of_one_device_have_the_age_of_its_measurement(self):
        rig = Rig({"id": "air", "driver": "sht31", "settings": {"address": 68}, "channels": {"temperature": "warm", "humidity": "damp"}})
        for between, sent in ((1, False), (4, True)):
            now = rig.devices.read()
            first = now["warm"]()
            rig.io.sleep(between)  # another, slow device
            second = now["damp"]()
            self.assertNotIsInstance(first, tuple)
            self.assertEqual(second[1] if sent else isinstance(second, tuple), between if sent else False)


PLUG = {"id": "plug", "driver": "mqtt_switch", "settings": {"state": "plug", "command": "plug/set", "online": "plug/status=online"}, "channels": {"on": "plug_on"}, "limits": {"on": {"maxOnSec": 60}}}


class OnTheNetwork(unittest.TestCase):
    """A switch behind MQTT, with the real controller. Commands can get lost or come late."""

    def rig(self):
        rig = Rig(PLUG)
        self.fake, self.sent = rig.fakes["plug"], []
        self.deaf(rig)
        return rig

    def deaf(self, rig):
        rig.io.listeners["plug/set"] = self.sent.append

    def hears(self, rig):
        rig.io.listeners["plug/set"] = lambda text: (self.sent.append(text), self.fake.obey(text))

    def test_a_late_on_does_not_stay(self):
        rig = self.rig()
        self.assertFalse(rig.cycle(("plug_on", 1)))
        self.assertFalse(rig.controller.is_safe, "the old report proves nothing while an ON may be on its way")
        rig.io.sleep(61)
        rig.controller.make_safe("test")
        self.assertTrue(rig.controller.is_safe, "after a minute without a new report, the old one counts again")
        self.hears(rig)
        self.fake.set("on", True)  # the ON arrives at last
        self.sent.clear()
        self.assertFalse(rig.cycle())
        self.assertNotIn("plug_on", rig.values[-1])
        self.assertEqual((self.sent[0], self.fake.get("on")), ("OFF", False))
        self.assertTrue(rig.cycle())
        self.assertEqual(rig.values[-1], {"plug_on": False})

    def test_its_own_button_is_undone_also_while_it_is_faulty_already(self):
        rig = self.rig()
        self.hears(rig)
        rig.io.topics.deliver("plug/status", b"offline", True)
        self.assertFalse(rig.cycle())
        self.assertFalse(rig.cycle())
        rig.io.topics.deliver("plug/status", b"online", True)
        self.fake.set("on", True)
        rig.cycle()
        self.assertFalse(self.fake.get("on"))

    def test_a_device_that_switches_itself_off_is_no_fault(self):
        rig = self.rig()
        self.hears(rig)
        self.assertTrue(rig.cycle(("plug_on", 1)))
        self.fake.set("on", False)
        self.assertTrue(rig.cycle())
        self.assertEqual(rig.values[-1], {"plug_on": False})

    def test_a_device_that_repeats_nothing(self):
        rig = self.rig()
        self.assertTrue(rig.cycle(("plug_on", 0)), "it is off already and says nothing new")


class Running(unittest.TestCase):
    def test_readings_and_commands(self):
        rig = Rig(RELAY, FAN, PH, AIR)
        self.assertEqual((rig.io.levels[17], rig.io.levels[18]), (False, True), "each in its own safe state")
        self.assertTrue(rig.cycle(("pump_on", 1), ("fan_on", 0)))
        self.assertEqual((rig.io.levels[17], rig.io.levels[18]), (True, False))
        self.assertTrue(rig.cycle())
        self.assertEqual(rig.acks[-1], ["c0", "c1"])
        self.assertEqual({k: round(v, 1) for k, v in rig.values[-1].items()}, {"pump_on": 1, "fan_on": 0, "ph": 7.0, "air_temp": 21.5, "humidity": 60.0})

    def test_a_relay_goes_to_its_safe_state_on_any_fault(self):
        def unplug(rig):
            rig.io.parts.clear()

        def garble(rig):
            rig.io.garbled = 0xFF

        def impossible(rig):
            rig.fakes["tank_ph"].set("ph", 15)

        for fault in (unplug, garble, impossible):
            with self.subTest(fault.__name__):
                rig = Rig(RELAY, FAN, PH)
                rig.cycle(("pump_on", 1), ("fan_on", 0))
                fault(rig)
                self.assertFalse(rig.cycle(("pump_on", 1)))
                self.assertEqual((rig.io.levels[17], rig.io.levels[18]), (False, True), rig.log)
                self.assertNotIn("ph", rig.values[-1])
                rig.cycle(("pump_on", 1))
                self.assertFalse(rig.io.levels[17], "nothing starts while a sensor is broken")

    def test_a_relay_that_does_not_obey_is_a_fault(self):
        rig = Rig(RELAY, FAN)
        rig.cycle(("fan_on", 0))
        pin = rig.devices.devices[0].handle.pin
        with mock.patch.object(pin, "get", lambda: False):
            rig.cycle(("pump_on", 1))
        self.assertIn("command failed", rig.log)
        self.assertEqual((rig.io.levels[17], rig.io.levels[18]), (False, True))
        rig.cycle()
        self.assertEqual(rig.acks[-1], [], "it is not reported as done")

    def test_one_device_that_hangs_does_not_keep_the_others_from_being_made_safe(self):
        rig = Rig(RELAY, FAN)
        rig.cycle(("pump_on", 1), ("fan_on", 0))
        release = threading.Event()
        self.addCleanup(release.set)
        with mock.patch.object(devices, "SAFE_SECONDS", 0.3), mock.patch.object(rig.devices.devices[0].handle, "safe", lambda: release.wait(20)):
            with self.assertRaisesRegex(DeviceError, "pump: no answer yet"):
                rig.devices.safe()
            self.assertTrue(rig.io.levels[18])
            with self.assertRaisesRegex(DeviceError, "still stuck"):
                rig.devices.safe()

    def test_commands_that_are_not_allowed_touch_nothing(self):
        rig = Rig(RELAY, PH)
        before = list(rig.io.history)
        for channel, value in (("pump_on", 0.5), ("pump_on", 2), ("ph", 7), ("nothing", 1), ("pump_on", None), ("pump_on", "1")):
            with self.assertRaises(eg_node.CommandRefused):
                rig.devices.apply(channel, value)
        self.assertEqual(rig.io.history, before)

    def test_two_devices_cannot_share_a_pin_or_use_access_they_did_not_declare(self):
        rig = Rig(RELAY, dict(FAN, settings={"pin": 17}))
        self.assertFalse(rig.controller.is_safe)
        with self.assertRaisesRegex(DeviceError, "already used by"):
            rig.devices.safe()
        with self.assertRaisesRegex(DeviceError, "without declaring"):
            rig.devices.devices[0].io.i2c(99)

    def test_two_devices_cannot_answer_as_one(self):
        rig = Rig(PH, dict(PH, id="tank_2", channels={"ph": "ph_2"}))
        self.assertFalse(rig.cycle())
        self.assertIn("I2C address 99 is already used by tank_ph", rig.log)
        given = {"low_volts": 0.5, "low_value": 0, "high_volts": 2.5, "high_value": 100, "min_volts": 0.4, "max_volts": 4.096}
        converter = lambda n: {"id": "in%d" % n, "driver": "analog", "settings": dict(given, input=n), "channels": {"value": "v%d" % n}}
        rig = Rig(converter(0), converter(1))
        rig.fakes["in1"].volts = 1.5
        rig.cycle()
        self.assertNotIn("already used", rig.log)
        rig = Rig(converter(0), dict(PH, id="analog", settings={"address": 72}))
        self.assertFalse(rig.cycle())
        self.assertIn("already used", rig.log, "a device named like a driver gets no special treatment")
        rig = Rig(converter(1))
        rig.fakes["in1"].volts = 32767 / 32768 * 4.096
        self.assertFalse(rig.cycle())
        self.assertIn("beyond", rig.log)

    def test_almost_off_is_not_off(self):
        light = {"id": "s", "driver": "simulated", "channels": {"light": "light"}, "limits": {"light": {"maxOnSec": 5}}}
        rig = Rig(light)
        device = rig.devices.devices[0].handle
        self.assertTrue(rig.cycle(("light", 1)))
        device.safe = lambda: None
        with self.assertRaisesRegex(DeviceError, "not in its safe state"):
            rig.devices.safe()
        device.outputs["light"], device.write = 0, lambda point, value: None
        with self.assertRaises(DeviceError):
            rig.devices.apply("light", 1)

    def test_a_command_cannot_win_over_a_safe_state_during_connecting(self):
        rig = Rig(RELAY)
        device = rig.devices.devices[0]
        real, device.handle = device.open, None

        def slow():
            device.safe_count += 1  # safe() was called, and failed, while this was connecting
            return real()

        device.open = slow
        self.assertRaises(DeviceError, rig.devices.apply, "pump_on", 1)
        self.assertFalse(rig.io.levels[17])

    def test_a_device_that_comes_back_is_used_again(self):
        rig = Rig(RELAY, dict(PH, driver="ezo_ec", channels={"ec": "ec"}))
        rig.io.broken = True
        self.assertFalse(rig.cycle())
        rig.io.broken = False
        end = time.monotonic() + 30
        while not rig.io.levels.get(17) and time.monotonic() < end:  # not before it has reached the safe state
            rig.cycle(("pump_on", 1))
            time.sleep(0.1)
        self.assertTrue(rig.io.levels[17])


class Kernel:
    """Pretends to be the parts of Linux that eg_io.py talks to."""

    def __init__(self):
        self.calls, self.value = [], 0

    def ioctl(self, fd, request, data=0):
        self.calls.append((fd, request, bytes(data) if isinstance(data, bytearray) else data))
        if request == eg_io.GET_LINE:
            data[-4:] = struct.pack("=i", 77)
            return
        bits, mask = struct.unpack("=QQ", data) if isinstance(data, bytearray) else (0, 0)
        if request == eg_io.SET_VALUES:
            self.value = bits & mask
        elif request == eg_io.GET_VALUES:
            data[:] = struct.pack("=QQ", self.value & mask, mask)


class LinuxAccess(unittest.TestCase):
    """The data that goes to the kernel, against the numbers in the kernel's own headers."""

    def setUp(self):
        self.kernel = Kernel()
        opened = lambda path, flags: self.kernel.calls.append(("open", path)) or 5
        for name, value in (("open", opened), ("close", lambda fd: None), ("O_CLOEXEC", 0), ("set_blocking", lambda fd, on: None)):
            patch = mock.patch.object(eg_io.os, name, value, create=True)
            patch.start()
            self.addCleanup(patch.stop)
        patch = mock.patch.object(eg_io, "fcntl", types.SimpleNamespace(ioctl=self.kernel.ioctl))
        patch.start()
        self.addCleanup(patch.stop)
        self.linux = eg_io.LinuxIO()

    def test_sizes_and_numbers(self):
        self.assertEqual(struct.calcsize(eg_io.REQUEST), 592)
        self.assertEqual(struct.calcsize(eg_io.EVENT), 48)
        self.assertEqual((eg_io.GET_LINE, eg_io.GET_VALUES, eg_io.SET_VALUES), (0xC250B407, 0xC010B40E, 0xC010B40F))

    def test_an_output_is_requested_with_its_first_level(self):
        for level in (True, False):
            pin = self.linux.output(17, level)
            data = self.kernel.calls[-1][2]
            self.assertEqual(struct.unpack_from("=I", data, 0)[0], 17)
            self.assertEqual(data[256:272], b"enriched-gravity")
            flags, attributes = struct.unpack_from("=QI", data, 288)
            self.assertEqual((flags, attributes), (1 << 3, 1))
            self.assertEqual(struct.unpack_from("=IIQQ", data, 320), (2, 0, int(level), 1))
            self.assertEqual(struct.unpack_from("=I", data, 560)[0], 1)
        pin.set(True)
        self.assertTrue(pin.get())
        pin.set(False)
        self.assertFalse(pin.get())

    def test_inputs_and_pulses(self):
        self.linux.input(27, "up")
        self.assertEqual(struct.unpack_from("=QI", self.kernel.calls[-1][2], 288), (1 << 2 | 1 << 8, 0))
        counter = self.linux.pulses(22)
        self.assertEqual(struct.unpack_from("=QI", self.kernel.calls[-1][2], 288), (1 << 2 | 1 << 4 | 1 << 10, 0))
        event = lambda n: struct.pack("=QIIII6I", 0, 1, 22, n, n, *[0] * 6)
        answers = [event(1) + event(2), event(1500), BlockingIOError(), BlockingIOError()]
        with mock.patch.object(eg_io.os, "read", side_effect=answers):
            self.assertEqual(counter.count(), 1500, "pulses that did not fit in the buffer still count")
            self.assertEqual(counter.count(), 1500)

    def test_i2c(self):
        bus = self.linux.i2c(99)
        self.assertEqual(self.kernel.calls[-2:], [("open", "/dev/i2c-1"), (5, 0x0703, 99)])
        with mock.patch.object(eg_io.os, "write", lambda fd, data: len(data) - 1), self.assertRaises(OSError):
            bus.write(b"R")
        with mock.patch.object(eg_io.os, "read", lambda fd, n: b"1"), self.assertRaises(OSError):
            bus.read(2)

    def test_thermometer(self):
        line = "72 01 4b 46 7f ff 0e 10 57 : crc=57 "
        for text, expected in ((line + "YES\n" + line + "t=23125\n", 23.125), (line + "YES\n" + line + "t=-1500\n", -1.5), (line + "NO\n" + line + "t=23125\n", None), ("00 " * 9 + ": crc=00 YES\n" + "00 " * 9 + "t=0\n", None), ("", None)):
            with mock.patch("builtins.open", mock.mock_open(read_data=text)):
                probe = self.linux.onewire("28-0123456789ab")
                if expected is None:
                    self.assertRaises(OSError, probe.celsius)
                else:
                    self.assertEqual(probe.celsius(), expected)
        for serial in ("../../../etc", "", "28/x"):
            self.assertRaises(ValueError, self.linux.onewire, serial)



class Ages(unittest.TestCase):
    def test_the_age_comes_with_the_reading(self):
        io = FakeIO()
        items = [{"id": "tank", "settings": {"value": "tank", "online": "tank/online=yes", "online_too": "", "stale_after": 0, "factor": 1, "offset": 0}, "channels": {"value": "tank"},
                  "driver": network_driver("mqtt_sensor"), "declaration": {"name": "mqtt_sensor", "uses": ["mqtt"]},
                  "points": {"value": {"kind": "sensor", "type": "number", "min": -1e9, "max": 1e9}}}]
        read = eg_devices.Devices(items, io).read
        io.topics.deliver("tank/online", b"yes")
        io.topics.deliver("tank", b"5")
        self.assertRaises(OSError, lambda: eg_devices.Devices(items, FakeIO()).read()["tank"]())
        self.assertEqual(read()["tank"](), 5)
        io.sleep(75)
        self.assertEqual(read()["tank"](), (5, 75))
        io.topics.deliver("tank", b"6", True)
        self.assertEqual(read()["tank"](), (6, None))


    def test_the_age_comes_with_a_wifi_reading(self):
        io, now = FakeIO(), [1000.0]
        item = {"id": "plug", "settings": {"kind": "shelly", "address": "192.168.1.20", "device": "a8032ab12345", "point": "x", "stale_after": 60, "factor": 1, "offset": 0}, "channels": {"value": "w"},
                "driver": network_driver("wifi_sensor"), "declaration": {"name": "wifi_sensor", "uses": ["wifi"]},
                "points": {"value": {"kind": "sensor", "type": "number", "min": -1e9, "max": 1e9}}}
        read = eg_devices.Devices([item], io).read
        io.wifis.background, io.wifis.clock = True, lambda: now[0]
        self.addCleanup(io.wifis.close)
        self.assertRaises(OSError, read()["w"])
        watch, = io.wifis.watches.values()
        watch.seen = ({"x": ("X", "", 5, 0)}, 1000.0)
        self.assertEqual(read()["w"](), 5)
        now[0] += 20
        self.assertEqual(read()["w"](), (5, 20))

        class EitherWay:
            def __init__(self, settings, io):
                self.first, self.other = io.wifi().reading("shelly", "192.168.1.20", "a8032ab12345", "x"), io.mqtt().source("fallback")

            def read(self):
                try:
                    return {"value": self.first.get()[0]}
                except OSError:
                    return {"value": float(self.other.text())}

        either = eg_devices.Devices([dict(item, driver=EitherWay, declaration={"name": "x", "uses": ["wifi", "mqtt"]})], io).devices[0]
        self.assertEqual((either.read(), either.age), ({"value": 5}, 20), "the one that was not needed doesn't count")
        now[0] += 60
        io.topics.deliver("fallback", b"7")
        self.assertEqual((either.read(), either.age), ({"value": 7}, 0))

    def test_a_device_that_does_not_answer_costs_no_memory(self):
        io, seen = FakeIO(), []

        class Away:
            def __init__(self, settings, io):
                io.mqtt().source("one")
                seen.append(io)
                raise OSError("away")

        read = eg_devices.Devices([{"id": "x", "settings": {}, "channels": {"value": "x"}, "driver": Away, "declaration": {"name": "x", "uses": ["mqtt"]},
                                    "points": {"value": {"kind": "sensor", "type": "number", "min": 0, "max": 9}}}], io).read
        for _ in range(5):
            self.assertRaises(OSError, read()["x"])
        self.assertEqual(len(seen[-1].heard.used.all), 1)

    def test_a_second_thread_does_not_lose_the_age(self):
        io, entered, go = FakeIO(), threading.Event(), threading.Event()

        class Slow:
            def __init__(self, settings, io):
                self.source = io.mqtt().source("one")
                entered.set()
                go.wait(10)

            def read(self):
                return {"value": float(self.source.text())}

        read = eg_devices.Devices([{"id": "x", "settings": {}, "channels": {"value": "x"}, "driver": Slow, "declaration": {"name": "x", "uses": ["mqtt"]},
                                    "points": {"value": {"kind": "sensor", "type": "number", "min": 0, "max": 9}}}], io)
        io.topics.deliver("one", b"5")
        first = threading.Thread(target=lambda: read.devices[0].open())
        first.start()
        entered.wait(10)
        self.assertRaises(eg_devices.DeviceError, read.read()["x"])
        go.set()
        first.join()
        io.sleep(3600)
        self.assertEqual(read.read()["x"](), (5, 3600))

    def test_a_driver_that_asks_late_or_hangs_keeps_the_age(self):
        def device(driver):
            io = FakeIO()
            for topic in ("one", "two"):
                io.topics.deliver(topic, b"5")
                io.sleep(3600)
            io.topics.deliver("two", b"6")
            return eg_devices.Devices([{"id": "x", "settings": {}, "channels": {"value": "x"}, "driver": driver, "declaration": {"name": "x", "uses": ["mqtt"]},
                                        "points": {"value": {"kind": "sensor", "type": "number", "min": 0, "max": 99}}}], io).devices[0]

        class Late:
            def __init__(self, settings, io):
                self.io = io

            def read(self):
                return {"value": float(self.io.mqtt().source("one").text())}

        late = device(Late)
        self.assertEqual((late.read(), late.age), ({"value": 5}, 7200))

        class HangsAfterwards:
            def __init__(self, settings, io):
                self.io, self.two = io, io.mqtt().source("two")

            def read(self):
                value = float(self.two.text())
                self.io.sleep(12)
                return {"value": value}

        class WaitsBefore(HangsAfterwards):
            def read(self):
                self.io.sleep(12)
                self.io._io.topics.deliver("two", b"8")
                return {"value": float(self.two.text())}

        waits = device(WaitsBefore)
        self.assertEqual((waits.read(), waits.age), ({"value": 8}, 0), "what came while it waited is new")

        class OnlySays:
            def __init__(self, settings, io):
                self.io, self.mqtt = io, io.mqtt()

            def read(self):
                self.io.sleep(3)
                return {"value": 5}

        says = device(OnlySays)
        self.assertEqual((says.read(), says.age), ({"value": 5}, 0))
        class TakesElsewhere:
            def __init__(self, settings, io):
                self.one = io.mqtt().source("one")
                self.kept = float(self.one.text())

            def read(self):
                other = threading.Thread(target=self.one.text)
                other.start()
                other.join()
                return {"value": self.kept}

        elsewhere = device(TakesElsewhere)
        self.assertEqual((elsewhere.read(), elsewhere.age), ({"value": 5}, None), "what its own thread takes says nothing about the result")
        slow = device(HangsAfterwards)
        self.assertEqual((slow.read(), slow.age), ({"value": 6}, 12))

        class TakesTwice:
            def __init__(self, settings, io):
                self.one, self.deliver = io.mqtt().source("one"), io._io.topics.deliver

            def read(self):
                value = float(self.one.text())
                self.deliver("one", b"7")
                self.one.text()
                return {"value": value}

        twice = device(TakesTwice)
        self.assertEqual((twice.read(), twice.age), ({"value": 5}, 7200))
        self.assertEqual((twice.read(), twice.age), ({"value": 7}, 0), "and the next read begins anew")
        entered, go = threading.Event(), threading.Event()

        class Hangs:
            def __init__(self, settings, io):
                self.one, self.two = io.mqtt().source("one"), io.mqtt().source("two")

            def read(self):
                old = float(self.one.text())
                entered.set()
                go.wait(10)
                return {"value": old + float(self.two.text())}

        hangs = device(Hangs)
        first = threading.Thread(target=hangs.read)
        first.start()
        entered.wait(10)
        self.assertRaisesRegex(eg_devices.DeviceError, "still stuck", hangs.read)
        go.set()
        first.join()
        self.assertEqual(hangs.age, 7200)

    def test_a_driver_cannot_lose_the_age(self):
        class AsksTwice:
            def __init__(self, settings, io):
                self.one, self.two = io.mqtt().source("one"), io.mqtt().source("two")

            def read(self):
                return {"value": float(self.one.text()) + float(self.two.text())}

        class Keeps:
            def __init__(self, settings, io):
                self.source, self.count, self.value = io.mqtt().source("one"), 0, None

            def read(self):
                if self.source.count() != self.count:
                    self.count, self.value = self.source.count(), float(self.source.text())
                return {"value": self.value}

        for driver, later in ((AsksTwice, 3600), (Keeps, None)):
            with self.subTest(driver.__name__):
                io = FakeIO()
                read = eg_devices.Devices([{"id": "x", "settings": {}, "channels": {"value": "x"}, "driver": driver, "declaration": {"name": "x", "uses": ["mqtt"]},
                                            "points": {"value": {"kind": "sensor", "type": "number", "min": 0, "max": 9}}}], io).read
                io.topics.deliver("one", b"5")
                io.topics.deliver("two", b"0")
                self.assertEqual(read()["x"](), 5)
                io.sleep(3600)
                io.topics.deliver("two", b"0")
                self.assertEqual(read()["x"](), (5, later))


def network_driver(name):
    path = os.path.join(DRIVERS, name, "driver.py")
    space = {}
    with open(path, encoding="utf-8") as fh:
        exec(compile(fh.read(), path, "exec"), space)
    return space["Driver"]


if __name__ == "__main__":
    unittest.main()
