#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-or-later
"""Connect devices to an Enriched Gravity hub through drivers. See DEVICES.md.

    python3 devices.py list                       # the drivers in the drivers folder
    python3 devices.py test relay                 # the compatibility test, on a fake device
    python3 devices.py approve devices.json       # shows everything, then asks you
    python3 devices.py run devices.json --env node.env [--fake]
"""
import argparse
import json
import os
import sys
import threading
import time

import eg_node
from eg_check import check_driver, code_problems, load_fake, local_modules, read_files
from eg_devices import INTERFACE, DeviceError, Devices, check_declaration, check_devices, check_imports, clean, fingerprint, load, parse
from eg_fake import FakeIO
from eg_io import LinuxIO

HERE = os.path.dirname(os.path.abspath(__file__))
SAFE_SECONDS = 5  # shorter than HANG_SECONDS in eg_node.py


class ThreadedDevices(Devices):
    """Makes all devices safe at the same time, so that one that hangs does not hold up the others."""

    def safe(self):
        waiting = []
        for device in self.devices:
            if device.outputs:
                result = {"error": "no answer yet"}
                thread = threading.Thread(target=self.one, args=(device, result), daemon=True)
                thread.start()
                waiting.append((device, thread, result))
        end = time.monotonic() + SAFE_SECONDS
        for _, thread, _ in waiting:
            thread.join(max(0, end - time.monotonic()))
        failed = ["%s: %s" % (device.id, result["error"]) for device, _, result in waiting if result["error"]]
        if failed:
            raise DeviceError("not known to be safe: " + "; ".join(failed))

    @staticmethod
    def one(device, result):
        try:
            device.safe()
            result["error"] = None
        except Exception as e:
            result["error"] = eg_node.why(e)


def folder_of(drivers, name):
    return os.path.join(drivers, name)


def drivers_in(drivers):
    try:
        return sorted(n for n in os.listdir(drivers) if os.path.isfile(os.path.join(drivers, n, "driver.json")))
    except OSError as e:
        raise DeviceError("cannot read %s: %s" % (drivers, e.strerror))


def read_file(path):
    try:
        with open(path, "rb") as fh:
            return fh.read()
    except OSError as e:
        raise DeviceError("cannot read %s: %s" % (path, e.strerror))


def approval_path(config):
    return os.path.join(os.path.dirname(os.path.abspath(config)), "approved.json")


def show_value(v, p):
    if p["type"] == "boolean":
        return "on" if v else "off"
    return json.dumps(v) + (" " + p["unit"] if "unit" in p else "")


def summary(items, io):
    """What the owner approves, in words."""
    out = []
    for item in items:
        d = item["declaration"]
        out += ["", "%s: %s" % (item["id"], d["title"]), "  driver    %s %s, licence %s" % (d["name"], d["version"], d["license"])]
        for point, p in item["points"].items():
            channel = item["channels"].get(point)
            label = p.get("label", point)
            span = "on/off" if p["type"] == "boolean" else "%s to %s" % (json.dumps(p["min"]), show_value(p["max"], p))
            if p["kind"] == "sensor":
                out.append("  reads     %s (%s)%s" % (label, span, " -> channel %s" % channel if channel else ", not connected"))
                continue
            out.append("  CONTROLS  %s (%s)%s" % (label, span, " <- channel %s" % channel if channel else ", not connected: stays safe"))
            out.append("            safe state: %s" % show_value(p["safe"], p))
            if channel:
                rules = p["limits"]
                longest = "NO LIMIT" if rules["maxOnSec"] is None else "%d s, then a break of %d s" % (rules["maxOnSec"], rules.get("restSec", max(60, rules.get("minOffSec", 0))))
                out.append("            longest run: " + longest)
                if rules.get("minOffSec"):
                    out.append("            shortest pause: %d s" % rules["minOffSec"])
        for key, value in item["settings"].items():
            out.append("  setting   %s = %s   (%s)" % (key, json.dumps(value, ensure_ascii=False), d["settings"][key].get("help", "no explanation given")))
        out.append("  access    %s" % (", ".join(d["uses"]) or "no hardware"))
        if d.get("imports"):
            out.append("  WARNING   it also uses %s, so it can do more than talk to its device. Changes to that are not noticed" % ", ".join(d["imports"]))
    if io:
        out += ["", "Pins and buses: " + json.dumps(io)]
    return "\n".join(out)


def command_list(args):
    for name in drivers_in(args.drivers):
        try:
            d = check_declaration(parse(read_files(folder_of(args.drivers, name), "driver.json")[0], name + "/driver.json"), name)
            print("%-14s %s" % (name, d["title"]))
        except DeviceError as e:
            print("%-14s NOT USABLE: %s" % (clean(name), e))
    return 0


def command_test(args):
    settings = None
    if args.settings:
        settings = parse(args.settings.encode(), "--settings")
    worst = 0
    for name in args.names or drivers_in(args.drivers):
        results = check_driver(folder_of(args.drivers, name), settings)
        problems = [r for r in results if r[1]]
        print("%s: %s" % (clean(name), "FAILED" if problems else "passed, on a fake device only"))
        for title, problem in results:
            print("  %s %s%s" % ("x" if problem else "-", title, "\n      " + problem if problem else ""))
        worst = worst or (1 if problems else 0)
    return worst


