# SPDX-License-Identifier: AGPL-3.0-or-later
"""The place in home.py where sources other than MQTT plug in, with a pretend source."""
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
sys.path.insert(0, os.path.join(HERE, "..", "hardware"))
sys.dont_write_bytecode = True

import eg_homeassistant  # noqa: E402
import eg_wifi_home  # noqa: E402
import home  # noqa: E402


class Pretend:
    def __init__(self, **values):
        self.values, self.news = values, True

    def results(self):
        news, self.news = self.news, False
        return [{"name": name, "label": name, "unit": "W", "type": "boolean" if isinstance(v[0], bool) else "number", "output": False} for name, v in self.values.items()] if news else None

    def value(self, name):
        return self.values[name]


class Sources(unittest.TestCase):
    def made(self, **sources):
        self.log = []
        it = home.Home(True, self.log.append)
        it.sources = sources
        return it

    def names(self, it):
        it.looked, it.confirmed, it.sent_at, it.turn = 0, None, None, True
        return [f["name"] for f in it.outgoing()["found"]]

    def test_readings_go_out_with_their_age(self):
        it = self.made(a=Pretend(**{"a:new": (5, 0.4), "a:old": (6, 75.9), "a:who": (7, None), "a:on": (True, 0), "a:odd": (float("nan"), 0), "a:word": ("x", 0), "a:later": (5, -3), "a:when": (5, "3")}))
        self.assertEqual(len(self.names(it)), 8)
        self.assertEqual(it.outgoing(), {"readings": {}}, "none before it is picked")
        it.incoming({"picked": list(it.offered)}, {})
        self.assertEqual(it.outgoing(), {"readings": {"a:new": 5, "a:old": [6, 75], "a:who": [7, None], "a:on": True}})

    def test_one_that_fails_hides_no_other(self):
        bad = unittest.mock.Mock(results=unittest.mock.Mock(side_effect=RuntimeError("broken\x1b[2J")))
        good = Pretend(**{"good:x": (1, 0), "elsewhere": (2, 0)})
        it = self.made(bad=bad, good=good)
        self.assertEqual(self.names(it), ["good:x"], "and a name of another source is not taken")
        self.assertIn("bad: broken?[2J", self.log[0])
        self.assertEqual(self.names(it), ["good:x"], "nothing new, so the list stays")
        good.values, good.news = {}, True
        self.assertEqual(self.names(it), [])

    def test_the_hub_hears_that_the_last_source_was_removed(self):
        for source in home.SOURCES:
            with self.subTest(source.KEY), tempfile.TemporaryDirectory() as folder, unittest.mock.patch.object(home.eg_node, "main", lambda: 0), \
                    unittest.mock.patch.object(home.eg_node.Node, "extra", None), unittest.mock.patch.object(sys, "argv", ["home.py"]), \
                    unittest.mock.patch.multiple(home.eg_node, read_sensors=dict, apply_command=None, fail_safe=None), contextlib.redirect_stdout(io.StringIO()):
                settings = {"mqtt": None, "share": True, source.KEY: {"devices": []}}
                with unittest.mock.patch.object(source, "set_up", lambda folder, ask, old: None):
                    home.set_up_more(settings, folder, source.KEY)
                it = home.Home(settings["share"], lambda line: None)
                home.run(it, settings, folder, "", os.path.join(folder, "devices.json"), types.SimpleNamespace(interval=2))
                self.assertEqual(it.sources, {})
                self.assertEqual(it.outgoing(), {"readings": {}}, "not at once: after a start, that often means that nothing was heard yet")
                it.started -= home.EMPTY_SECONDS
                sent = it.outgoing()
                self.assertEqual(sent, {"found": []})
                it.incoming({"picked": ["%s:x" % source.KEY]}, sent)
                self.assertEqual([it.outgoing() for _ in range(3)], [{"readings": {}}] * 3, "said once")

    def test_sources_share_the_list(self):
        many = {k: Pretend(**{"%s:%03d" % (k, i): (i, 0) for i in range(n)}) for k, n in (("a", 300), ("b", 20), ("modbus", 300))}
        it = self.made(**many)
        self.names(it)
        self.assertEqual(self.log, [], "the hub has not said yet what comes first")
        it.incoming({"picked": ["modbus:299", "modbus:298"]}, {})
        names = self.names(it)
        self.log = [line for line in self.log if "now sending" not in line]
        self.assertEqual({k: sum(n.startswith(k + ":") for n in names) for k in many}, {"a": 89, "b": 20, "modbus": 91}, "what b doesn't need goes to the others")
        self.assertEqual(set(names[:2]), set(it.picked), "what was picked is never left out")
        self.assertEqual(len(self.log), 2, "one line for each source that didn't fit")
        self.assertIn("Left out from modbus: modbus:089, modbus:090, modbus:091 and 206 more. To make room, start this program once with --add modbus", self.log[1])
        self.assertNotIn("devices.json", "".join(self.log))
        it.offer(it.found)
        self.assertEqual(len(self.log), 2, "said once")

    def test_what_was_picked_is_read_also_if_the_list_is_full(self):
        label = "\u0416" * 60
        many = Pretend(**{"a:%03d" % i: (i, 0) for i in range(80)})
        it = self.made(a=many)
        results = many.results
        many.results = lambda: [dict(f, label=label) for f in results() or []] or None
        self.assertLess(len(self.names(it)), 80)
        it.incoming({"picked": ["a:%03d" % i for i in range(80)]}, {})
        it.confirmed, it.turn = [it.public(f) for f in it.offered.values()], True
        self.assertEqual(len(it.outgoing()["readings"]), 80)
        self.assertFalse(it.rest)
        long = ["a:" + "\u0416" * 115 + "%03d" % i for i in range(80)]
        many.values, many.news = {name: (1, 0) for name in long}, True
        it.incoming({"picked": long}, {})
        self.names(it)
        it.confirmed, it.turn = [it.public(f) for f in it.offered.values()], True
        sent = [it.outgoing()["readings"] for _ in range(5)]
        self.assertLess(max(len(json.dumps(r)) for r in sent), 21 * 1024, "and a message never gets too long for the hub")
        self.assertEqual({name for r in sent for name in r}, set(long), "so they take turns")

    def test_a_long_label_leaves_room_for_the_others(self):
        bad, good = Pretend(**{"bad:x": (1, 0)}), Pretend(**{"good:x": (1, 0)})
        results = bad.results
        bad.results = lambda: [dict(f, label="x" * 25_000, unit="y" * 25_000) for f in results() or []] or None
        it = self.made(bad=bad, good=good)
        self.assertEqual(self.names(it), ["bad:x", "good:x"])
        self.assertEqual((len(it.offered["bad:x"]["label"]), len(it.offered["bad:x"]["unit"])), (60, 12))

    def test_only_numbers_count_as_numbers(self):
        it = self.made(a=Pretend(**{"a:x": (1, 0)}))
        self.names(it)
        for wrong in (True, "5", b"7", None):
            it.sources["a"].values["a:x"] = (wrong, 0)
            self.assertRaises(ValueError, it.value, "a:x")

    def test_one_that_does_not_start_stops_no_other(self):
        closed = []
        def start(settings, folder, log):
            if settings == "bad":
                raise RuntimeError("broken")
            return types.SimpleNamespace(close=lambda: closed.append(settings))
        sources = [types.SimpleNamespace(KEY=k, TITLE=k, MORE="", check_settings=lambda v: None, start=start) for k in ("one", "two")]
        with tempfile.TemporaryDirectory() as folder, unittest.mock.patch.multiple(home, SOURCES=sources), unittest.mock.patch.object(home.eg_node, "main", return_value=0) as main, \
                unittest.mock.patch.multiple(home.eg_node, read_sensors=None, apply_command=None, fail_safe=None, log=lambda line: self.log.append(line)), \
                unittest.mock.patch.object(home.eg_node.Node, "extra", None), unittest.mock.patch.object(sys, "argv", ["home.py"]), contextlib.redirect_stdout(io.StringIO()):
            self.log = []
            for name, text in (("node.env", ""), ("home.json", json.dumps({"mqtt": None, "share": True, "one": "bad", "two": "good"}))):
                with open(os.path.join(folder, name), "w", encoding="utf-8") as fh:
                    fh.write(text)
            args = types.SimpleNamespace(folder=folder, hub=None, code=None, add=None, interval=2.0)
            home.start(args)
            self.assertEqual((main.call_count, closed, self.log), (1, ["good"], ["[home] one did not start: broken"]))
            # Damaged settings stop no other either, and are asked for again.
            sources[0].check_settings, self.log[:] = unittest.mock.Mock(side_effect=ValueError("odd")), []
            home.start(args)
            self.assertEqual((main.call_count, closed, self.log), (2, ["good"] * 2, ["[home] one is left out: odd. Answer its questions again with --add one"]))
            sources[0].set_up = unittest.mock.Mock(return_value=None)
            home.start(types.SimpleNamespace(**dict(vars(args), add="one")))
            self.assertIsNone(sources[0].set_up.call_args[0][2])
            sources[0].check_settings, sources[0].repair = unittest.mock.Mock(side_effect=[ValueError("odd"), None]), lambda kept: "mended"
            self.assertEqual(home.in_order(sources[0], {"one": "bad"}), "mended")
            self.assertIn("one is left out in part: odd", self.log[-1])
            # Sources are closed also if the program can't start, and one that hangs doesn't hold it up.
            waiting = threading.Event()
            self.addCleanup(waiting.set)
            sources[0].check_settings, sources[0].start = lambda v: None, lambda *a: types.SimpleNamespace(close=waiting.wait)
            with open(os.path.join(folder, "home.json"), "w", encoding="utf-8") as fh:
                json.dump({"mqtt": {"host": "127.0.0.1", "password_file": "missing.txt", "username": "u"}, "share": True, "one": 1, "two": "good"}, fh)
            before = len(closed)
            with unittest.mock.patch.object(home, "CLOSE_SECONDS", 0.2):
                self.assertRaises((OSError, ValueError), home.start, args)
            self.assertEqual(len(closed), before + 1)

    def test_what_is_not_described_in_full_is_left_out(self):
        good, odd = Pretend(**{"good:x": (1, 0)}), unittest.mock.Mock()
        whole = {"name": "odd:x", "label": "x", "unit": "W", "type": "number", "output": False}
        for wrong in ({k: v for k, v in whole.items() if k != "output"}, dict(whole, output=True), dict(whole, unit=None), dict(whole, type="text"), dict(whole, name="odd:" + "x" * 120), dict(whole, name="odd:" + "\U0001F600" * 60), dict(whole, name="odd:x "), dict(whole, name="odd:\u200bx"), 5):
            good.news, odd.results.return_value = True, [wrong, dict(whole, name="odd:y")]
            it = self.made(odd=odd, good=good)
            self.assertEqual(self.names(it), ["odd:y", "good:x"])
            self.names(it)
            self.assertEqual(len(self.log), 1, "said once")

    def test_a_problem_is_said_once(self):
        odd = unittest.mock.Mock(results=unittest.mock.Mock(side_effect=RuntimeError("broken")))
        it = self.made(odd=odd)
        for _ in range(3):
            it.look()
        odd.results.side_effect, odd.results.return_value = None, []
        for _ in range(3):
            it.look()
        odd.results.return_value = None
        odd.results.side_effect = RuntimeError("broken")
        it.look()
        odd.results.side_effect = None
        it.look()
        self.assertEqual(self.log, ["[home] odd: broken", "[home] odd works again"] * 2)

    def test_one_source_may_fill_the_list(self):
        self.assertEqual(len(self.names(self.made(a=Pretend(**{"a:%d" % i: (i, 0) for i in range(300)})))), 200)

    def test_every_source_says_how_to_get_more(self):
        for source in home.SOURCES:
            self.assertGreater(len(source.MORE), 20, source.KEY)

    def test_an_error_in_one_list_hides_no_source(self):
        it = self.made(good=Pretend(**{"good:x": (1, 0)}))
        it.finder.news, it.finder.results = True, unittest.mock.Mock(side_effect=RuntimeError)
        for _ in range(3):
            self.assertEqual(self.names(it), ["good:x"])
        self.assertTrue(it.finder.news, "it is looked at again")
        self.assertEqual(self.log, ["[home] MQTT: RuntimeError"])

    def test_questions(self):
        source = types.SimpleNamespace(KEY="new", TITLE="New things", check_settings=lambda v: None, set_up=lambda folder, ask, old: {"was": old})
        with tempfile.TemporaryDirectory() as folder, unittest.mock.patch.object(home, "SOURCES", (source,)):
            for answers, expected in (("\nyes\n", {"mqtt": None, "share": True, "new": {"was": None}}), ("\nno\n", {"mqtt": None, "share": False, "new": {"was": None}})):
                with unittest.mock.patch("sys.stdin", io.StringIO(answers)), contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(home.set_up(folder), expected)
            path = os.path.join(folder, "home.json")
            for kept, wanted, new in (({}, "new", {"was": None}), ({"new": None}, "other", None), ({"new": 5}, "new", {"was": 5})):
                with open(path, "w", encoding="utf-8") as fh:
                    json.dump({"mqtt": None, "share": True, **kept}, fh)
                settings = home.read_settings(path)
                home.set_up_more(settings, folder, wanted)
                self.assertEqual(settings["new"], new)

    def test_switches_are_chosen_and_approved_here(self):
        def switch(label, topic):
            return {"label": label, "unit": "", "type": "boolean", "output": True, "driver": "mqtt_switch", "point": "on",
                    "settings": {"state": topic, "state_on": "ON", "state_off": "OFF", "command": topic + "/set", "command_on": "ON", "command_off": "OFF", "online": topic + "/there=yes"}}
        plug = {"label": "Desk lamp", "unit": "", "type": "boolean", "output": True, "driver": "wifi_switch", "point": "on", "settings": {"kind": "shelly", "address": "192.0.2.7", "device": "a8032ab12345", "number": 0}}

        def fails(settings, folder, ask):
            raise OSError("it does not answer")
        wifi, broken = types.SimpleNamespace(KEY="wifi", switches=lambda settings, folder, ask: ([plug], {})), types.SimpleNamespace(KEY="broken", switches=fails)
        settings = {"mqtt": {"host": "192.0.2.10"}, "share": True}

        def add(found, answers, settings=settings):
            said = io.StringIO()
            with unittest.mock.patch.object(home, "SOURCES", (broken, wifi, types.SimpleNamespace(KEY="old"))), unittest.mock.patch.object(home, "look_for_mqtt", lambda server, folder: found), \
                    unittest.mock.patch("sys.stdin", io.StringIO(answers)), contextlib.redirect_stdout(said):
                home.add_switches(settings, folder)
            return said.getvalue()

        def files():
            return {name: home.approved.read_file(os.path.join(folder, name)).decode() for name in sorted(os.listdir(folder))}
        with tempfile.TemporaryDirectory() as folder:
            pump, fan = switch("Pump", "a/pump"), switch("Fan", "a/fan")
            self.assertIn("broken is left out: it does not answer", add([pump], "1\n60\nno\n"))
            self.assertEqual(files(), {}, "without a yes, nothing stays")
            self.assertRaises(home.DeviceError, add, [pump], "1\n")  # the input ended
            self.assertEqual(files(), {})
            self.assertIn("Hardware tab", add([pump], "1\n60\nyes\n"))
            first = files()
            self.assertEqual(sorted(first), ["approved.json", "devices.json"])
            self.assertEqual(json.loads(first["devices.json"])["io"], {"mqtt": {"host": "192.0.2.10"}})
            # What is there already is not offered again, and stays as it is without a yes.
            said = add([pump, fan], "all\n60\nnone\nno\n")
            self.assertRegex(said, r"1  SWITCH  Fan  \[MQTT\]\n +2  SWITCH  Desk lamp  \[Wi-Fi\]")
            self.assertNotIn("SWITCH  Pump", said)
            self.assertEqual(files(), first)
            add([pump, fan], "all\n60\nnone\nyes\n")
            both = json.loads(files()["devices.json"])
            self.assertEqual([(d["id"], d["driver"]) for d in both["devices"]], [("pump", "mqtt_switch"), ("fan", "mqtt_switch"), ("desk_lamp", "wifi_switch")])
            self.assertEqual(sorted(files()), ["approved.json", "devices.json"])
            home.approved.load(home.approved.read_file(os.path.join(folder, "devices.json")), files()["approved.json"].encode(), lambda name, file: home.approved.read_files(os.path.join(home.DRIVERS, name), file)[0], home.approved.local_modules(home.DRIVERS))
            plug["settings"]["address"] = "192.0.2.8"  # the router gave it another one
            self.assertIn("No switches found that are not in devices.json already", add([pump, fan], ""))
            # One server for all: another one is not mixed in.
            before = files()
            with self.assertRaisesRegex(home.DeviceError, "other settings for"):
                add([switch("Heater", "a/heater")], "1\n60\nyes\n", {"mqtt": {"host": "192.0.2.99"}, "share": True})
            self.assertEqual(files(), before)
            # The same server, written in another way, is no other one. A password file that is missing leaves out MQTT only.
            self.assertIn("Hardware tab", add([switch("Heater", "a/heater")], "1\n60\nyes\n", {"mqtt": {"host": "192.0.2.10", "port": 1883, "tls": False}, "share": True}))
            with unittest.mock.patch.object(home, "mqtt_switches", fails):
                self.assertIn("mqtt is left out", add([], ""))

    def test_adding_switches_can_be_cut_off_at_any_moment(self):
        def switch(label):
            return {"label": label, "unit": "", "type": "boolean", "output": True, "driver": "mqtt_switch", "point": "on", "settings": {"state": "a/" + label, "command": "a/%s/set" % label, "online": "a/there=yes"}}

        def add(folder, label, answer, settle=home.settle):
            with unittest.mock.patch.object(home, "SOURCES", ()), unittest.mock.patch.object(home, "look_for_mqtt", lambda server, folder: [switch(label)]), unittest.mock.patch.object(home, "settle", settle), \
                    unittest.mock.patch("sys.stdin", io.StringIO("1\n60\n%s\n" % answer)), contextlib.redirect_stdout(io.StringIO()):
                home.add_switches({"mqtt": {"host": "192.0.2.10"}}, folder)

        def works(folder):
            """The ids of the switches that the program would start with."""
            read = home.approved.read_file
            items, _ = home.approved.load(read(os.path.join(folder, "devices.json")), read(os.path.join(folder, "approved.json")), lambda name, file: home.approved.read_files(os.path.join(home.DRIVERS, name), file)[0], home.approved.local_modules(home.DRIVERS))
            return [item["id"] for item in items]

        def cut(out):
            """The program is killed right before the end."""
        with tempfile.TemporaryDirectory() as folder:
            out = os.path.join(folder, "devices.json")
            add(folder, "pump", "yes", cut)
            home.settle(out)
            self.assertEqual(works(folder), ["pump"], "the first one")
            os.chmod(out, 0o640)
            mode = os.stat(out).st_mode
            add(folder, "fan", "no", cut)
            self.assertEqual(sorted(os.listdir(folder)), ["approved.json", "devices.json", "devices.json" + home.approved.WAITING])
            self.assertEqual(works(folder), ["pump"], "what was approved goes on")
            home.settle(out)
            self.assertEqual((sorted(os.listdir(folder)), works(folder)), (["approved.json", "devices.json"], ["pump"]))
            add(folder, "fan", "yes", cut)
            home.settle(out)
            self.assertEqual((sorted(os.listdir(folder)), works(folder)), (["approved.json", "devices.json"], ["pump", "fan"]))
            self.assertEqual(os.stat(out).st_mode, mode)
            for damaged in ("", "[]", "{}"):
                shutil.copy(out, out + home.approved.WAITING)
                with open(os.path.join(folder, "approved.json"), "w") as fh:
                    fh.write(damaged)
                home.settle(out)
                self.assertFalse(os.path.exists(out + home.approved.WAITING), damaged)

    def waiting(self, folder, yes=True):
        """A new devices.json that waits beside the old one. Returns the path of the old one."""
        out = os.path.join(folder, "devices.json")
        for path, text in ((out, "old"), (out + home.approved.WAITING, "new")):
            with open(path, "w") as fh:
                fh.write(text)
        with open(os.path.join(folder, "approved.json"), "w") as fh:
            json.dump({"devices": home.fingerprint(b"new" if yes else b"old")}, fh)
        return out

    def test_a_file_that_cannot_be_replaced_is_written_over(self):
        with tempfile.TemporaryDirectory() as folder:
            out = self.waiting(folder)
            with unittest.mock.patch("os.replace", side_effect=OSError(16, "Device or resource busy")):  # mounted into a container
                home.settle(out)
                self.assertEqual((home.approved.read_file(out), sorted(os.listdir(folder))), (b"new", ["approved.json", "devices.json"]))
                self.waiting(folder)
                with unittest.mock.patch("os.fsync", side_effect=OSError(28, "No space left on device")), self.assertRaisesRegex(home.DeviceError, "No space left.*waits in .*put that in its place"):
                    home.settle(out)
                self.assertEqual(home.approved.read_file(out + home.approved.WAITING), b"new", "the next start can do it again")
                home.settle(out)
                self.assertEqual(home.approved.read_file(out), b"new")
            self.waiting(folder, yes=False)
            with unittest.mock.patch("os.unlink", side_effect=PermissionError(13, "Permission denied")):
                home.settle(out)  # one that nobody approved is no reason not to start
            self.assertEqual(home.approved.read_file(out), b"old")

    def test_an_edit_by_the_owner_is_not_written_over(self):
        with tempfile.TemporaryDirectory() as folder:
            out = self.waiting(folder)
            waits, unlink = out + home.approved.WAITING, os.unlink
            with unittest.mock.patch("os.replace", side_effect=OSError(16, "Device or resource busy")), \
                    unittest.mock.patch("os.unlink", side_effect=lambda path: unlink(path) if not path.endswith(home.approved.WAITING) else (_ for _ in ()).throw(PermissionError(13, "Permission denied"))):
                home.settle(out)
                self.assertEqual((home.approved.read_file(out), os.path.exists(waits)), (b"new", True))
            for text, holds in ((b'{"devices": []}', b'{"devices": []}'), (b'{"devi', b"new")):  # the second one is half written
                self.waiting(folder)
                os.utime(waits, (time.time() - 100,) * 2)
                with open(out, "wb") as fh:
                    fh.write(text)
                asked = []
                with unittest.mock.patch.object(home.approved, "approve", lambda raw, *_: asked.append(raw)):
                    home.approved.command_approve(types.SimpleNamespace(config=out, drivers=home.DRIVERS))
                self.assertEqual((asked, home.approved.read_file(out), os.path.exists(waits)), ([holds], holds, False))

    def test_files_beside_devices_json(self):
        """What a start that was cut off left behind goes. The owner's own files stay."""
        with tempfile.TemporaryDirectory() as folder:
            out = os.path.join(folder, "devices.json")
            half, own = out + home.approved.WAITING + ".new", [out + ".next", out + ".old"]
            for path in (half, *own):
                open(path, "w").close()
            home.settle(out)
            self.assertTrue(os.path.exists(half), "another start may be writing it right now")
            os.utime(half, (time.time() - 100,) * 2)
            home.settle(out)
            self.assertEqual(sorted(os.listdir(folder)), sorted(os.path.basename(p) for p in own))

    def test_devices_py_ends_it_too(self):
        run = types.SimpleNamespace(drivers=home.DRIVERS, fake=False)
        with tempfile.TemporaryDirectory() as folder:
            run.config = out = self.waiting(folder)
            with unittest.mock.patch.object(home.approved, "connect", side_effect=home.DeviceError("enough")), self.assertRaisesRegex(home.DeviceError, "enough"):
                home.approved.command_run(run)
            self.assertEqual((home.approved.read_file(out), sorted(os.listdir(folder))), (b"new", ["approved.json", "devices.json"]))

    def test_a_second_start_while_the_first_asks(self):
        found = {"label": "Pump", "unit": "", "type": "boolean", "output": True, "driver": "mqtt_switch", "point": "on", "settings": {"state": "a", "command": "a/set", "online": "b=yes"}}
        with tempfile.TemporaryDirectory() as folder:
            out, approve = os.path.join(folder, "devices.json"), home.approved.approve

            def slow(*args):
                home.settle(out)  # the second one looks whether something was left
                self.assertEqual(os.listdir(folder), [])
                return approve(*args)
            with unittest.mock.patch.object(home, "SOURCES", ()), unittest.mock.patch.object(home, "look_for_mqtt", lambda server, folder: [found]), unittest.mock.patch.object(home.approved, "approve", slow), \
                    unittest.mock.patch("sys.stdin", io.StringIO("1\n60\nyes\n")), contextlib.redirect_stdout(io.StringIO()):
                home.add_switches({"mqtt": {"host": "192.0.2.10"}}, folder)
            self.assertEqual(sorted(os.listdir(folder)), ["approved.json", "devices.json"])
            read = home.approved.read_file
            self.assertEqual(json.loads(read(os.path.join(folder, "approved.json")))["devices"], home.fingerprint(read(out)))

    @unittest.skipIf(os.name == "nt", "links need more rights there")
    def test_devices_json_can_be_a_link(self):
        with tempfile.TemporaryDirectory() as folder, tempfile.TemporaryDirectory() as other:
            out, real = os.path.join(folder, "devices.json"), os.path.join(other, "mine.json")
            os.symlink(real, out)
            with open(real, "w") as fh:
                fh.write("old")
            for approved, holds in (("new", "new"), ("else", "old")):
                with open(real, "w") as fh:
                    fh.write("old")
                with open(home.waiting_for(out), "w") as fh:
                    fh.write("new")
                with open(os.path.join(folder, "approved.json"), "w") as fh:
                    json.dump({"devices": home.fingerprint(approved.encode())}, fh)
                home.settle(out)
                self.assertEqual((home.approved.read_file(real).decode(), os.path.islink(out), os.listdir(other)), (holds, True, ["mine.json"]))

    @unittest.skipIf(os.name == "nt", "links need more rights there")
    def test_two_folders_with_the_same_devices_json(self):
        with tempfile.TemporaryDirectory() as one, tempfile.TemporaryDirectory() as two, tempfile.TemporaryDirectory() as other:
            real, (first, second) = os.path.join(other, "mine.json"), [os.path.join(folder, "devices.json") for folder in (one, two)]
            for path in (first, second):
                os.symlink(real, path)
            with open(home.waiting_for(first), "w") as fh:
                fh.write("new")
            with open(os.path.join(one, "approved.json"), "w") as fh:
                json.dump({"devices": home.fingerprint(b"new")}, fh)
            home.settle(second)  # nothing was approved there
            home.settle(first)
            self.assertEqual((home.approved.read_file(real), os.listdir(other)), (b"new", ["mine.json"]))

    def test_one_switch_is_used_once(self):
        def found(driver, label, **settings):
            return {"label": label, "unit": "", "type": "boolean", "output": True, "driver": driver, "point": "on", "settings": settings}

        def pick(answers, *all, old=None):
            said = io.StringIO()
            with unittest.mock.patch("sys.stdin", io.StringIO(answers)), contextlib.redirect_stdout(said):
                return json.loads(home.approved.pick(list(all), {}, "", old)[0]), said.getvalue()
        mqtt, ha = found("mqtt_switch", "Pump", command="a"), found("homeassistant_switch", "Pump", entity="switch.pump")
        both, said = pick("all\nyes\n60\n60\n", mqtt, ha)
        self.assertEqual([d["id"] for d in both["devices"]], ["pump", "pump_2"])
        self.assertRegex(said, r"(?s)Pump  \[MQTT, a\].*Pump  \[Home Assistant, switch.pump\].*Choose it\sonly once.*Two are called Pump \(MQTT, Home Assistant\)")
        with self.assertRaisesRegex(home.DeviceError, "only once"):
            pick("all\nno\n", mqtt, ha)
        with self.assertRaisesRegex(home.DeviceError, "only once"):
            pick("1\nno\n", ha, old={"devices": [{"id": "pump", "driver": "mqtt_switch", "channels": {"on": "pump"}}]})
        self.assertNotIn("Two are called", pick("1\n60\n", mqtt, old={"devices": [{"id": "pump", "driver": "relay", "channels": {"on": "pump"}}]})[1], "one on a pin is another one")
        # Home Assistant can list one plug as a switch and as a light.
        light = found("homeassistant_switch", "pump ", entity="light.pump")
        said = pick("all\nyes\n60\n60\n", ha, light)[1]
        self.assertRegex(said, r"(?s)Pump  \[Home Assistant, switch.pump\].*pump   \[Home Assistant, light.pump\].*only once.*Two are called pump  \(Home Assistant, Home Assistant\)")
        for others, old in (((ha, light), None), ((light,), {"devices": [{"id": "pump", "driver": "homeassistant_switch", "channels": {"on": "pump"}}]})):
            with self.assertRaisesRegex(home.DeviceError, "only once"):
                pick("all\nno\n", *others, old=old)
        # Names without a letter from a to z are compared as they are, and one way needs no name.
        said = pick("all\n60\n60\n", found("mqtt_switch", "Насос", command="a"), found("mqtt_switch", "Лампа", command="b"), old={"devices": [{"id": "x", "driver": "mqtt_switch", "channels": {"on": "x"}}]})[1]
        self.assertNotIn("Two are called", said)
        self.assertNotIn("[MQTT", said)
        self.assertNotIn("\x1b", pick("1\n60\n", mqtt, found("mqtt_switch", "Pump", command="b\x1b[2J"))[1], "a topic comes from the network")
        # The same switch twice, written in two ways: one would block the other, so that is not approved.
        entries = [("homeassistant_switch", {"entity": "switch.a"}, {"entity": "switch.a", "safe_on": True}),
                   ("mqtt_switch", {"state": "a", "command": "a/set", "online": "a/there=yes"}, {"state": "a#x", "command": "a/set", "online": "b=yes", "state_on": "1"}),
                   ("wifi_switch", {"kind": "shelly", "address": "192.0.2.7", "device": "a8032ab12345"}, {"kind": "shelly", "address": "192.0.2.8", "device": "a8032ab12345", "number": 0})]
        for driver, *settings in entries:
            self.assertEqual(home.approved.switch_of(driver, settings[0]), home.approved.switch_of(driver, settings[1]))
            text = json.dumps({"interface": 1, "devices": [{"id": "abc"[n], "driver": driver, "settings": s, "channels": {"on": "abc"[n]}, "limits": {"on": {"maxOnSec": 60}}} for n, s in enumerate(settings)]})
            with self.assertRaisesRegex(home.DeviceError, "a and b are the same switch"):
                home.approved.look_at(text.encode(), "devices.json", home.DRIVERS)

    def test_switches_of_each_source(self):
        found = [{"label": "Lamp", "output": True}, {"label": "Door", "output": False}, {"label": "Fan", "output": True, "problem": "no"}]
        ha = {"id": "x", "url": "http://192.0.2.3:8123", "token_file": "token.txt"}
        with unittest.mock.patch.object(eg_homeassistant, "look", lambda settings, folder: found):
            self.assertEqual(eg_homeassistant.switches(ha, "f", None), ([found[0]], {"homeassistant": {"url": ha["url"], "token_file": "token.txt"}}))
            self.assertEqual(eg_homeassistant.switches(None, "f", None), ([], {}))
        with unittest.mock.patch.object(eg_wifi_home, "search", lambda folder, ask: None):
            self.assertEqual(eg_wifi_home.switches(None, "f", None), ([], {}))
        device = {"kind": "shelly", "address": "192.0.2.7", "id": "a", "name": "Plug", "points": {"p": {"label": "power", "unit": "W", "type": "number"}}, "outputs": {0: ""}}
        with unittest.mock.patch.object(eg_wifi_home, "search", lambda folder, ask: [device, {"name": "x", "address": "y", "problem": "z"}]):
            self.assertEqual([f["driver"] for f in eg_wifi_home.switches(None, "f", None)[0]], ["wifi_switch"])



if __name__ == "__main__":
    unittest.main()
