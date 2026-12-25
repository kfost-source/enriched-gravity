# SPDX-License-Identifier: AGPL-3.0-or-later
"""The compatibility test for drivers (see DEVICES.md), and the check of a driver's code that
runs before an approval. Everything here uses pretend hardware."""
import ast
import importlib.util
import math
import os
import threading

from eg_devices import ALWAYS_ALLOWED, DeviceError, Devices, check_declaration, check_imports, clean, driver_class, fill_settings, hidden, parse, same
from eg_fake import FakeIO

FORBIDDEN = {"open", "exec", "eval", "compile", "input", "globals", "locals", "vars", "getattr", "setattr", "delattr", "breakpoint"}
SPECIAL = {"__init__", "__getitem__", "__setitem__"}
LONGEST_MS = 5000


def code_problems(source, imports=()):
    """What this code does that a driver has no need for. It catches mistakes and makes surprises
    visible. It is no protection against code that is written to hide something."""
    try:
        code = source.decode()
        tree = ast.parse(code)
    except (SyntaxError, ValueError) as e:
        return ["it is not proper Python: %s" % e]
    # What you read must be what runs: no terminal codes, and nothing that is shown in another order.
    out = ["line %d: has an invisible or control character" % n for n, line in enumerate(code.replace("\r\n", "\n").split("\n"), 1)
           if any(hidden(c) and c != "\t" for c in line)]
    for node in ast.walk(tree):
        modules = []
        if isinstance(node, ast.Import):
            modules = [a.name for a in node.names]
        elif isinstance(node, ast.ImportFrom):
            modules = ["." * node.level + (node.module or "")]
        for module in modules:
            if module not in ALWAYS_ALLOWED and module not in imports:
                out.append("line %d: imports \"%s\" without declaring it" % (node.lineno, module))
        if isinstance(node, ast.Name) and (node.id in FORBIDDEN or node.id.startswith("__")):
            out.append("line %d: uses %s" % (node.lineno, node.id))
        if isinstance(node, ast.Attribute) and node.attr.startswith("_") and node.attr not in SPECIAL \
                and not (isinstance(node.value, ast.Name) and node.value.id == "self" and not node.attr.startswith("__")):
            out.append("line %d: reaches for the private %s" % (node.lineno, node.attr))
    return out


def local_modules(drivers):
    """For check_imports(): would Python find this module in the controller's folder or the drivers' folder?"""
    def forms(path):  # as it is written, and where links lead
        return {os.path.normcase(os.path.abspath(path)), os.path.normcase(os.path.realpath(path))}

    def within(path, folder):
        return path == folder or path.startswith(folder.rstrip(os.sep) + os.sep)

    def links(package):
        """Where the links in a package lead, also through several of them."""
        waiting, seen = [package], set()
        while waiting:
            folder = os.path.realpath(waiting.pop())
            if folder in seen:
                continue
            seen.add(folder)
            with os.scandir(folder) as found:
                entries = list(found)
            for entry in entries:
                info = entry.stat(follow_symlinks=False)
                if entry.is_symlink() or getattr(info, "st_file_attributes", 0) & 0x400:  # the second: a junction on Windows
                    yield entry.path
                if entry.is_dir():
                    waiting.append(entry.path)

    folders = forms(os.path.dirname(os.path.abspath(__file__))) | forms(drivers)

    def is_local(module):
        try:
            spec = importlib.util.find_spec(module)
        except (ImportError, ValueError):
            return True  # unclear, so no
        if spec is None:
            return False  # not on this computer: perhaps it is meant for a board
        packages = set().union(*map(forms, spec.submodule_search_locations or []))
        places = packages | (forms(spec.origin) if spec.has_location else set())
        # A package around these folders leads to them as well: outer.hardware.drivers.x
        if any(within(p, f) for p in places for f in folders) or any(within(f, p) for p in packages for f in folders):
            return True
        try:  # one at a time: a link to these folders, or around them, is found before it is followed
            return any(within(p, f) or within(f, p) for package in packages if os.path.isdir(package) for link in links(package) for p in forms(link) for f in folders)
        except OSError:
            return True

    return is_local


def read_files(folder, *names):
    out = []
    for name in names:
        try:
            with open(os.path.join(folder, name), "rb") as fh:
                out.append(fh.read())
        except OSError as e:
            raise DeviceError("%s: cannot read %s (%s)" % (os.path.basename(folder), name, e.strerror))
    return out


