# SPDX-License-Identifier: AGPL-3.0-or-later
"""Safety behaviour of hardware/eg_node.py, with simulated hardware and a simulated hub.

Every test drives the real main() loop. Nothing here touches a pin or the network.
Run with: npm test   (or: python3 test/eg_node_test.py)
"""
import contextlib
import datetime
import hashlib
import hmac
import io
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "hardware"))
import eg_node  # noqa: E402

T0 = 1_800_000_000_000
ENV = {"EG_URL": "http://localhost:1", "EG_NODE_ID": "n_test", "EG_NODE_KEY": "simulated-key"}


UNLIMITED = {"pump": {"maxOnSec": None}, "valve": {"maxOnSec": None}}
real_clock, real_sleep = time.monotonic, time.sleep


def command(cid, value=1, channel="pump", age=0):
    return {"id": cid, "channel": channel, "value": value, "issued": T0 - age}


class Rig:
    """A simulated pump, simulated sensors and a scripted hub. Each entry of `hub` is the
    list of commands one sync returns, or an exception that sync raises."""

    def __init__(self, hub=(), read=None, apply=None, safe=None, argv=(), cycles=None,
                 limits=UNLIMITED, hang=2):
        self.hub, self.argv = list(hub), list(argv)
        self.cycles = cycles or max(1, len(self.hub))
        self.pump = 1          # as if left running by an earlier crash
        self.safe_calls = 0
        self.values, self.acks, self.declined, self.applied, self.events = [], [], [], [], []
        self._read = read or (lambda rig: {"pump": rig.pump})
        self._apply, self._safe = apply, safe
        self.sleeps = 0
        self.limits, self.hang = limits, hang
        self.simulated = ()    # the syncs, counted from 1, that find the project in Simulation
        self.skipped = 0       # seconds slept through at once
        self.pump_log = []     # (time, value) of every change that reached the pump

    def clock(self):
        return real_clock() + self.skipped

    def note(self):
        self.pump_log.append((round(self.clock() - self.started), self.pump))

    def turned_on(self):
        return [(channel, value) for channel, value in self.applied if value]

    def read(self):
        return self._read(self)

    def apply(self, channel, value):
        self.events.append(("apply", channel, value))
        if self._apply:
            self._apply(self, channel, value)
        self.pump = value
        self.note()
        self.applied.append((channel, value))

    def safe(self):
        self.safe_calls += 1
        self.events.append(("safe",))
        if self._safe:
            self._safe(self)
        self.pump = 0
        self.note()

    def sync(self, _node, values, acks=(), describe=False, limits=0, refused=None, _retry=True):
        self.values.append(dict(values))
        self.acks.append(list(acks))
        self.declined.append(_node.declined)
        self.events.append(("sync",))
        step = self.hub[len(self.values) - 1] if len(self.values) <= len(self.hub) else []
        if isinstance(step, BaseException):
            raise step
        mode = "simulation" if len(self.values) in self.simulated else "live"
        return {"serverTime": T0, "mode": mode, "commands": step}

    def sleep(self, seconds):
        # The helper threads must get their turn. Older versions of Python on Windows cannot sleep for less than 15 ms.
        until = time.perf_counter() + (0.0005 if seconds < 0.1 else 0)
        real_sleep(0)
        while time.perf_counter() < until:
            real_sleep(0)
        self.skipped += seconds
        if len(self.values) >= self.cycles:
            raise KeyboardInterrupt
        self.sleeps += 1

    def run(self):
        out = io.StringIO()
        names = [n for n in ("SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK") if hasattr(signal, n)]
        before = {n: signal.getsignal(getattr(signal, n)) for n in names}
        rig = self
        self.started = self.clock()
        try:
            with mock.patch.object(eg_node, "read_sensors", self.read), \
                 mock.patch.object(eg_node, "apply_command", self.apply), \
                 mock.patch.object(eg_node, "fail_safe", self.safe), \
                 mock.patch.object(eg_node.Node, "sync", lambda node, *a, **k: rig.sync(node, *a, **k)), \
                 mock.patch.object(eg_node.time, "sleep", self.sleep), \
                 mock.patch.object(eg_node.time, "monotonic", self.clock), \
                 mock.patch.object(eg_node, "LIMITS", self.limits), \
                 mock.patch.object(eg_node.os, "_exit", lambda code: None), \
                 mock.patch.multiple(eg_node, HANG_SECONDS=self.hang, RETRY_SECONDS=0.1, GRACE_SECONDS=self.hang / 5, SWITCH_OFF_SECONDS=self.hang / 2), \
                 mock.patch.object(sys, "argv", ["eg_node.py", *self.argv]), \
                 mock.patch.dict(os.environ, ENV), \
                 contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
                try:
                    self.code = eg_node.main()
                except KeyboardInterrupt:
                    self.code = 0
        finally:
            for n, handler in before.items():
                signal.signal(getattr(signal, n), handler)
        self.log = out.getvalue()
        return self


def boom(*_):
    raise OSError("simulated I/O error")


class SensorFailures(unittest.TestCase):
    def test_read_sensors_error_is_logged_outputs_go_safe_and_the_loop_keeps_running(self):
        seen = []

        def read(rig):
            seen.append((len(seen), rig.pump))
            if len(seen) == 2:
                raise OSError("simulated I/O error")
            return {"pump": rig.pump}

        rig = Rig(hub=[[command("c1")], [], []], read=read).run()
        self.assertEqual(len(rig.values), 3, "the loop kept syncing")
        self.assertIn("simulated I/O error", rig.log)
        self.assertEqual(seen[1][1], 1, "the pump was on when the sensor failed")
        self.assertEqual(seen[2][1], 0, "and off afterwards")

    def test_one_bad_sensor_does_not_hide_the_others(self):
        rig = Rig(hub=[[]], read=lambda rig: {"level": 42.5, "temp": boom, "ph": lambda: 6.1}).run()
        self.assertEqual(rig.values, [{"level": 42.5, "ph": 6.1}])
        self.assertIn("temp", rig.log)

    def test_unusable_readings_are_dropped_not_sent(self):
        bad = {"nan": float("nan"), "inf": float("inf"), "none": None, "text": "wet", "huge": 10 ** 400, 7: 1}
        rig = Rig(hub=[[]], read=lambda rig: {"level": 1, "door": True, **bad}).run()
        self.assertEqual(rig.values, [{"level": 1, "door": True}])

    def test_while_a_sensor_stays_broken_outputs_only_accept_their_safe_value(self):
        read = lambda rig: {"level": boom if len(rig.values) < 4 else 50}  # noqa: E731
        batch = lambda n: [command(f"on{n}"), command(f"off{n}", 0)]  # noqa: E731
        rig = Rig(hub=[[], [], batch(1), [], [command("on2")], []], read=read).run()
        self.assertEqual(rig.log.count("simulated I/O error"), 1, "logged once")
        self.assertEqual(rig.safe_calls, 3, "start, fault, stop")
        self.assertEqual(rig.applied, [("pump", 0), ("pump", 1)])
        self.assertEqual((rig.acks[3], rig.acks[5]), (["off1"], ["on2"]), "works again with the sensor")

    def test_a_command_arriving_with_a_new_fault_does_not_undo_the_safe_state(self):
        rig = Rig(hub=[[command("c1")], []], read=lambda rig: {"level": boom}).run()
        self.assertEqual(rig.applied, [])
        self.assertEqual(rig.acks, [[], []])

    def test_wrong_return_type(self):
        rig = Rig(hub=[[], []], read=lambda rig: None).run()
        self.assertEqual(rig.values, [{}, {}])


class CommandFailures(unittest.TestCase):
    def test_failed_command_goes_safe_is_never_acknowledged_and_the_loop_keeps_running(self):
        def jam(rig, _channel, _value):
            rig.pump = 1  # it moved, then failed
            raise OSError("simulated I/O error")

        rig = Rig(hub=[[command("c1")], [], []], apply=jam).run()
        self.assertEqual(rig.acks, [[], [], []])
        self.assertEqual(rig.values[1], {"pump": 0}, "safe before the next reading")
        self.assertIn("simulated I/O error", rig.log)

    def test_the_rest_of_a_failed_batch_is_not_applied_or_acknowledged(self):
        def jam(_rig, channel, _value):
            if channel == "valve":
                raise OSError("simulated I/O error")

        batch = [command("c1"), command("c2", channel="valve"), command("c3")]
        rig = Rig(hub=[batch, []], apply=jam).run()
        self.assertEqual(rig.applied, [("pump", 1)])
        self.assertEqual(rig.acks[1], [], "c1 was undone by the safe state, so it is not reported as done")
        self.assertEqual(rig.values[1], {"pump": 0})

    def test_refused_command_is_not_acknowledged_and_does_not_disturb_the_others(self):
        def limit(_rig, channel, _value):
            if channel == "valve":
                raise eg_node.CommandRefused("over my own limit")

        rig = Rig(hub=[[command("c1", channel="valve"), command("c2")], []], apply=limit).run()
        self.assertEqual(rig.acks[1], ["c2"])
        self.assertEqual(rig.values[1], {"pump": 1})

    def test_good_command_is_acknowledged_and_stale_one_is_dropped(self):
        rig = Rig(hub=[[command("old", age=31_000), command("new")], []]).run()
        self.assertEqual(rig.applied, [("pump", 1)])
        self.assertEqual(rig.acks[1], ["new"])

    def test_malformed_command_is_a_failure_not_a_crash(self):
        rig = Rig(hub=[[{"id": "c1"}], []]).run()
        self.assertEqual(len(rig.values), 2)
        self.assertEqual(rig.acks[1], [])


class HubFailures(unittest.TestCase):
    def test_unreachable_hub_goes_safe_after_five_failures(self):
        down = eg_node.NodeError("cannot reach the hub")
        rig = Rig(hub=[[command("c1")], down, down, down, down, down, []]).run()
        self.assertEqual(rig.values[5], {"pump": 1}, "a short outage changes nothing")
        self.assertEqual(rig.values[6], {"pump": 0})

    def test_unexpected_error_while_syncing_counts_as_a_failed_sync(self):
        odd = ValueError("simulated truncated reply")
        rig = Rig(hub=[[command("c1")], odd, odd, odd, odd, odd, []]).run()
        self.assertEqual(rig.values[6], {"pump": 0})


class FailSafeItself(unittest.TestCase):
    def test_a_failing_fail_safe_is_retried_and_blocks_commands_until_it_works(self):
        def stuck(rig):
            if rig.safe_calls <= 2:
                raise OSError("simulated stuck relay")

        rig = Rig(hub=[[command("c1")], [command("c2")], []], safe=stuck).run()
        self.assertEqual(rig.turned_on(), [("pump", 1)])
        self.assertEqual(rig.acks, [[], [], ["c2"]])
        self.assertIn("simulated stuck relay", rig.log)

    def test_exit_code_reports_that_the_safe_state_was_never_reached(self):
        self.assertNotEqual(Rig(hub=[[]], safe=boom).run().code, 0)


