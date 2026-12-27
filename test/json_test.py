# SPDX-License-Identifier: AGPL-3.0-or-later
"""Devices that answer in JSON, for the program at home, with pretend devices on this computer."""
import base64
import contextlib
import io
import json
import os
import sys
import threading
import time
import types
import unittest
import unittest.mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [os.path.join(HERE, "..", "hardware"), os.path.join(HERE, "support")]
sys.dont_write_bytecode = True

import eg_json_home as it  # noqa: E402
import eg_wifi  # noqa: E402
from devices import DeviceError  # noqa: E402
from wifi_home import Web  # noqa: E402

WEATHER = {"common_list": [{"id": "0x02", "val": "5.3", "unit": "C"}, {"id": "0x07", "val": "76%"}, {"id": "0x0B", "val": "1.10 m/s"}], "wh25": [{"intemp": "21.0", "unit": "C", "inhumi": "48%", "abs": "1013.2 hPa"}]}
SOLAR = {"mac": "AA:BB:CC:00:11:22", "total": {"Power": {"v": 412.5, "u": "W", "d": 1}, "YieldDay": {"v": 1200, "u": "Wh"}}, "reachable": True, "relay": "OFF"}


class Pages(Web):
    """Answers with what is in `pages` at each address."""

    def __init__(self, **pages):
        super().__init__()
        self.pages = {"/" + k: v for k, v in pages.items()}

    def answer(self, method, path, query, body):
        return self.pages.get(path)


def answers(*given):
    """ask() of home.py, with these answers. The questions are kept in .asked."""
    left, asked = list(given), []

    def ask(question, check=lambda a: a):
        asked.append(question)
        while True:
            if not left:
                raise DeviceError("no answer")
            try:
                return check(left.pop(0))
            except ValueError as e:
                asked.append(str(e))
    ask.asked, ask.left = asked, left
    return ask


