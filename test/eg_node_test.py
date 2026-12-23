# SPDX-License-Identifier: AGPL-3.0-or-later
"""Safety behaviour of hardware/eg_node.py, with simulated hardware and a simulated hub.

Every test drives the real main() loop. Nothing here touches a pin or the network.
Run with: npm test   (or: python3 test/eg_node_test.py)
"""
import contextlib
import io
import os
import signal
import subprocess
import sys
import unittest
from unittest import mock

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "hardware"))
import eg_node  # noqa: E402

T0 = 1_800_000_000_000
ENV = {"EG_URL": "http://localhost:1", "EG_NODE_ID": "n_test", "EG_NODE_KEY": "simulated-key"}


def command(cid, value=1, channel="pump", age=0):
    return {"id": cid, "channel": channel, "value": value, "issued": T0 - age}


class Rig:
    """A simulated pump, simulated sensors and a scripted hub. Each entry of `hub` is the
    list of commands one sync returns, or an exception that sync raises."""

    def __init__(self, hub=(), read=None, apply=None, safe=None, argv=(), cycles=None):
        self.hub, self.argv = list(hub), list(argv)
        self.cycles = cycles or max(1, len(self.hub))
        self.pump = 1          # as if left running by an earlier crash
        self.safe_calls = 0
        self.values, self.acks, self.applied, self.events = [], [], [], []
        self._read = read or (lambda rig: {"pump": rig.pump})
        self._apply, self._safe = apply, safe
        self.sleeps = 0

    def read(self):
        return self._read(self)

    def apply(self, channel, value):
        self.events.append(("apply", channel, value))
        if self._apply:
            self._apply(self, channel, value)
        self.pump = value
        self.applied.append((channel, value))

    def safe(self):
        self.safe_calls += 1
        self.events.append(("safe",))
        if self._safe:
            self._safe(self)
        self.pump = 0

    def sync(self, _node, values, acks=(), describe=False, _retry=True):
        self.values.append(dict(values))
        self.acks.append(list(acks))
        self.events.append(("sync",))
        step = self.hub[len(self.values) - 1] if len(self.values) <= len(self.hub) else []
        if isinstance(step, BaseException):
            raise step
        return {"serverTime": T0, "mode": "live", "commands": step}

    def sleep(self, _seconds):
        self.sleeps += 1
        if self.sleeps >= self.cycles:
            raise KeyboardInterrupt

    def run(self):
        out = io.StringIO()
        names = [n for n in ("SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK") if hasattr(signal, n)]
        before = {n: signal.getsignal(getattr(signal, n)) for n in names}
        rig = self
        try:
            with mock.patch.object(eg_node, "read_sensors", self.read), \
                 mock.patch.object(eg_node, "apply_command", self.apply), \
                 mock.patch.object(eg_node, "fail_safe", self.safe), \
                 mock.patch.object(eg_node.Node, "sync", lambda node, *a, **k: rig.sync(node, *a, **k)), \
                 mock.patch.object(eg_node.time, "sleep", self.sleep), \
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

    def test_a_lasting_fault_acts_and_logs_once_and_later_commands_still_work(self):
        read = lambda rig: {"level": boom}  # noqa: E731
        rig = Rig(hub=[[], [], [command("c1")], []], read=read).run()
        self.assertEqual(rig.log.count("simulated I/O error"), 1)
        self.assertEqual(rig.applied, [("pump", 1)])
        self.assertEqual(rig.acks[3], ["c1"])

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
        self.assertEqual(rig.applied, [("pump", 1)])
        self.assertEqual(rig.acks, [[], [], ["c2"]])
        self.assertIn("simulated stuck relay", rig.log)

    def test_exit_code_reports_that_the_safe_state_was_never_reached(self):
        self.assertNotEqual(Rig(hub=[[]], safe=boom).run().code, 0)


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
        with self.assertRaises(SystemExit):
            rig.run()
        self.assertEqual(rig.pump, 0)


class DemoMode(unittest.TestCase):
    def test_demo_never_calls_the_real_hardware_functions(self):
        rig = Rig(hub=[[command("c1")], []], argv=["--demo"], read=boom).run()
        self.assertEqual((rig.safe_calls, rig.applied), (0, []))
        self.assertEqual(rig.acks[1], [], "a command demo mode ignored is not reported as done")


if __name__ == "__main__":
    unittest.main()
