# SPDX-License-Identifier: AGPL-3.0-or-later
"""Wi-Fi devices without a server: against pretend devices on this computer only."""
import contextlib
import io
import json
import os
import stat
import sys
import tempfile
import time
import unittest
import unittest.mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "hardware"))
sys.path.insert(0, os.path.join(HERE, "support"))
sys.dont_write_bytecode = True

import eg_devices  # noqa: E402
import eg_fake  # noqa: E402
import eg_wifi  # noqa: E402
import eg_wifi_find as find  # noqa: E402
import eg_wifi_home as source  # noqa: E402
import eg_wifi_kinds  # noqa: E402
import home  # noqa: E402
import wifi_home as pretend  # noqa: E402

DRIVERS = os.path.join(HERE, "..", "hardware", "drivers")


class Base(unittest.TestCase):
    def setUp(self):
        eg_wifi.STRANGERS.clear()

    def there(self, device):
        self.addCleanup(device.close)
        return device

    def folder(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        return folder.name

    def search(self, folder, *devices, passwords=()):
        said, given = io.StringIO(), list(passwords)
        with contextlib.redirect_stdout(said), unittest.mock.patch("getpass.getpass", lambda question: given.pop(0)):
            found = find.search(folder, None, [d.address for d in devices])
        self.assertEqual(given, [])
        return found, said.getvalue()

    def one(self, device, **more):
        """What is found of one device, and its values by label."""
        found = self.search(self.folder(), device, **more)[0][0]
        web = eg_wifi.Wifi(background=False)
        web.logins = {found["id"]: ("admin", device.basic or device.digest)} if device.basic or device.digest else {}
        return found, {p["label"]: web.reading(found["kind"], device.address, found["id"], key).get() for key, p in found["points"].items()}


class Makes(Base):
    def test_shelly(self):
        found, values = self.one(self.there(pretend.Shelly()))
        self.assertEqual((found["kind"], found["id"], found["name"], found["outputs"]), ("shelly", "a8032ab12345", "Refill", {0: ""}))
        self.assertEqual({k: v for k, (v, _) in values.items()}, {"power": 0, "voltage": 230.1, "current": 0.1, "energy": 1100.5, "on": False, "temperature inside": 40.2})
        self.assertEqual(found["points"]["switch:0.energy"], {"label": "energy", "unit": "Wh", "type": "number"})

    def test_shelly_parts_and_their_age(self):
        now = time.time()
        parts = {"em:0": {"total_act_power": 900.5, "a_act_power": 300, "b_act_power": None}, "emdata:0": {"total_act": 5000}, "input:0": {"state": None}, "input:1": {"state": True},
                 "input:2": {"counts": {"total": 17}}, "temperature:100": {"tC": 5.5}, "temperature:101": {"tC": None, "errors": ["read"]}, "bthomesensor:200": {"value": 21.5, "last_updated_ts": now - 7200.5},
                 "bthomesensor:201": {"value": True, "last_update_ts": now}, "bthomesensor:202": {"value": 7}, "script:1": {"running": True}, "odd": 5}
        config = {"input:1": {"name": "Float"}, "bthomesensor:200": {"name": None, "obj_id": 69, "idx": 0, "addr": "7c:c6:b6:00:00:01"}, "bthomesensor:201": {"name": "Door", "addr": "7c:c6:b6:00:00:02"},
                  "bthomesensor:202": {"addr": "7c:c6:b6:00:00:03"}}
        found, values = self.one(self.there(pretend.Shelly(parts=parts, config=config)))
        self.assertEqual(found["outputs"], {})
        self.assertEqual({k: v[0] for k, v in values.items()}, {"power": 900.5, "phase A power": 300, "energy": 5000, "Float": True, "Input 2 count": 17, "Temperature 100": 5.5, "Bluetooth temperature": 21.5, "Door": True, "Bluetooth sensor 202": 7})
        self.assertAlmostEqual(values["Bluetooth temperature"][1], 7200, delta=5)
        self.assertLess(values["Door"][1], 5)
        self.assertIsNone(values["Bluetooth sensor 202"][1], "nobody knows when it was heard")

    def test_a_name_never_goes_to_another_sensor(self):
        """A place in a list is given out again. The hub may still have the name picked."""
        def bluetooth(addr):
            return pretend.Shelly(parts={"bthomesensor:200": {"value": 5, "last_updated_ts": time.time()}}, config={"bthomesensor:200": {"obj_id": 2, "idx": 0, "addr": addr}})

        def probes(**ids):
            return pretend.Tasmota(sensors={k.replace("_", "-"): {"Id": v, "Temperature": 5} for k, v in ids.items()})

        def keys(device):
            return set(self.one(self.there(device))[0]["points"]) - {"POWER1"}
        self.assertEqual(keys(bluetooth("7c:c6:b6:00:00:01")), {"bthome:7cc6b6000001.2.0"})
        self.assertEqual(keys(bluetooth("7C:C6:B6:00:00:02")), {"bthome:7cc6b6000002.2.0"})
        self.assertEqual(self.search(self.folder(), self.there(bluetooth(None)))[0][0]["points"], {})
        self.assertEqual(keys(probes(DS18B20="02AA")), {"DS18B20@02aa.Temperature"})
        self.assertEqual(keys(probes(DS18B20_1="01AA", DS18B20_2="02AA")), {"DS18B20@01aa.Temperature", "DS18B20@02aa.Temperature"})
        self.assertIn("ext_temperature:28aa", keys(pretend.OldShelly()))
        shelly = pretend.Shelly(parts={"temperature:100": {"tC": 5}, "temperature:101": {"tC": 6}, "temperature:0": {"tC": 7}})
        self.assertEqual(keys(shelly), {"temperature:100.value", "temperature:101.value", "temperature:0.value"}, "it does not know the question")
        shelly.addon = {"ds18b20": {"temperature:100": {"io": 0, "addr": "40:255:100:6:199:204:149:177"}}, "dht22": {}}
        self.assertEqual(keys(shelly), {"temperature@40-255-100-6-199-204-149-177.value", "temperature:101.value", "temperature:0.value"})
        shelly.addon = 503
        self.assertEqual(keys(shelly), {"temperature:0.value"}, "nobody knows now which probe is which")
        for nobody in ("00:00:00:00:00:00", "ffff", "", None):
            self.assertRaises(ValueError, eg_wifi_kinds.one, nobody)

    def test_one_that_sleeps(self):
        for power, usable in (({"battery": {"percent": 90}, "external": {"present": False}}, False), ({"battery": {"percent": 90}}, False), ({"external": {"present": True}}, True)):
            found, _ = self.search(self.folder(), self.there(pretend.Shelly(parts={"temperature:0": {"tC": 5}, "devicepower:0": power})))
            self.assertEqual("problem" not in found[0], usable, power)

    def test_old_shelly(self):
        device = self.there(pretend.OldShelly())
        found, values = self.one(device)
        self.assertEqual((found["kind"], found["name"], found["outputs"]), ("shelly1", "Cellar", {0: "Fan", 1: "Switch 1"}))
        self.assertEqual({k: v[0] for k, v in values.items()}, {"Fan on": False, "Switch 1 on": False, "Meter 0 power": 23.5, "Meter 0 energy": 20, "Input 0": True, "Input 1": False, "Temperature 0": 18.5, "Temperature inside": 51.2})
        device.mode = "roller"
        self.assertEqual(self.one(device)[0]["outputs"], {}, "its relays drive a motor")

    def test_tasmota(self):
        device = self.there(pretend.Tasmota())
        found, values = self.one(device)
        self.assertEqual((found["kind"], found["id"], found["name"], found["outputs"]), ("tasmota", "2c3ae8010203", "Heater", {1: ""}))
        self.assertEqual({k: v[0] for k, v in values.items()}, {"ENERGY Total": 3.185, "ENERGY Power 0": 5, "ENERGY Power 1": 6, "ENERGY Voltage": 221, "DS18B20 Temperature": 19.7, "LYWSD03-1c2b3c Temperature": 21.0,
                                                               "LYWSD03-1c2b3c RSSI": -70, "Switch1": False, "on": False})
        self.assertIsNone(values["LYWSD03-1c2b3c Temperature"][1])
        self.assertEqual(found["points"]["DS18B20@011.Temperature"]["unit"], "°C")
        device.closed = True
        found, said = self.search(self.folder(), device)
        self.assertIn("SetOption128 1", said)

    def test_homewizard(self):
        device = self.there(pretend.HomeWizard())
        found, values = self.one(device)
        self.assertEqual((found["kind"], found["id"], found["outputs"]), ("homewizard", "3c39e7aabbcc", {0: ""}))
        self.assertEqual({k: v[0] for k, v in values.items()}, {"Total power import": 30.5, "Power": 543.3, "Voltage": 231.5, "Total gas": 100.5, "Water meter": 7.5, "On": False})
        self.assertIsNone(values["Total gas"][1], "from a meter that reports rarely")
        device.enabled = False
        self.assertIn("turn on \"Local API\"", self.search(self.folder(), device)[1])

    def test_air(self):
        self.assertEqual({k: v[0] for k, v in self.one(self.there(pretend.Air()))[1].items()}, {"CO₂": 447, "PM2.5": 7, "Temperature": 25.87, "Humidity": 43})
        device = self.there(pretend.Awair())
        self.assertAlmostEqual(self.one(device)[1]["CO₂"][1], 5, delta=3)
        device.ago = -900
        self.assertIsNone(self.one(device)[1]["CO₂"][1], "its clock or ours is wrong")

    def test_wled(self):
        device = self.there(pretend.Wled())
        found, values = self.one(device)
        self.assertEqual((found["kind"], found["id"], found["name"], found["outputs"]), ("wled", "60019423b441", "Shelf", {}))
        self.assertEqual({k: v[0] for k, v in values.items()}, {"On": True, "Brightness": 49.8, "Current, estimated": 420, "Wi-Fi signal": 76})
        self.assertEqual({m for m, _ in device.asked}, {"GET"})
        device.power, device.on = 0, False
        values = self.one(device)[1]
        self.assertNotIn("Current, estimated", values, "0 means that it does not estimate")
        self.assertIs(values["On"][0], False)


class Asking(Base):
    def device(self, kind, web, login=None):
        return eg_wifi.Device(kind, web.address, {"shelly": "a8032ab12345", "tasmota": "2c3ae8010203", "shelly1": "98f4abb929cc"}[kind], login)

    def test_passwords(self):
        shelly, old, tasmota = self.there(pretend.Shelly()), self.there(pretend.OldShelly()), self.there(pretend.Tasmota())
        shelly.digest, old.basic, tasmota.basic = "s3cret-one", "s3cret-two", "s3cret-two"
        folder = self.folder()
        found, said = self.search(folder, shelly, old, tasmota, passwords=["wrong", "s3cret-one", "s3cret-two", "="])
        self.assertEqual([("problem" in d, d["name"]) for d in found], [(False, "Refill"), (False, "Cellar"), (False, "Heater")])
        self.assertIn("does not accept", said)
        self.assertNotIn("s3cret", said + json.dumps(found) + json.dumps([w.asked for w in (shelly, old, tasmota)]))
        self.assertNotIn("s3cret", json.dumps(shelly.sent), "a digest never has the password itself")
        path = os.path.join(folder, eg_wifi.PASSWORDS)
        self.assertEqual(eg_wifi.load_passwords(folder)["a8032ab12345"], ("admin", "s3cret-one"))
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
        before = len(shelly.asked)
        self.search(folder, shelly, old, tasmota, passwords=[""])  # only for the Tasmota, which does not say who it is
        self.assertGreater(len(shelly.asked), before)
        if os.name == "posix":
            os.chmod(path, 0o644)
            self.assertRaisesRegex(ValueError, "chmod 600", eg_wifi.load_passwords, folder)

    def test_no_password_goes_to_another_make(self):
        shelly = self.there(pretend.Shelly())
        shelly.basic = "x"  # it asks for the password itself
        with self.assertRaisesRegex(OSError, "in a way this program does not know"):
            self.device("shelly", shelly, ("admin", "s3cret")).look()
        self.assertFalse([h for _, h in shelly.sent if "Authorization" in h])

    def test_no_password_goes_to_another_device_at_the_address(self):
        for kind, right, stranger in (("shelly1", pretend.OldShelly, pretend.Shelly), ("shelly1", pretend.OldShelly, pretend.Air), ("tasmota", pretend.Tasmota, pretend.OldShelly), ("tasmota", pretend.Tasmota, pretend.Web)):
            web = self.there(stranger())
            web.basic = "other"
            device = self.device(kind, web, ("admin", "s3cret"))
            for _ in range(2):
                self.assertRaises(OSError, device.look)
            self.assertFalse([h for _, h in web.sent if "Authorization" in h], (kind, stranger))
            web = self.there(right())
            web.basic = "s3cret"
            self.assertTrue(self.device(kind, web, ("admin", "s3cret")).look())
        web = self.there(pretend.OldShelly())
        web.basic, device = "s3cret", self.device("shelly1", web, ("admin", "s3cret"))
        device.id = "ffffffffffff"
        self.assertRaisesRegex(OSError, "another device", device.look)
        self.assertFalse([h for _, h in web.sent if "Authorization" in h])
        web = self.there(pretend.Tasmota())  # this one can't say who it is before
        web.basic, device = "other", self.device("tasmota", web, ("admin", "s3cret"))
        for _ in range(3):
            self.assertRaises(OSError, device.look)
        self.assertEqual(len([h for _, h in web.sent if "Authorization" in h]), 1, "once")

    def test_a_challenge_is_used_again_until_it_wears_out(self):
        shelly = self.there(pretend.Shelly())
        shelly.digest = "pw"
        device = self.device("shelly", shelly, ("admin", "pw"))
        for _ in range(3):
            device.look()
        self.assertEqual(len(shelly.asked), 4)
        shelly.nonces.clear()
        device.look()
        self.assertEqual(len(shelly.asked), 6)
        shelly.digest = "other"
        self.assertRaisesRegex(eg_wifi.Locked, "wrong password", device.look)
        self.assertRaises(eg_wifi.Locked, self.device("shelly", shelly).look)

    def test_another_device_at_the_address(self):
        shelly = self.there(pretend.Shelly("FFFFFFFFFFF0"))
        with self.assertRaisesRegex(OSError, "another device"):
            self.device("shelly", shelly).look()
        with self.assertRaisesRegex(OSError, "another device"):
            io_ = eg_wifi.Wifi(background=False)
            io_.logins = {}
            eg_devices.driver_class("wifi_switch", self.source("wifi_switch"))(self.settings(shelly), Box(io_))
        self.assertFalse([p for _, p in shelly.asked if "Set" in p], "never switched")

    @staticmethod
    def source(name):
        with open(os.path.join(DRIVERS, name, "driver.py"), "rb") as fh:
            return fh.read()

    @staticmethod
    def settings(web):
        return {"kind": "shelly", "address": web.address, "device": "a8032ab12345", "number": 0, "back_after": 120, "safe_on": False}

    def test_bad_answers(self):
        class Bad(pretend.Web):
            reply = None

            def answer(self, *args):
                return self.reply
        web = self.there(Bad())
        for reply in ((200, b""), (200, b"["), (200, b"[" * 100_000), (200, b"[1]"), (200, b"\xff\xfe"), (200, b"{" + b" " * eg_wifi.LARGEST + b"}"), (500, {"a": 1}), {"sys": 5}, {"sys": {"mac": ["x"]}},
                      (302, {"Location": "http://%s/other" % web.address})):
            web.reply = reply
            for kind in ("shelly", "tasmota", "shelly1"):
                self.assertRaises(OSError, self.device(kind, web).look)
        self.assertFalse([p for _, p in web.asked if p == "/other"], "it follows no redirect")
        web.reply, web.slow = {"sys": {"mac": "A8032AB12345"}}, 0.4
        began = time.monotonic()
        self.assertRaises(OSError, self.device("shelly", web).look)
        self.assertLess(time.monotonic() - began, 3, "however slowly the bytes come")

    def test_odd_values_do_not_end_the_search(self):
        tasmota, old = self.there(pretend.Tasmota()), self.there(pretend.OldShelly())
        real = tasmota.answer
        tasmota.answer = lambda *a: dict(real(*a), **({"Status": {"Module": 1, "FriendlyName": []}} if "Status" in str(real(*a)) and "Status 5" not in a[2].values() else {}))
        status = old.answer("GET", "/status", {}, None)
        status["meters"][0]["total"] = 10 ** 400
        good = old.answer
        old.answer = lambda method, path, query, body: status if path == "/status" else good(method, path, query, body)
        found, _ = self.search(self.folder(), tasmota, old, self.there(pretend.Air()))
        self.assertEqual([d["kind"] for d in found if "problem" not in d], ["airgradient"])
        self.assertEqual(len(found), 3)

    def test_addresses(self):
        self.assertEqual(eg_wifi.place("192.168.1.20"), ("192.168.1.20", 80))
        for wrong in ("8.8.8.8", "plug.local", "192.168.1.20:0", "192.168.1.20:x", "192.168.1.20:", "0.0.0.0", "255.255.255.255", "192.168.1.20/x", "", None, "192.168.1.20\r\nX: y"):
            self.assertRaises(ValueError, eg_wifi.place, wrong)
        self.assertEqual([find.addresses(a) for a in ("Yes", "", "n", "10.0.0.1, 10.0.0.2 10.0.0.1")], ["y", "n", "n", ["10.0.0.1", "10.0.0.2"]])
        self.assertRaises(ValueError, find.addresses, "maybe")

    def test_no_proxy(self):
        shelly = self.there(pretend.Shelly())
        with unittest.mock.patch.dict(os.environ, {"http_proxy": "http://127.0.0.1:9", "HTTP_PROXY": "http://127.0.0.1:9"}):
            self.device("shelly", shelly).look()


class Box:
    """What a driver gets, with the real clock."""

    def __init__(self, web):
        self.web, self.sleep, self.skip = web, time.sleep, 0

    def wifi(self):
        return eg_wifi.Claimed(self.web, lambda what: None)

    def clock_ms(self):
        return int(time.monotonic() * 1000) + self.skip


class Switching(Base):
    def plug(self, web, kind="shelly", number=0, **more):
        wifi = eg_wifi.Wifi(background=False)
        wifi.logins = {"a8032ab12345": ("admin", web.digest)} if web.digest else {}
        ids = {"shelly": "a8032ab12345", "shelly1": "98f4abb929cc", "tasmota": "2c3ae8010203", "homewizard": "3c39e7aabbcc"}
        self.box = Box(wifi)
        self.log = []
        wifi.log = self.log.append
        with open(os.path.join(DRIVERS, "wifi_switch", "driver.py"), "rb") as fh:
            driver = eg_devices.driver_class("wifi_switch", fh.read())
        return driver(dict({"kind": kind, "address": web.address, "device": ids[kind], "number": number, "back_after": 120, "safe_on": False}, **more), self.box)

    @staticmethod
    def sets(web):
        return [p.partition("?")[2] for _, p in web.asked if "Switch.Set" in p]

    def test_shelly_goes_back_by_itself_and_is_told_again(self):
        web = self.there(pretend.Shelly())
        web.digest = "pw"
        plug = self.plug(web)
        self.assertEqual(self.sets(web), ["id=0&on=false"])
        plug.write("on", True)
        self.assertEqual((plug.state(), self.sets(web)[1:]), ({"on": True}, ["id=0&on=true&toggle_after=120"]))
        self.box.skip = 29_000
        plug.state()
        self.assertEqual(len(self.sets(web)), 2)
        self.box.skip = 31_000
        plug.state()
        self.assertEqual(self.sets(web)[2:], ["id=0&on=true&toggle_after=120"])
        web.back_at = 1  # the program was away for too long
        self.assertEqual(plug.state(), {"on": False})
        self.assertEqual(self.log, [])
        self.box.skip = 90_000
        plug.state()
        self.assertEqual(len(self.sets(web)), 3, "and it is not switched on again")
        plug.write("on", True)
        plug.write("on", False)
        self.assertEqual((web.on, web.back_at), (False, None))

    def test_a_time_set_in_the_device_is_left_alone(self):
        web = self.there(pretend.Shelly())
        web.auto_off = True
        plug = self.plug(web)
        plug.write("on", True)
        self.box.skip = 100_000
        plug.state()
        self.assertEqual(self.sets(web), ["id=0&on=false", "id=0&on=true"])
        self.assertIn("its own time limit counts", self.log[0])
        web.auto_off = None
        plug.safe()
        self.assertRaises(OSError, plug.write, "on", True)
        self.assertFalse(web.on, "unclear, so not on")
        web.auto_off = False  # it is set while the plug is on
        plug.write("on", True)
        web.auto_off, before = True, len(self.sets(web))
        for self.box.skip in (200_000, 300_000):
            plug.state()
        self.assertEqual(len(self.sets(web)), before, "its time is not started anew")
        old = self.there(pretend.OldShelly())
        for auto, last in ((0.0, "turn=on&timer=120"), (30.0, "turn=on")):
            old.auto_off = auto
            self.plug(old, "shelly1").write("on", True)
            self.assertEqual([p.partition("?")[2] for _, p in old.asked if p.startswith("/relay")][-1], last)

    def test_a_timer_that_would_switch_it_on_again(self):
        web = self.there(pretend.Shelly())
        plug = self.plug(web)
        web.keeps_timer = True
        plug.write("on", True)
        self.assertRaisesRegex(OSError, "will switch it on again", plug.safe)
        self.assertFalse(web.on)

    def test_its_button(self):
        web = self.there(pretend.Shelly())
        plug = self.plug(web)
        self.assertEqual(plug.state(), {"on": False})
        web.on = True
        self.assertRaisesRegex(OSError, "switched back", plug.state)
        self.assertEqual((web.on, plug.state()), (False, {"on": False}))
        plug.write("on", True)
        plug.state()
        web.on = web.back_at = False
        self.assertEqual(plug.state(), {"on": False})
        web.on = True
        self.assertRaisesRegex(OSError, "switched back", plug.state)

    def test_safe_wins_against_telling_it_again(self):
        web = self.there(pretend.Shelly())
        plug = self.plug(web)
        plug.write("on", True)
        self.box.skip = 40_000
        kind, late = plug.plug.device.kind, []
        switch = kind.switch

        def slow(ask, n, on, seconds=0):
            if seconds and not late:  # safe() runs while "on" is on its way again
                late.append(on)
                plug.safe()
            return switch(ask, n, on, seconds)
        with unittest.mock.patch.object(kind, "switch", slow):
            plug.state()
        self.assertEqual((late, web.on), ([True], False))

    def test_a_refused_password_is_not_sent_at_every_try(self):
        """A driver that could not start is made anew at each try to make it safe."""
        web = self.there(pretend.Tasmota())
        web.basic, now = "other", [eg_wifi.clock()]
        wifi = eg_wifi.Wifi(background=False, clock=lambda: now[0])
        wifi.logins = {"2c3ae8010203": ("admin", "s3cret")}
        with open(os.path.join(DRIVERS, "wifi_switch", "driver.py"), "rb") as fh:
            driver = eg_devices.driver_class("wifi_switch", fh.read())
        settings = {"kind": "tasmota", "address": web.address, "device": "2c3ae8010203", "number": 1, "back_after": 120, "safe_on": False}
        for more, expected in ((0, 1), (3500, 1), (200, 2)):
            now[0] += more
            for _ in range(3):
                self.assertRaises(OSError, driver, settings, Box(wifi))
            self.assertEqual(len([h for _, h in web.sent if "Authorization" in h]), expected)

    def test_its_button_while_it_is_told_again(self):
        web = self.there(pretend.Shelly())
        plug = self.plug(web)
        plug.write("on", True)
        self.box.skip = 40_000
        kind = plug.plug.device.kind
        limited = kind.limited

        def pressed(*args):
            web.on = False
            return limited(*args)
        with unittest.mock.patch.object(kind, "limited", pressed):
            plug.state()
        self.assertEqual((web.on, plug.timed), (False, True))
        web.on, web.back_at = True, None  # and pressed again: from now on it has its time once more
        plug.state()
        self.assertTrue(web.back_at)
        web.on = False
        self.assertEqual(plug.state(), {"on": False})

    def test_safe_state_on(self):
        web = self.there(pretend.Shelly())
        plug = self.plug(web, safe_on=True)
        plug.write("on", False)
        plug.state()
        self.assertEqual(self.sets(web), ["id=0&on=true", "id=0&on=false&toggle_after=120"])
        web.back_at = 1
        self.assertEqual(plug.state(), {"on": True})
        tasmota = self.there(pretend.Tasmota())
        tasmota.pulse = 150  # it would not stay on
        self.assertRaisesRegex(OSError, "PulseTime", self.plug, tasmota, "tasmota", 1, safe_on=True)

    def test_tasmota(self):
        web = self.there(pretend.Tasmota())
        plug = self.plug(web, "tasmota", 1)
        plug.write("on", True)
        self.assertEqual([c for c in web.commands if "Power" in c], ["Power1 0", "TimedPower1 120000,1"])
        self.assertTrue(plug.timed)
        for old, pulse in ((True, 0), (False, 150)):
            web.old, web.pulse = old, pulse
            plug.write("on", True)
            self.assertEqual((web.on, plug.timed, web.commands[-2]), (True, False, "Power1 1"))
            plug.safe()
        web.start = 5
        self.assertRaisesRegex(OSError, "PowerOnState 5", plug.safe)
        self.assertEqual((web.on, self.search(self.folder(), web)[0][0]["outputs"]), (False, {}))

    def test_slow_devices_are_made_safe_in_time(self):
        web = self.there(pretend.HomeWizard())
        web.late = 3  # its readings are slow, and nobody needs them for that
        plug = self.plug(web, "homewizard")
        web.on, before, began = True, len(web.asked), time.monotonic()
        plug.safe()
        self.assertEqual((plug.state(), web.on), ({"on": False}, False))
        self.assertLess(time.monotonic() - began, 2)
        self.assertEqual(len(web.asked) - before, 5, "each question may take a while")

    def test_homewizard(self):
        web = self.there(pretend.HomeWizard())
        plug = self.plug(web, "homewizard")
        plug.write("on", True)
        self.assertEqual((web.on, plug.state(), plug.timed), (True, {"on": True}, False))
        self.assertIn("can't go back by itself", self.log[0])

    def test_a_plug_that_does_not_switch_or_answer(self):
        web = self.there(pretend.HomeWizard())
        plug = self.plug(web, "homewizard")
        with unittest.mock.patch.object(eg_wifi.KINDS["homewizard"], "switch", lambda *a: False):
            self.assertRaisesRegex(OSError, "did not switch", plug.write, "on", True)
        plug.confirmed, web.down = None, True
        for call in (plug.state, plug.safe, lambda: plug.write("on", True)):
            self.assertRaises(OSError, call)

    def test_one_switch_for_one_driver(self):
        io_, taken = eg_fake.FakeIO(), {}
        for owner, ok in (("a", True), ("b", False)):
            box = eg_devices.DeviceIO(io_, owner, {"uses": ["wifi"], "name": "x"}, taken)
            call = lambda: box.wifi().output("shelly", "192.168.1.20", "a8032ab12345", 0)  # noqa: E731, B023
            call() if ok else self.assertRaisesRegex(eg_devices.DeviceError, "already used by a", call)


class AtHome(Base):
    def settings(self, folder, *devices, old=None, **more):
        with contextlib.redirect_stdout(io.StringIO()), unittest.mock.patch("getpass.getpass", lambda question: "pw"):
            made = source.set_up(folder, lambda question, check: check(" ".join(d.address for d in devices) or "no"), old)
        return made

    def test_the_unit_stays_when_the_owner_changes_it_in_the_device(self):
        tasmota, folder = self.there(pretend.Tasmota()), self.folder()
        tasmota.sensors.update({"BME280": {"Pressure": 1013.2, "SeaPressure": 1013.2, "Humidity": 50}, "ANALOG": {"Temperature1": 20}, "MLX90614": {"OBJTMP": 36}, "PressureUnit": "hPa"})
        made = self.settings(folder, tasmota)
        self.assertEqual(json.loads(json.dumps(made)), made, "kept as JSON")
        it = source.start(made, folder, print)
        self.addCleanup(it.close)
        it.wifi.background = False
        names = {f["name"].rpartition("/")[2]: f for f in it.results()}
        expected = {"BME280.Pressure": (1013.2, "hPa"), "BME280.SeaPressure": (1013.2, "hPa"), "ANALOG.Temperature1": (20, "°C"), "MLX90614.OBJTMP": (36, "°C"), "DS18B20@011.Temperature": (19.7, "°C")}
        for values, units in (({}, {}), ({"BME280": {"Pressure": 759.96, "SeaPressure": 759.96, "Humidity": 50}, "ANALOG": {"Temperature1": 68}, "DS18B20": {"Id": "011", "Temperature": 67.46}}, {"TempUnit": "F", "PressureUnit": "mmHg"}), ({}, {"PressureUnit": "мм рт.ст."})):
            tasmota.sensors.update(values, **units)
            for key, (value, unit) in expected.items():
                self.assertEqual(names[key]["unit"], unit)
                self.assertAlmostEqual(it.value(names[key]["name"])[0], value, delta=0.02 if unit == "°C" else 0.1)
        tasmota.sensors["MLX90614"]["OBJTMP"] = -999
        self.assertRaises(ValueError, it.value, names["MLX90614.OBJTMP"]["name"])
        tasmota.sensors["TempUnit"] = "K"
        self.assertRaises(ValueError, it.value, names["ANALOG.Temperature1"]["name"])

    def test_a_silent_sensor_is_not_forgotten(self):
        tasmota, folder = self.there(pretend.Tasmota()), self.folder()
        first = self.settings(folder, tasmota)
        tasmota.sensors["DS18B20"]["Temperature"] = None
        tasmota.sensors["ENERGY"]["Power"] = [1, 2, 3]
        points = self.settings(folder, tasmota, old=first)["devices"][0]["points"]
        self.assertIn("DS18B20@011.Temperature", points)
        self.assertIn("ENERGY.Power:2", points)

    def test_a_damaged_passwords_file_does_not_end_the_questions(self):
        folder, old = self.folder(), {"devices": []}
        with open(os.path.join(folder, "wifi-passwords.json"), "w", encoding="utf-8") as fh:
            fh.write("{")
        said = io.StringIO()
        with contextlib.redirect_stdout(said):
            self.assertIs(source.set_up(folder, lambda question, check: check(self.there(pretend.Air()).address), old), old)
        self.assertIn("not in order", said.getvalue())

    def test_only_picked_readings(self):
        shelly, folder = self.there(pretend.Shelly()), self.folder()
        shelly.digest = "pw"
        made = json.loads(json.dumps(self.settings(folder, shelly)))
        source.check_settings(made)
        self.assertNotIn("pw", json.dumps(made))
        log = []
        it = home.Home(True, log.append)
        it.sources["wifi"] = source.start(made, folder, log.append)
        self.addCleanup(it.sources["wifi"].close)
        asked = len(shelly.asked)
        out = it.outgoing()
        self.assertIn({"name": "wifi:a8032ab12345/switch:0.power", "label": "Refill power", "unit": "W", "type": "number", "device": "Refill"}, [dict(f, name=f["name"].replace("apower", "power")) for f in out["found"]])
        it.incoming({"picked": ["wifi:a8032ab12345/switch:0.voltage", "wifi:a8032ab12345/switch:0.on"]}, out)
        self.assertEqual(len(shelly.asked), asked, "nothing is asked before a reading is wanted")
        began = time.monotonic()
        it.outgoing()
        self.assertLess(time.monotonic() - began, 0.5, "it never waits for a device")
        for _ in range(100):
            got = it.outgoing()
            if got.get("readings"):
                break
            time.sleep(0.05)
        self.assertEqual(got, {"readings": {"wifi:a8032ab12345/switch:0.voltage": 230.1, "wifi:a8032ab12345/switch:0.on": False}})
        self.assertFalse([p for _, p in shelly.asked if "Set" in p])

    def test_a_silent_device(self):
        now = [1000.0]
        watch = eg_wifi.Watch(eg_wifi.Device("shelly", "192.168.1.20", "a8032ab12345", clock=lambda: now[0]), print, True, None)
        watch.thread, watch.seen, watch.problem = True, ({"x": ("X", "", 5, 0), "old": ("O", "", 6, None), "bad": ("B", "", None, 0)}, 1000.0), "it is away"
        now[0] += 20
        self.assertEqual([eg_wifi.Reading(watch, key).get() for key in ("x", "old")], [(5, 20), (6, None)])
        self.assertRaises(ValueError, eg_wifi.Reading(watch, "bad").get)
        self.assertRaisesRegex(OSError, "nobody knows", eg_wifi.Reading(watch, "old", 100).recent)
        self.assertRaisesRegex(OSError, "20 seconds", eg_wifi.Reading(watch, "x", 10).recent)
        now[0] += 20
        self.assertRaisesRegex(OSError, "away", eg_wifi.Reading(watch, "x").get)

    def test_looking_again_keeps_what_is_away(self):
        shelly, air, folder = self.there(pretend.Shelly()), self.there(pretend.Air()), self.folder()
        first = self.settings(folder, shelly, air)
        air.down = True
        self.assertEqual(sorted(d["id"] for d in self.settings(folder, shelly, air, old=first)["devices"]), ["a8032ab12345", "ecda3b1eaaaf"])
        self.assertIs(self.settings(folder, old=first), first, "no means that nothing changes")

    def test_settings_with_mistakes(self):
        good = {"kind": "shelly", "address": "192.168.1.20", "id": "a8032ab12345", "name": "x", "points": {"a": {"label": "", "unit": "", "type": "number"}}}
        source.check_settings({"devices": [good]})
        for bad in (None, {}, {"devices": 5}, {"devices": [5]}, {"devices": [dict(good, kind="x")]}, {"devices": [dict(good, address="8.8.8.8")]}, {"devices": [dict(good, points=[])]},
                    {"devices": [dict(good, points={"a": {"label": 5, "unit": "", "type": "number"}})]}, {"devices": [good] * 61}):
            self.assertRaises(ValueError, source.check_settings, bad)
        self.assertEqual(source.repair({"devices": [5, dict(good, kind="x"), good, dict(good, points=5)]}), {"devices": [good]})
        self.assertIsNone(source.repair({"devices": [5]}))


class Looking(Base):
    def test_a_whole_network(self):
        """Gently: each address once, few at a time."""
        import ipaddress
        now, most, tried = [0], [0], []

        def is_open(address):
            now[0] += 1
            most[0] = max(most[0], now[0])
            time.sleep(0.002)
            now[0] -= 1
            tried.append(address)
            return address.endswith((".20", ".30"))
        with unittest.mock.patch.object(find, "own_network", lambda: ipaddress.ip_network("192.168.1.0/24")), unittest.mock.patch.object(find, "is_open", is_open), \
                unittest.mock.patch.object(find, "identify", lambda a: {"kind": "shelly", "address": a, "id": None, "name": "Plug \x1b[2J", "locked": False, "problem": "why"} if a.endswith("20") else None), \
                contextlib.redirect_stdout(io.StringIO()) as said:
            found = find.search(self.folder(), lambda question, check: check("yes"))
        self.assertEqual((len(tried), len(set(tried)), len(found)), (254, 254, 1))
        self.assertLessEqual(most[0], find.AT_ONCE)
        self.assertNotIn("\x1b", said.getvalue())

    def test_a_yes_without_a_network_is_asked_again(self):
        def ask(question, check):
            self.assertRaisesRegex(ValueError, "not known", check, "yes")
            return check("no")
        with unittest.mock.patch.object(find, "own_network", lambda: None), contextlib.redirect_stdout(io.StringIO()):
            self.assertIsNone(find.search(self.folder(), ask))

    def test_a_damaged_passwords_file_stops_only_wifi(self):
        folder, said = self.folder(), []
        with open(os.path.join(folder, "wifi-passwords.json"), "w", encoding="utf-8") as fh:
            fh.write("{")
        point = {"label": "Power", "unit": "W", "type": "number"}
        got = source.start({"devices": [{"kind": "shelly", "address": "127.0.0.1", "id": "x", "name": "Plug", "points": {"power": point}}]}, folder, said.append)
        self.addCleanup(got.close)
        self.assertIn("not in order", said[0])
        self.assertEqual(len(got.results()), 1)
        self.assertRaisesRegex(ValueError, "not in order", got.value, "wifi:x/power")

    def test_other_things_in_the_network(self):
        class Router(pretend.Web):
            basic = "x"

        class Page(pretend.Web):
            def answer(self, *args):
                return 200, b"<html>hello</html>"
        for web in (self.there(Router()), self.there(Page())):
            self.assertEqual(self.search(self.folder(), web)[0], [])
            self.assertLess(len(web.asked), 10)
            self.assertFalse([h for _, h in web.sent if "Authorization" in h])
            self.assertEqual({m for m, _ in web.asked}, {"GET"})

    def test_every_offer_fits_its_driver(self):
        webs = [self.there(d()) for d in (pretend.Shelly, pretend.OldShelly, pretend.Tasmota, pretend.HomeWizard, pretend.Air, pretend.Awair, pretend.Wled)]
        offers = find.offers(self.search(self.folder(), *webs)[0])
        self.assertGreater(len(offers), 25)
        for f in offers:
            with open(os.path.join(DRIVERS, f["driver"], "driver.json"), encoding="utf-8") as fh:
                declared = json.load(fh)
            eg_devices.fill_settings(declared, f["settings"], "test")
            self.assertIn(f["point"], declared["points"])


if __name__ == "__main__":
    unittest.main()