class Json(unittest.TestCase):
    def setUp(self):
        self.out = io.StringIO()
        for change in (contextlib.redirect_stdout(self.out), unittest.mock.patch.object(it, "time", types.SimpleNamespace(sleep=lambda s: None))):
            change.__enter__()
            self.addCleanup(change.__exit__, None, None, None)

    def web(self, **pages):
        web = Pages(**pages)
        self.addCleanup(web.server.server_close)
        self.addCleanup(web.server.shutdown)
        return web

    def source(self, settings):
        self.log = []
        it.check_settings(json.loads(json.dumps(settings)))
        source = it.start(json.loads(json.dumps(settings)), None, self.log.append)
        self.addCleanup(source.close)
        return source

    def value(self, source, name, good=lambda got: True):
        end = time.monotonic() + 20
        while True:
            try:
                got = source.value(name)
                if good(got):
                    return got
            except (OSError, ValueError):
                pass
            if time.monotonic() > end:
                self.fail("no reading of %s: %s" % (name, self.log))
            time.sleep(0.02)

    def refused(self, source, name, why):
        end, last = time.monotonic() + 20, None
        while time.monotonic() < end:
            try:
                source.value(name)
            except (OSError, ValueError) as e:
                last = str(e)
                if why in last:
                    return
            threading.Event().wait(0.02)
        self.fail("not refused with %r but %r" % (why, last))

    def test_the_address(self):
        self.assertEqual(it.page_from("192.168.1.50"), ("192.168.1.50", "/"))
        self.assertEqual(it.page_from("http://192.168.1.50:8080/a/b?key=1&x=y"), ("192.168.1.50:8080", "/a/b?key=1&x=y"))
        self.assertEqual(it.page_from("10.0.0.4?all"), ("10.0.0.4", "/?all"))
        for bad in ("https://192.168.1.50/x", "ftp://192.168.1.50/x", "http://8.8.8.8/x", "http://example.org/x", "http://me:pw@192.168.1.50/x", "http://192.168.1.50/x#y", "http://192.168.1.50/x y", "http://192.168.1.50/\r\nHost:x",
                    "http://192.168.1.50:0/", "http://0.0.0.0/", "http://192.168.1.50/%s" % ("x" * 600), "http://[fe80::1]/", "http://3232235826/", "http://192.168.1.50\\@8.8.8.8/", ""):
            self.assertRaises(ValueError, it.page_from, bad)
        for command in ("/relay/0?turn=on", "/cm?cmnd=Power%20On", "/rpc/Switch.Set?id=0&on=true", "/%72pc/Switch.Set", "/win&T=1", "/RESET", "/light/0", "//relay/0?turn=on", "/x/../relay/0", "/%2572elay/0", "/./cm?x", "/cs?c1=Power%20On", "/?m=1&o=1", "/valve/0?go=open", "/x\\..\\relay/0", "/?cmnd=Power"):
            with self.assertRaises(ValueError) as raised:
                it.page_from("http://192.168.1.50" + command)
            self.assertIn("can switch", str(raised.exception))
        for fine in ("/status", "/api/settings", "/lights", "/json/state", "/x?format=json&m=1"):
            it.page_from("http://192.168.1.50" + fine)

    def test_what_is_a_reading(self):
        for raw, wanted in ((5, (5, "")), (True, (True, "")), ("5.3", (5.3, "")), (" -5.3 °C", (-5.3, "°C")), ("76%", (76, "%")), ("1013.2 hPa", (1013.2, "hPa")), ("3.1 m/s", (3.1, "m/s")), ("4 m3", (4, "m3")), ("8 W/m2", (8, "W/m2")), ("ON", (True, "")), ("false", (False, "")),
                            (None, None), ("", None), ("word", None), ("2026-12-27", None), ("12:30", None), ("192.168.1.5", None), ("0x02", None), (float("nan"), None), (float("inf"), None), (10 ** 400, None), ("9" * 15, None), ("1.2.3", None), ("3 %s" % ("x" * 30), None)):
            self.assertEqual(it.value_of(raw), wanted, raw)

    def test_a_weather_station(self):
        got = {r["label"]: (r["value"], r["unit"], r["path"]) for r in it.readings(WEATHER)}
        self.assertEqual(got["common_list 0x02"], (5.3, "C", ["common_list", ["id", "0x02"], "val"]), "known by its own name, not by its place")
        self.assertEqual(got["common_list 0x07"][:2], (76, "%"))
        self.assertEqual(got["wh25 1 abs"], (1013.2, "hPa", ["wh25", 0, "abs"]))
        self.assertEqual(len(got), 6)
        turned = dict(WEATHER, common_list=WEATHER["common_list"][::-1])
        self.assertEqual(it.follow(turned, ["common_list", ["id", "0x02"], "val"]), "5.3")
        double = {"a": [{"id": 1, "val": 5}, {"id": 1, "val": 6}]}
        self.assertEqual([r["path"] for r in it.readings(double)], [["a", 0, "val"], ["a", 1, "val"]])
        for data, path in ((double, ["a", ["id", 1], "val"]), ({"a": 5}, ["a", "b"]), ({"a": []}, ["a", 0]), ([1], ["a"]), ({"0": 1}, [0]), ({}, [["id", 1]])):
            self.assertRaises(LookupError, it.follow, data, path)

    def test_odd_answers_do_no_harm(self):
        deep = []
        for _ in range(500):
            deep = [deep]
        for data in (deep, None, "x", 5, [], {}, [None] * 5000, {"x" * 5000: 1}, {"a\u202eb": 1}, {"id": 7}, [{"id": i % 3, "v": i} for i in range(5000)]):
            for r in it.readings(data):
                self.assertTrue(it.fair(r["label"], 40), r)
        self.assertEqual(len(it.readings(list(range(5000)))), it.MOST_SHOWN)
        self.assertEqual([r["label"] for r in it.readings(5)], ["Value"])

    def test_questions_names_and_readings(self):
        web = self.web(live=SOLAR)
        ask = answers("https://192.168.1.5/", "http://%s/live" % web.address, "1 4", "Roof", "Power now", "", "no", "")
        settings = it.set_up("", ask, None)
        d, = settings["devices"]
        self.assertEqual([p["label"] for p in d["points"]], ["Power now", "reachable"])
        self.assertEqual((d["who"], d["fresh"]), ([["mac"], "AA:BB:CC:00:11:22"], False))
        self.assertFalse(ask.left)
        before = len(web.asked)
        source = self.source(settings)
        found = source.results()
        self.assertEqual([(f["label"], f["unit"], f["type"], f["output"]) for f in found], [("Roof Power now", "W", "number", False), ("Roof reachable", "", "boolean", False)])
        self.assertIsNone(source.results())
        self.assertRegex(found[0]["name"], r"^json:roof_[0-9a-f]{8}/power_now_[0-9a-f]{8}$")
        self.assertEqual(len(web.asked), before, "nothing is asked before somebody wants a reading")
        self.assertEqual(self.value(source, found[0]["name"]), (412.5, None), "nobody knows its age")
        self.assertEqual(self.value(source, found[1]["name"]), (True, None))
        self.assertTrue(all(method == "GET" and path == "/live" for method, path in web.asked), web.asked)

    def test_a_device_that_measures_itself_gives_an_age(self):
        web = self.web(w=WEATHER)
        settings = it.set_up("", answers(web.address + "/w", "all", "Garden", "", "", "", "", "", "", "", "yes", ""), None)
        self.assertEqual([p["unit"] for p in settings["devices"][0]["points"]], ["C", "%", "m/s", "", "%", "hPa"])
        source = self.source(settings)
        value, age = self.value(source, source.results()[0]["name"])
        self.assertEqual(value, 5.3)
        self.assertTrue(0 <= age < 5, age)

    def test_what_means_something_else_now_is_no_reading(self):
        web = self.web(live=json.loads(json.dumps(SOLAR)))
        settings = it.set_up("", answers(web.address + "/live", "1 4", "Roof", "", "", "yes", ""), None)
        with unittest.mock.patch.object(eg_wifi, "EVERY_SECONDS", 0.02), unittest.mock.patch.object(eg_wifi, "MOST_WAIT", 0.05), unittest.mock.patch.object(eg_wifi, "GONE_SECONDS", 0.5):
            source = self.source(settings)
            power, reachable = (f["name"] for f in source.results())
            self.value(source, power)
            web.pages["/live"]["total"]["Power"]["u"] = "kW"
            self.refused(source, power, "has no")
            self.value(source, reachable)
            web.pages["/live"]["total"]["Power"].update(u="W", v="on")
            web.pages["/live"]["reachable"] = 1
            self.refused(source, power, "has no")
            self.refused(source, reachable, "has no")
            web.pages["/live"] = json.loads(json.dumps(SOLAR))
            self.value(source, power)
            web.pages["/live"]["mac"] = "AA:BB:CC:99:99:99"
            self.refused(source, power, "another device")
            web.pages["/live"] = SOLAR
            self.value(source, power)

    def test_it_follows_nothing_and_asks_nobody_else(self):
        other = self.web(x={"secret": 5})
        for page, why in (((302, {"Location": "http://%s/x" % other.address}), "points to another"), (b"<html>", "not in JSON"), (b"[" * 100000, "not in JSON"), (b" " * (eg_wifi.LARGEST + 5), "too long"),
                          ((403, {}), "password"), ((500, {}), "HTTP 500"), ({"a": "word"}, "no number")):
            web = self.web(x=page)
            self.assertIsNone(it.set_up("", answers(web.address + "/x?apikey=TOPSECRET", ""), None))
            self.assertIn(why, self.out.getvalue())
        self.assertEqual(other.asked, [])
        self.assertNotIn("TOPSECRET", self.out.getvalue())

    def test_a_slow_answer_ends(self):
        web = self.web(x={"a": 5, "b": "x" * 500})
        web.slow = 0.05
        started = time.monotonic()
        self.assertRaises(OSError, it.read, web.address, "/x", 0.5)
        self.assertLess(time.monotonic() - started, 5)

    def test_a_key_in_the_address_stays_here(self):
        page = "/x/0123456789abcdef0123?apikey=TOP%2BSECRET&n=5"
        data = {"asked": {"TOP+SECRET": 1, "0123456789abcdef0123": 2}, "key": "TOP+SECRET", "temp": 5}
        self.assertEqual([r["label"] for r in it.readings(data, page)], ["temp"])
        web = self.web(**{"x/0123456789abcdef0123": data})
        settings = it.set_up("", answers(web.address + page, "1", "Shed", "", "°C", "yes", ""), None)
        with unittest.mock.patch.object(eg_wifi, "EVERY_SECONDS", 0.02), unittest.mock.patch.object(eg_wifi, "MOST_WAIT", 0.05), unittest.mock.patch.object(eg_wifi, "GONE_SECONDS", 0.2):
            source = self.source(settings)
            name = source.results()[0]["name"]
            self.value(source, name)
            web.down = True
            self.refused(source, name, "")
            end = time.monotonic() + 20
            while not self.log and time.monotonic() < end:
                with contextlib.suppress(OSError, ValueError):
                    source.value(name)
                threading.Event().wait(0.02)
        self.assertTrue(self.log)
        for text in (json.dumps(source.found), "".join(self.log), self.out.getvalue()):
            self.assertNotIn("SECRET", text)
            self.assertNotIn("0123456789abcdef", text)

    def test_forms_of_a_key(self):
        key = "Top" + "SecretKey9"
        coded = base64.b64encode(key.encode()).decode()
        for page, texts in (("/x?apikey=" + key, (key, key.lower(), "TopSecret", "x %s x" % key.upper(), coded)), ("/x?token=a%2Bb%2Fc%3Dd", ("a+b/c=d", "a%2Bb%2Fc%3Dd", "a%2bb%2fc%3dd")),
                            ("/api/k3yk3yk3y/x", ("k3yk3yk3y",)), ("/x?password=hunter", ("hunter",)), ("/x?Zx81Zx81", ("zx81zx81",))):
            for text in texts:
                self.assertEqual([r["label"] for r in it.readings({text: 1, "a": [{"id": text, "val": 2}], "p": {"value": 5, "unit": text[:12]}, "q": {"n": 5, "unit": text[:12]}, "good": 3}, page) if text not in ("x %s x" % key.upper(), coded) or r["label"] not in ("p", "q n")], ["good"], (page, text))
        plain = it.readings({"temperature": 5, "status": 1}, "/api/v1/status?show=temperature&n=12345")
        self.assertEqual([r["label"] for r in plain], ["temperature", "status"], "a common word is no key")
        web = self.web(x={"Abcd1234": 5, "t": 6})
        it.set_up("", answers(web.address + "/x?show=Abcd1234", "", ""), None)
        self.assertIn("may be a key: 1", self.out.getvalue())

    def test_changing_keeps_names_and_never_gives_one_away(self):
        web = self.web(live=SOLAR)
        first = it.set_up("", answers(web.address + "/live", "1 3", "Roof", "Power", "Today", "yes", ""), None)
        again = it.set_up("", answers("", web.address + "/live", "3 4", "", "", "Power", "yes", ""), json.loads(json.dumps(first)))
        a, b = first["devices"][0], again["devices"][0]
        self.assertEqual((a["id"], a["name"]), (b["id"], b["name"]))
        self.assertEqual([p["label"] for p in b["points"]], ["Today", "Power"])
        self.assertEqual(b["points"][0]["key"], a["points"][1]["key"])
        # A name that was dropped goes to nothing else, not even two rounds later.
        third = it.set_up("", answers("", web.address + "/live", "3", "", "Power", "yes", ""), it.set_up("", answers("", web.address + "/live", "4", "", "", "yes", ""), again))["devices"][0]
        self.assertEqual((third["id"], len({p["key"] for d in (a, b, third) for p in d["points"]})), (a["id"], 4))
        self.assertEqual(it.set_up("", answers("", ""), again), again)
        self.assertIsNone(it.set_up("", answers("1", ""), again))
        other = it.set_up("", answers("1", web.address + "/live", "1", "Roof", "", "yes", ""), again)
        self.assertNotEqual(other["devices"][0]["id"], a["id"])

    def test_another_device_gets_names_of_its_own(self):
        web = self.web(live=SOLAR)
        first = it.set_up("", answers(web.address + "/live", "1", "Roof", "Power", "yes", ""), None)
        web.pages["/live"] = dict(SOLAR, mac="AA:BB:CC:99:99:99")
        second = it.set_up("", answers("", web.address + "/live", "1", "Garage", "Power", "yes", ""), first)["devices"]
        self.assertEqual(len(second), 1)
        self.assertNotEqual(second[0]["id"], first["devices"][0]["id"])
        self.assertNotEqual(second[0]["points"][0]["key"], first["devices"][0]["points"][0]["key"])
        self.assertIn("Another device has this address now", self.out.getvalue())

    def test_a_unit_that_changes_is_noticed_wherever_it_stands(self):
        for before, after in (({"intemp": "21.0", "unit": "C"}, {"intemp": "70.0", "unit": "F"}), ({"Value": 500, "Unit": "Wh"}, {"Value": 0.5, "Unit": "kWh"}), ({"power": 5, "UOM": "W"}, {"power": 5, "UOM": "kW"}), ({"a": "5 W"}, {"a": "5 kW"})):
            settings = it.set_up("", answers(self.web(x=before).address + "/x", "1", "Shed", "", "", "yes", "") if "unit" in before or "UOM" in before else answers(self.web(x=before).address + "/x", "1", "Shed", "", "yes", ""), None)
            page = it.Page(settings["devices"][0])
            self.assertEqual((len(page.points(before)), len(page.points(after))), (1, 0), before)
        self.assertEqual([(r["unit"], r["said"]) for r in it.readings({"Value": 500, "Unit": "Wh"}) + it.readings({"intemp": "21.0", "unit": "C"})], [("Wh", "Wh"), ("", "C")], "beside a field with a name of its own, the owner is asked for the unit")

    def test_an_odd_name_does_not_end_the_set_up(self):
        for odd in ({"": {"mac": "AA:BB:CC"}, "t": 5}, {"a\x07": {"mac": "AA:BB:CC"}, "t": 5}, {"x" * 200: {"mac": "AA:BB:CC"}, "t": 5}, {"l": [{"id": "a\x07b", "v": 1}], "t": 5}):
            settings = it.set_up("", answers(self.web(x=odd).address + "/x", "all", "Shed", "", "", "yes", ""), None)
            it.check_settings(json.loads(json.dumps(settings)))
            self.assertEqual([p["label"] for p in settings["devices"][0]["points"]], ["t"])

    def test_settings(self):
        web = self.web(live=SOLAR)
        good = it.set_up("", answers(web.address + "/live", "1", "Roof", "", "yes", ""), None)
        d, p = good["devices"][0], good["devices"][0]["points"][0]
        it.check_settings(good)
        wrong = [None, [], {"devices": 5}, {"devices": [d, d]}, {"devices": [None]}, {"devices": [dict(d, points=[])]}, {"devices": [dict(d, points=[p, p])]}, {"devices": [d] * 21}]
        wrong += [{"devices": [dict(d, **change)]} for change in ({"host": "8.8.8.8"}, {"host": "x@127.0.0.1"}, {"host": 5}, {"page": "/relay/0?turn=on"}, {"page": "x"}, {"page": "/a b"}, {"id": "../x"}, {"name": "a\x1b[2J"}, {"fresh": 1}, {"who": 5}, {"who": [["a"], None]})]
        wrong += [{"devices": [dict(d, points=[dict(p, **change)])]} for change in ({"key": "a/b"}, {"path": "x"}, {"path": [None]}, {"path": [-1]}, {"path": [["what", 1]]}, {"path": [{}]}, {"type": "text"}, {"unit": "x" * 13}, {"said": None}, {"label": ""})]
        for settings in wrong:
            self.assertRaises(ValueError, it.check_settings, settings)
        self.assertEqual(it.repair({"devices": [None, d, dict(d, id="b", host="8.8.8.8")]}), {"devices": [d]})
        self.assertIsNone(it.repair({"devices": [5]}))


if __name__ == "__main__":
    unittest.main()
