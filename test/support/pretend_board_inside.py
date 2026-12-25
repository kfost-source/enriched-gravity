# SPDX-License-Identifier: AGPL-3.0-or-later
"""The inside of pretend_board.py: runs what is on the board, in the folder that stands for its memory. For ordinary
Python and for the real MicroPython. The pins, the Wi-Fi and the parts are pretend ones.

It reads lines: X and base64 is code to run, I interrupts what runs. After each, and after starting, it writes a byte 4,
the error if there was one, and another byte 4. The first of all is a byte 5: from then on it can be interrupted."""
import binascii
import json
import os
import sys
import time

MICRO = sys.implementation.name == "micropython"
SETTINGS = json.loads(os.getenv("EG_PRETEND"))
END = "\x04"
fed = [None, 0]  # when the watchdog was last fed, and how long it waits
running = [False]
owed = [False]  # does the computer still wait for the end of what ran?
failed = [None]
begun = [False]


def note(*what):
    with open(SETTINGS["log"], "a") as fh:
        fh.write(json.dumps(what) + "\n")


def leave():
    if MICRO:
        sys.exit(99)
    sys.stdout.flush()
    os._exit(99)


class Parts:
    """What a driver's fake.py puts its device on."""
    parts, waited = {}, 0

    def clock_ms(self):
        return time.ticks_ms()

    def sleep(self, _seconds):
        pass


parts = Parts()
for name, settings in SETTINGS["i2c"]:
    with open(SETTINGS["drivers"] + "/" + name + "/fake.py", "rb") as fh:
        space = {"__name__": "fake"}
        exec(fh.read().decode(), space)
        space["Fake"](parts, settings)


class Pin:
    OUT, IN, PULL_UP, PULL_DOWN, IRQ_RISING = 1, 0, 1, 2, 1
    levels = {}

    def __init__(self, number, mode=0, pull=None, value=None):
        self.number = number
        if mode == self.OUT:
            self.set(value or 0)

    def set(self, level):
        Pin.levels[self.number] = level
        note("pin", self.number, level)

    def value(self, level=None):
        if level is None:
            return Pin.levels.get(self.number, 1)
        self.set(level)

    def irq(self, handler, trigger):
        pass


class I2C:
    def __init__(self, bus, scl, sda, freq=0):
        self.here = [bus, sda.number, scl.number] == SETTINGS["bus"]

    def scan(self):
        return sorted(parts.parts) if self.here else []

    def part(self, address):
        if not self.here or address not in parts.parts or os.getenv("EG_LOOSE"):
            raise OSError(19)
        return parts.parts[address]

    def writeto(self, address, data):
        self.part(address).write(bytes(data))
        return len(data)

    def readfrom(self, address, length):
        return self.part(address).read(length)


class WDT:
    def __init__(self, timeout):
        fed[:] = [time.time(), timeout / 1000]

    def feed(self):
        fed[0] = time.time()


class WLAN:
    joined = trying = False

    def config(self, reconnects):
        pass

    def __init__(self, _kind):
        self.name = None

    def active(self, _on=None):
        return True

    def scan(self):
        if WLAN.trying and "reconnects" in SETTINGS:  # an ESP32
            raise OSError("Wifi Internal State Error")
        return [(n.encode(), b"\0" * 6, 1, -40 - 10 * i, 3, False) for i, n in enumerate(sorted(SETTINGS["networks"]))] + [(b"", b"", 1, -30, 3, True)]

    def connect(self, name, password):
        if SETTINGS.get("echo"):
            raise OSError("cannot join " + name + " with " + password)
        WLAN.joined, self.name = SETTINGS["networks"].get(name) == password, name
        WLAN.trying = not WLAN.joined

    def isconnected(self):
        return WLAN.joined

    def disconnect(self):
        WLAN.joined = WLAN.trying = False

    def status(self):
        return 3 if WLAN.joined else -3 if self.name in SETTINGS["networks"] else -2


class DS18X20:
    def __init__(self, wire):
        self.here = wire.pin.number == SETTINGS["wire"]

    def scan(self):
        return [bytearray(b"\x28\xab\x89\x67\x45\x23\x01\x99")] if self.here else []

    def convert_temp(self):
        pass

    def read_scratch(self, _rom):
        return b"\x38\x01\x4b\x46\x7f\xff\x0c\x10\x00"


class OneWire:
    def __init__(self, pin):
        self.pin = pin


class Module:
    def __init__(self, **names):
        for name in names:
            setattr(self, name, names[name])