class SafeStateIsOn(unittest.TestCase):
    """An air pump that must keep running if anything goes wrong. The hub sends an "off" with every sync
    until it is confirmed, so the same one can come again after the safe state has overruled it."""
    AIR = {"pump": {"safe": 1, "min": 0, "max": 1, "maxOnSec": None}}

    def rig(self, pressed, cycles=8, broken=(), again=None):
        """`pressed`: before which sync the owner pressed "off", `again`: and pressed it once more."""
        reads, times = [0], {}

        def read(rig):
            reads[0] += 1

            def ph():
                if reads[0] in broken:
                    raise OSError("simulated I/O error")
                return 6.0
            return {"pump": rig.pump, "ph": ph}

        rig = Rig(read=read, limits=self.AIR, cycles=cycles)
        rig.air = []

        def sync(_node, values, acks=(), describe=False, limits=0, refused=None, _retry=True):
            n = len(rig.values) + 1
            rig.values.append(dict(values))
            rig.acks.append(list(acks))
            rig.air.append(rig.pump)
            now, commands = rig.clock(), []
            for cid, when in (("c1", pressed), ("c2", again)):
                if when is not None and n >= when and not any(cid in done for done in rig.acks):
                    times.setdefault(cid, now)
                    commands.append({"id": cid, "channel": "pump", "value": 0, "issued": T0 - (now - times[cid]) * 1000})
            return {"serverTime": T0, "mode": "live", "commands": commands}

        rig.sync = sync

        def make_on():
            rig.pump = 1
            rig.safe_calls += 1
            rig.air.append("safe")
        rig.safe = make_on
        return rig

    def test_an_off_from_before_the_safe_state_does_not_undo_it(self):
        rig = self.rig(pressed=2, broken=(3,)).run()
        self.assertEqual([v for _, v in rig.applied][:1], [0], "at first it is obeyed")
        self.assertEqual(rig.air, ["safe", 1, 1, "safe", 1, 1, 1, 1, 1, 1, "safe"], rig.log)
        self.assertEqual([a for a in rig.acks if a], [], "and it was not reported as done")

    def test_a_new_off_after_the_recovery_is_obeyed(self):
        rig = self.rig(pressed=2, broken=(3,), again=6).run()
        self.assertEqual(rig.air[-4:], [1, 0, 0, "safe"], rig.log)
        self.assertEqual([a for a in rig.acks if a], [["c2"]])

    def test_a_restart_does_not_bring_the_old_off_back(self):
        rig = self.rig(pressed=1, cycles=5)
        real, began = rig.sync, rig.clock()

        def sync(*args, **more):  # pressed a second before this program was started
            reply = real(*args, **more)
            for c in reply["commands"]:
                c["issued"] = T0 - (rig.clock() - began + 1) * 1000
            return reply

        rig.sync = sync
        rig.run()
        self.assertEqual((rig.applied, rig.pump), ([], 1), rig.log)

    def test_an_off_from_before_the_longest_run_time_does_not_start_another(self):
        rig = self.rig(pressed=2, cycles=14)
        rig.limits = {"pump": {"safe": 1, "min": 0, "max": 1, "maxOnSec": 5, "restSec": 1}}  # at 0 for 5 seconds at most
        real = rig.sync

        def sync(*args, **more):  # a hub that never takes note of the confirmation
            rig.acks.clear()
            return real(*args, **more)

        rig.sync = sync
        rig.run()
        self.assertEqual(rig.applied, [("pump", 0)] * rig.applied.count(("pump", 0)) + [("pump", 1)], rig.log)
        self.assertIn(("pump", 0), rig.applied)

    def script(self, rig, *replies):
        """`replies`: for each sync a function of the time that returns (seconds the reply is on its way, commands as (channel, value, age))."""
        def sync(_node, values, acks=(), describe=False, limits=0, refused=None, _retry=True):
            n = len(rig.values)
            rig.values.append(dict(values))
            slow, commands = replies[n](rig.clock()) if n < len(replies) else (0, [])
            given = [{"id": "n%d%s" % (n, c), "channel": c, "value": v, "issued": T0 - age * 1000} for c, v, age in commands]
            rig.skipped += slow
            return {"serverTime": T0, "mode": "live", "commands": given}

        rig.sync = sync
        return rig

    def test_one_given_a_moment_after_the_safe_state_is_obeyed(self):
        nothing = lambda now: (0, [])
        rig = self.script(self.rig(pressed=None, cycles=5), nothing, nothing, lambda now: (0, [("pump", 0, 1.5)]))  # 4 s after the start
        rig.run()
        self.assertEqual(rig.applied, [("pump", 0)], rig.log)

    def test_a_slow_reply_does_not_make_an_old_command_look_new(self):
        nothing = lambda now: (0, [])
        rig = self.script(self.rig(pressed=None, cycles=6, broken=(3,)), nothing, nothing, nothing, lambda now: (5, [("pump", 0, 3)]))
        rig.run()  # the safe state was 2 s before that request, and the command 3 s before it
        self.assertEqual(rig.applied, [], rig.log)

    def test_a_slow_request_after_a_safe_state_costs_one_press_at_most(self):
        nothing = lambda now: (0, [])
        press = lambda now: (5, [("pump", 0, 3), ("pump", 1, 3)])  # given on the way, so really after the safe state
        rig = self.script(self.rig(pressed=None, cycles=8, broken=(3,)), nothing, nothing, nothing, press, nothing, lambda now: (0, [("pump", 0, 0)]))
        rig.run()
        self.assertEqual(rig.applied, [("pump", 1), ("pump", 0)], "the safe value always counts, and so does the next press: " + rig.log)

    def test_a_limit_on_one_output_does_not_hold_up_another(self):
        nothing = lambda now: (0, [])
        rig = self.script(self.rig(pressed=None, cycles=8), nothing, lambda now: (0, [("pump", 0, 0)]), nothing, nothing, nothing,
                          lambda now: (0, [("valve", 1, 4), ("pump", 0, 4)]))
        rig.limits = {"pump": {"safe": 1, "min": 0, "max": 1, "maxOnSec": 5, "restSec": 1}, "valve": {"maxOnSec": None}}
        rig.run()
        self.assertEqual([a for a in rig.applied if a[0] == "valve"], [("valve", 1)], rig.log)
        self.assertEqual(rig.applied.count(("pump", 0)), 1, rig.log)

    def test_one_given_while_the_safe_state_was_not_reached_yet_is_old(self):
        nothing = lambda now: (0, [])
        rig = self.script(self.rig(pressed=None, cycles=6, broken=(3,)), nothing, nothing, nothing, lambda now: (0, [("pump", 0, 3)]))
        done = rig.safe

        def slow():
            if rig.safe_calls == 1:
                rig.skipped += 1.5
            done()

        rig.safe = slow
        rig.run()
        self.assertEqual(rig.applied, [], rig.log)

    def test_an_on_from_before_the_safe_state_does_not_undo_it_either(self):
        rig = self.rig(pressed=2, broken=(3,))
        rig.limits = {"pump": {"safe": 0, "min": 0, "max": 1, "maxOnSec": None}}
        rig.safe = lambda: setattr(rig, "pump", 0)
        real = rig.sync

        def sync(*args, **more):
            reply = real(*args, **more)
            for c in reply["commands"]:
                c["value"] = 1
            return reply

        rig.sync = sync
        rig.run()
        self.assertEqual((rig.applied, rig.pump), ([("pump", 1)], 0), rig.log)


class Stopping(unittest.TestCase):
    def test_ctrl_c_leaves_outputs_safe(self):
        rig = Rig(hub=[[command("c1")]]).run()
        self.assertEqual(rig.applied, [("pump", 1)])
        self.assertEqual((rig.pump, rig.code), (0, 0))

    def test_once_leaves_outputs_safe(self):
        rig = Rig(hub=[[command("c1")]], argv=["--once"]).run()
        self.assertEqual((rig.pump, rig.code), (0, 0))

    def test_once_reports_a_hardware_fault(self):
        self.assertEqual(Rig(hub=[[]], read=boom, argv=["--once"]).run().code, 1)

    def test_starting_puts_outputs_in_the_safe_state_first(self):
        self.assertEqual(Rig(hub=[[]]).run().values[0], {"pump": 0})

    def test_every_stop_signal_leaves_outputs_safe(self):
        for name in ("SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"):
            if not hasattr(signal, name):
                continue
            with self.subTest(name):
                number = getattr(signal, name)
                if name != "SIGINT" and signal.getsignal(number) == signal.SIG_IGN:
                    continue

                def interrupted(_rig, _channel, _value, number=number):
                    _rig.pump = 1
                    signal.raise_signal(number)  # arrives halfway through a command

                rig = Rig(hub=[[command("c1")], []], apply=interrupted).run()
                self.assertEqual((rig.pump, rig.code), (0, 0))
                self.assertEqual(rig.acks, [[]], "stopped at once")

    def test_a_second_ctrl_c_cannot_cut_the_safe_state_short(self):
        def impatient(rig):
            if rig.applied:
                signal.raise_signal(signal.SIGINT)

        rig = Rig(hub=[[command("c1")]], safe=impatient,
                  apply=lambda rig, *_: rig.applied.append(1) or signal.raise_signal(signal.SIGINT)).run()
        self.assertEqual((rig.pump, rig.code), (0, 0))

    def test_a_stop_swallowed_by_sensor_code_still_stops_before_anything_else_happens(self):
        def careless(rig):
            try:
                signal.raise_signal(signal.SIGINT)
            except:  # noqa: E722  what a careless driver does
                pass
            return {}

        rig = Rig(hub=[[command("c1")], []], read=careless).run()
        self.assertEqual((rig.values, rig.applied, rig.sleeps, rig.pump, rig.code), ([], [], 0, 0, 0))

    def test_a_stop_swallowed_by_a_command_stops_the_batch(self):
        def careless(_rig, _channel, _value):
            try:
                signal.raise_signal(signal.SIGINT)
            except:  # noqa: E722
                pass

        rig = Rig(hub=[[command("c1"), command("c2")], []], apply=careless).run()
        self.assertEqual((rig.applied, rig.sleeps, rig.pump), ([("pump", 1)], 0, 0))

    def test_a_stop_turned_into_a_refusal_stops_the_batch(self):
        def careless(rig, _channel, _value):
            rig.events.append("tried")
            try:
                signal.raise_signal(signal.SIGINT)
            except:  # noqa: E722
                raise eg_node.CommandRefused("driver error")

        rig = Rig(hub=[[command("c1"), command("c2")], []], apply=careless).run()
        self.assertEqual((rig.events.count("tried"), rig.pump), (1, 0))

    def test_a_stop_signal_just_as_the_program_finishes(self):
        real = eg_node.Controller.finish

        def late(controller):
            signal.raise_signal(signal.SIGINT)
            return real(controller)

        with mock.patch.object(eg_node.Controller, "finish", late):
            rig = Rig(hub=[[command("c1")]], argv=["--once"]).run()
        self.assertEqual((rig.pump, rig.code), (0, 0))

    def test_broken_settings_leave_outputs_safe(self):
        for bad in ({"EG_URL": "http://not-local.example"}, {"EG_URL": "http://[bad"}):
            with self.subTest(bad), mock.patch.dict(ENV, bad):
                rig = Rig()
                with self.assertRaises(SystemExit):
                    rig.run()
                self.assertEqual(rig.pump, 0)
        rig = Rig(argv=["--env", "no-such-file.env"])
        with self.assertRaises(SystemExit):
            rig.run()
        self.assertEqual(rig.pump, 0)

    def test_a_stop_signal_during_the_final_safe_state_does_not_cut_it_short(self):
        def late(rig):
            if rig.safe_calls == 2:
                signal.raise_signal(signal.SIGINT)

        rig = Rig(hub=[[command("c1")]], safe=late, argv=["--once"]).run()
        self.assertEqual((rig.pump, rig.code), (0, 0))

    def test_a_real_process_stopped_from_outside_runs_fail_safe(self):
        """What a service manager does (SIGTERM), or Ctrl+Break on Windows."""
        windows = os.name == "nt"
        script = (
            "import sys; sys.dont_write_bytecode = True; sys.path.insert(0, sys.argv.pop(1)); import eg_node\n"
            "eg_node.read_sensors = lambda: print('reading', flush=True) or {}\n"
            "eg_node.fail_safe = lambda: print('simulated pump off', flush=True)\n"
            "sys.exit(eg_node.main())\n"
        )
        child = subprocess.Popen(
            [sys.executable, "-c", script, os.path.dirname(os.path.abspath(eg_node.__file__))],
            env={**os.environ, **ENV}, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if windows else 0)
        try:
            for line in child.stdout:
                if line.strip() == "reading":
                    break
            child.send_signal(signal.CTRL_BREAK_EVENT if windows else signal.SIGTERM)
            rest, _ = child.communicate(timeout=20)
        finally:
            child.kill()
        self.assertIn("simulated pump off", rest)
        self.assertEqual(child.returncode, 0)

    def test_exit_from_sensor_code_still_leaves_outputs_safe(self):
        rig = Rig(hub=[[]], read=lambda rig: sys.exit(3))
        self.assertEqual((rig.run().code, rig.pump), (3, 0))


PUMP = {"pump": {"maxOnSec": 100, "restSec": 50}}
REST = 25  # cycles of 2 s until the break that follows every start is over


