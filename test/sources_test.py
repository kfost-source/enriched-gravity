# SPDX-License-Identifier: AGPL-3.0-or-later
"""The place in home.py where sources other than MQTT plug in, with a pretend source."""
import contextlib
import io
import json
import os
import sys
import tempfile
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

    def test_sources_share_the_list(self):
        many = {k: Pretend(**{"%s:%03d" % (k, i): (i, 0) for i in range(n)}) for k, n in (("a", 300), ("b", 20), ("modbus", 300))}
        it = self.made(**many)
        it.picked = ["modbus:299", "modbus:298"]
        names = self.names(it)
        self.assertEqual({k: sum(n.startswith(k + ":") for n in names) for k in many}, {"a": 89, "b": 20, "modbus": 91}, "what b doesn't need goes to the others")
        self.assertEqual(set(names[:2]), set(it.picked), "what was picked is never left out")
        self.assertEqual(len(self.log), 2, "one line for each source that didn't fit")
        self.assertIn("Left out from modbus: modbus:089, modbus:090, modbus:091 and 206 more. To make room, start this program once with --add modbus", self.log[1])
        self.assertNotIn("devices.json", "".join(self.log))
        it.offer(it.found)
        self.assertEqual(len(self.log), 2, "said once")

    def test_one_source_may_fill_the_list(self):
        self.assertEqual(len(self.names(self.made(a=Pretend(**{"a:%d" % i: (i, 0) for i in range(300)})))), 200)

    def test_every_source_says_how_to_get_more(self):
        for source in home.SOURCES:
            self.assertGreater(len(source.MORE), 20, source.KEY)

    def test_an_error_in_one_list_hides_no_source(self):
        it = self.made(good=Pretend(**{"good:x": (1, 0)}))
        it.finder.news, it.finder.results = True, unittest.mock.Mock(side_effect=RuntimeError)
        self.assertRaises(RuntimeError, it.look)
        self.assertEqual([f["name"] for f in it.lists["good"]], ["good:x"])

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