def load_fake(source, name, imports=()):
    problems = code_problems(source, imports)
    if problems:
        raise DeviceError("%s/fake.py: %s" % (name, "; ".join(problems)))
    space = {"__name__": "fake_" + name}
    try:
        exec(compile(source.decode(), name + "/fake.py", "exec"), space)  # as text: what was checked is what runs
        return space["Fake"]
    except Exception as e:
        raise DeviceError("%s/fake.py does not load: %r" % (name, e))


class Bench:
    """One device with a pretend part, behind the same checks that a real run has."""

    def __init__(self, declaration, driver, fake, settings, prepare=None):
        points = {}
        for name, p in declaration["points"].items():
            p = dict(p)
            if isinstance(p.get("safe"), dict):
                p["safe"] = settings[p["safe"]["setting"]]
            points[name] = p
        self.points = points
        self.io = FakeIO()
        self.fake = fake(self.io, dict(settings))
        if prepare:
            prepare(self.io)
        self.devices = Devices([{"id": "tested", "declaration": declaration, "settings": settings, "driver": driver,
                                 "channels": {p: p for p in points}, "points": points}], self.io)
        self.outputs = {k: p for k, p in points.items() if p["kind"] == "actuator"}

    def timed(self, what, function):
        """Pretend time: the driver may only wait with io.sleep()."""
        before = self.io.waited
        try:
            return function()
        finally:
            took = self.io.waited - before
            if took > LONGEST_MS:
                raise AssertionError("%s takes %.1f s, and may take 5" % (what, took / 1000))

    def read(self, point):
        got = self.timed("a reading", self.devices.read()[point])
        return got[0] if isinstance(got, tuple) else got

    def apply(self, point, value):
        self.timed("a command", lambda: self.devices.apply(point, value))

    def safe(self):
        self.timed("safe()", self.devices.safe)

    def load(self, point):
        """What the pretend load does, if the fake can tell; otherwise what the driver says."""
        return self.fake.get(point) if hasattr(self.fake, "get") else self.read(point)

    def expect_safe(self, when):
        for point, p in self.outputs.items():
            if not same(self.load(point), p["safe"], p):
                raise AssertionError("%s, \"%s\" is %s and not in its safe state" % (when, point, self.load(point)))


def values_for(p):
    """Values that are not safe."""
    if p["type"] == "boolean":
        return [not p["safe"]]
    return [v for v in (p["min"], (p["min"] + p["max"]) / 2, p["max"]) if not same(v, p["safe"], p)]


def fails(function):
    try:
        function()
    except AssertionError:
        raise
    except Exception:
        return True
    return False