class RunTime(unittest.TestCase):
    def runs(self, rig):
        """(from, to) of each time the pump ran."""
        out, on = [], None
        for t, value in rig.pump_log:
            if value and on is None:
                on = t
            elif not value and on is not None:
                out.append((on, t))
                on = None
        return out

    def test_the_run_ends_by_itself_even_when_on_is_sent_again_and_again(self):
        rig = Rig(hub=[[command(f"c{n}")] for n in range(140)], limits=PUMP).run()
        first, second = self.runs(rig)[:2]
        self.assertAlmostEqual(first[1] - first[0], 100, delta=2)
        self.assertAlmostEqual(second[0] - first[1], 50, delta=4, msg="after its break")

    def test_the_run_ends_while_the_hub_is_down(self):
        down = eg_node.NodeError("cannot reach the hub")
        rig = Rig(hub=[[]] * REST + [[command("c1")]] + [down] * 4, argv=["--interval", "60"], limits=PUMP).run()
        start, end = self.runs(rig)[0]
        self.assertAlmostEqual(end - start, 100, delta=2)
        self.assertIn("longest run time", rig.log)

    def test_the_run_ends_while_the_hub_keeps_us_waiting(self):
        rig = Rig(hub=[[]] * REST + [[command("c1")], []], limits={"pump": {"maxOnSec": 3, "restSec": 50}})
        real = rig.sync

        def slow(*args, **kwargs):
            if rig.applied:
                for _ in range(100):  # until the pump is off, or 5 s
                    if not rig.pump:
                        break
                    threading.Event().wait(0.05)
                rig.off_during_sync = not rig.pump
            return real(*args, **kwargs)

        rig.sync = slow
        rig.run()
        self.assertTrue(rig.off_during_sync)

    def test_short_breaks_do_not_get_around_the_limit(self):
        hub = [[]] * REST + [[command(f"c{n}", 0 if n % 20 == 19 else 1)] for n in range(70)]
        rig = Rig(hub=hub, limits=PUMP).run()
        on = [end - start for start, end in self.runs(rig)]
        self.assertGreater(len(on), 2)
        self.assertLessEqual(sum(on[:3]), 102)
        self.assertIn("run time is used up", rig.log)

    def test_a_restart_does_not_give_new_run_time(self):
        rig = Rig(hub=[[command("c1")]] * 3, limits=PUMP).run()
        self.assertEqual(rig.applied, [])

    def test_off_is_always_allowed(self):
        rig = Rig(hub=[[command("c1", 0)], []], limits=PUMP).run()
        self.assertEqual(rig.acks[1], ["c1"])

    def test_only_the_output_whose_time_is_up_is_switched(self):
        limits = {**PUMP, "valve": {"maxOnSec": None}}
        hub = [[]] * REST + [[command("c1"), command("c2", channel="valve")]] + [[]] * 55
        rig = Rig(hub=hub, limits=limits).run()
        self.assertEqual(rig.applied, [("pump", 1), ("valve", 1), ("pump", 0)])
        self.assertEqual(rig.safe_calls, 2, "start and stop")

    def test_an_output_that_does_not_switch_off_brings_everything_to_the_safe_state(self):
        def stuck(_rig, _channel, value):
            if value == 0:
                raise OSError("simulated stuck relay")

        rig = Rig(hub=[[]] * REST + [[command("c1")]] + [[]] * 55, apply=stuck, limits=PUMP).run()
        self.assertEqual((rig.safe_calls, len(self.runs(rig))), (3, 1))
        self.assertAlmostEqual(self.runs(rig)[0][1] - self.runs(rig)[0][0], 100, delta=2)

    def test_a_refused_start_does_not_restart_the_break(self):
        def refuse(rig, _channel, _value):
            if len(rig.values) < REST + 3:
                raise eg_node.CommandRefused("not yet")

        rig = Rig(hub=[[command("c")]] * (REST + 6), apply=refuse, limits=PUMP).run()
        self.assertEqual(rig.applied[:1], [("pump", 1)])

    def test_another_safe_value(self):
        limits = {"pump": {"safe": 1, "maxOnSec": 100, "restSec": 50}}  # may be off for 100 s at most
        rig = Rig(hub=[[]] * REST + [[command("c1", 0)]] + [[]] * 55, limits=limits).run()
        self.assertEqual(rig.applied, [("pump", 0), ("pump", 1)])

    def test_minimum_off_time(self):
        limits = {"pump": {"maxOnSec": None, "minOffSec": 20}}
        rig = Rig(hub=[[command("c", n % 2)] for n in range(40)], limits=limits).run()
        runs = self.runs(rig)
        self.assertGreater(len(runs), 1)
        for (_, end), (start, _) in zip(runs, runs[1:]):
            self.assertGreaterEqual(start - end, 19)


class OwnLimits(unittest.TestCase):
    def test_what_the_controller_refuses_by_itself(self):
        limits = {"pump": {"min": 0, "max": 50, "maxOnSec": None}, "valve": {"max": 9}}
        bad = [command("a", 51), command("b", -1), command("c", float("nan")), command("d", "1"), command("e", 10 ** 400),
               command("f", 1, "valve"), command("g", 1, "heater")]
        rig = Rig(hub=[bad + [command("ok", 50), command("off", 0, "valve")], []], limits=limits).run()
        self.assertEqual(rig.applied, [("pump", 50), ("valve", 0)])
        self.assertEqual(rig.acks[1], ["ok", "off"])
        self.assertIn("LIMITS does not say how long", rig.log)

    def test_a_mistyped_limit_stops_the_program_with_outputs_safe(self):
        for bad in ({"maxOnSecs": 5}, {"maxOnSec": 0}, {"maxOnSec": "60"}, {"maxOnSec": True}, {"maxOnSec": 1.5}, {"min": 5},
                    {"safe": 3, "max": 2}, {"restSec": 9}, {"maxOnSec": 9, "restSec": 5, "minOffSec": 6}, {"max": float("nan")}):
            with self.subTest(bad):
                rig = Rig(limits={"pump": bad})
                with self.assertRaises(SystemExit) as stopped:
                    rig.run()
                self.assertIn("LIMITS for pump", str(stopped.exception))
                self.assertEqual((rig.pump, rig.values), (0, []))


class Hanging(unittest.TestCase):
    """Calls that do not come back. `free` lets them go in the end."""

    def setUp(self):
        self.free = threading.Event()
        self.addCleanup(self.free.set)

    def test_a_hung_sensor_is_a_fault_and_does_not_stop_the_others(self):
        calls = []

        def hang():
            calls.append(1)
            self.free.wait(20)
            return 1

        rig = Rig(hub=[[command("c1")], [command("c2")], []], read=lambda rig: {"temp": hang, "ph": lambda: 6.1}, hang=0.3).run()
        self.assertEqual(rig.values, [{"ph": 6.1}] * 3)
        self.assertEqual(len(calls), 1, "not called again while it hangs")
        self.assertEqual((rig.applied, rig.pump, rig.code), ([], 0, 0))
        self.assertIn("sensor fault: temp: Hung", rig.log)

    def test_a_hung_sensor_that_comes_back_is_used_again(self):
        threads = []

        def hang():
            threads.append(threading.current_thread())
            self.free.wait(20)
            return 1

        def read(rig):
            if len(rig.values) == 2:
                self.free.set()
                threads[0].join(20)  # it ends once the call is back, however busy this computer is
            return {"temp": hang}

        rig = Rig(hub=[[]] * 5, read=read, hang=1).run()
        self.assertEqual((rig.values[0], rig.values[-1]), ({}, {"temp": 1}))

    def test_a_run_ends_while_a_sensor_hangs(self):
        def hang():
            self.free.wait(20)

        rig = Rig(hub=[[]] * REST + [[command("c1")], []], read=lambda rig: {"t": hang if rig.applied else 1}, hang=5,
                  limits={"pump": {"maxOnSec": 3, "restSec": 50}}).run()
        self.assertEqual(rig.applied[1], ("pump", 0), "switched off on time, before the sensor counts as hung")

    def test_a_hung_command_goes_safe_and_is_undone_if_it_comes_through_late(self):
        def hang(rig, _channel, _value):
            self.free.wait(20)

        def read(rig):
            if len(rig.values) == 3:
                self.free.set()
                threading.Event().wait(0.1)
            return {"pump": rig.pump}

        rig = Rig(hub=[[command("c1")], [command("c2")], [], [], []], apply=hang, read=read, hang=0.3).run()
        self.assertEqual(rig.turned_on(), [("pump", 1)], "c1 came through late, c2 was never tried")
        self.assertEqual((rig.values[-1], rig.acks), ({"pump": 0}, [[]] * 5))
        self.assertIn("came through after all", rig.log)

    def test_stopping_waits_for_a_command_and_undoes_it(self):
        def slow(_rig, _channel, _value):
            signal.raise_signal(signal.SIGINT)
            threading.Event().wait(0.8)  # longer than the grace

        rig = Rig(hub=[[command("c1")]], apply=slow, hang=2).run()
        self.assertEqual((rig.turned_on(), rig.pump, rig.code), ([("pump", 1)], 0, 0))

    def test_exit_code_reports_a_command_that_still_hangs(self):
        rig = Rig(hub=[[command("c1")]], apply=lambda *_: self.free.wait(20), hang=0.3).run()
        self.assertEqual(rig.code, 1)
        self.assertIn("MAY STILL BE ON", rig.log)

    def test_a_hung_fail_safe_does_not_stop_the_program_or_let_commands_through(self):
        rig = Rig(hub=[[command("c1")], [command("c2")]], safe=lambda _rig: self.free.wait(20), hang=0.2).run()
        self.assertEqual((len(rig.values), rig.turned_on(), rig.safe_calls, rig.code), (2, [], 1, 1))

    def test_a_hub_that_never_answers_counts_as_unreachable(self):
        rig = Rig(hub=[[]] * 3)
        rig.sync = lambda *a, **k: rig.values.append({}) or self.free.wait(20)
        with mock.patch.object(eg_node, "SYNC_SECONDS", 0.2):
            real, sleeps = rig.sleep, []

            def sleep(seconds):
                sleeps.append(seconds)
                rig.skipped += seconds
                if len(sleeps) > 90:
                    raise KeyboardInterrupt

            rig.sleep = sleep
            rig.run()
        self.assertLessEqual(len(rig.values), 6, "calls do not pile up")
        self.assertIn("the hub is unreachable", rig.log)


HERE = os.path.dirname(os.path.abspath(__file__))
CHANNELS = [{"key": "pump", "kind": "actuator", "type": "boolean", "min": 0, "max": 1},
            {"key": "vent", "kind": "actuator", "type": "number", "min": 0, "max": 100},
            {"key": "level", "kind": "sensor", "type": "number", "min": 0, "max": 100}]
LOW = {"sensor": "level", "block": "below", "at": 15, "clear": 20}


def hub_set(limits=None, revision=5, **more):
    return {"version": 1, "project": "p_1", "revision": revision, "stop": False, "timeZone": "UTC",
            "channels": CHANNELS, "sensors": {}, "limits": limits or {}, **more}


def signed(data, key=ENV["EG_NODE_KEY"], node=ENV["EG_NODE_ID"]):
    text = json.dumps(data)
    message = f"v1:limits:{node}:{hashlib.sha256(text.encode()).hexdigest()}"
    return {"set": text, "signature": hmac.new(key.encode(), message.encode(), hashlib.sha256).hexdigest()}


class SharedCases(unittest.TestCase):
    """The same cases as the hub's own decision function (test/decisions.test.js)."""

    def test_every_case(self):
        with open(os.path.join(HERE, "limits-cases.json"), encoding="utf-8") as fh:
            shared = json.load(fh)
        kinds = {c["key"]: c for c in shared["channels"]}
        channels = [{k: c[k] for k in ("key", "kind", "type", "min", "max")} for c in shared["channels"]]
        self.assertGreater(len(shared["cases"]), 15)
        for case in shared["cases"]:
            with self.subTest(case["name"]):
                data = hub_set(case["limits"], channels=channels, sensors=case.get("sensors", {}))
                hub = eg_node.HubLimits(eg_node.check_set(data))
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
                    readings = {k: (v, at - silent[k] if k in silent else 0) for k, v in values.items()}
                    result = hub.step(at - before, (when + zone).strftime("%Y-%m-%d"), readings)
                    for key in result:
                        hub.sent(key, hub.safe[key])
                        if case.get("follow", True):
                            values[key] = hub.safe[key]
                    for key, value in step.get("expect", {}).items():
                        self.assertEqual(hub.safe[key] if key in result else None, value, f"{key} at {at} s")
                    for key, value in step.get("refused", {}).items():
                        run = 1 if kinds[key]["type"] == "boolean" else 50
                        self.assertEqual(hub.refusal(key, run) is not None, value, f"{key} refused at {at} s")
                    before = at


