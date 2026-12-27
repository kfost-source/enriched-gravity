# SPDX-License-Identifier: AGPL-3.0-or-later
"""Sensors wired to a Raspberry Pi, for the program at home, with pretend parts from the drivers' own fake.py."""
import contextlib
import io
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import types
import unittest
import unittest.mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [os.path.join(HERE, "..", "hardware")]
sys.dont_write_bytecode = True

import eg_io  # noqa: E402
import eg_wired as it  # noqa: E402
from devices import DeviceError  # noqa: E402
from eg_check import load_fake  # noqa: E402
from eg_fake import FakeIO  # noqa: E402

A, B = "28-0123456789ab", "10-0123456789ab"


def fake(name, pretend, settings):
    with open(os.path.join(HERE, "..", "hardware", "drivers", name, "fake.py"), "rb") as fh:
        return load_fake(fh.read(), name)(pretend, settings)


class Wired(unittest.TestCase):
    def setUp(self):
        self.out, self.log, self.io = io.StringIO(), [], FakeIO(real_time=True)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = folder.name
        self.onewire, self.bus = os.path.join(self.folder, "w1"), os.path.join(self.folder, "i2c-1")
        self.model = os.path.join(self.folder, "model")
        os.mkdir(self.onewire)
        for path, text in ((self.bus, ""), (self.model, "Raspberry Pi 5 Model B Rev 1.0\0")):
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(text)
        wait = threading.Event.wait
        for change in (contextlib.redirect_stdout(self.out), unittest.mock.patch.object(it, "ONEWIRE", self.onewire), unittest.mock.patch.object(it, "I2C_BUS", self.bus), unittest.mock.patch.object(it, "MODEL", self.model),
                       unittest.mock.patch.object(it, "open_io", lambda: self.io), unittest.mock.patch.object(it, "FIRST_SECONDS", 0.1),
                       unittest.mock.patch.object(threading.Event, "wait", lambda e, seconds=None: wait(e, None if seconds is None else seconds / 100))):
            change.__enter__()
            self.addCleanup(change.__exit__, None, None, None)

    def probe(self, serial, celsius):
        with contextlib.suppress(OSError):
            os.mkdir(os.path.join(self.onewire, serial))
        self.io.celsius[serial] = celsius

    def part(self, name, **settings):
        return fake(name, self.io, settings)

    def set_up(self, *given, old=None):
        left = list(given)

        def ask(question, check=lambda a: a):
            while True:
                if not left:
                    raise DeviceError("no answer to " + question)
                try:
                    return check(left.pop(0))
                except ValueError as e:
                    print(e)
        settings = it.set_up(self.folder, ask, old)
        self.assertEqual(left, [])
        if settings:
            it.check_settings(json.loads(json.dumps(settings)))
        return settings

    def source(self, settings):
        source = it.start(json.loads(json.dumps(settings)), self.folder, self.log.append)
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

    def test_thermometers(self):
        self.probe(A, 21.5)
        self.probe(B, None)  # its answer has a wrong checksum
        os.mkdir(os.path.join(self.onewire, "w1_bus_master1"))
        os.mkdir(os.path.join(self.onewire, "26-0123456789ab"))  # something else than a thermometer
        settings = self.set_up("Barrel", "Water", "")
        self.assertEqual([(d["name"], d["settings"]["serial"]) for d in settings["devices"]], [("Barrel", B), ("Water", A)])
        source, names = self.source(settings)
        self.assertEqual([(f["label"], f["unit"], f["type"], f["output"]) for f in source.found], [("Barrel temperature", "°C", "number", False), ("Water temperature", "°C", "number", False)])
        self.assertRegex(names["Water temperature"], r"^wired:ds18b20_[0-9a-f]{8}/temperature$")
        value, age = self.until(lambda: source.value(names["Water temperature"]))
        self.assertTrue(value == 21.5 and 0 <= age < 5)
        with self.assertRaises(OSError):
            time.sleep(0.3)
            source.value(names["Barrel temperature"])
        self.probe(B, 85)  # what a probe says that has lost its power
        time.sleep(0.5)
        self.assertRaises(OSError, source.value, names["Barrel temperature"])
        self.assertTrue(any("loss of power" in line and "Barrel" in line for line in self.log), self.log)
        self.probe(B, 4.25)
        self.assertEqual(self.until(lambda: source.value(names["Barrel temperature"]))[0], 4.25)
        # Again: one is forgotten, and the other keeps its name for the hub. The forgotten one is offered as a new one.
        again = self.set_up("1", "Pond", "", old=settings)
        self.assertEqual([d["name"] for d in again["devices"]], ["Water", "Pond"])
        self.assertEqual(again["devices"][0], settings["devices"][1])
        self.assertNotEqual(again["devices"][1]["id"], settings["devices"][0]["id"])
        self.assertIsNone(self.set_up("all", "", "", "", old=again))

    def test_parts_on_i2c(self):
        air, co2 = self.part("sht31", address=68), self.part("scd4x", altitude=0)
        self.part("ina219", address=0x41, shunt_ohms=0.1)
        self.assertEqual(self.io.parts.keys(), {68, 98, 0x41})
        with unittest.mock.patch.object(it, "FIRST_SECONDS", 12):
            settings = self.set_up("2", "", "yes", "Shed", "3", "", "yes", "Room", "4", "0x41", "", "yes", "Panel", "")
        self.assertEqual([(d["driver"], d["settings"]) for d in settings["devices"]], [("sht31", {"address": 68}), ("scd4x", {"altitude": 0}), ("ina219", {"address": 0x41, "shunt_ohms": 0.1})])
        source, names = self.source(settings)
        self.assertEqual(len(names), 8)
        air.set("temperature", 30)
        value, age = self.until(lambda: source.value(names["Shed Air temperature"]))
        self.assertTrue(abs(value - 30) < 0.01 and age < 5, (value, age))
        self.until(lambda: source.value(names["Room Carbon dioxide"]))
        del co2, self.io.parts[68]
        self.assertTrue(self.until(lambda: any("Shed" in line for line in self.log), bool))

    def test_nothing_is_written_to_a_part_that_nobody_named(self):
        written = []

        class Other:
            def write(self, data):
                written.append(data)

            def read(self, length):
                return bytes(length)
        for address in range(3, 120):
            self.io.parts[address] = Other()
        self.probe(A, 20)
        self.assertIsNone(self.set_up("", ""))
        self.assertIsNone(self.set_up("", "2", "", "no", ""))  # not sure which part it is
        self.assertEqual(written, [])
        self.assertIsNone(self.set_up("", "2", "", "yes", ""))  # not this sensor: its answers are not in order
        self.assertIn("Nothing was added", self.out.getvalue())
        self.assertEqual(set(written), {b"\xf3\x2d"}, "not even asked to measure")

    def test_only_drivers_that_measure(self):
        for name in it.PARTS + (it.THERMOMETER,):
            it.declaration(name)
        for name in ("relay", "template", "analog/../relay", "mqtt_switch", "level_switch", "", None):
            self.assertRaises(DeviceError, it.declaration, name)

    def test_an_address_is_used_once(self):
        self.part("sht31", address=68)
        with open(os.path.join(self.folder, "devices.json"), "w", encoding="utf-8") as fh:
            json.dump({"interface": 1, "devices": [{"id": "a", "driver": "sht31", "channels": {"temperature": "t"}}, {"id": "b", "driver": "relay", "channels": {}}]}, fh)
        self.assertIsNone(self.set_up("2", "", ""))
        self.assertIn("devices.json uses the same", self.out.getvalue())
        settings = {"devices": [{"id": "sht31_1", "driver": "sht31", "name": "Shed", "settings": {"address": 68}, "points": ["temperature"]}]}
        source, names = self.source(settings)
        self.assertEqual(names, {})
        self.assertIn("devices.json uses the same", self.log[0])
        for odd in ("[", "[]", "{}", '{"devices": 5}', '{"io": 5, "devices": []}'):
            with open(os.path.join(self.folder, "devices.json"), "w", encoding="utf-8") as fh:
                fh.write(odd)
            self.assertIn("not in order", it.used_elsewhere(self.folder)(68) or "not in order" * (odd == '{}'))

    def test_a_driver_of_their_own_in_devices_json(self):
        """Nobody but that driver knows which address its part has. It could be a board that drives pumps."""
        written, folder = [], os.path.join(self.folder, "drivers", "pump_board")
        real = os.path.join(HERE, "..", "hardware", "drivers")
        self.io.parts[64] = types.SimpleNamespace(write=written.append, read=bytes)
        os.makedirs(folder)
        for name in it.PARTS:
            shutil.copytree(os.path.join(real, name), os.path.join(self.folder, "drivers", name))
        with open(os.path.join(real, "template", "driver.json"), encoding="utf-8") as fh:
            d = json.load(fh)
        for settings, given in (({"i2c_address": {"type": "integer", "min": 1, "max": 127, "help": "a"}}, {"i2c_address": 64}), ({}, {})):
            with open(os.path.join(folder, "driver.json"), "w", encoding="utf-8") as fh:
                json.dump(dict(d, name="pump_board", uses=["i2c"], settings=settings, example=given), fh)
            with open(os.path.join(folder, "driver.py"), "w") as fh:
                fh.write("class Driver:\n    pass\n")
            with open(os.path.join(self.folder, "devices.json"), "w", encoding="utf-8") as fh:
                json.dump({"interface": 1, "devices": [{"id": "a", "driver": "pump_board", "settings": given, "channels": {}}]}, fh)
            with unittest.mock.patch.object(it, "HERE", self.folder):
                self.assertIsNone(self.set_up("4", "", "", ""))
                self.assertIn("pump_board", self.out.getvalue())
        self.assertEqual(written, [])

    def test_a_copy_on_another_computer_says_nothing(self):
        os.unlink(self.model)
        self.assertRaises(OSError, it.start, {"devices": [{"id": "sht31_1", "driver": "sht31", "name": "Shed", "settings": {"address": 68}, "points": ["temperature"]}]}, self.folder, self.log.append)

    def test_a_damaged_driver_stops_only_its_own_sensor(self):
        self.part("sht31", address=68)
        real = os.path.join(HERE, "..", "hardware", "drivers")
        for name in it.PARTS + (it.THERMOMETER,):
            shutil.copytree(os.path.join(real, name), os.path.join(self.folder, "drivers", name))
        os.unlink(os.path.join(self.folder, "drivers", "scd4x", "driver.json"))
        for name, text in (("ds18b20", "class Driver(\n"), ("bme280", "import os\nclass Driver:\n    pass\n")):
            with open(os.path.join(self.folder, "drivers", name, "driver.py"), "w") as fh:
                fh.write(text)
        self.probe(A, 20)
        with unittest.mock.patch.object(it, "HERE", self.folder):
            settings = self.set_up("1", "", "yes", "Shed", "")  # sht31 is the first one of the list now
            self.assertIn("Left out", self.out.getvalue())
            source, names = self.source(settings)
            self.until(lambda: source.value(names["Shed Air temperature"]))

    def test_programs_that_use_the_same_bus(self):
        if not eg_io.fcntl or not sys.platform.startswith("linux"):
            self.skipTest("needs Linux")
        real, sent = os.open, []
        for name, change in (("open", lambda path, flags, *more: real(self.bus if path == "/dev/i2c-1" else path, flags, *more)), ("write", lambda fd, data: sent.append(data) or len(data))):
            patch = unittest.mock.patch.object(eg_io.os, name, change)
            patch.start()
            self.addCleanup(patch.stop)
        patch = unittest.mock.patch.object(eg_io.fcntl, "ioctl", lambda *a: 0)
        patch.start()
        self.addCleanup(patch.stop)
        one, two, outputs = eg_io.PoliteIO(), eg_io.PoliteIO(), eg_io.LinuxIO()
        part = one.i2c(64)
        part.write(b"a")
        self.assertRaisesRegex(OSError, "reads this I2C address already", two.i2c, 64)
        two.i2c(65).write(b"b")  # another address is free
        one.i2c(64).write(b"c")  # and its own one, after an error
        there = outputs.i2c(64)  # one that may switch something never waits and is never refused
        self.assertRaisesRegex(OSError, "uses this I2C address", one.parts[64].write, b"d")
        there.write(b"e")
        outputs.i2c(64).write(b"f")
        there.close()
        one.parts[64].write(b"g")
        one.close()
        two.i2c(64).write(b"h")
        self.assertEqual(sent, [b"a", b"b", b"c", b"e", b"f", b"g", b"h"])
        with unittest.mock.patch.object(eg_io, "note", unittest.mock.Mock(side_effect=OSError("no locks here"))):
            outputs.i2c(64).write(b"i")

    def test_the_settings(self):
        d = {"id": "sht31_1", "driver": "sht31", "name": "Shed", "settings": {"address": 68}, "points": ["temperature"]}
        t = {"id": "ds18b20_1", "driver": "ds18b20", "name": "Water", "settings": {"serial": A}, "points": ["temperature"]}
        it.check_settings({"devices": [d, t]})
        for change in ({"driver": "relay"}, {"driver": "../x"}, {"settings": {}}, {"settings": {"address": 70}}, {"driver": "ezo_ph", "settings": {"address": 3, "water_celsius": 25}, "points": ["ph"]}, {"settings": {"address": 68, "x": 1}}, {"points": []}, {"points": ["co2"]}, {"points": [[]]}, {"name": "\u202e"}, {"id": "../a"}, {"id": "ds18b20_1"},
                       {"driver": "ds18b20", "settings": {"serial": A}}, {"driver": "ds18b20", "settings": {"serial": "../../../etc"}}, {"driver": []}):
            damaged = {"devices": [t, dict(d, **change)]}
            self.assertRaises(ValueError, it.check_settings, damaged)
            self.assertEqual(it.repair(damaged), {"devices": [t]})

    def test_other_computers(self):
        self.probe(A, 20)
        os.unlink(self.model)
        self.assertFalse(it.here())
        self.assertIsNone(self.set_up())
        self.assertEqual(self.out.getvalue(), "")  # the first start on a PC doesn't mention it
        with open(os.path.join(self.folder, "home.json"), "w") as fh:
            fh.write("{}")
        self.assertIsNone(self.set_up())
        self.assertIn("can't be wired to this computer", self.out.getvalue())

    def test_switched_off_on_the_board(self):
        os.unlink(self.bus)
        self.assertIsNone(self.set_up())
        self.assertIn("raspi-config", self.out.getvalue())
        self.probe(A, 20)
        self.assertEqual(self.set_up("Water")["devices"][0]["name"], "Water")
        self.assertIn("I2C is off", self.out.getvalue())


if __name__ == "__main__":
    unittest.main(verbosity=2)
