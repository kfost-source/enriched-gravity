# SPDX-License-Identifier: AGPL-3.0-or-later
"""The place in home.py where sources other than MQTT plug in, with a pretend source."""
import contextlib
import io
import json
import os
import sys
import tempfile
import threading
import types
import unittest
import unittest.mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "hardware"))
sys.dont_write_bytecode = True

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


if __name__ == "__main__":
    unittest.main()