class FromTheHub(unittest.TestCase):
    """Limits set in the hub: how they arrive, how they are kept, and that they hold."""

    def setUp(self):
        folder = tempfile.mkdtemp()
        self.addCleanup(self.remove, folder)
        self.file = os.path.join(folder, "limits.json")

    def remove(self, folder):
        """The program ends without waiting long for a slow disk, so its last file may still be on its way."""
        end = real_clock() + 60
        while os.path.isdir(folder):
            try:
                shutil.rmtree(folder)
            except OSError:
                if real_clock() > end:
                    raise
                real_sleep(0.1)

    def started(self, rig):
        return [(channel, value) for channel, value in rig.applied if value]

    def saved(self):
        with open(self.file, encoding="utf-8") as fh:
            return fh.read()

    def rig(self, hub, replies=None, argv=(), limits=UNLIMITED, **more):
        """`replies` is what the hub adds to its reply: {number of the sync: {...}}."""
        rig = Rig(hub=hub, limits=limits, argv=["--limits-file", self.file, *argv], **more)
        rig.held, rig.refused, answer = [], [], rig.sync

        def sync(*args, limits=0, **kwargs):
            rig.held.append(limits)
            return {**answer(*args, **kwargs), **(replies or {}).get(len(rig.held) - 1, {})}

        # The client passes these by position.
        def positional(node, values, acks, describe, held, refused):
            rig.refused.append(refused)
            return sync(node, values, acks, describe, limits=held)

        rig.sync = positional
        return rig

    def test_a_signed_set_is_used_saved_and_not_asked_for_again(self):
        first = self.rig([[], []], {0: {"limits": signed(hub_set({"pump": {"maxOnSec": 100}}))}}).run()
        self.assertEqual(first.held, [0, 5])
        again = self.rig([[]]).run()
        self.assertEqual(again.held, [5], "kept over a restart")
        self.assertNotIn(ENV["EG_NODE_KEY"], self.saved())

    def test_what_is_not_accepted(self):
        good = signed(hub_set(revision=5))
        bad = {
            "altered": {**signed(hub_set(revision=9)), "set": json.dumps(hub_set(revision=8))},
            "another key": signed(hub_set(revision=9), key="other"),
            "another node": signed(hub_set(revision=9), node="n_other"),
            "older": signed(hub_set(revision=4)),
            "another project": signed(hub_set(revision=9, project="p_2")),
            "nonsense": {"set": 5, "signature": None},
        }
        for name, sent in bad.items():
            with self.subTest(name):
                rig = self.rig([[], [], []], {0: {"limits": good}, 1: {"limits": sent}}).run()
                self.assertEqual(rig.held, [0, 5, 5])
                self.assertIn("ignored limits from the hub", rig.log)
                self.assertEqual(rig.refused, [None] * 3)
                os.remove(self.file)

    def test_what_it_does_not_understand_lets_nothing_run(self):
        good = signed(hub_set(revision=5))
        bad = {
            "unknown version": hub_set(revision=9, version=2, stop=True),
            "unknown field": hub_set(revision=9, programs=[]),
            "unknown limit": hub_set({"pump": {"maxOnSecs": 5}}, revision=9),
            "limit of a sensor": hub_set({"level": {"maxOnSec": 5}}, revision=9),
            "not a number": hub_set({"pump": {"maxOnSec": "5"}}, revision=9),
            "no dead band": hub_set({"pump": {"interlocks": [{**LOW, "clear": 15}]}}, revision=9),
            "a revision that nothing could follow": hub_set(revision=2 ** 53 - 1),
        }
        for name, sent in bad.items():
            with self.subTest(name):
                on, news = [command("c1")], {"limits": signed(sent)}
                rig = self.rig([[], on, on, [command("c2", 0)], [], on], {0: {"limits": good}, 1: news, 2: news, 3: news, 4: {"limits": signed(hub_set(revision=10))}}).run()
                self.assertEqual(rig.held, [0, 5, 5, 5, 5, 10], "it says which ones it keeps")
                self.assertEqual(rig.refused, [None, None, "not_understood", "not_understood", "not_understood", None])
                self.assertEqual(rig.applied, [("pump", 0), ("pump", 1)], "only off, until the hub sends some that it understands")
                self.assertEqual(rig.log.count("are not understood: "), 1, "said once")
                os.remove(self.file)

    def test_limits_that_are_withdrawn_no_longer_hold_anything_up(self):
        news = {"limits": signed(hub_set(revision=9, version=2))}
        day = {"day": {"date": "2026-03-10", "left": 3600}}
        rig = self.rig([[], [command("c1")], [command("c2")]], {0: {"limits": signed(hub_set(revision=5))}, 1: news, 2: day}).run()
        self.assertEqual(self.started(rig), [("pump", 1)])

    def test_when_the_hub_does_not_know_what_is_safe_its_own_safe_value_counts(self):
        off = {**command("c1", 0), "safe": True}
        vent = {"pump": {"safe": 1, "maxOnSec": None}}
        for limits, hub_limits in ((vent, {}), ({}, {"pump": {"safe": 1}})):
            rig = self.rig([[], [off]], {0: {"limits": signed(hub_set(hub_limits))}}, limits=limits).run()
            self.assertEqual(rig.applied, [("pump", 1)])
            os.remove(self.file)
        rig = self.rig([[off]], limits={}).run()
        self.assertEqual(rig.applied, [("pump", 0)], "off, when nobody ever said")

    def test_in_simulation_only_the_safe_value_is_accepted(self):
        rig = self.rig([[], [command("c1"), command("c2", 0)]])
        rig.simulated = (1, 2)
        rig.run()
        self.assertEqual(rig.applied, [("pump", 0)])
        self.assertIn("Simulation mode", rig.log)

    def test_saved_limits_that_were_altered_let_nothing_run_until_the_hub_sends_them_again(self):
        self.rig([[]], {0: {"limits": signed(hub_set({"pump": {"maxOnSec": 60}}))}}).run()
        saved = self.saved()
        for damaged in (saved.replace("60", "61"), saved[:50], "", "[]"):
            with self.subTest(damaged[:20]):
                with open(self.file, "w", encoding="utf-8") as fh:
                    fh.write(damaged)
                on = [command("c1"), command("c2", 0)]
                rig = self.rig([on, on] + [[]] * 40 + [on], {1: {"limits": signed(hub_set(revision=6))}}).run()
                self.assertEqual(rig.held[:3], [0, 0, 6])
                self.assertEqual(rig.applied[0], ("pump", 0))
                self.assertIn(("pump", 1), rig.applied)
                self.assertIn("were damaged", rig.log)

    def test_the_hub_limit_ends_a_run_while_the_hub_is_down(self):
        down = eg_node.NodeError("cannot reach the hub")
        rig = self.rig([[]] * 40 + [[command("c1")]] + [down] * 4, {0: {"limits": signed(hub_set({"pump": {"maxOnSec": 100}}))}}, limits={}).run()
        self.assertEqual(rig.pump_log[-1][1], 0)
        rig = self.rig([[]] * 40 + [[command("c1")]] + [down] * 4, argv=["--interval", "40"], limits={}).run()
        on = [t for t, v in rig.pump_log if v][0]
        off = [t for t, v in rig.pump_log if not v and t > on][0]
        self.assertAlmostEqual(off - on, 100, delta=3)
        self.assertIn("it has run for as long as it may", rig.log)

    def test_the_stricter_limit_wins_whichever_side_it_is_on(self):
        for own, hubs in ((50, 90), (90, 50)):
            with self.subTest(own=own):
                rig = self.rig([[]] * 40 + [[command("c1")]] + [[]] * 60, {0: {"limits": signed(hub_set({"pump": {"maxOnSec": hubs}}))}},
                               limits={"pump": {"maxOnSec": own}}).run()
                on = [t for t, v in rig.pump_log if v][0]
                off = [t for t, v in rig.pump_log if not v and t > on][0]
                self.assertAlmostEqual(off - on, 50, delta=3)
                os.remove(self.file)

    def test_what_a_driver_says_stays_on_the_controller(self):
        def apply(_rig, _channel, value):
            if value:
                raise eg_node.CommandRefused("cannot open /home/someone/key")

        rig = self.rig([[command("c1")], [], []], apply=apply).run()
        self.assertEqual([d for d in rig.declined if d], [{"c1": eg_node.DRIVER_REFUSED}])
        self.assertIn("cannot open /home/someone/key", rig.log)

    def test_reasons_are_dropped_with_a_message_that_failed(self):
        rig = self.rig([[command("c1", value=float("inf"))], eg_node.NodeError("too long"), [], []]).run()
        self.assertEqual([bool(d) for d in rig.declined][:4], [False, True, False, False])

    def test_an_interlock_stops_the_pump_by_itself(self):
        levels = [50] * 4 + [10] * 3 + [50] * 3
        rig = self.rig([[], [command("c1")], [], [], [], [command("c2")], [command("c2b")], [command("c3")], []],
                       {0: {"limits": signed(hub_set({"pump": {"interlocks": [LOW]}}))}},
                       read=lambda rig: {"pump": rig.pump, "level": levels[len(rig.values)]}).run()
        self.assertEqual([v["pump"] for v in rig.values], [0, 0, 1, 1, 1, 0, 0, 0, 1])
        self.assertIn("refused command for pump: level is too low", rig.log)
        self.assertEqual([d for d in rig.declined if d], [{"c2b": "level is too low"}], "told to the hub, once")
        self.assertEqual(rig.safe_calls, 2, "only the pump was switched")

    def test_the_break_set_in_the_hub_begins_when_the_output_is_really_off(self):
        """Switching off fails for longer than the break. No reading tells what the pump does."""
        tries, stuck = [], lambda rig: rig.pump and 100 < rig.clock() - rig.started < 260

        def apply(rig, _channel, value):
            if not value and stuck(rig):
                tries.append(1)
                boom()

        rig = self.rig([[]] * 32 + [[command(f"c{i}")] for i in range(170)], {0: {"limits": signed(hub_set({"pump": {"maxOnSec": 60, "restSec": 80}}))}},
                       limits={}, read=lambda rig: {"level": 50}, apply=apply, safe=lambda rig: stuck(rig) and boom()).run()
        off = [t for t, v in rig.pump_log if not v and t > 130][0]
        on = [t for t, v in rig.pump_log if v and t > off][0]
        self.assertGreaterEqual(off, 259)
        self.assertGreaterEqual(on - off, 79)
        self.assertLess(on - off, 90)
        self.assertLess(len(tries), 400, "it does not try without pause")

    def test_a_new_set_cannot_turn_a_stop_into_an_on(self):
        """The next set of the same stop says that "on" is the safe value."""
        on = {"pump": {"safe": 1, "maxOnSec": 500}}
        for sets in ([(6, True, {}), (7, True, on)],):
            with self.subTest(sets):
                replies = {0: {"limits": signed(hub_set({"pump": {"maxOnSec": 500}}))}}
                replies.update({41 + i: {"limits": signed(hub_set(limits, revision=r, stop=stop))} for i, (r, stop, limits) in enumerate(sets)})
                rig = self.rig([[]] * 38 + [[command("c1")]] + [[]] * 12, replies, limits={}, read=lambda rig: {"level": 50, "pump": rig.pump}).run()
                self.assertEqual(rig.turned_on(), [("pump", 1)])
                self.assertEqual([v["pump"] for v in rig.values[41:]], [1] + [0] * 9)
                os.remove(self.file)

    def test_an_output_that_the_new_set_does_not_know_is_switched_off_first(self):
        rest = [c for c in CHANNELS if c["key"] != "pump"]
        rig = self.rig([[]] * 38 + [[command("c1")]] + [[]] * 6, {0: {"limits": signed(hub_set({"pump": {"maxOnSec": 500}}))},
                       41: {"limits": signed(hub_set(revision=6, channels=rest))}}, limits={}).run()
        self.assertEqual(rig.applied, [("pump", 1), ("pump", 0)])

    def sets(self, *changes, **more):
        """Replies with one set after the other: (number of the sync, limits, {anything else in it})."""
        return {at: {"limits": signed(hub_set(limits, revision=5 + i, **other)), **more} for i, (at, limits, other) in enumerate(changes)}

    def test_a_restart_during_a_stop_does_not_change_what_is_safe(self):
        on = {"pump": {"safe": 1}}
        self.rig([[]] * 4, self.sets((0, {}, {}), (1, {}, {"stop": True}), (2, on, {"stop": True}))).run()
        rig = self.rig([[]] * 6).run()
        self.assertEqual((rig.held[0], rig.turned_on()), (7, []))
        with open(self.file, "r+", encoding="utf-8") as fh:
            saved = fh.read()
            fh.seek(0)
            fh.write(saved.replace('\\"pump\\": 0', '\\"pump\\": 1'))
        rig = self.rig([[]] * 6).run()
        self.assertEqual((rig.held[0], rig.turned_on()), (0, []), "an altered file is not used")

    def test_without_a_safe_value_off_is_the_value_closest_to_0(self):
        for low, high, off in ((-100, 100, 0), (-100, -20, -20), (0, 100, 0), (20, 100, 20)):
            with self.subTest(f"{low} to {high}"):
                channels = [CHANNELS[0], {**CHANNELS[1], "min": low, "max": high}]
                far = low if off != low else high
                on = [command("c1", far, "vent")]
                old = {0: {"limits": signed(hub_set(channels=channels))}}  # one that does not say what is safe
                limits = {"vent": {"maxOnSec": 10, "restSec": 10}}
                rig = self.rig([[]] * REST + [on] + [[]] * 20, old, limits=limits).run()
                self.assertEqual([v for _, v in rig.applied][-2:], [far, off], "its own limit")
                stop = {1: {"limits": signed(hub_set({"vent": {"safe": off}, "pump": {"safe": 0}}, revision=6, stop=True, channels=channels))}}
                rig = self.rig([[]] * 4, stop, limits=limits).run()
                self.assertEqual(rig.held[0], 5, "the saved set still works")
                self.assertEqual({v for c, v in rig.applied if c == "vent"}, {off}, "emergency stop")
                os.remove(self.file)
                demo = eg_node.Demo()
                demo.describe(channels)
                demo.apply("vent", far)
                demo.fail_safe()
                self.assertEqual(demo.state["vent"], off)

    def test_a_safe_value_alone_does_not_let_an_output_run_with_a_broken_sensor(self):
        read = lambda rig: {"level": boom}  # noqa: E731
        rig = self.rig([[], [command("c1")], []], {0: {"limits": signed(hub_set({"pump": {"safe": 0}}))}}, read=read).run()
        self.assertEqual(self.started(rig), [])

    def test_after_a_stop_the_safe_value_of_the_hub_counts(self):
        open_ = {"vent": {"safe": 100}}
        rig = self.rig([[]] * 4 + [[command("off", 100, "vent")], []], self.sets((0, {}, {}), (1, open_, {"stop": True}), (3, open_, {"stop": False})),
                       limits={"vent": {"maxOnSec": None}}).run()
        self.assertEqual(rig.acks[5], ["off"])

    def test_an_output_left_at_the_old_safe_value_counts_as_running(self):
        rig = self.rig([[], [command("c1", 100, "vent")]] + [[]] * 50, self.sets((0, {"vent": {"safe": 100}}, {}), (5, {"vent": {"maxOnSec": 60}}, {})),
                       limits={"vent": {"maxOnSec": None}}).run()
        self.assertEqual(rig.applied[-1], ("vent", 0))
        self.assertIn("vent to its safe value: it has run for as long as it may", rig.log)

    def test_the_first_set_also_limits_what_runs_already(self):
        rig = self.rig([[], [command("c1")]] + [[]] * 40, self.sets((5, {"pump": {"maxOnSec": 60}}, {})), read=lambda rig: {}).run()
        self.assertEqual(rig.applied, [("pump", 1), ("pump", 0)])

    def test_every_clean_stop_saves_the_time_used_today(self):
        limits = self.sets((0, {"pump": {"maxDailySec": 60}}, {}), day={"date": "2026-03-10", "left": 40_000})
        total = 0
        for _ in range(3):
            rig = self.rig([[], [command("c1")]] + [[]] * 20, limits, read=lambda rig: {}).run()
            on = [t for t, v in rig.pump_log if v]
            total += next(t for t, v in rig.pump_log if not v and t > on[0]) - on[0] if on else 0
        self.assertAlmostEqual(total, 60, delta=6)

    def test_the_safe_value_of_the_hub_stays_within_the_limits_of_the_controller(self):
        rig = self.rig([[]] * 5, self.sets((0, {"vent": {"safe": 100}}, {}), (2, {"vent": {"safe": 100}}, {"stop": True})),
                       limits={"vent": {"max": 50, "maxOnSec": None}}).run()
        self.assertEqual([v for c, v in rig.applied if c == "vent" and v], [])
        self.assertIn("outside this controller's own limits, so 0 is used", rig.log)

    def test_the_longest_run_also_holds_if_the_output_always_reports_off(self):
        rig = self.rig([[]] * 38 + [[command("c1")]] + [[]] * 31 + [[command("c2")]] * 5, self.sets((0, {"pump": {"maxOnSec": 60}}, {})),
                       limits={}, read=lambda rig: {"pump": 0}).run()
        on = [t for t, v in rig.pump_log if v]
        off = next(t for t, v in rig.pump_log if not v and t > on[0])
        self.assertAlmostEqual(off - on[0], 60, delta=3)
        self.assertEqual(len(on), 1, "and the break counts")

    def test_short_pauses_do_not_help_if_the_output_always_reports_off(self):
        run = [[command("on")]] + [[]] * 24 + [[command("off", 0)]] + [[]] * 4  # 50 s on, 10 s off
        rig = self.rig([[]] * 38 + run + run, self.sets((0, {"pump": {"maxOnSec": 60}}, {})), limits={}, read=lambda rig: {"pump": 0}).run()
        first, second = [t for t, v in rig.pump_log if v]
        self.assertAlmostEqual(next(t for t, v in rig.pump_log if not v and t > second) - second, 10, delta=3)

    def test_an_output_that_leaves_the_set_keeps_its_safe_value(self):
        rest = [c for c in CHANNELS if c["key"] != "vent"]
        rig = self.rig([[]] * 38 + [[command("open", 100, "vent")]] + [[]] * 45, self.sets((0, {"vent": {"safe": 100}}, {}), (41, {}, {"channels": rest})),
                       limits={"vent": {"maxOnSec": None}}).run()
        self.assertNotIn(("vent", 0), rig.applied)

    def test_an_output_that_was_away_keeps_the_time_it_used(self):
        daily = {"pump": {"maxDailySec": 30}}
        rest = [c for c in CHANNELS if c["key"] != "pump"]
        rig = self.rig([[], [command("c1")]] + [[]] * 20 + [[command("c2")]] * 4,
                       self.sets((0, daily, {}), (18, {}, {"channels": rest}), (20, daily, {}), day={"date": "2026-03-10", "left": 40_000}), read=lambda rig: {}).run()
        self.assertEqual(rig.turned_on(), [("pump", 1)])

    def test_a_stop_leaves_the_outputs_of_another_controller_alone(self):
        def apply(_rig, channel, _value):
            if channel != "pump":
                raise eg_node.CommandRefused("not here")

        rig = self.rig([[]] * 60, self.sets((0, {}, {"stop": True})), limits={}, read=lambda rig: {"pump": 0}, apply=apply).run()
        self.assertEqual(rig.safe_calls, 3, "start, stop, end")
        self.assertEqual(rig.log.count("vent"), 2, "said once, not every ten seconds")

    def test_with_interlocks_only_the_sensor_it_depends_on_matters(self):
        for broken, runs in (("temp", True), ("level", False)):
            with self.subTest(broken):
                read = lambda rig: {"level": 50, "temp": 20, broken: boom}  # noqa: E731, B023
                rig = self.rig([[], [command("c1")], []], {0: {"limits": signed(hub_set({"pump": {"interlocks": [LOW]}}))}}, read=read).run()
                self.assertEqual(rig.applied, [("pump", 1)] if runs else [])
                os.remove(self.file)

    def test_emergency_stop_acts_at_once_outlasts_a_restart_and_only_a_newer_set_ends_it(self):
        on = [command("c1")]
        stop = {"limits": signed(hub_set(revision=6, stop=True))}
        rig = self.rig([[], on, on, on], {0: {"limits": signed(hub_set())}, 2: stop}).run()
        self.assertEqual(self.started(rig), [("pump", 1)])
        self.assertEqual(rig.values[3], {"pump": 0})
        self.assertIn("emergency stop", rig.log)
        old = {"limits": signed(hub_set(revision=5))}
        rig = self.rig([on, on, on], {0: old, 2: {"limits": signed(hub_set(revision=7))}}).run()
        self.assertEqual(self.started(rig), [("pump", 1)])
        self.assertEqual(rig.values[-1], {"pump": 0})

    def test_an_output_that_sticks_is_told_again(self):
        rig = self.rig([[], [command("c1")]] + [[]] * 40, {0: {"limits": signed(hub_set({"pump": {"interlocks": [LOW]}}))}},
                       read=lambda rig: {"pump": 1, "level": 50 if len(rig.values) < 4 else 5}).run()
        self.assertGreater(len(rig.applied), 5)
        self.assertLess(len(rig.applied), 11)

    def test_the_time_used_today_is_kept_over_a_restart_and_ends_at_midnight(self):
        limits = {0: {"limits": signed(hub_set({"pump": {"maxDailySec": 60}})), "day": {"date": "2026-03-10", "left": 4000}}}
        on = [command("c1")]
        rig = self.rig([[], on] + [[]] * 40, limits).run()
        self.assertIn("its running time for today is used up", rig.log)
        day = lambda left: {0: {"day": {"date": "2026-03-10", "left": left}}}  # noqa: E731
        rig = self.rig([on] * 5, day(4000)).run()
        self.assertEqual(rig.applied, [])
        rig = self.rig([on] * 9, day(9)).run()
        self.assertIn(("pump", 1), rig.applied, "after midnight")

    def test_a_date_that_goes_back_frees_nothing_over_restarts(self):
        limits = {0: {"limits": signed(hub_set({"pump": {"maxDailySec": 60}})), "day": {"date": "2026-03-10", "left": 4000}}}
        on = [command("c1")]
        self.assertIn("used up", self.rig([[], on] + [[]] * 40, limits).run().log)
        old, right = {"date": "2024-06-01", "left": 4000}, {"date": "2026-03-10", "left": 4000}
        for name, days in {"the old date": {0: old}, "again": {0: old}, "in a step": {0: {"date": "2025-06-01", "left": 4000}}, "set right": {0: right},
                           "back and right in one run": {0: old, 3: right}, "no date yet": {}}.items():
            with self.subTest(name):
                self.assertEqual(self.rig([on] * 9, {i: {"day": day} for i, day in days.items()}).run().applied, [])
        rig = self.rig([on] * 9, {0: {"day": old}, 3: {"day": {"date": "2026-03-11", "left": 4000}}}).run()
        self.assertIn(("pump", 1), rig.applied, "the next day")

    def test_a_date_that_goes_back_before_anything_has_run_today(self):
        old, right = {"date": "2024-06-01", "left": 40_000}, {"date": "2026-03-10", "left": 40_000}
        self.rig([[]] * 3, {0: {"limits": signed(hub_set({"pump": {"maxDailySec": 60}})), "day": right}}).run()
        rig = self.rig([[]] * 40 + [[command("c1")]] + [[]] * 40 + [[command("c2")]] * 30, {0: {"day": old}, 80: {"day": right}}).run()
        self.assertEqual([a for acks in rig.acks for a in acks], ["c1"], rig.log)

    def test_an_uncertain_day_is_kept_while_there_is_no_daily_limit(self):
        old, right, limits = {"date": "2024-06-01", "left": 40_000}, {"date": "2026-03-10", "left": 40_000}, {"pump": {"maxDailySec": 60}}
        self.rig([[]] * 9, {0: {"limits": signed(hub_set(limits)), "day": right}, 3: {"day": old}, 6: {"limits": signed(hub_set({}, revision=6)), "day": old}}).run()
        self.assertEqual(json.loads(json.loads(self.saved())["kept"])["back"]["pump"][0], "2026-03-10")

    def test_readings_from_before_a_sleep_are_not_sent_after_it(self):
        node = eg_node.Node("http://localhost:1", "n", "k" * 43)
        for reading, passed, asleep, sent in ((90, 5, (0, 0), True), (90, 59, (1, 1), True), (90, 0, (7200, 7200), False), (90, 0, (-50, 7200), False), (90, 0, (7200, 0), False),
                                              (90, 7200, (0, 0), False), (7200, 0, (0, 0), False)):
            with self.subTest((reading, passed, asleep)), mock.patch.object(eg_node.urllib.request, "urlopen", side_effect=OSError("asked the hub")):
                node.measuring = time.monotonic() - passed - reading, [a - b for a, b in zip(eg_node.ahead(), asleep)], time.monotonic() - passed
                self.assertRaisesRegex(eg_node.NodeError, "asked the hub" if sent else "asleep", node.sync, {"ph": 6})

    def test_a_sleep_while_the_sensors_are_read_is_noticed(self):
        lead, seen = [0], []

        def read(_rig):
            lead[0] += 7200
            return {"ph": 6.0}
        rig = self.rig([[]], read=read)
        answer = rig.sync

        def sync(node, *more):
            seen.append(eg_node.jumped(node.measuring[1], eg_node.ahead()))
            return answer(node, *more)
        rig.sync = sync
        with mock.patch.object(eg_node, "ahead", lambda: (0, lead[0])):
            rig.run()
        self.assertEqual(seen, [True], rig.log)

    @mock.patch.object(eg_node, "SLEEPS", mock.Mock(true_age=lambda age: age))  # only one of the two clocks is pretended here
    def test_an_old_reading_does_not_release_an_output(self):
        for reading, sent, allowed in ((50, 50, True), ((50, 0), 50, True), ((50, 30.7), [50, 30], True), ((50, 61), [50, 61], False), ((50, None), [50, None], False)):
            rig = self.rig([[], [command("c1")], []], {0: {"limits": signed(hub_set({"pump": {"interlocks": [LOW]}}))}}, read=lambda _rig, r=reading: {"level": lambda: r}).run()
            os.remove(self.file)
            with self.subTest(reading):
                self.assertEqual(rig.values[-1]["level"], sent)
                self.assertEqual(rig.applied, [("pump", 1)] if allowed else [])

    @mock.patch.object(eg_node, "SLEEPS", mock.Mock(true_age=lambda age: age))
    def test_a_slow_round_sends_how_old_its_first_readings_are(self):
        """Only to a hub that takes ages: an older one would leave such readings out."""
        def after(seconds, value):
            def read():
                rig.skipped += seconds
                return value
            return read

        def sensors(_rig):
            return {"first": after(0, 1.5), "second": after(4, 2.5), "old": after(0, (7, 10)), "unknown": after(0, (8, None)), "pump": after(0, 0), "last": after(4, True)}
        plain = {"first": 1.5, "second": 2.5, "old": [7, 10], "unknown": [8, None], "pump": 0, "last": True}
        for said, sent in (({}, plain), ({"ages": "yes"}, plain), ({"ages": True}, dict(plain, first=[1.5, 8], second=[2.5, 4], old=[7, 14]))):
            rig = self.rig([[]] * 3, {0: said, 1: said, 2: {}}, read=sensors)
            rig.run()
            with self.subTest(said):
                self.assertEqual(rig.values, [plain, sent, sent])

    def test_after_a_sleep_nobody_knows_how_old_a_reading_is(self):
        mono, wall, start = [1000.0], [1_700_000_000.0], [1000.0]
        with mock.patch.object(eg_node, "since_start", lambda: start[0]), mock.patch.object(eg_node.time, "monotonic", lambda: mono[0]), mock.patch.object(eg_node.time, "time", lambda: wall[0]), mock.patch.object(eg_node, "SLEEPS", eg_node.Sleeps()):
            def passed(seconds, asleep=0, still=True, other=True):
                start[0] += seconds + (asleep if other else 0)
                mono[0] += seconds + (0 if still else asleep)
                wall[0] += seconds + asleep

            def sent(*ages):
                return [eg_node.with_age(5, age) for age in ages]

            for _ in range(5000):  # clocks that differ a little are no sleep
                passed(1, 0.01)
                self.assertEqual(sent(1, 70), [5, [5, 70]])
            passed(1, asleep=7200)  # Linux and macOS
            self.assertEqual(sent(0, 1, 75), [5, [5, None], [5, None]], "one that is measured now is from now")
            passed(30)
            self.assertEqual(sent(1, 29, 31, None), [5, [5, 29], [5, None], [5, None]], "what came since then has its age")
            passed(1, asleep=7200, still=False)  # Windows counts it by itself
            self.assertEqual(sent(1, 7230), [5, [5, 7230]])
            wall[0] -= 7200  # it slept, but its time of day was set back when it woke up
            passed(1, asleep=7200)
            self.assertEqual(sent(0, 75), [5, [5, None]])
            passed(100)
            self.assertEqual(sent(75), [[5, 75]])
            passed(1, asleep=7200, other=False)  # where only the time of day tells, as on a virtual machine that was paused
            self.assertEqual(sent(0, 75), [5, [5, None]])
            passed(8000)
            wall[0] -= 86400  # the time of day was set back
            self.assertEqual(sent(7230), [[5, 7230]])
            self.assertEqual(sent(eg_node.MAX_AGE, eg_node.MAX_AGE + 1), [[5, None], [5, None]])
            passed(40 * 86400)
            self.assertEqual(sent(eg_node.MAX_AGE, eg_node.MAX_AGE + 1), [[5, 2_592_000], [5, None]])

    def test_the_clock_that_goes_on_during_a_sleep(self):
        real = eg_node.since_start()
        if sys.platform.startswith("linux") or sys.platform == "darwin":
            self.assertGreaterEqual(real, time.monotonic() - 1)
        else:
            self.assertEqual(real, 0)
        for platform, name in (("linux", "CLOCK_BOOTTIME"), ("darwin", "CLOCK_MONOTONIC"), ("win32", None)):
            clocks = mock.Mock(spec=["clock_gettime"] + ([name] if name else []), clock_gettime=lambda clock, known=name: 7.5 if clock == known else 1)
            if name:
                setattr(clocks, name, name)
            with self.subTest(platform), mock.patch.object(eg_node, "sys", mock.Mock(platform=platform)), mock.patch.object(eg_node, "time", clocks):
                self.assertEqual(eg_node.since_start(), 7.5 if name else 0)
        with mock.patch.object(eg_node, "sys", mock.Mock(platform="linux")), mock.patch.object(eg_node, "time", mock.Mock(spec=[])):
            self.assertEqual(eg_node.since_start(), 0, "an old one that has no such clock")

    def test_an_age_must_be_a_number_of_seconds(self):
        for age in (-1, float("nan"), "5"):
            rig = Rig(hub=[[]] * 2, read=lambda _rig, a=age: {"level": (50, a)}).run()
            self.assertEqual(rig.values, [{}, {}], age)

    def test_time_used_without_a_date_counts_for_the_first_one(self):
        hub = eg_node.HubLimits(eg_node.check_set(hub_set({"pump": {"maxDailySec": 20}})))
        hub.sent("pump", 1)
        for date, used in (("", 0), ("", 10), ("2026-03-10", 20), ("2026-03-11", 10)):
            hub.step(10, date, {})
            self.assertEqual(hub.state["pump"]["daily"], used)

    def test_a_file_from_before_and_one_for_an_older_program(self):
        limits = {0: {"limits": signed(hub_set({"pump": {"maxDailySec": 60}})), "day": {"date": "2026-03-10", "left": 4000}}}
        on = [command("c1")]
        rig = self.rig([[], on] + [[]] * 40, limits).run()
        saved = json.loads(self.saved())
        kept = json.loads(saved["kept"])
        self.assertEqual(sorted(kept), ["back", "safe", "used"])
        self.assertEqual([len(v) for v in kept["used"].values()], [2], "an older program expects these two")
        del kept["back"]
        saved["kept"] = json.dumps(kept)
        saved["keptSignature"] = eg_node.Node("http://localhost", ENV["EG_NODE_ID"], ENV["EG_NODE_KEY"]).sign_kept(saved["kept"], saved["signature"])
        with open(self.file, "w", encoding="utf-8") as fh:
            json.dump(saved, fh)
        rig = self.rig([on] * 5, {0: {"day": {"date": "2026-03-10", "left": 4000}}}).run()
        self.assertEqual(rig.applied, [])
        self.assertNotIn("cannot be used", rig.log)

    def test_an_output_or_a_value_the_project_does_not_have_is_refused(self):
        batch = [command("a", 1, "heater"), command("b", 0.5), command("c", 101, "vent")]
        rig = self.rig([[], batch, []], {0: {"limits": signed(hub_set())}}, limits={k: {"maxOnSec": None} for k in ("pump", "vent", "heater")}).run()
        self.assertEqual((rig.applied, rig.acks[2]), ([], []))

    def test_a_memory_card_that_hangs_does_not_hold_up_a_limit(self):
        free = threading.Event()
        self.addCleanup(free.set)
        with mock.patch.object(eg_node.os, "fsync", lambda _fd: free.wait(3)):
            began = real_clock()
            rig = self.rig([[]] * 40 + [[command("c1")]] + [[]] * 60, {0: {"limits": signed(hub_set({"pump": {"maxOnSec": 100, "maxDailySec": 90}}))}}).run()
            self.assertEqual(rig.pump, 0)
        on = [t for t, v in rig.pump_log if v][0]
        off = [t for t, v in rig.pump_log if not v and t > on][0]
        self.assertAlmostEqual(off - on, 90, delta=3)
        self.assertLess(real_clock() - began, 15)

    def test_a_safe_value_from_the_hub_cannot_get_around_the_longest_run(self):
        """The hub says that "on" is safe. An "on" without end is what maxOnSec in LIMITS is there to prevent."""
        on = {"pump": {"safe": 1, "maxOnSec": 600}}
        rig = self.rig([[]] * 40 + [[command("c1")]] + [[]] * 60, self.sets((0, on, {}), (40 + 50, on, {"stop": True})), limits={"pump": {"maxOnSec": 60}}).run()
        (began,), off = [t for t, v in rig.pump_log if v], [t for t, v in rig.pump_log if not v]
        self.assertAlmostEqual(next(t for t in off if t > began) - began, 60, delta=3)
        self.assertEqual(rig.pump, 0, "and a stop does not switch it on")
        self.assertIn("maxOnSec in LIMITS", rig.log)

    def test_a_second_off_shortly_after_the_first_is_harmless(self):
        """The hub sends it again when an output settles near its safe value, but not at it."""
        for safe, near in ((0, 2), (100, 98)):
            for own in ({"safe": safe, "maxOnSec": 60}, {"maxOnSec": None}):
                with self.subTest(safe=safe, own=own):
                    state = {"vent": safe}

                    def apply(rig, _channel, value, state=state, near=near, safe=safe):
                        first = value == safe and state["vent"] == 50
                        state["vent"] = near if first else value

                    rig = self.rig([[]] * 40 + [[command("on", 50, "vent")], [command("off1", safe, "vent")], [command("off2", safe, "vent")]] + [[]] * 60,
                                   self.sets((0, {"vent": {"safe": safe, "maxOnSec": 60}}, {})), limits={"vent": own},
                                   read=lambda rig, state=state: dict(state), apply=apply).run()
                    self.assertEqual(rig.applied[-3:], [("vent", 50), ("vent", safe), ("vent", safe)], rig.log)
                    self.assertEqual([a for acks in rig.acks for a in acks], ["on", "off1", "off2"])
                    self.assertEqual(rig.values[-1]["vent"], safe)
                    os.remove(self.file)

    def test_a_repeated_off_that_means_on_does_not_make_a_run_longer(self):
        """"On" is the hub's safe value, but not the one of this controller, so here it is an ordinary run."""
        rig = self.rig([[]] * 40 + [[command(f"off{i}")] for i in range(45)], self.sets((0, {"pump": {"safe": 1}}, {})), limits={"pump": {"maxOnSec": 60, "restSec": 80}}).run()
        (began,) = [t for t, v in rig.pump_log if v][:1]
        ended = next(t for t, v in rig.pump_log if not v and t > began)
        self.assertAlmostEqual(ended - began, 60, delta=3)
        self.assertEqual(rig.pump, 0)

    def test_a_date_that_cannot_be_right_changes_nothing(self):
        limits = self.sets((0, {"pump": {"maxOnSec": 60}}, {}))
        for day in ({"date": "9999-12-31", "left": 1}, {"date": "2026-03-10", "left": -1e18}, {"date": "2026-03-10", "left": 1e300}, {"date": "0001-01-01", "left": 5},
                    {"date": 5, "left": 5}, {"date": "2026-03-10", "left": True}, {}, None, 7):
            with self.subTest(day):
                limits[0]["day"] = day
                rig = self.rig([[]] * 40 + [[command("c1")]] + [[]] * 40, limits, limits={}).run()
                self.assertEqual((rig.code, rig.applied), (0, [("pump", 1), ("pump", 0)]), rig.log)
                self.assertEqual(rig.held[1], 5, "the limits in the same reply count")
                self.assertIn("ignored the date", rig.log)
                os.remove(self.file)

    def test_an_error_in_the_limits_themselves_ends_with_outputs_safe(self):
        real = eg_node.HubLimits.step
        for wrong_for in (3, 10_000):
            with self.subTest(wrong_for):
                rig = self.rig([[], [command("c1")], [], [], [], [], [command("c2")]] + [[]] * 40 + [[command("c3")], []], self.sets((0, {}, {})))

                def step(hub, *args, rig=rig, wrong_for=wrong_for):
                    if 4 <= len(rig.values) < 4 + wrong_for:
                        raise OverflowError("simulated")
                    return real(hub, *args)

                with mock.patch.object(eg_node.HubLimits, "step", step):
                    rig.run()
                self.assertEqual((rig.code, rig.pump), (0, 0))
                self.assertEqual(rig.values[4]["pump"], 0, "it goes safe at once")
                self.assertEqual(len(rig.values), 49, "and the program goes on")
                self.assertEqual(rig.turned_on(), [("pump", 1)] * (2 if wrong_for == 3 else 1), rig.log)
                self.assertLess(rig.log.count("simulated"), 5)
                os.remove(self.file)

    def test_an_error_that_comes_and_goes_does_not_keep_fail_safe_busy(self):
        real, looks = eg_node.HubLimits.step, []

        def step(hub, *args):
            looks.append(1)
            if len(looks) % 2:
                raise OverflowError("simulated")
            return real(hub, *args)

        with mock.patch.object(eg_node.HubLimits, "step", step):
            rig = self.rig([[], [command("c1")], []], self.sets((0, {}, {}))).run()
        self.assertEqual((rig.code, len(rig.values), rig.turned_on()), (0, 3, []), rig.log)
        self.assertLess(rig.safe_calls, 5)

    def test_an_error_while_noting_what_was_switched_leaves_nothing_on(self):
        real = eg_node.HubLimits.sent
        for always in (True, False):
            with self.subTest(always):
                on = [command("p"), command("v", 50, "vent")]
                rig = self.rig([[]] * 40 + [on] + [[]] * 40, self.sets((0, {"pump": {"maxOnSec": 60}, "vent": {"maxOnSec": 60}}, {})), limits={})

                def sent(hub, key, value, rig=rig, always=always):
                    if (always or key == "pump") and rig.clock() - rig.started > 100:
                        raise OverflowError("simulated")
                    return real(hub, key, value)

                with mock.patch.object(eg_node.HubLimits, "sent", sent):
                    rig.run()
                self.assertEqual((rig.code, rig.pump, len(rig.values)), (0, 0, 81), rig.log)
                self.assertEqual([v for c, v in rig.applied if c == "vent"][-1], 0)
                os.remove(self.file)

    def test_after_errors_the_limits_hear_what_they_missed(self):
        rig = self.rig([[]] * 40 + [[command("c1")]] + [[]] * 100 + [[command("c2")], []], self.sets((0, {"pump": {"maxOnSec": 30}}, {})), limits={}, read=lambda rig: {})
        real = eg_node.HubLimits.sent

        def sent(hub, key, value):
            if 85 < rig.clock() - rig.started < 130:
                raise OverflowError("simulated")
            return real(hub, key, value)

        with mock.patch.object(eg_node.HubLimits, "sent", sent):
            rig.run()
        self.assertIn("simulated", rig.log)
        self.assertEqual(rig.turned_on(), [("pump", 1)] * 2, rig.log)

    def test_whatever_goes_wrong_on_the_way_out_fail_safe_runs(self):
        rig, said = self.rig([[], [command("c1")], []], self.sets((0, {}, {}))), []
        with mock.patch.object(eg_node.Controller, "watch_offs", lambda _: rig.values[2:] and boom()), \
             mock.patch.object(eg_node, "log", lambda text, *_: said.append(text)), self.assertRaises(OSError):
            rig.run()
        self.assertEqual((rig.turned_on(), rig.pump), ([("pump", 1)], 0), said)
        self.assertTrue(any("error while stopping" in line for line in said), said)

    def test_a_new_safe_value_alone_switches_nothing_on(self):
        on = {"pump": {"safe": 1}}
        rig = self.rig([[], [command("c1", 0)]] + [[]] * 6, self.sets((0, {}, {}), (3, on, {}), (5, {**on, "vent": {"maxOnSec": 60}}, {})), limits={}, read=lambda rig: {}).run()
        self.assertEqual(rig.applied, [("pump", 0)], rig.log)

    def test_what_is_on_goes_off_when_off_becomes_the_safe_value(self):
        rig = self.rig([[], [command("c1")]] + [[]] * 6, self.sets((0, {"pump": {"safe": 1}}, {}), (4, {}, {})), limits={}, read=lambda rig: {}).run()
        self.assertEqual(rig.applied, [("pump", 1), ("pump", 0)], rig.log)

    def test_an_error_while_taking_up_a_stop_makes_safe(self):
        real = eg_node.HubLimits

        def broken(data, *args):
            if data["stop"]:
                raise RuntimeError("simulated")
            return real(data, *args)

        with mock.patch.object(eg_node, "HubLimits", broken):
            rig = self.rig([[], [command("c1")], [], [], [command("c2")], []], self.sets((0, {}, {}), (3, {}, {"stop": True}))).run()
        self.assertEqual((rig.code, rig.values[4]["pump"], rig.turned_on()), (0, 0, [("pump", 1)]), rig.log)

    def test_after_a_set_that_goes_wrong_half_way_the_old_safe_value_counts(self):
        real = eg_node.HubLimits.sent

        def sent(hub, key, value):
            if hub.data["revision"] == 6:
                raise OverflowError("simulated")
            return real(hub, key, value)

        with mock.patch.object(eg_node.HubLimits, "sent", sent):
            rig = self.rig([[], [command("c1", 0, "vent")], [], [], [command("c2", 100, "vent")], []], self.sets((0, {}, {}), (3, {"vent": {"safe": 100}}, {})),
                           limits={"vent": {"maxOnSec": None}}).run()
        self.assertNotIn(("vent", 100), rig.applied, rig.log)

    def test_a_date_far_ahead_does_not_use_up_a_day_for_good(self):
        def replies(rig):
            return {i: {"day": {"date": d, "left": left}} for i, d, left in rig}

        limits = self.sets((0, {"pump": {"maxDailySec": 20}}, {}), day={"date": "2099-12-31", "left": 40_000})
        limits.update(replies([(20, "2026-03-10", 280)]))
        rig = self.rig([[], [command("c1")]] + [[]] * 100 + [[command("same day")]] + [[]] * 70 + [[command("c2")], []], limits, read=lambda rig: {}).run()
        self.assertEqual([a for acks in rig.acks for a in acks], ["c1", "c2"], rig.log)

    def test_a_set_that_goes_wrong_half_way_ends_with_outputs_safe(self):
        real = eg_node.HubLimits.sent

        def sent(hub, key, value):
            if hub.data["revision"] == 6:
                raise OverflowError("simulated")
            return real(hub, key, value)

        with mock.patch.object(eg_node.HubLimits, "sent", sent):
            rig = self.rig([[], [command("c1")], [], [], [command("c2")], []], self.sets((0, {}, {}), (3, {}, {}))).run()
        self.assertEqual((rig.code, rig.values[4]["pump"], rig.turned_on()), (0, 0, [("pump", 1)]), rig.log)
        self.assertEqual(rig.held[-1], 5, "so the hub sends it again")

    def test_only_an_output_with_conditions_may_run_while_a_sensor_is_broken(self):
        for limits in ({"maxDailySec": 600}, {"maxOnSec": 60}, {"interlocks": []}):
            with self.subTest(limits):
                rig = self.rig([[], [command("c1")], []], self.sets((0, {"pump": limits}, {})), read=lambda rig: {"level": boom}).run()
                self.assertEqual(rig.applied, [])
                os.remove(self.file)

    def test_a_stop_uses_the_safe_values_it_comes_with(self):
        """One that was wrong and has been corrected must not come back with the stop."""
        for later in ({}, {5: {"limits": signed(hub_set({"vent": {"safe": 100}}, revision=7, stop=True))}}):
            rig = self.rig([[]] * 9, {**self.sets((0, {"vent": {"safe": 100}}, {}), (3, {"vent": {"safe": 0}}, {"stop": True})), **later}, limits={"vent": {"maxOnSec": None}},
                           read=lambda rig: {"level": 50})
            rig.run()
            during = [v for c, v in rig.applied if c == "vent"]
            self.assertEqual(set(during), {0}, rig.log)
            os.remove(self.file)

    def test_a_run_that_loses_its_limit_ends(self):
        for own, ends in (({}, True), ({"pump": {"maxOnSec": None}}, False)):
            with self.subTest(own):
                rig = self.rig([[]] * 40 + [[command("c1")]] + [[]] * 6, self.sets((0, {"pump": {"maxOnSec": 500}}, {}), (40 + 3, {"pump": {"maxDailySec": 600}}, {})), limits=own).run()
                self.assertEqual(rig.values[-1]["pump"], 0 if ends else 1, rig.log)
                os.remove(self.file)

    def test_a_run_that_loses_its_limit_ends_also_if_open_is_safe(self):
        rig = self.rig([[]] * 40 + [[command("c1", 50, "vent")]] + [[]] * 6, self.sets((0, {"vent": {"safe": 100, "maxOnSec": 500}}, {}), (43, {"vent": {"safe": 100}}, {})),
                       limits={}, read=lambda rig: {}).run()
        self.assertEqual(rig.applied[-2:], [("vent", 50), ("vent", 100)], rig.log)

    def test_what_is_off_is_not_set_to_a_new_safe_value_by_itself(self):
        """The hub was restored, or a project went live: the range is another one, and with it the value closest to 0."""
        for old, new, off, after in (((0, 100), (10, 100), 0, [0]), ((10, 100), (0, 100), 10, [10, 0]), ((-100, -20), (10, 100), -20, [-20])):
            with self.subTest(new):
                channels = lambda span: [{**c, "min": span[0], "max": span[1]} if c["key"] == "vent" else c for c in CHANNELS]
                rig = self.rig([[]] * 3 + [[command("c1", off, "vent")]] + [[]] * 8, self.sets((0, {}, {"channels": channels(old)}), (6, {}, {"channels": channels(new)})),
                               limits={}, read=lambda rig: {}).run()
                self.assertEqual([v for c, v in rig.applied if c == "vent"], after, rig.log)
                os.remove(self.file)

    def test_a_limit_on_one_output_does_not_hold_up_a_command_for_another(self):
        batch = {"c1": command("c1"), "v1": command("v1", 40, "vent")}
        rig = self.rig([[]] * 40 + [[batch["c1"]]] + [[]] * 40, self.sets((0, {"pump": {"maxOnSec": 60}}, {})), limits={"vent": {"maxOnSec": None}})
        answer = rig.sync

        def sync(*args):  # the pump's time runs out while this reply is on its way
            reply = answer(*args)
            if rig.pump and not rig.acked and rig.clock() - rig.on > 55:
                rig.skipped += 10
                rig.acked = True
                return {**reply, "commands": [batch["v1"]]}
            return reply

        def apply(rig, channel, value):
            if (channel, value) == ("pump", 1):
                rig.on = rig.clock()

        rig.acked, rig.sync, rig._apply = False, sync, apply
        rig.run()
        self.assertTrue(rig.acked)
        self.assertIn(("vent", 40), rig.applied, rig.log)

    def test_saving_is_tried_again_after_it_failed(self):
        tries, real = [], os.replace

        def replace(*args):
            tries.append(1)
            if len(tries) < 3:
                raise OSError("simulated: disk full")
            return real(*args)

        def save(node, begin=eg_node.Controller.save_limits):  # the disk is real, the four minutes are not: they wait for it
            begin(node)
            self.assertTrue(node.disk.last.done.wait(60), "the disk answers")

        with mock.patch.object(eg_node.os, "replace", replace), mock.patch.object(eg_node.Controller, "save_limits", save):
            rig = self.rig([[]] * 120, self.sets((0, {}, {"stop": True}))).run()
        self.assertEqual(len(tries), 3)
        self.assertEqual(rig.log.count("could not save"), 1, "said once")
        self.assertEqual(self.rig([[]]).run().held, [5])

    def test_limits_that_cannot_be_saved_still_hold(self):
        self.file = os.path.join(self.file, "no such folder", "x")
        rig = self.rig([[], [command("c1")], []], {0: {"limits": signed(hub_set(stop=True))}}).run()
        self.assertEqual((self.started(rig), rig.held), ([], [0, 5, 5]))
        self.assertIn("could not save", rig.log)