sys.modules["machine"] = Module(unique_id=lambda: SETTINGS["id"].encode(), Pin=Pin, I2C=I2C, WDT=WDT, reset=leave)
sys.modules["network"] = Module(WLAN=WLAN, IF_STA=0, STAT_WRONG_PASSWORD=-3, STAT_NO_AP_FOUND=-2)
sys.modules["ntptime"] = Module(settime=lambda: None)
sys.modules["ds18x20"] = Module(DS18X20=DS18X20)
sys.modules["onewire"] = Module(OneWire=OneWire)
sys.path[:] = ["", ".frozen"] if MICRO else [""] + sys.path[1:]


def report(error):
    """The text of an error as MicroPython writes it, on several lines."""
    if MICRO:
        import io
        out = io.StringIO()
        sys.print_exception(error, out)
        return out.getvalue()
    return "".join(traceback.format_exception(type(error), error, error.__traceback__))


def do(function, first=""):
    """An interrupt can come at any moment, also when the code has just ended. The computer hears of the end all the same."""
    owed[0], running[0] = True, True
    try:
        if first:
            sys.stdout.write(first)
            if not MICRO:
                sys.stdout.flush()
        function()
    except SystemExit:
        raise
    except BaseException as e:
        failed[0] = e
    finish()


def finish():
    running[0] = False
    text = END + (report(failed[0]) if failed[0] else "") + END
    sys.stdout.write(text)
    owed[0], failed[0] = False, None
    if not MICRO:
        sys.stdout.flush()


def start():
    for name in ("boot.py", "main.py"):
        try:
            with open(name, "rb") as fh:
                source = fh.read().decode()
        except OSError:
            continue
        exec(source, {"__name__": "__main__"})


space = {"__name__": "__main__"}


def run(line):
    source = binascii.a2b_base64(line).decode()
    do(lambda: exec(source, space))


def work(next_line):
    if not begun[0]:
        begun[0] = True
        do(start, "\x05")
    while True:
        if owed[0]:
            finish()
        line = next_line()
        if not line:
            return
        if line[0] == "X":
            owed[0] = True
            run(line[1:].strip())


def work_on(next_line):
    """Until there is no computer any more. An interrupt never ends it."""
    while True:
        try:
            work(next_line)
            return
        except KeyboardInterrupt:
            pass


if MICRO:
    import socket
    sys.modules["socket"] = Module(socket=socket.socket, SOCK_STREAM=socket.SOCK_STREAM, getaddrinfo=lambda host, *more, real=socket.getaddrinfo: real("127.0.0.1" if host == "localhost" else host, *more))
    work_on(sys.stdin.readline)
else:
    import _thread
    import queue
    import signal
    import socket
    import ssl  # noqa: F401  while the real socket is in place
    import threading
    import traceback
    import types

    signal.signal(signal.SIGINT, signal.default_int_handler)  # it is ignored in what a script starts with &
    sys.dont_write_bytecode = True
    sys.stdout.reconfigure(newline="\n", encoding="utf-8", line_buffering=True)
    time.ticks_ms = lambda: int(time.monotonic() * 1000) % (1 << 30)
    time.ticks_diff = lambda a, b: (a - b + (1 << 29)) % (1 << 30) - (1 << 29)

    class Implementation(types.SimpleNamespace):
        """Numbered, too, as MicroPython's."""

        def __getitem__(self, n):
            return (self.name, self.version)[n]

    sys.implementation = Implementation(**dict(vars(sys.implementation), name="micropython", version=(1, 29, 0, ""), _machine=SETTINGS["machine"]))
    sys.platform = SETTINGS["platform"]

    class PlainSocket:
        """MicroPython's sockets have read() and write()."""

        def __init__(self, *args):
            self.s = socket.socket(*args)
            self.settimeout, self.connect, self.close = self.s.settimeout, self.s.connect, self.s.close
            self.write, self.read = self.s.send, self.s.recv

    # localhost can also mean IPv6, where the hub of the test does not listen.
    look_up = socket.getaddrinfo
    sys.modules["socket"] = Module(socket=PlainSocket, SOCK_STREAM=socket.SOCK_STREAM, getaddrinfo=lambda host, *more: look_up("127.0.0.1" if host == "localhost" else host, *more))
    waiting = queue.Queue()

    def listen():
        for line in sys.stdin:
            if line[0] == "I":
                if running[0]:
                    _thread.interrupt_main()
            else:
                waiting.put(line)
        os._exit(0)

    def watch():
        while True:
            time.sleep(0.1)
            if fed[0] is not None and time.time() - fed[0] > fed[1]:
                note("watchdog")
                os._exit(99)

    for each in (listen, watch):
        threading.Thread(target=each, daemon=True).start()

    def next_line():
        while True:
            try:
                return waiting.get(timeout=0.1)
            except queue.Empty:
                pass

    work_on(next_line)
