# SPDX-License-Identifier: AGPL-3.0-or-later
"""Prepares a folder in which MicroPython can run the tests of the board client.

    python3 prepare.py <empty folder>

The tests are written for ordinary Python and use some of its modules that MicroPython does not
have. Here those imports are pointed at the small stand-ins in this folder. The code under test,
hardware/, is copied as it is. Prints how many tests there are, and the names of their files."""
import ast
import os
import re
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
TESTS = os.path.dirname(HERE)
HARDWARE = os.path.join(TESTS, "..", "hardware")
STAND_INS = os.path.join(HERE, "stand-ins")

# Tests that ask for something only ordinary Python can do.
LEFT_OUT = {
    "Portable": "it reads Python's own syntax tree, and here MicroPython itself is the judge",
    "test_the_first_broken_sensor_makes_safe_before_the_next_is_read": "it needs a dict that keeps its order, which MicroPython's does not",
}
# Ordinary sockets are dressed up as MicroPython's for these tests. Here the real ones are used.
SOCKETS = re.compile(r"^SOCKETS = .*$", re.M)


def read(*path):
    with open(os.path.join(*path), encoding="utf-8") as fh:
        return fh.read()


def redirect(source):
    there = {f[3:-3] for f in os.listdir(STAND_INS)} | {"devices_test"}
    source = re.sub(r"^( *)import (\w+)(?=\s|$)", lambda m: "%simport mp_%s as %s" % (m[1], m[2], m[2]) if m[2] in there else m[0], source, flags=re.M)
    return re.sub(r"^( *)from (\w+) import", lambda m: "%sfrom mp_%s import" % (m[1], m[2]) if m[2] in there else m[0], source, flags=re.M)


def tests_of(name, dropped):
    source = read(TESTS, name + ".py")
    tree = ast.parse(source)
    drop = [n for n in ast.walk(tree) if getattr(n, "name", None) in LEFT_OUT]
    texts = [ast.get_source_segment(source, n) for n in drop]
    for node, text in zip(drop, texts):
        print("left out: %s, because %s" % (node.name, LEFT_OUT[node.name]), file=sys.stderr)
        assert source.count(text) == 1
        source = source.replace(text, "pass")
        dropped.append(node.name)
    if name == "board_test":
        source, found = SOCKETS.subn("SOCKETS = socket", source)
        assert found == 1, "board_test.py has no line that starts with SOCKETS"
    return redirect(source)


def rig():
    """The pretend parts of devices_test.py, without its tests."""
    source, wanted = read(TESTS, "devices_test.py"), []
    for node in ast.parse(source).body:
        names = [node.name] if isinstance(node, (ast.FunctionDef, ast.ClassDef)) else [t.id for t in getattr(node, "targets", []) if isinstance(t, ast.Name)]
        if {"DRIVERS", "RELAY", "FAN", "PH", "AIR", "declaration", "config", "Rig"} & set(names):
            wanted.append(ast.get_source_segment(source, node))
    imports = ("contextlib", "copy", "io", "json", "os", "devices", "eg_check", "eg_devices", "eg_node")
    return redirect("\n".join("import " + m for m in imports) + "\nfrom eg_fake import FakeIO\nHARDWARE = %r\n" % "hardware") + "\n\n".join(wanted) + "\n"


def main(out):
    shutil.copytree(HARDWARE, os.path.join(out, "hardware"), ignore=shutil.ignore_patterns("__pycache__", "node.env"))
    os.mkdir(os.path.join(out, "test"))
    files = {"eg_fake.py": redirect(read(HARDWARE, "eg_fake.py")), "mp_devices_test.py": rig(), "board_run.py": redirect(read(TESTS, "support", "board_run.py")).replace(", flush=True)", ")")}
    dropped = []
    tests = sorted(f[:-3] for f in os.listdir(TESTS) if re.match(r"board_(\w+_)?test\.py$", f))
    files.update({t + ".py": tests_of(t, dropped) for t in tests})
    assert sorted(dropped) == sorted(LEFT_OUT), "a test in LEFT_OUT is gone, or is there twice"
    number = sum(len(re.findall(r"^    def test", files[t + ".py"], re.M)) for t in tests)
    for name in files:
        with open(os.path.join(out, "test", name), "w", encoding="utf-8", newline="\n") as fh:
            fh.write(files[name])
    for folder in (STAND_INS, HERE, TESTS):
        for name in os.listdir(folder):
            if name.endswith(".json") or name.startswith("mp_") or name in ("run_tests.py", "tls_run.py", "memory_run.py"):
                shutil.copy(os.path.join(folder, name), os.path.join(out, "test"))
    print(number, *tests)


if __name__ == "__main__":
    main(sys.argv[1])