class WhenSwitchingOffGoesWrong(unittest.TestCase):
    """More than one thing fails at once. `on` holds what each simulated output is set to."""

    def setUp(self):
        self.free = threading.Event()
        self.addCleanup(self.free.set)
        self.on = {}

    def rig(self, dead=(), **more):
        """Setting a `dead` output to 0 hangs or raises an error."""
        def apply(_rig, channel, value):
            if value == 0 and channel in dead:
                dead[channel]()
            self.on[channel] = value

        return Rig(apply=apply, **more)

    def hang(self, *_):
        self.free.wait(20)

    def both(self, a, b):
        return {"pump": {"maxOnSec": a, "restSec": 50}, "valve": {"maxOnSec": b, "restSec": 50}}

    def test_one_output_and_fail_safe_hang_and_the_other_output_still_stops_on_time(self):
        seen = []
        rig = self.rig(dead={"pump": self.hang}, limits=self.both(4, 6), hang=1.5, cycles=REST + 9,
                       safe=lambda rig: self.on and self.hang(), read=lambda rig: seen.append((rig.clock(), dict(self.on))) or {},
                       hub=[[]] * REST + [[command("c1"), command("c2", channel="valve")]]).run()
        start = next(t for t, on in seen if on.get("valve"))
        end = next(t for t, on in seen if on.get("valve") == 0)
        self.assertLess(end - start, 11)
        self.assertEqual(self.on, {"pump": 1, "valve": 0}, "only the dead one is left")
        self.assertEqual(rig.code, 1)

    def test_when_fail_safe_fails_every_output_is_tried_by_itself(self):
        for how in (boom, self.hang):
            with self.subTest(how):
                self.on.clear()
                rig = self.rig(hub=[[command("c1"), command("c2", channel="valve")]], safe=lambda rig: self.on and how(), hang=0.4,
                               dead={"valve": boom}).run()
                self.assertEqual((self.on, rig.code), ({"pump": 0, "valve": 1}, 1))
                self.assertIn("could not switch valve", rig.log)
                self.assertIn("MAY STILL BE ON", rig.log)

    def test_off_goes_through_while_fail_safe_does_not_work(self):
        rig = self.rig(hub=[[command("on"), command("off", 0)], []], safe=boom, hang=0.4).run()
        self.assertEqual((rig.turned_on(), rig.acks[1]), ([], ["off"]))

    def test_off_is_not_lost_when_another_limit_steps_in_during_the_same_sync(self):
        rig = self.rig(limits=self.both(3, 90), cycles=REST + 3,
                       hub=[[]] * REST + [[command("c1"), command("c2", channel="valve")], [command("off", 0, "valve")], []])
        real = rig.sync

        def slow(*args, **kwargs):
            if len(rig.values) == REST + 1:
                for _ in range(100):  # until the limit has stepped in
                    if self.on.get("pump") == 0:
                        break
                    threading.Event().wait(0.05)
            return real(*args, **kwargs)

        rig.sync = slow
        rig.run()
        self.assertIn(("valve", 0), rig.applied)
        self.assertEqual(rig.acks[REST + 2], ["off"])

    def test_a_failed_switch_off_is_tried_again_between_two_syncs(self):
        fails = []

        def safe(rig):
            if rig.applied and len(fails) < 2:
                fails.append(1)
                boom()

        seen = []
        rig = self.rig(limits=PUMP, hub=[[]] * 3 + [[command("c1")]], cycles=5, argv=["--interval", "400"], safe=safe,
                       dead={"pump": lambda: seen.append(rig.clock()) or boom()})
        rig.run()
        off = [t for t, v in rig.pump_log if not v and v is not True and t > 1200]
        self.assertAlmostEqual(off[0] - 1200, 101, delta=4)

    def test_the_safe_state_does_not_wait_for_every_hung_sensor(self):
        when = []
        sensors = {name: self.hang for name in "abcd"}
        rig = self.rig(hub=[[]], read=lambda rig: when.append(rig.clock()) or sensors, hang=0.6, safe=lambda rig: when.append(rig.clock()))
        rig.run()
        self.assertLess(when[2] - when[1], 1.1, "one hung call, not four")

    def test_a_log_nobody_reads_does_not_hold_up_a_limit(self):
        free = self.free

        class Stuck(io.StringIO):
            def write(self, text):
                free.wait(20)

        rig = Rig(hub=[[]] * REST + [[command("c1")]] + [[]] * 55, limits=PUMP)
        logger = eg_node.Logger()
        with mock.patch.object(eg_node, "LOGGER", logger), mock.patch.object(contextlib, "redirect_stderr", lambda _out: contextlib.redirect_stdout(Stuck())):
            logger.write("stuck", "stdout")
            real, logger.write = logger.write, lambda message, stream: real(message, "stdout" if stream else None)
            rig.run()
        self.assertEqual(rig.applied, [("pump", 1), ("pump", 0)])

    def test_a_command_grows_old_while_a_slow_reply_is_on_its_way(self):
        rig = Rig(hub=[[command("on", age=29_000), command("off", 0, age=29_000)], []])
        real = rig.sync

        def slow(*args, **kwargs):
            rig.skipped += 5
            return real(*args, **kwargs)

        rig.sync = slow
        rig.run()
        self.assertEqual((rig.applied, rig.acks[1]), ([("pump", 0)], ["off"]))

    def test_an_on_that_lands_late_is_switched_off_by_itself_while_fail_safe_hangs(self):
        """Once while the program runs on, once while it is stopping."""
        for cycles in (3, 1):
            with self.subTest(cycles=cycles):
                self.on.clear()
                landed, tries = [], []

                def apply(_rig, channel, value):
                    if value:
                        self.free.wait(0.7)
                        landed.append(1)
                    self.on[channel] = value

                def safe(_rig):
                    tries.append(1)
                    if landed:
                        self.hang()

                rig = Rig(hub=[[command("c1")]], cycles=cycles, apply=apply, safe=safe, hang=0.5).run()
                self.assertEqual((landed, self.on["pump"], rig.code), ([1], 0, 1))

    def test_an_on_that_lands_when_patience_runs_out_is_still_undone(self):
        clock, land = [0.0], threading.Event()
        controller = eg_node.Controller(None, dict, lambda c, v: (v and land.wait(20), self.on.update({c: v})), lambda: None, limits=UNLIMITED)
        job = eg_node.Job(controller.apply, "pump", 1)
        job.channel, job.value = "pump", 1
        controller.commands.append(job)
        controller.hardware.submit(job)
        controller.retire(job)

        def breathe(end, event, until, real=controller.breathe):
            real(end, event, until)
            if controller.is_safe and controller.commands and not land.is_set():
                clock[0] = 1000  # patience is over, and only now it lands
                land.set()
                job.done.wait(5)

        controller.breathe = breathe
        with mock.patch.object(eg_node.time, "monotonic", lambda: real_clock() + clock[0]), mock.patch.object(eg_node, "log", lambda *_: None):
            self.assertTrue(controller.finish())
        self.assertEqual(self.on, {"pump": 0})

    def test_a_failed_switch_off_is_repeated_while_fail_safe_hangs(self):
        tries = []

        def glitch():
            tries.append(1)
            if len(tries) < 4:
                boom()

        rig = self.rig(limits=PUMP, hub=[[]] * REST + [[command("c1")]], cycles=REST + 60, hang=0.3, dead={"pump": glitch}, safe=lambda rig: self.on and self.hang())
        rig.run()
        self.assertEqual((self.on, rig.code), ({"pump": 0}, 1))

    def test_exit_in_fail_safe_is_a_failure_like_any_other(self):
        rig = self.rig(hub=[[command("c1")]], safe=lambda rig: self.on and sys.exit()).run()
        self.assertEqual((self.on["pump"], rig.code), (0, 1))
        self.assertIn("MAY STILL BE ON", rig.log)

    def test_a_switch_off_that_hung_is_tried_again_while_fail_safe_does_not_work(self):
        calls = []

        def apply(channel, value):
            if channel == "pump":
                calls.append(1)
                if len(calls) < 3:
                    self.hang()
            self.on[channel] = value

        controller = self.controller(apply, boom)
        with mock.patch.multiple(eg_node, SWITCH_OFF_SECONDS=0.1, GRACE_SECONDS=0.02, RETRY_SECONDS=0.05):
            controller.want_safe("test")
            until = real_clock() + 5
            while self.on.get("pump") != 0 and real_clock() < until:
                controller.breathe()
        self.assertEqual(self.on.get("pump"), 0)

    def test_run_time_and_break_when_an_on_lands_after_the_limit(self):
        """What may have been on all along counts as run time, and the break begins when it is off."""
        controller = self.controller(lambda *_: None, self.hang)  # only the output's own "off" works
        output = controller.outputs["pump"] = eg_node.Output({"maxOnSec": 100, "restSec": 50}, time.monotonic() - 60)
        output.used = 0
        job = eg_node.Job(controller.apply, "pump", 1)
        job.channel, job.value = "pump", 1
        controller.commands.append(job)
        controller.hardware.submit(job)
        job.done.wait(5)
        while controller.commands or controller.offs:
            controller.breathe()
        self.assertGreaterEqual(output.used, 60)
        self.assertLess(time.monotonic() - output.off_since, 5)

    def test_a_slow_second_try_gets_its_full_time(self):
        calls = []

        def safe():
            calls.append(1)
            if len(calls) == 1:
                boom()
            self.free.wait(0.4)

        controller = self.controller(lambda *_: None, safe)
        with mock.patch.object(eg_node, "RETRY_SECONDS", 0.05):
            self.assertTrue(controller.finish())
        self.assertEqual(controller.failures, 0)
        self.assertEqual(len(calls), 2)

    def test_three_tries_on_the_way_out(self):
        fails = [1, 1]
        rig = self.rig(hub=[[command("c1")]], safe=lambda rig: self.on and fails and (fails.pop(), boom())).run()
        self.assertEqual((fails, rig.code), ([], 0))

    def test_a_late_fail_safe_does_not_count_as_the_safe_state(self):
        """It may have done its work before whatever came next, so it runs once more."""
        calls = []

        def safe(_rig):
            calls.append(1)
            if len(calls) == 1:
                self.free.wait(0.6)

        rig = Rig(hub=[[command("c1")]] * 15, safe=safe, hang=0.4, cycles=15)
        seen, real = [], rig.apply
        rig.apply = lambda channel, value: (seen.append((value, len(calls))), real(channel, value))
        rig.sleep = lambda seconds, real=rig.sleep: (real_sleep(0.02), real(seconds))
        rig.run()
        self.assertTrue(all(n >= 2 for value, n in seen if value), seen)
        self.assertTrue(any(value for value, _n in seen), "commands work again")

    def controller(self, apply, safe):
        """One that is driven step by step."""
        quiet = mock.patch.object(eg_node, "log", lambda *_: None)
        quiet.start()
        self.addCleanup(quiet.stop)
        controller = eg_node.Controller(None, dict, apply, safe, limits=UNLIMITED)
        controller.synced = time.monotonic()
        return controller

    def test_fail_safe_runs_again_if_asked_again_while_it_runs(self):
        past, go_on, calls = threading.Event(), threading.Event(), []

        def safe():
            self.on["pump"] = 0
            calls.append(1)
            past.set()
            go_on.wait(5)

        controller = self.controller(None, safe)
        controller.want_safe("first")
        controller.enforce()
        past.wait(5)
        self.on["pump"] = 1  # behind its back
        controller.want_safe("second")
        go_on.set()
        self.assertTrue(controller.settle())
        self.assertEqual((self.on, len(calls)), ({"pump": 0}, 2))

    def test_an_intervention_during_a_batch_or_since_the_sync_stops_every_on(self):
        def apply(channel, value):
            self.on[channel] = value
            if channel == "valve" and value == 0:
                controller.interventions += 1  # as when a limit steps in meanwhile
                controller.switched[channel] = controller.interventions

        controller = self.controller(apply, lambda: None)
        batch = {"serverTime": T0, "commands": [command("a"), command("b", 0, "valve"), command("c", channel="valve")]}
        controller.apply_all(batch, controller.interventions)
        self.assertEqual((self.on, controller.acks), ({"pump": 1, "valve": 0}, ["a", "b"]))
        self.on.clear()
        controller.apply_all({"serverTime": T0, "commands": [command("d"), command("e", channel="valve"), command("f", 0, "valve")]}, controller.interventions - 1)
        self.assertEqual(self.on, {"pump": 1, "valve": 0}, "it says nothing about another output")
        controller.make_safe("test")
        self.on.clear()
        controller.apply_all({"serverTime": T0, "commands": [command("g"), command("h", channel="valve")]}, controller.interventions - 1)
        self.assertEqual(self.on, {}, "but the safe state is for all")

    def test_an_on_from_before_a_limit_stepped_in_during_the_pause_is_not_carried_out(self):
        rig = Rig(hub=[[]] * REST + [[command("a", channel="pump")], [command("b", channel="pump"), command("c", channel="valve")], []],
                  limits={"pump": {"maxOnSec": 1, "restSec": 50}, "valve": {"maxOnSec": None}}).run()
        self.assertEqual(rig.applied, [("pump", 1), ("pump", 0), ("valve", 1)])
        self.assertEqual(rig.acks[-1], ["c"], "one for another output counts")
        self.assertIn("ignored command for pump: it was just put", rig.log)

    def test_the_break_begins_when_the_output_is_really_off(self):
        """Switching off keeps failing for more than 50 s after the limit. The break of 50 s must not be over by then."""
        rig = self.rig(limits=PUMP, hub=[[]] * REST + [[command("c1")]] + [[command(f"r{i}")] for i in range(130)], hang=0.3,
                       safe=lambda rig: self.on and rig.clock() - rig.started < 215 and boom(),
                       dead={"pump": lambda: rig.clock() - rig.started < 215 and boom()})
        rig.run()
        offs = [t for t, v in rig.pump_log if not v and t > 60]
        ons = [t for t, v in rig.pump_log if v and t > offs[0]]
        self.assertGreaterEqual(offs[0], 214)
        self.assertGreaterEqual(ons[0] - offs[0], 49)
        self.assertLess(ons[0] - offs[0], 60)

    def test_an_on_overtaken_by_an_intervention_is_undone(self):
        def apply(channel, value):
            self.on[channel] = value
            if value:
                controller.interventions += 1

        controller = self.controller(apply, lambda: None)
        self.assertFalse(controller.carry_out("pump", 1))
        self.assertEqual((self.on, controller.is_safe), ({"pump": 0}, True))

    def test_on_is_refused_while_the_switch_off_still_hangs(self):
        controller = self.controller(lambda channel, value: value == 0 and self.hang(), lambda: None)
        with mock.patch.object(eg_node, "SWITCH_OFF_SECONDS", 0.05):
            controller.switch_off("pump", 0, "test")
            self.assertTrue(controller.settle())
        with self.assertRaises(eg_node.CommandRefused):
            controller.check_command("pump", 1)
        controller.check_command("valve", 1)

    def test_a_switch_off_gives_a_call_that_is_going_on_a_moment_to_finish(self):
        busy, most = [], []

        def apply(channel, value):
            busy.append(1)
            most.append(len(busy))
            self.free.wait(0.15)
            busy.pop()
            self.on[channel] = value

        controller = self.controller(apply, lambda: None)
        for channel in ("pump", "valve"):
            controller.switch_off(channel, 0, "test")
        controller.settle()
        self.assertEqual((self.on, max(most)), ({"pump": 0, "valve": 0}, 1), "never two at once")

    def test_a_blocked_log_neither_grows_nor_waits_nor_keeps_the_program_from_ending(self):
        free = self.free

        class Stuck(io.StringIO):
            def write(self, text):
                free.wait(20)

        logger, began = eg_node.Logger(), real_clock()
        with contextlib.redirect_stderr(Stuck()):
            for _ in range(3000):
                logger.write("x", "stderr")
            self.assertLessEqual(logger.lines.qsize(), 1000)
            self.assertFalse(logger.flush(0.1))
        self.assertLess(real_clock() - began, 5)
        code = ("import sys\nsys.dont_write_bytecode = True\nsys.path.insert(0, sys.argv.pop())\nimport eg_node\n"
                "eg_node.fail_safe = lambda: None\neg_node.read_sensors = lambda: {}\n"
                "eg_node.Node.sync = lambda *a, **k: {'serverTime': 0, 'commands': []}\n"
                "for _ in range(300): eg_node.log('x' * 5000)\n"
                "sys.exit(eg_node.main())\n")
        folder = os.path.dirname(os.path.abspath(eg_node.__file__))
        child = subprocess.Popen([sys.executable, "-c", code, "--once", folder], env={**os.environ, **ENV}, stderr=subprocess.PIPE, stdout=subprocess.DEVNULL)
        try:
            self.assertEqual(child.wait(20), 0)
        finally:
            child.kill()
            child.stderr.close()

    def test_outputs_go_off_when_the_project_is_switched_to_simulation(self):
        """The hub cannot switch them off any more."""
        rig = Rig(hub=[[command("c1")], [], [], [], [command("c2")], []])
        rig.simulated = (3, 4)
        rig.run()
        self.assertEqual([v["pump"] for v in rig.values], [0, 1, 1, 0, 0, 1])
        self.assertEqual(rig.safe_calls, 3, "at the start, once at the switch, at the end")

    def test_a_stop_signal_at_any_moment_leaves_outputs_safe(self):
        """The signal only sets a flag: it must never leave a lock behind or raise an error by itself."""
        controller = eg_node.Controller(None, dict, boom, lambda: None)
        self.assertIsNone(controller.stop(signal.SIGINT))
        self.assertTrue(controller.stopping)
        with self.assertRaises(eg_node.Stop):
            controller.breathe()


class DemoMode(unittest.TestCase):
    def test_demo_never_calls_the_real_hardware_functions(self):
        rig = Rig(hub=[[command("c1")], []], argv=["--demo"], read=boom).run()
        self.assertEqual((rig.safe_calls, rig.applied), (0, []))
        self.assertEqual(rig.acks[1], [], "a command demo mode ignored is not reported as done")


if __name__ == "__main__":
    unittest.main()