def command_approve(args):
    config_raw = read_file(args.config)
    shown, fakes, is_local = {}, {}, local_modules(args.drivers)

    def declaration_of(name):
        if name not in shown:
            declared, source = read_files(folder_of(args.drivers, name), "driver.json", "driver.py")
            d = check_declaration(parse(declared, name + "/driver.json"), name)
            check_imports(d, is_local)
            code = {"driver.py": source}
            if os.path.exists(os.path.join(folder_of(args.drivers, name), "fake.py")):
                code["fake.py"] = read_files(folder_of(args.drivers, name), "fake.py")[0]
            for file, content in code.items():
                problems = code_problems(content, d.get("imports", ()))
                if problems:
                    raise DeviceError("%s/%s does things a driver has no need for: %s" % (name, file, "; ".join(problems)))
            shown[name] = (d, fingerprint(declared, source))
            if "fake.py" in code:
                fakes[name] = fingerprint(code["fake.py"])
        return shown[name][0]

    config = parse(config_raw, args.config)
    items = check_devices(config, declaration_of)
    print(summary(items, config.get("io")))
    print("\nThese drivers will run with your user's rights on this computer. Read them first:")
    for name in sorted(shown):
        print("  " + os.path.join(folder_of(args.drivers, name), "driver.py"))
    print("With --fake, the fake.py beside each of them runs too.")
    print("\nType yes to approve exactly this: ", end="", flush=True)
    if sys.stdin.readline().strip().lower() != "yes":
        print("Not approved. Nothing was changed.")
        return 1
    # Fingerprints of the bytes that were shown, not of what the files may hold by now.
    record = {"interface": INTERFACE, "devices": fingerprint(config_raw), "drivers": {n: f for n, (_, f) in sorted(shown.items())}, "fakes": fakes}
    path = approval_path(args.config)
    try:
        if os.path.lexists(path + ".new"):
            os.unlink(path + ".new")  # left by an approval that was cut off
        # A new file, never one or a link that somebody put there meanwhile.
        with open(os.open(path + ".new", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8", newline="\n") as fh:
            fh.write(json.dumps(record, indent=2) + "\n")
        os.replace(path + ".new", path)
    except OSError as e:
        raise DeviceError("cannot write %s: %s" % (e.filename2 or e.filename or path + ".new", e.strerror))
    print("Approved: " + path)
    return 0


def command_run(args):
    approved_raw = read_file(approval_path(args.config))
    items, io = load(read_file(args.config), approved_raw,
                     lambda name, file: read_files(folder_of(args.drivers, name), file)[0], local_modules(args.drivers))
    if args.fake:
        hardware, sources = FakeIO(real_time=True), {}
        fakes = parse(approved_raw, "approved.json").get("fakes")
        for item in items:  # all of them are checked before any of them runs
            name = item["declaration"]["name"]
            sources[name] = read_files(folder_of(args.drivers, name), "fake.py")[0]
            if not isinstance(fakes, dict) or fakes.get(name) != fingerprint(sources[name]):
                raise DeviceError("%s/fake.py is not approved, or has changed since: approve again" % name)
        for item in items:
            name = item["declaration"]["name"]
            item["fake"] = load_fake(sources[name], name, item["declaration"].get("imports", ()))(hardware, dict(item["settings"]))
        print("[devices] FAKE devices: every reading is made up and nothing is switched", flush=True)
    else:
        try:
            hardware = LinuxIO(**io)
        except (OSError, ValueError) as e:
            raise DeviceError(str(e))
    devices = ThreadedDevices(items, hardware, eg_node.CommandRefused, io)
    # The controller program does the rest: the signed link, run times, faults and a safe stop.
    eg_node.read_sensors, eg_node.apply_command, eg_node.fail_safe = devices.read, devices.apply, devices.safe
    eg_node.LIMITS.clear()
    eg_node.LIMITS.update(devices.limits())
    sys.argv = [sys.argv[0], "--interval", str(args.interval)] + (["--env", args.env] if args.env else []) + (["--once"] if args.once else [])
    return eg_node.main()


def main():
    ap = argparse.ArgumentParser(description="Devices for an Enriched Gravity controller (see DEVICES.md)")
    ap.add_argument("--drivers", default=os.path.join(HERE, "drivers"), help="folder with the drivers")
    commands = ap.add_subparsers(dest="command", metavar="list | test | approve | run")
    commands.required = True
    commands.add_parser("list", help="show the drivers").set_defaults(run=command_list)
    p = commands.add_parser("test", help="run the compatibility test on fake devices")
    p.add_argument("names", nargs="*", help="drivers to test (default: all)")
    p.add_argument("--settings", help="settings as JSON, instead of the driver's example")
    p.set_defaults(run=command_test)
    p = commands.add_parser("approve", help="show what the devices do, and approve it")
    p.add_argument("config", help="your devices.json")
    p.set_defaults(run=command_approve)
    p = commands.add_parser("run", help="connect the approved devices to the hub")
    p.add_argument("config", help="your devices.json")
    p.add_argument("--env", help="file with EG_URL, EG_NODE_ID, EG_NODE_KEY (chmod 600)")
    p.add_argument("--interval", type=float, default=2.0, help="seconds between syncs (default 2)")
    p.add_argument("--fake", action="store_true", help="use pretend devices")
    p.add_argument("--once", action="store_true", help="sync once and exit")
    p.set_defaults(run=command_run)
    args = ap.parse_args()
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(errors="replace")  # a console may not know a sign such as µ
    try:
        return args.run(args)
    except DeviceError as e:
        print("Stopped: %s" % e, file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
