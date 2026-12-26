# SPDX-License-Identifier: AGPL-3.0-or-later
"""A pretend small board on a pretend USB port, for hardware/board.py. It speaks MicroPython's raw REPL as described in
https://docs.micropython.org/en/latest/reference/repl.html, and runs what it is sent in a process of its own
(pretend_board_inside.py): with ordinary Python, or with the real MicroPython if MICROPYTHON names it. A folder stands
for its memory, so what is on it can be looked at, and it can be started again after the cable was pulled.

    python3 pretend_board.py FOLDER HUB CODE     runs board.py with such a board; the test answers the questions
"""
import base64
import json
import os
import signal
import subprocess
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
HARDWARE = os.path.join(HERE, "..", "..", "hardware")
sys.path.insert(0, HARDWARE)
import eg_serial  # noqa: E402

WINDOW = 128
BANNER = b"raw REPL; CTRL-B to exit\r\n>"


class PretendBoard:
    """`vanishes`: at a restart the port goes away for a moment, as on a Pico W. `renames`: if a program still has it open then,
    it comes back under another name, as on Linux."""

    def __init__(self, folder, vanishes=True, renames=False, env=(), **changes):
        self.folder, self.vanishes, self.env = os.path.abspath(folder), vanishes, dict(env)
        os.makedirs(self.folder, exist_ok=True)
        self.log, self.seen = self.folder + ".log", 0  # what the board did, and how much of it was looked at
        self.settings = {"networks": {"Shed": "right password", "Yard": "x y z 1 2 3"}, "i2c": [["sht31", {"address": 68}]], "bus": [0, 4, 5], "wire": 15,
                         "machine": "Raspberry Pi Pico W with RP2040", "platform": "rp2", "log": self.log, "id": "one", "drivers": os.path.join(HARDWARE, "drivers")}
        self.settings.update(changes)
        self.micropython = os.environ.get("MICROPYTHON")
        self.lock = threading.RLock()
        self.device, self.renames = "COM5", renames
        self.port, self.restarts, self.ran, self.problems = None, 0, [], []
        self.change = lambda code: code  # what the cable makes of this code
        self.cut = lambda code: False  # is the cable pulled before this code runs?
        self.noise = b""  # what something else on the board prints at any time: before, within and after what is asked
        self.process, self.away = None, 0
        self.power()

    # ----- power -----

    def power(self):
        """The board gets power, or starts again."""
        with self.lock:
            self.mode, self.busy, self.inbox, self.code, self.room = "friendly", True, b"", b"", 0
            self.parts, self.starting, self.awake, self.interrupt = 0, True, False, False
            env = dict(os.environ, EG_PRETEND=json.dumps(self.settings), PYTHONIOENCODING="utf-8", **self.env)
            program = [self.micropython] if self.micropython else [sys.executable, "-u"]
            self.process = subprocess.Popen(program + [os.path.join(HERE, "pretend_board_inside.py")], cwd=self.folder, env=env, stdin=subprocess.PIPE,
                                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            threading.Thread(target=self.listen, args=(self.process,), daemon=True).start()

    def off(self):
        """The cable is pulled."""
        with self.lock:
            process, self.process = self.process, None
            if self.port:
                self.port.gone = True
        if process:
            process.kill()
            process.wait()
            process.stdin.close()

    def pins(self):
        """What the pins did since the last look: [[pin, level]]. Anything else in the log is left out."""
        try:
            with open(self.log, "rb") as fh:
                fh.seek(self.seen)
                new = fh.read()
        except FileNotFoundError:
            return []
        # The board may be writing just now: the file stays, as Windows refuses to delete it then, and a line that is not finished waits.
        new = new[:new.rfind(b"\n") + 1]
        self.seen += len(new)
        return [line[1:] for line in map(json.loads, new.splitlines()) if line[0] == "pin"]

    # ----- what the board says -----

    def say(self, data, room=0):
        """`room`: how many bytes more the computer may send once it has read this."""
        if self.port:
            self.port.arrived(data, room)

    def listen(self, process):
        while True:
            data = process.stdout.read1(4096)
            with self.lock:
                if process is not self.process:
                    return
                if not data:
                    break
                for n in range(len(data)):
                    byte = data[n:n + 1]
                    if byte == b"\x05":  # the program is there. A signal before this would have ended it, and a real board does not go away at a Ctrl+C
                        self.awake = True
                        if self.interrupt:
                            self.interrupt_it()
                        continue
                    if byte != b"\x04":
                        if not (byte == b"\r"):
                            self.say(b"\r\n" if byte == b"\n" else byte)
                        continue
                    self.parts += 1
                    if not self.starting:
                        self.say(byte + self.noise if self.parts == 1 else self.noise + byte)
                    if self.parts == 2:
                        self.parts, self.busy = 0, False
                        self.say(b"\r\n>>> " if self.starting else b">")
                        self.starting = False
                        self.take_in(b"")
        process.wait()
        process.stdin.close()
        with self.lock:
            if process is not self.process:
                return
            self.restarts += 1
            if self.vanishes:
                self.away = time.monotonic() + 0.3
                if self.port and self.renames:
                    self.device = "COM6" if self.device == "COM5" else "COM5"
                if self.port:
                    self.port.gone = True
        self.power()

    # ----- what the board is told -----

    def tell(self, line):
        try:
            self.process.stdin.write(line + b"\n")
            self.process.stdin.flush()
        except OSError:
            pass  # it is restarting

    def interrupt_it(self):
        if self.micropython:
            self.process.send_signal(signal.SIGINT)
        else:
            self.tell(b"I")

    def take_in(self, data):
        """The bytes from the computer. While something runs, only Ctrl+C gets through."""
        with self.lock:
            if self.busy and b"\x03" in data:
                data = data.replace(b"\x03", b"")
                if self.awake:
                    self.interrupt_it()
                else:
                    self.interrupt = True
            self.inbox += data
            while self.inbox and not self.busy:
                byte, self.inbox = self.inbox[:1], self.inbox[1:]
                if self.mode == "paste":
                    self.paste(byte)
                elif byte == b"\x01":
                    self.mode = "raw"
                    self.say(b"\r\n" + BANNER)
                elif byte == b"\x02":
                    self.mode = "friendly"
                    self.say(b"\r\n>>> ")
                elif byte == b"\x05" and self.mode == "raw":
                    if len(self.inbox) < 2:
                        self.inbox = byte + self.inbox
                        return
                    assert self.inbox[:2] == b"A\x01", self.inbox
                    self.inbox = self.inbox[2:]
                    self.mode, self.code, self.room = "paste", b"", WINDOW
                    # As the real one: there is room for two windows at first.
                    self.port.room = 0
                    self.say(self.noise + b"R\x01" + WINDOW.to_bytes(2, "little"), WINDOW)
                    self.say(b"\x01", WINDOW)
                elif byte == b"\x04":
                    self.problems.append("an unexpected Ctrl+D")

    def paste(self, byte):
        if byte != b"\x04":
            self.room -= 1
            self.code += byte
            if self.room == 0:
                self.room = WINDOW
                self.say(self.noise + b"\x01", WINDOW)
            return
        self.mode, self.busy = "raw", True
        code = self.change(self.code.decode())
        self.code = code.encode()
        self.ran.append(code)
        if self.cut(code):
            self.off()
            return
        self.say(self.noise + b"\x04" + self.noise)
        self.tell(b"X" + base64.b64encode(self.code))

    # ----- the port -----

    def ports(self):
        there = self.process is not None and time.monotonic() >= self.away
        return [("COM4", "Something else", "")] + ([(self.device, "Pretend board", "2E8A")] if there else [])

    def open(self, device):
        with self.lock:
            assert device != "COM4", "a port that the owner did not choose"
            if device != self.device or self.process is None or time.monotonic() < self.away:
                raise eg_serial.Gone(eg_serial.GONE)
            if self.port:
                raise eg_serial.SerialError(eg_serial.BUSY)
            self.port = Port(self)
            return self.port


class Port:
    def __init__(self, board):
        self.room, self.read_so_far, self.promised = 0, 0, []  # what the computer may send, by what it has read
        self.board, self.gone, self.data, self.news = board, False, b"", threading.Condition(board.lock)

    def arrived(self, data, room=0):
        with self.news:
            self.data += data
            if room:
                self.promised.append((self.read_so_far + len(self.data), room))
            self.news.notify_all()

    def read(self):
        with self.news:
            if not self.data and not self.gone:
                self.news.wait(0.05)
            if self.gone and not self.data:
                raise eg_serial.Gone(eg_serial.GONE)
            most = 4 if self.board.mode == "paste" else 4096  # it can come in small pieces
            data, self.data = self.data[:most], self.data[most:]
            self.read_so_far += len(data)
            while self.promised and self.promised[0][0] <= self.read_so_far:
                self.room += self.promised.pop(0)[1]
            return data

    def write(self, data):
        if self.gone:
            raise eg_serial.Gone(eg_serial.GONE)
        if self.board.mode == "paste" and data != b"\x04":
            self.room -= len(data)
            if self.room < 0:
                self.board.problems.append("more was sent than there is room for")
        self.board.take_in(data)

    def close(self):
        with self.board.lock:
            if self.board.port is self:
                self.board.port = None


def connect(program, pretend):
    """Let board.py find this board, and no real one."""
    program.eg_serial = type(sys)("pretend_serial")
    program.eg_serial.__dict__.update(ports=pretend.ports, Port=pretend.open, SerialError=eg_serial.SerialError, Gone=eg_serial.Gone, GONE=eg_serial.GONE)
    program.HTTPS_ONLY = False


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    import board
    pretend = PretendBoard(sys.argv[1])
    connect(board, pretend)
    sys.argv = ["board.py"] + sys.argv[2:]
    code = board.main()
    print("ENDED %d %s" % (code, pretend.problems), flush=True)
    # The board goes on by itself, as a real one would, until the test ends this program.
    sys.stdin.read()
    pretend.off()
