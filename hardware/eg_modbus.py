# SPDX-License-Identifier: AGPL-3.0-or-later
"""Modbus TCP with the standard library only, for reading. This file has no way to write: it knows the
two functions that read registers and no other.

Written from the public "MODBUS Application Protocol Specification V1.1b3" and "MODBUS Messaging on TCP/IP
Implementation Guide V1.0b" (modbus.org). NEVER RUN WITH REAL DEVICES by this project.
"""
import math
import socket
import struct
import sys
import time

from eg_mqtt import at_home

HOLDING, INPUT = 3, 4         # the two functions, "read holding registers" and "read input registers"
MOST = 125                    # registers in one request
ANSWER_SECONDS = 3
REFUSALS = {1: "it does not know this function", 2: "it has no such register", 3: "it does not take a request like this", 4: "it has a fault", 5: "it needs more time", 6: "it is busy",
            10: "the gateway has no way to it", 11: "the device behind the gateway does not answer"}
# name: (registers, how to read them)
FORMATS = {"int16": (1, ">h"), "uint16": (1, ">H"), "int32": (2, ">i"), "uint32": (2, ">I"), "float32": (2, ">f"), "int64": (4, ">q"), "uint64": (4, ">Q"), "float64": (4, ">d")}


def clock():
    """Seconds that also count while the computer sleeps, so that no reading looks fresh after a night."""
    if hasattr(time, "CLOCK_BOOTTIME"):
        return time.clock_gettime(time.CLOCK_BOOTTIME)
    if sys.platform == "darwin":
        return time.clock_gettime(time.CLOCK_MONOTONIC)  # there, unlike time.monotonic(), it goes on
    return time.monotonic()


class Refused(OSError):
    """The device answered, but not with registers."""

    def __init__(self, code):
        super().__init__(REFUSALS.get(code, "it refused with number %d" % code))
        self.no_such = code in (1, 2, 3)  # the device is there, only not this register
        self.later = code in (5, 6, 10, 11)  # it may well answer the next time


def number(raw, form, swapped=False):
    """The bytes of a value as a number, or None for one that is not a number. `swapped`: the lowest register comes first."""
    if swapped:
        raw = b"".join(raw[i:i + 2] for i in range(len(raw) - 2, -1, -2))
    value = struct.unpack(FORMATS[form][1], raw)[0]
    if isinstance(value, float):
        return None if not math.isfinite(value) else float("%.7g" % value) if form == "float32" else value  # it has no more digits than that
    return value


def shifted(value, tens):
    """value x 10^tens, without the small errors of multiplying by 0.1"""
    return value * 10 ** tens if tens >= 0 else value / 10 ** -tens


class Modbus:
    """One connection. It is made when needed. `count` tells how often, because after a new one, another device may have the address.
    `total` is the time for everything together, for a first look at something unknown."""

    def __init__(self, host, port=502, seconds=ANSWER_SECONDS, total=None):
        self.host, self.port, self.seconds, self.sock, self.count, self.number = host, port, seconds, None, 0, 0
        self.answered = False  # in Modbus, ever
        self.end = time.monotonic() + total if total else None

    def open(self):
        if self.sock:
            return
        # A name can have several addresses, and not all of them may be at home or answer.
        places = [a for a in socket.getaddrinfo(self.host, self.port, type=socket.SOCK_STREAM) if at_home(a[4][0])]
        problem = OSError("%s is not on your own network" % self.host)  # Modbus knows neither passwords nor encryption
        for family, kind, protocol, _, address in places[:4]:
            sock = None
            try:
                sock = socket.socket(family, kind, protocol)
                sock.settimeout(self.seconds)
                sock.connect(address)
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                self.sock, self.count = sock, self.count + 1
                return
            except OSError as e:
                problem = e
                if sock:
                    sock.close()
        raise problem

    def close(self):
        sock, self.sock = self.sock, None
        if sock:
            sock.close()

    def exactly(self, length, end):
        data = b""
        while len(data) < length:
            left = end - time.monotonic()
            if left <= 0:
                raise OSError("no answer")
            self.sock.settimeout(left)
            try:
                more = self.sock.recv(length - len(data))
            except socket.timeout:
                raise OSError("no answer")
            if not more:
                raise OSError("it closed the connection")
            data += more
        return data

    def read(self, unit, function, address, count):
        """`count` registers from `address` on, counted from 0, as bytes."""
        if function not in (HOLDING, INPUT) or not 0 < count <= MOST or not 0 <= address <= 65536 - count or not 0 <= unit <= 255:
            raise ValueError("not a proper request")
        if self.end is not None and time.monotonic() > self.end:
            raise OSError("it takes too long")
        self.open()
        self.number = self.number % 65535 + 1
        try:
            self.sock.settimeout(self.seconds)
            self.sock.sendall(struct.pack(">HHHBBHH", self.number, 0, 6, unit, function, address, count))
            end = time.monotonic() + self.seconds
            number_, protocol, length, from_, kind, size = struct.unpack(">HHHBBB", self.exactly(9, end))
            if (number_, protocol, from_) != (self.number, 0, unit):
                raise OSError("its answer belongs to something else")
            if kind & 0x7F == function:
                self.answered = True
            if (kind, length) == (function | 0x80, 3):
                raise Refused(size)
            if (kind, size, length) != (function, 2 * count, 3 + 2 * count):
                raise OSError("its answer is not in order")
            return self.exactly(size, end)
        except Refused:
            raise
        except BaseException:
            self.close()  # a late answer must not be taken for the next one
            raise