def check_driver(folder, settings=None):
    """Run the whole test. Returns [(what was checked, None or the problem)]."""
    folder = os.path.abspath(folder)
    name = os.path.basename(folder)
    results = []

    def check(title, function):
        try:
            function()
            results.append((title, None))
            return True
        except Exception as e:
            results.append((title, clean(e if isinstance(e, (AssertionError, DeviceError)) else "%s: %s" % (type(e).__name__, e))))
            return False

    kit = {}

    def declared():
        raw, kit["source"] = read_files(folder, "driver.json", "driver.py")
        d = kit["d"] = check_declaration(parse(raw, "driver.json"), name)
        kit["settings"] = fill_settings(d, d["example"] if settings is None else settings, "settings")

    def declares():
        check_imports(kit["d"], local_modules(os.path.dirname(folder)))
        problems = code_problems(kit["source"], kit["d"].get("imports", ()))
        if problems:
            raise AssertionError("; ".join(problems))

    def loads():
        kit["driver"] = driver_class(name, kit["source"])
        kit["fake"] = load_fake(read_files(folder, "fake.py")[0], name, kit["d"].get("imports", ()))
        needs = set()
        for p in kit["d"]["points"].values():
            needs |= {"read"} if p["kind"] == "sensor" else {"write", "state", "safe"}
        missing = [n for n in sorted(needs) if not callable(getattr(kit["driver"], n, None))]
        if missing:
            raise AssertionError("class Driver has no method %s" % ", ".join(missing))
        kit["bench"] = lambda prepare=None: Bench(kit["d"], kit["driver"], kit["fake"], kit["settings"], prepare)
        kit["bench"]()

    for title, function in (("the declaration is valid", declared), ("the code uses only what it declares", declares), ("driver.py and fake.py load", loads)):
        if not check(title, function):
            return results
    bench, d = kit["bench"], kit["d"]
    sensors = [k for k, p in d["points"].items() if p["kind"] == "sensor"]
    outputs = [k for k, p in d["points"].items() if p["kind"] == "actuator"]

    def readings():
        b = bench()
        samples = getattr(b.fake, "samples", {})
        for point in sensors:
            for value in samples.get(point, []):
                b.fake.set(point, value)
                got = b.read(point)
                if d["points"][point]["type"] == "boolean":
                    good = got is value
                else:
                    spread = max(samples[point]) - min(samples[point])
                    good = math.isclose(got, value, abs_tol=max(0.01 * spread, 1e-9))
                if not good:
                    raise AssertionError("\"%s\" is %s, but the driver says %s" % (point, value, got))
            if not samples.get(point) and d["uses"]:
                raise AssertionError("fake.py has no samples for \"%s\"" % point)
            b.read(point)

    def dead_bus():
        b = bench()
        for point in sensors:
            b.read(point)
        b.io.broken = True
        for point in sensors:
            if not fails(lambda: b.read(point)):
                raise AssertionError("\"%s\" still gives a reading when nothing answers" % point)
        b.io.broken = False
        for point in sensors:
            b.read(point)

    def missing():
        def unplug(io):
            io.parts.clear()
            io.celsius.clear()
            io.topics.messages.clear()
            io.web.clear()
        b = bench(unplug)
        for point in sensors:
            if not fails(lambda: b.read(point)):
                raise AssertionError("\"%s\" gives a reading without a device" % point)

    def garbled():
        for byte in (0xFF, 0x00):
            b = bench()
            b.io.garbled = byte
            for point in sensors:
                if not fails(lambda: b.read(point)):
                    raise AssertionError("\"%s\" takes an answer of only %d for a reading" % (point, byte))

    def starts_safe():
        b = bench()
        b.safe()
        b.expect_safe("after the start")
        if len({pin for pin, _ in b.io.history}) != len(set(b.io.history)):
            raise AssertionError("a pin changes during the start")

    def obeys():
        b = bench()
        b.safe()
        for point in outputs:
            for value in values_for(b.points[point]) + [b.points[point]["safe"]]:
                b.apply(point, value)
                for source, got in (("the load", b.load(point)), ("the driver", b.read(point))):
                    if not same(got, value, b.points[point]):
                        raise AssertionError("\"%s\" was set to %s, but %s says %s" % (point, value, source, got))

    def running(b):
        b.safe()
        for point in outputs:
            b.apply(point, values_for(b.points[point])[0])
        return b

    def safe_again():
        b = running(bench())
        b.safe()
        b.expect_safe("after safe()")
        b.safe()
        b.expect_safe("after a second safe()")

    def fault():
        b = running(bench())
        b.io.broken = True
        for point in outputs:
            if not fails(lambda: b.apply(point, values_for(b.points[point])[-1])):
                raise AssertionError("a command to \"%s\" seems to work when nothing answers" % point)
        if not fails(b.safe):
            raise AssertionError("safe() seems to work when nothing answers")
        b.io.broken = False
        b.safe()
        b.expect_safe("after a fault and safe()")

    def stuck():
        for point in outputs:
            b = bench()
            b.safe()
            b.io.stick_next = True
            late = threading.Thread(target=lambda: fails(lambda: b.devices.apply(point, values_for(b.points[point])[0])), daemon=True)
            late.start()
            if not b.io.stuck.wait(5):
                raise AssertionError("a command to \"%s\" never reaches the hardware" % point)
            made_safe, problem = threading.Event(), []

            def rescue():
                try:
                    b.devices.safe()
                except Exception as e:
                    problem.append(e)
                made_safe.set()

            threading.Thread(target=rescue, daemon=True).start()
            in_time = made_safe.wait(3)
            if in_time and not problem:
                b.expect_safe("while a command is stuck")
            b.io.release.set()
            late.join(5)
            if not in_time or problem:
                raise AssertionError("safe() does not work while a command is stuck%s" % (": %s" % problem[0] if problem else ""))
            b.expect_safe("after a stuck command came through late")

    if sensors:
        check("sensors report what the fake device has", readings)
        if d["uses"]:
            check("no reading when nothing answers, and it works again afterwards", dead_bus)
        if any(name in d["uses"] for name in ("i2c", "onewire", "mqtt", "wifi")):
            check("no reading when the device is missing", missing)
            check("no reading from garbage", garbled)
    if outputs:
        check("outputs start safe, without a flicker", starts_safe)
        check("outputs do what they are told and report it", obeys)
        check("safe() works, also twice", safe_again)
        if d["uses"]:
            check("a failed command is an error, and safe() works after it", fault)
            check("safe() works while a command is stuck, and the late command does not win", stuck)
    return results
