# SPDX-License-Identifier: AGPL-3.0-or-later
"""Pretend Modbus TCP devices, written apart from the client, from the public specification. As a program, it is one
solar inverter with a meter for home-program.test.js: it prints its port, and "WRITE" if anything but reading is asked of it."""
import contextlib
import os
import socket
import struct
import sys
import threading
import time


def text(value, registers):
    raw = value.encode().ljust(2 * registers, b"\0")
    return [raw[i] << 8 | raw[i + 1] for i in range(0, len(raw), 2)]


def common(maker, model, serial):
    return [1, 66] + text(maker, 16) + text(model, 16) + text("", 8) + text("1.0", 8) + text(serial, 16) + [1, 0x8000]


def pack(form, *values):
    return [w for v in values for w in struct.unpack(">%dH" % (struct.calcsize(form) // 2), struct.pack(form, v))]


def model(number, length, **places):
    """A model in which every register says "nothing", except for `places`: r14=[...] puts these words at 14."""
    body = [number, length] + [0x8000] * length
    for at, words in places.items():
        body[int(at[1:]):int(at[1:]) + len(words)] = words
    assert len(body) == length + 2
    return body


def neg(n):
    return [n & 0xFFFF]


def inverter(power=4321, energy=12_345_678):
    # 432.1 W at a scale of -1, 230.4 V, 49.98 Hz, 12345.678 kWh; phases 2 and 3 are not there
    return model(101, 50, r2=[188, 188, 0xFFFF, 0xFFFF] + neg(-2), r7=[0xFFFF] * 3 + [2304, 0xFFFF, 0xFFFF] + neg(-1), r14=[power] + neg(-1), r16=[4998] + neg(-2), r24=pack(">I", energy) + [0],
                 r27=[0xFFFF, 0x8000, 0xFFFF, 0x8000], r33=[415], r37=neg(-1))


def meter(power=-1500):
    return model(203, 105, r2=[65] + [0x8000] * 3 + neg(-1), r8=[2301, 2302, 2303], r15=neg(-1), r16=[500] + neg(-1), r18=neg(power) + [0x8000] * 3 + [0], r38=pack(">I", 700) + [0] * 6, r46=pack(">I", 2500), r54=[1])


def sunspec(*blocks, base=40000):
    words = text("SunS", 2) + [w for b in blocks for w in b] + [0xFFFF, 0]
    return {base + i: w for i, w in enumerate(words)}


class Modbus:
    """`units`: {device number: {register: word}}. Another number gets no answer, or the refusal `stranger`."""

    def __init__(self, units, stranger=None, most=125, functions=(3,)):
        self.units, self.stranger, self.most, self.functions = units, stranger, most, functions
        self.asked, self.connections, self.others, self.spoil, self.refuse, self.silent = [], 0, [], None, None, False
        self.socks = []
        self.server = socket.create_server(("127.0.0.1", 0))
        self.port = self.server.getsockname()[1]
        threading.Thread(target=self.accept, daemon=True).start()

    def accept(self):
        while True:
            try:
                sock, _ = self.server.accept()
            except OSError:
                return
            self.connections += 1
            self.socks.append(sock)
            threading.Thread(target=self.serve, args=(sock,), daemon=True).start()

    def serve(self, sock):
        with contextlib.suppress(OSError, struct.error), sock, sock.makefile("rb") as stream:
            while True:
                tid, _, length, unit = struct.unpack(">HHHB", stream.read(7))
                pdu = stream.read(length - 1)
                if pdu[0] not in (1, 2, 3, 4):
                    self.others.append(pdu)
                    print("WRITE", pdu, flush=True)
                if self.silent:
                    continue
                reply = self.answer(unit, pdu)
                if reply is None:
                    continue
                data = struct.pack(">HHHB", tid, 0, len(reply) + 1, unit) + reply
                sock.sendall(self.spoil(data) if self.spoil else data)

    def answer(self, unit, pdu):
        function = pdu[0]
        if unit not in self.units:
            return None if self.stranger is None else bytes([function | 0x80, self.stranger])
        if function not in self.functions:
            return bytes([function | 0x80, 1])
        address, count = struct.unpack(">HH", pdu[1:])
        self.asked.append((unit, function, address, count))
        if self.refuse and self.refuse(address, count):
            return bytes([function | 0x80, self.refuse(address, count)])
        words = [self.units[unit].get(address + i) for i in range(count)]
        if count > self.most or None in words:
            return bytes([function | 0x80, 3 if count > self.most else 2])
        return bytes([function, 2 * count]) + struct.pack(">%dH" % count, *words)

    def cut(self):
        for sock in self.socks:
            with contextlib.suppress(OSError):
                sock.shutdown(socket.SHUT_RDWR)
        self.socks.clear()

    def close(self):
        self.server.close()
        self.cut()


if __name__ == "__main__":
    device = Modbus({1: sunspec(common("Sunny", "Roof 5", "S1"), inverter(), common("Sunny", "Meter", "S2"), meter())})
    print(device.port, flush=True)
    while os.getppid() > 0:
        time.sleep(1)
    sys.exit()
