# SPDX-License-Identifier: AGPL-3.0-or-later
"""Runs under the real MicroPython, with a small heap, in a folder laid out like a board's:
imports the client, or runs it as main.py does, with as little pretend hardware as possible.

    micropython -X heapsize=180K memory_run.py nothing|import|run"""
import gc
import sys
import time

switched_on = [0]  # the fan of board.js, on pin 18


class Pin:
    OUT, IN, PULL_UP, PULL_DOWN, IRQ_RISING = 1, 0, 1, 2, 1

    def __init__(self, number, mode=0, pull=None, value=0):
        self.number, self.level = number, value

    def value(self, level=None):
        if level is None:
            return self.level
        if self.number == 18 and level:
            switched_on[0] += 1
        self.level = level


class Pretend:
    """The modules machine, network, ntptime, onewire and ds18x20 in one."""
    Pin, IF_STA = Pin, 0

    def nothing(self, *_, **__):
        return self

    I2C = WDT = WLAN = OneWire = DS18X20 = feed = reset = active = connect = settime = convert_temp = nothing

    def isconnected(self):
        return True

    def writeto(self, _address, data):
        self.asked = bytes(data)
        return len(data)

    def readfrom(self, address, length):
        answer = b"\x01" + {b"O,?": b"?O,EC", b"I": b"?I,pH,1.98" if address == 99 else b"?I,EC,2.10"}.get(self.asked, b"7.000")
        return answer + bytes(length - len(answer))

    def scan(self):
        return [b"\x28\xab\x89\x67\x45\x23\x01\x99"]

    def read_scratch(self, _rom):
        return b"\x38\x01\x4b\x46\x7f\xff\x0c\x10\x00"


class Time:
    ticks_ms, ticks_diff, time, gmtime = time.ticks_ms, time.ticks_diff, time.time, time.gmtime

    @staticmethod
    def sleep(_seconds):
        pass


for name in ("machine", "network", "ntptime", "onewire", "ds18x20"):
    sys.modules[name] = Pretend()
gc.collect()
before, good = gc.mem_alloc(), [0]
if sys.argv[1] != "nothing":
    import eg_board
    gc.collect()
    print("in use after the import:", gc.mem_alloc() - before)
if sys.argv[1] == "run":
    eg_board.time = Time
    real = eg_board.Link.sync

    def sync(*args, **names):
        reply = real(*args, **names)
        good[0] += 1
        return reply

    eg_board.Link.sync = sync
    eg_board.main("", 10)
    gc.collect()
    print("in use after the run:", gc.mem_alloc() - before)
    print("good syncs:", good[0])
    print("switched on:", switched_on[0])
print("finished")
