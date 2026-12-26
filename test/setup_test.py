# SPDX-License-Identifier: AGPL-3.0-or-later
"""hardware/board.py with a pretend board (support/pretend_board.py) and a pretend hub: what it refuses, and what is left
on the board when something goes wrong. Nothing here shows that it works with a real board.
Run with: npm test   (or: python3 test/setup_test.py)
"""
import contextlib
import hashlib
import http.client
import io
import json
import os
import re
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "support"))
from pretend_board import HARDWARE, PretendBoard, connect  # noqa: E402  it also makes hardware/ known
import board  # noqa: E402
import devices  # noqa: E402
import eg_serial  # noqa: E402

REAL_SERIAL = eg_serial
REAL_HUB = board.Hub
KEY = "k" * 43
PASSWORD = "right password"
quick = time.sleep
board.Board.__init__.__defaults__ = (lambda seconds: quick(min(seconds, 0.05)),)


class PretendHub:
    """In place of board.Hub: a project with two sensors and one output."""
    keys = [("air", "sensor", "number"), ("damp", "sensor", "number"), ("fan", "actuator", "boolean")]

    def __init__(self, env):
        PretendHub.said = []

    def send(self, **more):
        PretendHub.said.append({name: value() if callable(value) else value for name, value in more.items()})
        return {"mode": "simulation", "channels": self.channels(), "picked": []}

    def channels(self):
        return [{"key": k, "kind": kind, "type": t} for k, kind, t in self.keys]


def pretend_pair(url, code, name):
    if code != "GOOD":
        raise board.DeviceError("the hub did not accept the code")
    return "EG_URL=%s\nEG_NODE_ID=n_new\nEG_NODE_KEY=%s\n" % (url, KEY)


ANSWERS = [("Which one is the board", "2"), ("Set it up anew", "yes"), ("Which one\\? Number", "Shed"), ("Password of", PASSWORD), ("SDA and SCL", "4 5"), ("What is it\\?", "1"), ("thermometers", ""),
           ("Is one of these", "3"), ("GPIO number", "17"), ("pin is low", ""), ("safe state is on", ""), ("Is one of these", ""),
           ("Air temperature", "1"), ("Relative humidity", "-"), ("Which output", "1"), ("longest", "60"), ("Type yes to approve", "yes")]


class Person:
    """Answers questions, in the order given. One that does not come is left out."""

    def __init__(self, answers):
        self.answers, self.out, self.seen = list(answers), io.StringIO(), 0

    def isatty(self):
        return False

    def readline(self):
        said = self.out.getvalue()
        question, self.seen = said[self.seen:], len(said)
        for n, (pattern, answer) in enumerate(self.answers):
            if re.search(pattern, question):
                del self.answers[:n + 1]
                return (answer() if callable(answer) else answer) + "\n"
        raise AssertionError("no answer to: %s" % said)


def last_start(change):
    """The start with the approval goes through `change`, which gets the Setup and how to start it."""
    restart = board.Setup.restart

    def restarting(it, listen=False):
        if listen:
            change(it, lambda: restart(it, True))
        else:
            restart(it)
    return mock.patch.object(board.Setup, "restart", restarting)


class Rig(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="eg-setup-")
        self.addCleanup(shutil.rmtree, self.dir, True)
        self.folder = os.path.join(self.dir, "board")
        for patch in (mock.patch.object(board, "Hub", PretendHub), mock.patch.object(board, "pair", pretend_pair), mock.patch.object(board, "START_SECONDS", 1)):
            patch.start()
            self.addCleanup(patch.stop)
        self.pretend = None

    def start(self, **changes):
        self.pretend = PretendBoard(self.folder, **changes)
        self.addCleanup(self.pretend.off)
        connect(board, self.pretend)
        return self.pretend

    def set_up(self, answers=ANSWERS, code="GOOD"):
        """Run the program. Returns (exit code, everything it said)."""
        person = Person(answers)
        with mock.patch.object(sys, "argv", ["board.py", "http://localhost:9", code, "--name", "Test"]), mock.patch.object(sys, "stdin", person), \
                contextlib.redirect_stdout(person.out), contextlib.redirect_stderr(person.out):
            person.out.reconfigure = lambda **_: None
            code = board.main()
        said = person.out.getvalue()
        for secret in (KEY, PASSWORD):
            self.assertNotIn(secret, said, "a secret was printed")
        self.assertEqual(self.pretend.problems, [])
        return code, said

    def installed(self, **settings):
        """A board that is a controller already, with a relay whose safe state is on, so that making safe can be seen."""
        for name, path in board.PROGRAM.items():
            os.makedirs(self.folder, exist_ok=True)
            shutil.copy(os.path.join(HARDWARE, path), os.path.join(self.folder, name))
        shutil.copytree(os.path.join(HARDWARE, "drivers", "relay"), os.path.join(self.folder, "drivers", "relay"))
        config = json.dumps({"interface": 1, "devices": [{"id": "old", "driver": "relay", "settings": {"pin": 21, "safe_on": True}, "channels": {"on": "old_fan"}, "limits": {"on": {"maxOnSec": 60}}}]}).encode()
        record = devices.look_at(config, "devices.json", board.DRIVERS)[3]
        self.put("devices.json", config)
        self.put("approved.json", json.dumps(record))
        self.put("node.env", "EG_URL=http://localhost:9\nEG_NODE_ID=n_old\nEG_NODE_KEY=old-key-old-key\nWIFI_SSID=x\nWIFI_PASSWORD=old wifi password\n")
        self.put("ca.der", "")

    def put(self, path, content):
        full = os.path.join(self.folder, *path.split("/"))
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "wb") as fh:
            fh.write(content if isinstance(content, bytes) else content.encode())

    def files(self):
        out = {}
        for top, _, names in os.walk(self.folder):
            for name in names:
                if "__pycache__" not in top:
                    with open(os.path.join(top, name), "rb") as fh:
                        out[os.path.relpath(os.path.join(top, name), self.folder).replace(os.sep, "/")] = hashlib.sha256(fh.read()).hexdigest()
        return out

    def after_a_new_start(self):
        """What the pins do when the board gets power again."""
        self.pretend.off()
        self.pretend.pins()
        self.pretend.cut = lambda code: False
        self.pretend.power()
        end, pins = time.monotonic() + 20, []
        while self.pretend.busy and not pins and time.monotonic() < end:
            time.sleep(0.05)
            pins += self.pretend.pins()
        time.sleep(0.2)
        return pins + self.pretend.pins()

    def running(self):
        """Wait until the program on the board has touched its pin."""
        end = time.monotonic() + 20
        while not self.pretend.pins():
            self.assertLess(time.monotonic(), end, "the board does not start")
            time.sleep(0.05)
        time.sleep(0.3)
        self.pretend.pins()


class TheWholeWay(Rig):
    def test_a_new_board(self):
        self.start()
        code, said = self.set_up()
        self.assertEqual(code, 1, said)
        self.assertIn("did not say that it reached the hub", said)  # there is none
        self.assertIn("The project is in Simulation", said)
        self.assertRegex(said, r"air +21\.\d")
        kept = self.files()
        self.assertEqual(sorted(kept), sorted(["ca.der", "devices.json", "approved.json", "node.env", "eg_setup.json"] + list(board.PROGRAM) + ["drivers/%s/%s" % (d, f) for d in ("sht31", "relay") for f in ("driver.json", "driver.py")]))
        self.assertIn(17, [pin for pin, _ in self.after_a_new_start()])

    def test_a_wrong_code_or_no_approval_changes_nothing_or_leaves_nothing_approved(self):
        self.installed()
        self.start()
        self.running()
        before = self.files()
        code, said = self.set_up(code="BAD")
        self.assertEqual((code, self.files()), (1, before), said)
        self.running()  # its own program goes on
        code, said = self.set_up([a for a in ANSWERS if a[1] != "yes"] + [("Set it up anew", "no")])
        self.assertEqual((code, self.files()), (1, before), said)
        self.running()
        code, said = self.set_up(ANSWERS[:-1] + [("Type yes to approve", "no")])
        self.assertEqual(code, 1, said)
        self.assertNotIn("approved.json", self.files())
        self.assertIn('remove "Test"', said)
        self.assertEqual(self.after_a_new_start(), [])

    def test_a_controller_in_use_is_made_safe_first_and_the_old_key_is_named(self):
        self.installed()
        pretend = self.start()
        self.running()
        seen = []
        real = pretend.paste

        def paste(byte):
            if not seen:
                seen.append(pretend.pins())
            real(byte)

        pretend.paste = paste
        code, said = self.set_up()
        self.assertEqual(seen, [[[21, 1]]], "stopping set the output to its safe value, before any code of the setup ran")
        self.assertIn("a controller already", said)
        self.assertIn("The earlier key of this board still works", said)
        self.assertIn("n_old", said)
        self.assertNotIn("old-key", said)
        with open(os.path.join(self.folder, "node.env"), encoding="utf-8") as fh:
            self.assertNotIn("old", fh.read())
        self.assertIn("devices.json.before", self.files(), "the owner may have written it by hand")
        removed = [n for n, c in enumerate(pretend.ran) if "eg_remove(['approved.json'])" in c][0]
        self.assertEqual([c for c in pretend.ran[:removed] if c not in (board.TOOLS, board.LOOK, board.WHO) and not c.startswith(("print(json.dumps(", "eg_look(", "import machine"))], [], "the approval goes before anything else changes")
        looking = [n for n, c in enumerate(pretend.ran) if "eg_wlan().scan" in c][0]
        self.assertTrue([c for c in pretend.ran[removed:looking] if "machine.reset()" in c], "without its old watchdog")

    def test_files_of_the_owner_stay(self):
        self.put("main.py", "print('blink')\nimport time\nwhile True: time.sleep(0.05)\n")
        self.put("boot.py", "# comment\nprint('mine')\n")
        self.put("diary.txt", "dear diary")
        self.put("eg_board.py", "# something else with this name")
        self.put("drivers/sht31/driver.py", "# my own")
        before = self.files()
        self.start()
        code, said = self.set_up([a for a in ANSWERS if a[0] != "Set it up anew"] + [("Set it up anew", "no")])
        self.assertEqual((code, self.files()), (1, before), said)
        for name in ("main.py", "eg_board.py", "drivers/sht31/driver.py", "diary.txt", "boot.py"):
            self.assertIn(name, said)
        time.sleep(1)  # it starts again
        code, said = self.set_up()
        self.assertIn("The board starts", said)
        after = self.files()
        for name in ("main.py", "eg_board.py", "drivers/sht31/driver.py"):
            self.assertEqual(after[name + ".before"], before[name])
            self.assertNotEqual(after[name], before[name])
        for name in ("boot.py", "diary.txt"):
            self.assertEqual(after[name], before[name])
        self.assertNotIn("earlier key", said)
        self.assertEqual(sorted(n for n in after if ".before" in n), ["drivers/sht31/driver.py.before", "eg_board.py.before", "main.py.before"])
        # What this program wrote itself is no file of the owner's, also when a newer one replaces it.
        with mock.patch.dict(board.PROGRAM, {"eg_limits.py": "eg_node.py"}):
            code, said = self.set_up()
        self.assertNotIn("not from this program", said)
        self.assertEqual(sorted(n for n in self.files() if ".before" in n), ["drivers/sht31/driver.py.before", "eg_board.py.before", "main.py.before"])

    def test_what_the_owner_changed_is_kept(self):
        self.installed()
        for name in ("main.py", "eg_limits.py"):
            with open(os.path.join(self.folder, name), "a", encoding="utf-8") as fh:
                fh.write("\n# my own line\n")
        before = self.files()
        self.start()
        self.running()
        code, said = self.set_up()
        self.assertRegex(said, "may have been changed:\n +devices.json\n +eg_limits.py\n +main.py\n")
        after = self.files()
        for name in ("main.py", "eg_limits.py", "devices.json"):
            self.assertEqual(after[name + ".before"], before[name])
        self.assertFalse([n for n in after if n.startswith("node.env.")], "an old key does not stay")

    def test_what_the_old_program_wrote_goes_also_after_a_run_that_broke_off(self):
        self.installed()
        with open(os.path.join(self.folder, "main.py"), "a", encoding="utf-8") as fh:
            fh.write("# my own line\n")
        self.put("limits.a", "old limits")
        pretend = self.start()
        self.running()
        pretend.cut = lambda code: "eg_aside('main.py')" in code
        with self.no_waiting_for_a_pulled_cable():
            self.set_up()
        self.assertNotIn("limits.a", self.files())
        pretend.cut = lambda code: False
        pretend.power()

        def think():
            self.put("limits.b", "written while the owner thinks")
            return "yes"
        code, said = self.set_up([(q, think if q == "Set it up anew" else a) for q, a in ANSWERS])
        self.assertIn("The board starts", said)
        self.assertFalse([n for n in self.files() if n.startswith("limits")])

    def test_outputs_that_do_not_go_off(self):
        self.installed()
        self.start()
        self.running()
        real, stops = board.Board.enter, []

        def enter(it):
            stops.append(1)
            return real(it) + ("[fail-safe] FAILED" if len(stops) == 2 else "")
        with mock.patch.object(board.Board, "enter", enter):
            code, said = self.set_up(ANSWERS[:2] + [("ATTENTION", "")] + ANSWERS[2:])
        self.assertIn("ATTENTION", said)
        self.assertIn("The board starts", said)

    def test_folders_and_the_temporary_name_belong_to_the_owner_too(self):
        self.put("eg_board.py/notes.txt", "mine")
        self.put("eg_new.tmp", "mine")
        self.put("limits.a", "mine")
        before = self.files()
        self.start()
        code, said = self.set_up()
        self.assertIn("The board starts", said)
        after = self.files()
        for old, new in (("eg_board.py/notes.txt", "eg_board.py.before/notes.txt"), ("eg_new.tmp", "eg_new.tmp.before"), ("limits.a", "limits.a.before")):
            self.assertEqual(after[new], before[old])

    def test_an_approval_of_something_else_is_kept(self):
        self.put("main.py", "print('blink')\n")
        self.put("approved.json", '"mine"')
        self.put("eg_setup.json", '{"mine": 1}')
        self.put("node.env", "MINE=1\n")
        before = self.files()
        self.start()
        self.set_up()
        after = self.files()
        for name in ("approved.json", "eg_setup.json", "node.env"):
            self.assertEqual(after[name + ".before"], before[name])

    def test_a_controller_in_use_works_on_while_the_owner_thinks(self):
        """Longer than its watchdog waits. The port may come back under another name."""
        self.installed()
        pretend = self.start(renames=True)
        self.running()
        begun = []

        def think():
            quick(10)
            begun.append((pretend.restarts, pretend.busy, pretend.device))
            return "yes"
        code, said = self.set_up([(q, think if q == "Set it up anew" else a) for q, a in ANSWERS])
        self.assertEqual(begun, [(1, True, "COM6")], "started once more, and at work")
        self.assertIn("works on until you say yes", said)
        self.assertIn("The board starts", said)

    def test_the_earlier_key_is_named_when_the_setup_ends_early(self):
        self.installed()
        self.start()
        self.running()
        code, said = self.set_up(ANSWERS[:-1] + [("Type yes to approve", "no")])
        self.assertRegex(said, "Stopped: not approved\n[^]*earlier key of this board still works.*n_old".replace("[^]", "[\\s\\S]"))

    def test_a_lost_answer_to_the_code_is_named(self):
        self.start()
        code, said = self.set_up(code="BAD")
        self.assertIn('If "Test" is listed in the app all the same', said)

    def test_a_wrong_password_on_an_esp32(self):
        self.start(reconnects=1)
        code, said = self.set_up([a for a in ANSWERS if a[1] not in ("Shed", PASSWORD)][:2] + [("Which one\\? Number", "Shed"), ("Password of", "wrong"), ("Which one\\? Number", "Shed"), ("Password of", PASSWORD)] + ANSWERS[4:])
        self.assertIn("The password is wrong.", said)
        self.assertIn("The board starts", said)
        self.assertNotIn("Internal", said)

    def test_only_a_hub_with_a_certificate(self):
        self.start()
        board.HTTPS_ONLY = True
        code, said = self.set_up()
        self.assertEqual((code, self.pretend.ran), (1, []))
        self.assertIn("begins with https://", said)

    def test_when_the_cable_is_pulled(self):
        """At many moments: the board starts either as it was before, or with nothing approved, or complete."""
        self.installed()
        keep = os.path.join(self.dir, "keep")
        shutil.copytree(self.folder, keep)
        self.start()
        self.set_up()
        steps = len(self.pretend.ran)
        approving = [n for n, c in enumerate(self.pretend.ran) if "eg_place(" in c and "approved.json" in c][0]
        self.pretend.off()
        kinds = {}
        for step in sorted({2, 4, 5, 6, 7, 8, 9, 12, 14, 18, 25, 40, steps // 2, approving - 6, approving - 1, approving, approving + 1, approving + 2, steps - 1}):
            with self.subTest(step=step, of=steps):
                self.folder = os.path.join(self.dir, "step%d" % step)
                shutil.copytree(keep, self.folder)
                before = self.files()
                pretend = self.start()
                self.running()
                pretend.cut = lambda code: len(pretend.ran) > step
                with self.no_waiting_for_a_pulled_cable():
                    code, said = self.set_up()
                self.assertEqual(code, 1, said)
                after = self.files()
                if after.get("approved.json") == before["approved.json"]:
                    self.assertEqual(after, before, said)
                    kinds[step] = "as before"
                    pretend.off()
                    continue
                pins = self.after_a_new_start()
                pretend.off()
                if pins:
                    self.assertGreater(step, approving, "complete, so it may start")
                    self.assertEqual({p for p, _ in pins}, {17})
                    kinds[step] = "complete"
                else:
                    kinds[step] = "nothing approved"
        self.assertEqual(set(kinds.values()), {"as before", "nothing approved", "complete"}, (kinds, approving, steps, [c[:60] for c in self.pretend.ran[-8:]]))

    def no_waiting_for_a_pulled_cable(self):
        """It is given up at once, instead of after 20 seconds."""
        real, pretend = board.Board.reopen, self.pretend

        def reopen(it):
            if pretend.process is None:
                it.close()
                raise eg_serial.Gone("gone")
            real(it)
        return mock.patch.object(board.Board, "reopen", reopen)

    OWN = "from machine import Pin\nimport time\nPin(21, Pin.OUT, value=1)\nwhile True: time.sleep(0.05)\n"

    def test_a_look_that_fails_lets_the_program_of_the_owner_go_on(self):
        self.put("main.py", self.OWN)
        self.put("node.env", b"NAME=\xe9\nEG_URL=http://\xe9\n")
        pretend = self.start()
        self.running()
        code, said = self.set_up([("Which one is the board", "2"), ("Set it up anew", "no")])
        self.assertIn("goes on with its own program", said)  # a strange sign is no reason to stop
        with mock.patch.object(board, "LOOK", board.LOOK + "\n    raise RuntimeError('odd')\n"):
            self.running()
            restarts = pretend.restarts
            code, said = self.set_up()
        self.assertRegex(said, "Stopped: the board says: RuntimeError: odd\n.*\nThe board was not changed. If it does not go on")
        self.running()
        self.assertGreater(pretend.restarts, restarts)

    def test_another_board_on_the_same_port_is_left_alone(self):
        self.installed()
        pretend = self.start()
        self.running()
        before = self.files()

        def swap():
            pretend.off()
            pretend.settings["id"] = "two"
            pretend.power()
            return "yes"
        code, said = self.set_up([(q, swap if q == "Set it up anew" else a) for q, a in ANSWERS])
        self.assertIn("another board than the one that this program looked at", said)
        self.assertNotIn("may still be on", said)
        self.assertEqual((code, self.files()), (1, before))
        self.running()  # and it works on

    def test_what_still_starts_is_named(self):
        self.put("main.py", self.OWN)
        self.put("boot.py", "print('mine')\n")
        pretend = self.start()
        self.running()
        pretend.cut = lambda code: "eg_aside('main.py')" in code
        with self.no_waiting_for_a_pulled_cable():
            code, said = self.set_up()
        self.assertIn("Your own boot.py and main.py may still be there", said)
        self.assertNotIn("the board touches no pin", said)
        self.assertEqual(self.after_a_new_start()[0], [21, 1], "it does start")

    def test_stopped_while_it_clears_the_board_the_program_of_the_owner_does_not_hang(self):
        """Its output is on, and nobody would watch over it."""
        real = board.Setup.restart

        def again(it, listen=False):
            if len(times) == 1:
                times.append(1)
                raise KeyboardInterrupt
            times.append(1)
            real(it, listen)
        for good in (True, False):
            with self.subTest(good):
                shutil.rmtree(self.folder, True)
                self.put("main.py", self.OWN)
                pretend, times = self.start(), []
                self.running()
                give = board.Setup.let_go if good else lambda it: False
                with mock.patch.object(board.Setup, "restart", again), mock.patch.object(board.Setup, "let_go", give):
                    code, said = self.set_up()
                self.assertEqual(code, 130)
                if good:
                    self.assertNotIn("may still be on", said)
                    self.assertEqual(pretend.restarts, 2, "once after the look, once now")
                else:
                    self.assertIn("ATTENTION: an output that was on may still be on. Unplug", said)
                pretend.off()

    def test_a_restart_counts_only_if_the_board_has_taken_it_in(self):
        """`lost`: how often in a row it does not. After the first look the board starts again, and a second try follows."""
        for lost in (1, 9):
            shutil.rmtree(self.folder, True)
            self.put("main.py", self.OWN)
            pretend, left, run = self.start(), [lost], board.Board.run
            self.running()

            def running(it, code, *more):
                if code == board.RESET and left[0]:
                    left[0] -= 1
                    raise board.NoAnswer("x")
                return run(it, code, *more)
            with self.subTest(lost), mock.patch.object(board.Board, "run", running):
                code, said = self.set_up()
                if lost == 1:
                    self.assertIn("The board starts", said)
                else:
                    self.assertIn("the board does not start again", said)
                    self.assertIn("an output that was on may still be on", said)
                    self.assertEqual(pretend.restarts, 0)
            pretend.off()

    def test_after_a_restart_nothing_is_left_on(self):
        """Neither if its port stays away then, nor if another board is on it."""
        self.installed()
        keep = os.path.join(self.dir, "keep")
        shutil.copytree(self.folder, keep)
        reopen = board.Board.reopen
        for other in (False, True):
            shutil.rmtree(self.folder, True)
            shutil.copytree(keep, self.folder)
            pretend = self.start()
            self.running()

            def opening(it):
                if "approved.json" not in self.files():
                    if not other:
                        it.close()
                        raise eg_serial.Gone(eg_serial.GONE)
                    pretend.settings["id"] = "two"
                    pretend.off()
                    pretend.power()
                reopen(it)
            with self.subTest(other), mock.patch.object(board.Board, "reopen", opening):
                code, said = self.set_up()
                self.assertEqual(code, 1)
                self.assertIn("Nothing on the board is approved", said)
                self.assertNotIn("may still be on", said)
            pretend.off()

    def lost(self, when, error=None):
        """A restart that the board does not carry out: no answer, or an error. `when()` says whether it goes that way."""
        run = board.Board.run

        def running(it, code, *more):
            if code == board.RESET and when():
                if error:
                    return run(it, "raise " + error)
                raise board.NoAnswer("x")
            return run(it, code, *more)
        return mock.patch.object(board.Board, "run", running)

    def test_a_restart_that_ends_in_an_error_is_none(self):
        self.put("main.py", self.OWN)
        pretend = self.start()
        self.running()
        with self.lost(lambda: True, "MemoryError('memory allocation failed')"):
            code, said = self.set_up()
        self.assertEqual((code, pretend.restarts), (1, 0))
        self.assertIn("an output that was on may still be on", said)

    def test_the_last_start_gets_a_second_try_too(self):
        for times in (1, 9):
            shutil.rmtree(self.folder, True)
            self.put("boot.py", "from machine import Pin\nPin(21, Pin.OUT, value=1)\n")
            pretend, left = self.start(), [times]

            def now():
                left[0] -= "approved.json" in self.files()
                return "approved.json" in self.files() and left[0] >= 0
            with self.subTest(times), self.lost(now):
                code, said = self.set_up()
                if times == 1:
                    self.assertIn("The board starts", said)
                    self.assertNotIn("does not start again", said)
                    self.assertNotIn("may still be on", said)
                else:
                    self.assertEqual(code, 1)
                    self.assertIn("the board does not start again", said)
                    self.assertRegex(said, "such as your own boot.py, was stopped, and an output that it had switched on may still be on")
            pretend.off()

    def test_a_port_that_stays_away_after_the_last_start(self):
        """The board has started, so nothing that ran before is on."""
        self.put("boot.py", "from machine import Pin\nPin(21, Pin.OUT, value=1)\n")
        self.start()
        reopen = board.Board.reopen

        def opening(it):
            if "approved.json" in self.files():
                it.close()
                raise eg_serial.Gone(eg_serial.GONE)
            reopen(it)
        with mock.patch.object(board.Board, "reopen", opening):
            code, said = self.set_up()
        self.assertEqual(code, 1)
        self.assertIn("The board runs whenever it has power", said)
        self.assertNotIn("may still be on", said)

    def test_another_board_that_does_not_start_again(self):
        for works in (True, False):
            shutil.rmtree(self.folder, True)
            self.put("main.py", self.OWN)
            pretend, before = self.start(), []
            self.running()

            def swap():
                pretend.settings["id"] = "two"
                pretend.off()
                pretend.power()
                self.running()
                before.append(pretend.restarts)
                return "yes"
            with self.subTest(works), self.lost(lambda: before and not works):
                _, said = self.set_up([(q, swap if q == "Set it up anew" else a) for q, a in ANSWERS])
                self.assertIn("Nothing was changed on it", said)
                if works:
                    self.running()
                    self.assertGreater(pretend.restarts, before[0])
                    self.assertNotIn("may still be on", said)
                else:
                    self.assertIn("its program may be stopped, and an output that was on may still be on: unplug it", said)
            pretend.off()

    def test_letting_go_says_whether_that_very_board_starts(self):
        for name, check, reset, taken, result in (("good", None, True, True, True), ("not taken in", None, False, False, False), ("another board", board.OtherBoard("x"), True, True, False),
                                                  ("unknown board", board.NoAnswer("x"), True, True, False), ("Ctrl+C before", None, KeyboardInterrupt(), False, False), ("Ctrl+C after", None, KeyboardInterrupt(), True, True)):
            one = board.Setup(mock.Mock())
            one.said, one.board = "", mock.Mock(taken=taken)
            one.board.enter.return_value = ""
            one.board.check.side_effect, one.board.reset.side_effect = check and [check], [reset]
            with self.subTest(name), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(one.let_go(), result)
                self.assertEqual(one.board.reset.called, name != "another board")

    def test_a_port_that_goes_away_says_whether_the_board_restarts(self):
        for taken in (True, False):
            one = board.Board(mock.Mock)

            def run(*_, taken=taken):
                one.taken = taken
                raise eg_serial.Gone("x")
            with self.subTest(taken), mock.patch.object(one, "run", run):
                self.assertEqual(one.reset(), taken)
                self.assertIsNone(one.port)

    def scripted(self, said, then):
        """A board that takes in what it is sent, says `said`, and then nothing, or `then` is raised."""
        one, port = board.Board(mock.Mock, sleep=lambda s: None), mock.Mock()
        port.read.side_effect = [b"noise R\x01\x00\x10", b"\x04" + said, then, then, then]
        port.write.side_effect = None
        one.port = port
        return one

    def test_a_restart_that_has_ended_is_none_also_if_its_error_does_not_arrive(self):
        for then in (eg_serial.Gone("x"), KeyboardInterrupt(), board.NoAnswer("x")):
            for said, certain in ((b"", True), (b"\x04", False), (b"\x04MemoryErr", False), (b"\x04MemoryError: \r\n\x04", False)):
                one = self.scripted(said, then)
                with self.subTest(then=repr(then), said=said):
                    try:
                        self.assertEqual(one.reset(), certain)
                    except KeyboardInterrupt:
                        self.assertEqual(one.taken, certain)

    def test_a_warning_before_an_answer_is_kept(self):
        one = board.Board(mock.Mock)
        one.port = mock.Mock()
        one.buffer = b"[fail-safe] FAILED\r\nR\x01\x00\x10\x04\x04\x04>"
        one.run("1")
        self.assertIn("FAILED", one.heard)
        one.heard, one.buffer = "", b"[fail-safe] FAILED"
        one.port.write.side_effect = eg_serial.Gone("x")
        self.assertRaises(eg_serial.Gone, one.enter)
        self.assertIn("FAILED", one.heard)

    def test_a_password_that_ends_in_spaces_is_hidden(self):
        one = board.Board(mock.Mock)
        one.port, one.secrets = mock.Mock(), ["pass word  "]
        for answer, words in ((b"\x04OSError: cannot join with pass word  \r\n\x04>", r"cannot join with \(hidden\)$"), (b"pass word  \r\n\x04\x04>", r"unexpected: \(hidden\)$")):
            one.buffer = b"R\x01\x00\x10\x04" + answer
            with self.subTest(answer):
                self.assertRaisesRegex(board.DeviceError, words, one.ask, "1")

    def test_a_ctrl_c_does_not_keep_the_board_from_starting_afresh(self):
        started = mock.Mock()
        with mock.patch.dict(sys.modules, machine=mock.Mock(reset=started)), mock.patch("time.sleep", side_effect=KeyboardInterrupt):
            try:
                exec(board.RESET, {})
            except KeyboardInterrupt:
                self.fail("it was broken off")
        started.assert_called_once_with()

    def test_what_the_board_said_before_its_port_is_opened_again_is_kept(self):
        one = board.Board(mock.Mock, sleep=lambda s: None)
        one.buffer = b"[fail-safe] FAILED, will try again"
        one.reopen()
        self.assertEqual((one.heard, one.buffer), ("[fail-safe] FAILED, will try again", b""))

    def test_a_board_that_cannot_be_started_again(self):
        """No answer to being stopped is no sign that it restarted. And a second Ctrl+C leaves the words that follow."""
        for error in (board.NoAnswer("x"), KeyboardInterrupt()):
            one = board.Setup(mock.Mock())
            one.board, one.state, one.said, one.paired = mock.Mock(), "stopped", "", "Test"
            one.board.heard, one.board.buffer = "", b""
            one.board.enter.side_effect = error
            with self.subTest(type(error)), contextlib.redirect_stderr(io.StringIO()) as out:
                one.give_up()
            self.assertIn("an output that was on may still be on", out.getvalue())
            self.assertIn("The code is used up", out.getvalue())
            one.board.reset.assert_not_called()

    def test_a_warning_is_not_lost_when_the_board_restarts_in_the_middle(self):
        self.installed()
        self.start()
        self.running()
        enter, check, calls = board.Board.enter, board.Board.check, []

        def entering(it):
            calls.append("enter")
            return enter(it) + ("[fail-safe] FAILED" if calls.count("enter") == 2 else "")

        def checking(it):
            if calls.count("enter") == 2 and "check" not in calls:
                calls.append("check")
                raise board.NoAnswer("gone for a moment")
            return check(it)
        with mock.patch.object(board.Board, "enter", entering), mock.patch.object(board.Board, "check", checking):
            code, said = self.set_up(ANSWERS[:2] + [("ATTENTION", "")] + ANSWERS[2:])
        self.assertIn("ATTENTION", said)
        self.assertIn("The board starts", said)

    def test_what_the_lines_of_the_starting_board_mean(self):
        """The same words come from a program that ended and from one that goes on and switches its outputs."""
        begun = b"[fail-safe] starting\n"
        for lines, state, words in (
                (b"[board] not started: x\n", "failed", "does not start"), (b"MemoryError: memory allocation failed\n", "failed", "MemoryError"),
                (begun + b"[board] no connection to a hub: MemoryError()\n", "started", "cannot use what it was given"),
                (begun + b"[board] sensor fault: air: MemoryError()\n", "started", None), (begun + b"[fail-safe] FAILED, will try again: MemoryError()\n", "started", None),
                (begun + b"[board] sync failed: MemoryError()\n", "started", None), (b"[limits] the hub's limits cannot be enforced: MemoryError()\n", "started", None),
                (begun + b"[board] stopped: MemoryError()\nMemoryError: x\n", "started", None)):
            for more in (b"", b"[board] connected to the hub\n"):
                one = board.Setup(mock.Mock())
                one.board, one.state = board.Board(mock.Mock, sleep=lambda s: None), "started"
                one.board.buffer = lines + more  # what came before anybody listened counts too
                one.board.fill = lambda: quick(0.01)
                with self.subTest(lines, more=more), mock.patch.object(board, "START_SECONDS", 0.1), contextlib.redirect_stdout(io.StringIO()):
                    if words:
                        self.assertRaisesRegex(board.DeviceError, words, one.wait)
                    else:
                        self.assertEqual(one.wait(), bool(more))
                        self.assertEqual(one.short, b"MemoryError" in lines)
                    self.assertEqual(one.state, state)

    def test_whose_program_had_too_little_memory(self):
        """After a boot.py of the owner that failed, the controller still starts."""
        trace = b"Traceback (most recent call last):\n  File \"%s\", line 3, in <module>\nMemoryError: memory allocation failed\n"
        for lines, ended in ((trace % b"boot.py", False), (trace % b"main.py", True), (trace % b"boot.py" + trace % b"main.py", True)):
            one = board.Setup(mock.Mock())
            one.board, one.state, one.own = board.Board(mock.Mock, sleep=lambda s: None), "started", ["boot.py"]
            one.board.buffer, one.board.fill = lines, lambda: quick(0.01)
            with self.subTest(lines), mock.patch.object(board, "START_SECONDS", 0.1), contextlib.redirect_stdout(io.StringIO()):
                if ended:
                    self.assertRaisesRegex(board.DeviceError, "MemoryError", one.wait)
                else:
                    self.assertFalse(one.wait())
            self.assertEqual(one.state, "failed" if ended else "started")

    def test_what_it_said_first_counts_also_when_the_port_goes_at_once(self):
        one = board.Setup(mock.Mock())
        one.board, one.state = board.Board(mock.Mock, sleep=lambda s: None), "started"
        one.board.buffer = b"[board] not started: x\n"
        with mock.patch.object(one.board, "fill", side_effect=eg_serial.Gone("x")), contextlib.redirect_stdout(io.StringIO()):
            self.assertRaisesRegex(board.DeviceError, "does not start", one.wait)
        self.assertEqual(one.state, "failed")

    def test_a_warning_of_the_starting_board_is_said_in_the_end(self):
        for more, code in ((b"[board] connected to the hub\n", 0), (b"[board] no connection to a hub: x\n", 1)):
            shutil.rmtree(self.folder, True)
            pretend = self.start(vanishes=False)

            def failing(it, start, more=more):
                start()
                it.board.buffer = b"[fail-safe] FAILED, will try again: OSError(5)\n" + more
            with self.subTest(more), last_start(failing):
                ended, said = self.set_up()
                self.assertEqual(ended, code, said)
                self.assertIn("ATTENTION: the board said that it could not switch its outputs off", said)
            pretend.off()

    def test_a_warning_of_the_starting_board_counts_from_its_first_byte(self):
        """Also if its line has not ended, or comes after the line that ends the setup, or nobody has read it yet."""
        warning = b"[fail-safe] FAILED, will try again: OSError(5)"
        for first, error in ((warning, KeyboardInterrupt()), (warning[:14], KeyboardInterrupt()), (warning, eg_serial.Gone("x")), (b"[board] no connection to a hub: x\n" + warning + b"\n", None), (None, KeyboardInterrupt())):
            one = board.Setup(mock.Mock())
            one.board, one.state = board.Board(mock.Mock, sleep=lambda s: None), "started"
            one.board.buffer = first or warning
            rest = [warning[14:]] if first == warning[:14] else []

            def fill():
                if not rest:
                    raise error
                one.board.buffer += rest.pop()
            with self.subTest(first, error=repr(error)), contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as out, \
                    mock.patch.object(one.board, "fill", fill), mock.patch.object(one.board, "reopen", side_effect=KeyboardInterrupt):
                if first:
                    self.assertRaises((KeyboardInterrupt, board.DeviceError), one.wait)
                one.give_up()
                self.assertIn("ATTENTION: the board said that it could not switch its outputs off", out.getvalue())

    def test_a_program_that_does_not_start_is_not_called_running(self):
        """With a port that stays, and with one that goes away, where its words can be lost."""
        def spoiled(_it, start):
            self.put("approved.json", "{}")
            start()
        for vanishes in (False, True):
            shutil.rmtree(self.folder, True)
            self.start(vanishes=vanishes)
            with self.subTest(vanishes), last_start(spoiled):
                code, said = self.set_up()
            self.assertEqual(code, 1)
            self.assertRegex(said, "Its program may not have started|The program for your hub does not run now" if vanishes else "The program for your hub does not run now[^~]*make a new code first, and remove \"Test\"")
            self.assertNotIn("runs whenever", said)
            self.pretend.off()

    def test_stopped_while_the_port_is_away(self):
        """The program of the owner was stopped already, and its output is on."""
        self.put("main.py", self.OWN)
        pretend = self.start()
        self.running()

        def away(it):
            it.close()
            raise KeyboardInterrupt
        with mock.patch.object(board, "is_look", side_effect=board.NoAnswer("x")), mock.patch.object(board.Board, "reopen", away):
            code, said = self.set_up()
        self.assertEqual((code, pretend.restarts), (130, 0))
        self.assertIn("an output that was on may still be on", said)

    def test_a_warning_of_the_board_is_not_lost_when_it_is_stopped(self):
        self.installed()
        self.start()
        self.running()
        enter, restart, calls = board.Board.enter, board.Setup.restart, []

        def entering(it):
            return enter(it) + ("[fail-safe] FAILED" if len(calls) == 1 else "")

        def restarting(it, listen=False):
            calls.append(1)
            if len(calls) == 2:
                raise KeyboardInterrupt
            restart(it, listen)
        with mock.patch.object(board.Board, "enter", entering), mock.patch.object(board.Setup, "restart", restarting):
            code, said = self.set_up()
        self.assertEqual(code, 130)
        self.assertIn("it could not switch its outputs off", said)
        self.assertNotIn("approved.json", self.files())

    def test_a_warning_is_not_lost_when_the_stopping_itself_breaks_off(self):
        for error in (KeyboardInterrupt(), eg_serial.Gone("x")):
            for at in (1, 2):  # while it is looked at, and before it is changed
                shutil.rmtree(self.folder, True)
                self.installed()
                pretend = self.start()
                self.running()
                drop, until, calls = board.Board.drop, board.Board.until, []

                def dropping(it, *more):
                    calls.append(1)
                    said = drop(it, *more)
                    if len(calls) == at:
                        raise error
                    return said

                def warned(it, mark, seconds):
                    said = until(it, mark, seconds)
                    return said + b"[fail-safe] FAILED, will try again: OSError(5)" if mark == board.BANNER and len(calls) == at - 1 else said
                with self.subTest(repr(error), at=at), self.no_waiting_for_a_pulled_cable(), mock.patch.object(board.Board, "drop", dropping), mock.patch.object(board.Board, "until", warned):
                    _, said = self.set_up()
                    self.assertGreaterEqual(len(calls), at)
                    self.assertIn("could not switch its outputs off", said)
                pretend.off()

    def test_a_ctrl_c_just_before_the_controller_starts(self):
        for own in (True, False):
            shutil.rmtree(self.folder, True)
            if own:
                self.put("boot.py", "print('mine')\n")
            pretend = self.start()
            with self.subTest(own), last_start(mock.Mock(side_effect=KeyboardInterrupt)):
                _, said = self.set_up()
                self.assertIn("To stop it, unplug it", said)
                (self.assertIn if own else self.assertNotIn)("such as your own boot.py, was stopped", said)
            pretend.off()

    def test_stopped_in_the_middle_of_stopping_it_again(self):
        """After the owner's yes. The board had been let go on until then."""
        self.installed()
        self.start()
        self.running()
        enter, calls = board.Board.enter, []

        def entering(it):
            calls.append(1)
            if len(calls) == 2:
                it.port.write(b"\r\x03")
                it.close()
                raise KeyboardInterrupt
            return enter(it)
        with mock.patch.object(board.Board, "enter", entering):
            _, said = self.set_up()
        self.assertIn("an output that was on may still be on", said)

    def test_stopped_before_it_is_stopped_again(self):
        """It works on, so nothing is said about outputs that were left on."""
        self.installed()
        self.start()
        self.running()
        reopen, calls = board.Board.reopen, []

        def opening(it):
            calls.append(1)
            if len(calls) == 2:
                raise KeyboardInterrupt
            reopen(it)
        with mock.patch.object(board.Board, "reopen", opening):
            _, said = self.set_up()
        self.assertIn("If it does not go on with its program", said)
        self.assertNotIn("may still be on", said)

    def test_a_boot_file_that_was_cut_off_before_the_first_readings(self):
        self.put("boot.py", "print('mine')\n")
        self.start()
        with mock.patch.object(board, "are_readings", side_effect=KeyboardInterrupt):
            _, said = self.set_up()
        self.assertIn("The board is started again", said)

    def test_another_board_after_the_first_was_stopped(self):
        """The first one can still have power, and its output can be on."""
        self.installed()
        pretend = self.start()
        self.running()

        def swap(code):
            if "eg_remove(['approved.json'])" not in code or pretend.settings["id"] == "two":
                return code
            pretend.off()
            pretend.settings["id"] = "two"
            pretend.power()
            raise eg_serial.Gone(eg_serial.GONE)
        pretend.change = swap
        _, said = self.set_up()
        self.assertIn("another board than the one that this program looked at", said)
        self.assertIn("an output that was on may still be on", said)

    def test_no_boot_file_is_blamed_where_there_is_none(self):
        self.start()
        write = board.Board.write

        def writing(it, path, *more):
            if path == "approved.json":
                raise KeyboardInterrupt
            write(it, path, *more)
        with mock.patch.object(board.Board, "write", writing):
            code, said = self.set_up()
        self.assertEqual(code, 130)
        self.assertIn("If the approval has arrived", said)
        self.assertNotIn("your own boot.py", said)

    def test_too_little_memory_to_reach_the_hub(self):
        self.start(vanishes=False)

        def short(it, start):
            start()
            it.board.buffer = b"[fail-safe] starting\n[board] no connection to a hub: MemoryError()\n"
        with last_start(short):
            code, said = self.set_up()
        self.assertEqual(code, 1)
        self.assertIn(board.SHORT, said)

    def test_a_boot_file_that_was_cut_off(self):
        """It may have switched something on."""
        self.put("boot.py", "from machine import Pin\nimport time\nPin(21, Pin.OUT, value=1)\ntime.sleep(3)\nPin(21, Pin.OUT, value=0)\n")
        for error, words in ((("match", board.DeviceError("x")), "The board is started again"), (("Board.write", KeyboardInterrupt()), "such as your own boot.py, was stopped")):
            pretend = self.start()
            write = board.Board.write

            def writing(it, path, *more):
                if path == "approved.json":
                    raise KeyboardInterrupt
                write(it, path, *more)
            patch = mock.patch.object(board, "match", side_effect=error[1]) if error[0] == "match" else mock.patch.object(board.Board, "write", writing)
            with self.subTest(error[0]), patch:
                code, said = self.set_up()
                self.assertIn(words, said)
                if error[0] != "match":
                    self.assertIn("make a new code first", said)
            pretend.off()

    def test_stopping_it_at_the_end_says_that_the_board_runs(self):
        self.start()

        def stopped(_):
            raise KeyboardInterrupt
        with mock.patch.object(board.Setup, "wait", stopped):
            code, said = self.set_up()
        self.assertEqual(code, 130)
        self.assertIn("The board runs whenever it has power, and may switch its outputs. To stop it, unplug it.", said)
        self.assertNotIn("begins when it is plugged in again", said)
        self.assertNotIn("The code is used up", said)

    def test_the_first_readings_for_the_hub_are_from_now(self):
        """With a sensor whose value is from some seconds ago, or nobody knows from when."""
        self.start()
        real, ages = board.READ, iter([0] + [5, 1.5, 3, 1, 1])
        picked = [("Air temperature", ""), ("Relative humidity", "-")]
        shown = board.are_readings

        def aged(answer):
            if shown(answer) and "air" in answer[0]:
                answer[0]["air"][1] = next(ages, 0)
            return shown(answer)

        def add_new(new, hub, channels, taken):
            for part, point, _ in new.values():
                part["channels"][point] = "air"
        with mock.patch.object(board, "are_readings", aged), mock.patch.object(board, "add_new", add_new):
            code, said = self.set_up([a for a in ANSWERS if a[0] not in ("Air temperature", "Relative humidity")][:-3] + picked + ANSWERS[-3:])
        self.assertIn("The board starts", said)
        self.assertEqual([len(more["readings"]) for more in PretendHub.said if "readings" in more], [0, 1, 0, 1])
        self.start()
        with mock.patch.object(board, "READ", real.replace("isinstance(value, tuple) else (value, 0)", "isinstance(value, tuple) else (value, None)")):
            code, said = self.set_up(ANSWERS + [("Enter tries again", "go")])
        self.assertRegex(said, "air +no reading. OSError: nobody knows")

    def test_a_password_in_an_error_is_hidden(self):
        self.start(echo=True)
        code, said = self.set_up(ANSWERS[:4])  # it looks for `right password` itself
        self.assertIn("cannot join Shed with (hidden)", said)

    def test_a_password_with_spaces_and_words_of_the_program(self):
        password = " [board] connected to "
        self.start(networks={"Shed": password})
        code, said = self.set_up([(q, password if q == "Password of" else a) for q, a in ANSWERS])
        self.assertIn("The board starts", said)
        with open(os.path.join(self.folder, "node.env"), encoding="utf-8") as fh:
            self.assertIn('WIFI_PASSWORD="%s"' % password, fh.read())

    def test_a_file_that_does_not_arrive_whole(self):
        for times, words in ((1, "The board starts"), (99, "did not arrive whole")):
            with self.subTest(times):
                shutil.rmtree(self.folder, True)
                pretend, left = self.start(), [times]

                def change(code):
                    if left[0] and "eg_file.write" in code:
                        left[0] -= 1
                        return code.replace("a2b_base64(b'", "a2b_base64(b'AAAA")
                    return code
                pretend.change = change
                code, said = self.set_up()
                self.assertIn(words, said)
                pretend.off()

    def test_a_board_that_prints_while_it_is_asked(self):
        pretend = self.start()
        pretend.noise = b"\r\nE (1234) wifi: something\r\n"
        code, said = self.set_up()
        self.assertIn("The board starts", said)
        self.assertRegex(said, r"air +21\.\d")

    def test_an_error_of_the_board_is_seen_among_other_lines(self):
        pretend = self.start()
        one = board.Board(lambda: pretend.open("COM5"))
        one.enter()
        pretend.noise = b"\r\nE (1234) wifi: something\r\n"
        self.assertIn("5", one.run("print(5)" + " " * 2000))
        for code, words in (("import nothing_such", "ImportError|ModuleNotFoundError"), ("1 = 2", "SyntaxError"), ("raise MemoryError('x')", "MemoryError")):
            self.assertRaisesRegex(board.DeviceError, words, one.run, code)
        pretend.noise = b"E (1) wifi: "  # with no end of its line
        for code, words in (("raise MemoryError('x')", "MemoryError"), ("class Odd(Exception): pass\nraise Odd('strange words')", "the board says: ")):
            self.assertRaisesRegex(board.DeviceError, words, one.run, code)
        pretend.noise = b""
        self.assertRaisesRegex(board.DeviceError, "strange words", one.run, "class Odd(Exception): pass\nraise Odd('strange words')")
        self.assertFalse(one.taken)
        one.close()

    def test_code_that_the_board_does_not_take_in_is_an_error(self):
        one = board.Board(mock.Mock)
        one.buffer = b"R\x01\x01\x00\x04\x04odd words\r\n\x04>"
        self.assertRaisesRegex(board.DeviceError, "odd words", one.run, "print(5)")

    def test_a_board_that_only_chatters_is_given_up(self):
        clock, port = [0], mock.Mock()
        port.read.side_effect = lambda: b"noise\r\n"
        one = board.Board(lambda: port)
        one.buffer = b"R\x01\x01\x00"

        def now():
            clock[0] += 0.1
            return clock[0]
        with mock.patch.object(board.time, "monotonic", now):
            self.assertRaisesRegex(board.NoAnswer, "take in", one.run, "print(5)")

    def test_strange_answers_of_a_board(self):
        """Whatever it says: a short message, and no traceback."""
        for name in ("eg_look(", "eg_wlan().scan", "eg_join(", "eg_i2c(", "eg_read()", "eg_sha(", "eg_remove("):
            for answer in ("[]", "5", "null", "{}", '"x"', "[[1, 2], 5]", '[{"air": null}, {}]', "[" * 5000):
                if (name, answer) in (("eg_wlan().scan", "[]"), ("eg_i2c(", "[]"), ("eg_remove(", "[]"), ("eg_sha(", "null"), ("eg_sha(", '"x"')):
                    continue  # proper ones
                port = mock.Mock()
                one = board.Board(lambda: port)
                one.run = lambda code, seconds=0: answer + "\n"
                with self.subTest(name, answer=answer[:20]), self.assertRaisesRegex(board.DeviceError, "something unexpected"):
                    if name == "eg_look(":
                        one.ask(name, proper=board.is_look)
                    elif name == "eg_wlan().scan":
                        one.ask(name, proper=board.are_networks)
                    elif name == "eg_i2c(":
                        one.ask(name, proper=board.list_of(int))
                    elif name == "eg_read()":
                        one.ask(name, proper=board.are_readings)
                    elif name == "eg_sha(":
                        one.ask(name, proper=board.is_sha)
                    else:
                        one.ask(name, proper=lambda a: type(a[0]) is bool and board.list_of(str)(a[1]))

    def test_a_mistake_in_the_program_shows_no_secret(self):
        self.start()
        with mock.patch.object(board, "match", side_effect=LookupError(KEY + PASSWORD)):
            code, said = self.set_up()
        self.assertEqual(code, 1)
        self.assertIn("a mistake in this program (LookupError in line", said)
        self.assertIn("Nothing on the board is approved", said)

    def test_a_loose_wire(self):
        self.start(env={"EG_LOOSE": "1"})
        code, said = self.set_up(ANSWERS + [("Enter tries again", ""), ("Enter tries again", "go")])
        self.assertRegex(said, "air +no reading. OSError: .*19")
        self.assertIn("approved.json", self.files(), said)

    def test_it_needs_the_right_board(self):
        real = board.LOOK
        for old, new, words in (("import network\n        wifi = hasattr(network, \"WLAN\")", "wifi = False", "no Wi-Fi"), ("safe = hasattr", "safe = not hasattr", "cannot check the hub's certificate"),
                                ("sys.implementation[0]", "'circuitpython'", "not MicroPython")):
            self.assertIn(old, real)
            with self.subTest(words), mock.patch.object(board, "LOOK", real.replace(old, new)):
                self.start()
                code, said = self.set_up()
                self.assertEqual(code, 1)
                self.assertIn(words, said)
                self.pretend.off()

    def test_a_device_that_is_no_board(self):
        class Silent:
            def read(self):
                time.sleep(0.02)
                return b"\x00garbage"

            def write(self, data):
                pass

            close = write_all = lambda self: None

        self.start()
        board.eg_serial.Port = lambda device: Silent()
        real = board.Board.enter
        with mock.patch.object(board.Board, "enter", lambda it: real(it, 2)):
            code, said = self.set_up()
        self.assertEqual(code, 1)
        self.assertIn("\n    2. Hold the button BOOTSEL", said)
        self.assertIn("esptool", said)


class FromTheHub(unittest.TestCase):
    def test_names_that_are_none_are_left_out(self):
        hub = REAL_HUB({"EG_URL": "http://localhost:9", "EG_NODE_ID": "n", "EG_NODE_KEY": KEY})
        for given, kept in (([{"key": "ok"}, {"key": "a\x1b[2J"}, {"key": 5}, {}, "x"], [{"key": "ok"}]), ("x", []), (None, [])):
            with mock.patch.object(hub.node, "sync", return_value={"channels": given}):
                self.assertEqual(hub.channels(), kept)


    def test_answers_that_are_none(self):
        """Such as from a web server whose hub restarts. The owner can try again, and readings are asked for again then."""
        hub = REAL_HUB({"EG_URL": "http://localhost:9", "EG_NODE_ID": "n", "EG_NODE_KEY": KEY})
        answers = [[], None, AttributeError("get"), http.client.IncompleteRead(b""), http.client.BadStatusLine("x"), {"channels": [], "picked": ["a", 5, []]}]
        asked, out = [], io.StringIO()

        def fresh():
            asked.append(1)
            return {}
        with mock.patch.object(hub.node, "sync", side_effect=answers), mock.patch.object(board, "ask"), contextlib.redirect_stdout(out):
            self.assertEqual(hub.send(readings=fresh)["picked"], ["a"])
        self.assertEqual(len(asked), len(answers))
        self.assertEqual(out.getvalue().count("not in order"), 5)


class Protocol(unittest.TestCase):
    def test_a_second_ctrl_c_comes_only_after_the_watchdog(self):
        """A controller that is making its outputs safe must not be stopped at it."""
        now, sent = [100.0], []

        class Port:
            def read(self):
                now[0] += 0.25
                return b""

            def write(self, data):
                sent.append((now[0], data))
        one = board.Board(Port, sleep=lambda s: None)
        with mock.patch.object(board.time, "monotonic", lambda: now[0]):
            self.assertRaises(board.NoAnswer, one.enter)
        times = [t for t, data in sent if b"\x03" in data]
        self.assertGreater(len(times), 1)
        self.assertTrue(all(b - a > 9 for a, b in zip(times, times[1:])), times)


class Parts(unittest.TestCase):
    INFO = {"machine": "Raspberry Pi Pico W with RP2040", "platform": "rp2"}

    def test_pins(self):
        pico, old, new = board.Pins(self.INFO), board.Pins({"machine": "Generic ESP32 module with ESP32", "platform": "esp32"}), board.Pins({"machine": "Generic ESP32S3 module with ESP32S3", "platform": "esp32"})
        self.assertEqual(pico.two("4, 5"), {"i2c_bus": 0, "scl": 5, "sda": 4})
        self.assertEqual(pico.two("2 3"), {"i2c_bus": 1, "scl": 3, "sda": 2})
        self.assertEqual(old.two("21 22"), {"i2c_bus": 0, "scl": 22, "sda": 21})
        self.assertEqual(pico.two(""), {})
        for pins, answer in ((pico, "5 4"), (pico, "4 3"), (pico, "4"), (pico, "a b"), (pico, "24 25"), (old, "34 22"), (old, "6 7"), (old, "21 21")):
            with self.subTest(answer), self.assertRaises(ValueError):
                pins.two(answer)
        self.assertRaises(ValueError, old.one, "34", wire=True)
        for pin in (34, 0, 12, 1, 20, 28, 40):
            self.assertRaises(ValueError, old.one, str(pin), True)
        self.assertEqual((old.one("34"), new.one("12", True), old.one("25", True)), (34, 12, 25))
        chip = lambda name: board.Pins({"machine": "Generic %s module with %s" % (name, name), "platform": "esp32"})
        for name, never, no_output, free in (("ESP32S3", (19, 20, 22, 26, 32, 33, 37, 49, 400), (0, 3, 45, 46), (1, 21, 38, 48)), ("ESP32S2", (20, 25, 30, 47), (0, 46), (1, 33)),
                                             ("ESP32C3", (11, 12, 18, 19, 22), (2, 8, 9, 21), (0, 10)), ("ESP32C6", (12, 13, 24, 31), (8, 9, 15), (0, 23))):
            pins = chip(name)
            for pin in never:
                self.assertRaises(ValueError, pins.one, str(pin))
            for pin in no_output:
                self.assertRaises(ValueError, pins.one, str(pin), True)
                self.assertEqual(pins.one(str(pin)), pin)
            for pin in free:
                self.assertEqual(pins.one(str(pin), True), pin)
        self.assertRaises(ValueError, chip("ESP32S2").two, "46 4")
        self.assertRaises(ValueError, chip("ESP32S2").one, "46", wire=True)
        self.assertRaisesRegex(ValueError, "cannot see whether they do on yours", chip("ESP32S3").one, "35")
        self.assertRaises(ValueError, board.Pins({"machine": "Generic ESP32 module with SPIRAM with ESP32", "platform": "esp32"}).one, "16")
        with contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(chip("ESP32C5").one("7", True), 7)
        self.assertIn("does not know which pins of an ESP32-C5", out.getvalue())
        s2 = chip("ESP32S2")
        level = board.drivers_for_boards()["level_switch"]
        with mock.patch.object(board, "setting", lambda spec, key, *_: {"pin": 46 if not s2.used and next(pins_asked, None) else 12, "pull": "up"}.get(key, spec.get("default"))), contextlib.redirect_stdout(io.StringIO()) as out:
            pins_asked = iter((1,))
            self.assertEqual(board.configure("level_switch", level, s2, {})["settings"]["pin"], 12)
        self.assertIn("always pulled down", out.getvalue())
        pico.used[17] = "a relay"
        self.assertRaisesRegex(ValueError, "a relay", pico.one, "17")

    def test_every_driver_can_be_chosen(self):
        """So that a new driver is not forgotten here."""
        for name, d in board.drivers_for_boards().items():
            with self.subTest(name):
                ways = "pin" in d["settings"], "onewire" in d["uses"], any(board.fits_address(d, name, a) for a in range(128))
                self.assertEqual(sum(ways), 1, "a pin, a serial number, or an address")
        self.assertFalse([name for name in board.drivers_for_boards() if name.startswith(("mqtt", "wifi", "homeassistant"))], "a board cannot use them")
        with open(os.path.join(HARDWARE, "drivers", "scd4x", "driver.py"), encoding="utf-8") as fh:
            self.assertRegex(fh.read(), r"i2c\((0x62|98|ADDRESS)\)")

    def test_ports(self):
        self.assertIsInstance(REAL_SERIAL.ports(), list)
        for bad in ("..\\x", "COM5\\..", "/dev/there-is-none"):
            self.assertRaises(REAL_SERIAL.SerialError, REAL_SERIAL.Port, bad)


@unittest.skipIf(os.name == "nt", "needs a pseudo terminal")
class SerialPort(unittest.TestCase):
    def test_bytes_go_through_as_they_are(self):
        import pty
        far, near = pty.openpty()
        port = REAL_SERIAL.Port(os.ttyname(near))
        everything = bytes(range(256)) * 8
        port.write(everything[:256])
        got = b""
        while len(got) < 256:
            got += os.read(far, 4096)
        self.assertEqual(got, everything[:256])
        threading.Thread(target=os.write, args=(far, everything), daemon=True).start()
        got = b""
        while len(got) < len(everything):
            got += port.read()
        self.assertEqual(got, everything)
        self.assertEqual(port.read(), b"")
        os.close(near)
        os.close(far)
        with self.assertRaises(REAL_SERIAL.Gone):
            for _ in range(5):
                port.read()
        port.close()

    def test_rts_goes_off_before_dtr(self):
        """In the other order, some boards restart."""
        import pty
        import struct
        import termios
        far, near = pty.openpty()
        port, calls = REAL_SERIAL.Port(os.ttyname(near)), []
        with mock.patch.object(REAL_SERIAL.fcntl, "ioctl", lambda fd, what, arg: calls.append((what, struct.unpack("I", arg)[0]))):
            port.close()
        self.assertEqual(calls, [(termios.TIOCMBIC, termios.TIOCM_RTS), (termios.TIOCMBIC, termios.TIOCM_DTR)])
        os.close(near)
        os.close(far)


@unittest.skipUnless(shutil.which("openssl"), "needs openssl")
class Certificates(unittest.TestCase):
    def test_the_right_authority_is_found_among_many(self):
        folder = tempfile.mkdtemp(prefix="eg-setup-")
        self.addCleanup(shutil.rmtree, folder, True)
        at = lambda name: os.path.join(folder, name)

        def make(name, by, *extensions):
            args = ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=" + name, "-keyout", at(name + ".key"), "-out", at(name + ".pem")]
            for e in extensions:
                args += ["-addext", e]
            subprocess.run(args + (["-CA", at(by + ".pem"), "-CAkey", at(by + ".key")] if by else []), check=True, capture_output=True, env=dict(os.environ, MSYS_NO_PATHCONV="1"))

        def pem(name):
            with open(at(name + ".pem"), encoding="ascii") as fh:
                return fh.read()

        for name in ("one", "two", "three", "four", "five"):
            make(name, None)
        make("between", "three", "basicConstraints=critical,CA:TRUE")
        make("hub", "between", "basicConstraints=critical,CA:FALSE", "subjectAltName=DNS:localhost")

        def serve(chain):
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            with open(at("chain.pem"), "w", encoding="ascii") as fh:
                fh.write("".join(pem(n) for n in chain))
            context.load_cert_chain(at("chain.pem"), at("hub.key"))
            listener = socket.create_server(("127.0.0.1", 0))
            self.addCleanup(listener.close)

            def work():
                while True:
                    try:
                        plain, _ = listener.accept()
                    except OSError:
                        return
                    try:
                        with context.wrap_socket(plain, server_side=True) as secure:
                            secure.recv(1)
                    except OSError:
                        pass
            threading.Thread(target=work, daemon=True).start()
            return "https://localhost:%d" % listener.getsockname()[1]

        def trusting(*names):
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            context.load_verify_locations(cadata="".join(pem(n) for n in names))
            return mock.patch.object(ssl, "create_default_context", return_value=context)

        good, short = serve(["hub", "between"]), serve(["hub"])
        with trusting("one", "two", "three", "four", "five"):
            self.assertEqual(board.root_for(good), ssl.PEM_cert_to_DER_cert(pem("three")))
            self.assertEqual(board.name_of(board.root_for(good)), "three")
            self.assertRaisesRegex(board.DeviceError, "does not trust", board.root_for, short)
        with trusting("one", "two"):
            self.assertRaisesRegex(board.DeviceError, "does not trust", board.root_for, good)
        with trusting("one", "three", "between", "two"):
            self.assertRaisesRegex(board.DeviceError, "whole chain", board.root_for, short)
        # A computer that has them only in a folder, as many with Linux.
        os.mkdir(at("certs"))
        for n, name in enumerate(("one", "two", "three")):
            shutil.copy(at(name + ".pem"), at("certs/0123456%d.0" % n))
        shutil.copy(at("between.pem"), at("certs/not-used.pem"))
        with open(at("certs/01234569.0"), "w", encoding="ascii") as fh:
            fh.write("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n")
        empty = mock.patch.object(ssl, "create_default_context", return_value=ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT))
        with empty, mock.patch.object(ssl, "get_default_verify_paths", return_value=mock.Mock(capath=at("certs"))):
            self.assertEqual(board.root_for(good), ssl.PEM_cert_to_DER_cert(pem("three")))
            self.assertRaisesRegex(board.DeviceError, "does not trust", board.root_for, short)
        with empty, mock.patch.object(ssl, "get_default_verify_paths", return_value=mock.Mock(capath=None)):
            self.assertRaisesRegex(board.DeviceError, "knows no certificate authorities", board.root_for, good)
        with trusting("three"):
            self.assertRaisesRegex(board.DeviceError, "cannot reach", board.root_for, "https://localhost:1")


if __name__ == "__main__":
    unittest.main()
