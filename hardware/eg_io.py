# SPDX-License-Identifier: AGPL-3.0-or-later
"""Hardware access for drivers on Linux (Raspberry Pi and similar), with the standard library only,
and on any computer for devices on the network.

It uses the kernel's own interfaces: /dev/gpiochip* (GPIO v2, Linux 5.10 or newer), /dev/i2c-*
and the w1_therm driver. NEVER RUN ON REAL HARDWARE by this project: written from the kernel's
documentation and tested against a pretend kernel. See DEVICES.md, "Before you connect a pump".
"""
import errno
import os
import struct
import time

import eg_wifi
from eg_topics import Claimed

try:
    import fcntl
except ImportError:  # not Linux: the data layouts below can still be tested
    fcntl = None

# include/uapi/linux/gpio.h
INPUT, OUTPUT, EDGE_RISING, PULL_UP, PULL_DOWN, NO_PULL = 1 << 2, 1 << 3, 1 << 4, 1 << 8, 1 << 9, 1 << 10
ATTR_OUTPUT_VALUES = 2
REQUEST = "=64I32sQI5I" + "IIQQ" * 10 + "II5Ii"   # struct gpio_v2_line_request
VALUES = "=QQ"                                     # struct gpio_v2_line_values
EVENT = "=QIIII6I"                                 # struct gpio_v2_line_event
I2C_SLAVE = 0x0703                                 # include/uapi/linux/i2c-dev.h


OFD_GETLK, OFD_SETLK = 36, 37                      # include/uapi/asm-generic/fcntl.h: locks that belong to one open file
READ_LOCK, WRITE_LOCK, NO_LOCK = 0, 1, 2
FLOCK = "hhqqi4x"                                  # struct flock, or flock64 on 32-bit systems
READER = 128                                       # the note of a program that only reads is at this byte and the address


def note(fd, kind, byte, look=False):
    """Programs tell each other through locks on the bus file who uses which address. This never waits. The kernel takes a note
    away when the file is closed, also if the program crashed. With look=True: does somebody else hold a note there?"""
    data = struct.pack(FLOCK, kind, os.SEEK_SET, byte, 1, 0)
    got = fcntl.fcntl(fd, OFD_GETLK if look else OFD_SETLK, data)
    return look and struct.unpack(FLOCK, got)[0] != NO_LOCK


def iowr(number, layout):
    return 3 << 30 | struct.calcsize(layout) << 16 | 0xB4 << 8 | number


GET_LINE, GET_VALUES, SET_VALUES = iowr(0x07, REQUEST), iowr(0x0E, VALUES), iowr(0x0F, VALUES)


def line_request(pin, flags, level=None, buffered=0):
    """One pin. An output is requested together with its first level, so it never shows another."""
    attrs = [0] * 40
    if level is not None:
        attrs[:4] = [ATTR_OUTPUT_VALUES, 0, int(level), 1]
    return bytearray(struct.pack(REQUEST, pin, *([0] * 63), b"enriched-gravity", flags, int(level is not None), *([0] * 5),
                                 *attrs, 1, buffered, *([0] * 5), 0))


class Pin:
    def __init__(self, fd):
        self.fd = fd

    def __del__(self):
        os.close(self.fd)

    def get(self):
        data = bytearray(struct.pack(VALUES, 0, 1))
        fcntl.ioctl(self.fd, GET_VALUES, data)
        return bool(struct.unpack(VALUES, data)[0] & 1)

    def set(self, level):
        fcntl.ioctl(self.fd, SET_VALUES, bytearray(struct.pack(VALUES, int(bool(level)), 1)))


class Pulses(Pin):
    """The kernel numbers every pulse, so the count stays right even if its buffer overflows."""

    total = 0

    def count(self):
        size = struct.calcsize(EVENT)
        while True:
            try:
                data = os.read(self.fd, size * 64)
            except BlockingIOError:
                return self.total
            if len(data) < size:
                raise OSError(errno.EIO, "no proper answer from the pulse counter")
            last = struct.unpack(EVENT, data[len(data) - size:])
            number = last[4]  # 32 bits, starting at 1
            self.total += (number - self.total) & 0xFFFFFFFF


class I2C:
    def __init__(self, fd):
        self.fd = fd

    def close(self):
        fd, self.fd = self.fd, None
        if fd is not None:
            os.close(fd)

    def __del__(self):
        self.close()

    def write(self, data):
        if os.write(self.fd, bytes(data)) != len(data):
            raise OSError(errno.EIO, "the I2C device did not take all of the data")

    def read(self, length):
        data = os.read(self.fd, length)
        if len(data) != length:
            raise OSError(errno.EIO, "the I2C device sent too little")
        return data


class PoliteI2C(I2C):
    """For a program that only reads: it says nothing to a part that a program with devices.json uses. A few messages belong
    together there, and one of ours in between would give both a wrong answer."""

    def __init__(self, fd, address):
        super().__init__(fd)
        self.address = address

    def write(self, data):
        if note(self.fd, WRITE_LOCK, self.address, look=True):
            raise OSError(errno.EBUSY, "another program on this computer uses this I2C address")
        super().write(data)


class Thermometer:
    def __init__(self, path):
        self.path = path

    def celsius(self):
        with open(self.path, encoding="ascii") as fh:
            lines = fh.read().split("\n")
        if len(lines) < 2 or not lines[0].endswith("YES") or "t=" not in lines[1]:
            raise OSError(errno.EIO, "the thermometer did not send a proper reading")
        if not any(int(byte, 16) for byte in lines[0].split(":")[0].split()):
            raise OSError(errno.EIO, "the thermometer's wire is shorted")  # zeros have a valid checksum
        return int(lines[1].split("t=")[1]) / 1000


class NetworkIO:
    """For devices on the network only: this runs on any computer. `mqtt` is a connection from eg_mqtt.py,
    `homeassistant` the Switches of eg_homeassistant.py, `web` a Wifi from eg_wifi.py."""

    def __init__(self, mqtt=None, homeassistant=None, web=None):
        self.topics, self.switches, self.sleep = mqtt, homeassistant, time.sleep
        self.web = web

    @staticmethod
    def clock_ms():
        return int(time.monotonic() * 1000)

    def mqtt(self, claim):
        if not self.topics:
            raise OSError("devices.json does not say where the MQTT server is: \"io\": {\"mqtt\": {\"host\": \"…\"}}")
        return Claimed(self.topics, claim)

    def wifi(self, claim):
        return eg_wifi.Claimed(self.web, claim)

    def homeassistant(self, entity):
        if not self.switches:
            raise OSError("devices.json does not say where Home Assistant is: \"io\": {\"homeassistant\": {\"url\": \"…\", \"token_file\": \"…\"}}")
        return Entity(self.switches, entity)


class Entity:
    """One thing in Home Assistant, for one device."""

    def __init__(self, switches, entity):
        self._switches, self._entity = switches, entity

    def state(self, seconds):
        return self._switches.state(self._entity, seconds)

    def turn(self, on, seconds):
        self._switches.turn(self._entity, on, seconds)


class LinuxIO(NetworkIO):
    def __init__(self, gpiochip="/dev/gpiochip0", i2c_bus=1, mqtt=None, homeassistant=None, web=None, **other):
        super().__init__(mqtt, homeassistant, web)
        if fcntl is None:
            raise OSError("real devices need Linux; try --fake here")
        if other:
            raise ValueError("not used on Linux: " + ", ".join(sorted(other)))
        self.gpiochip, self.i2c_bus = gpiochip, i2c_bus

    def _line(self, pin, flags, level=None, buffered=0):
        chip = os.open(self.gpiochip, os.O_RDWR | os.O_CLOEXEC)
        try:
            data = line_request(pin, flags, level, buffered)
            fcntl.ioctl(chip, GET_LINE, data)
            return struct.unpack(REQUEST, data)[-1]
        finally:
            os.close(chip)

    def output(self, pin, level):
        return Pin(self._line(pin, OUTPUT, level))

    def input(self, pin, pull=None):
        return Pin(self._line(pin, INPUT | {"up": PULL_UP, "down": PULL_DOWN, None: NO_PULL}[pull]))

    def pulses(self, pin, pull=None):
        fd = self._line(pin, INPUT | EDGE_RISING | {"up": PULL_UP, "down": PULL_DOWN, None: NO_PULL}[pull], buffered=1024)
        os.set_blocking(fd, False)
        return Pulses(fd)

    def i2c(self, address):
        fd = os.open("/dev/i2c-%d" % self.i2c_bus, os.O_RDWR | os.O_CLOEXEC)
        try:
            fcntl.ioctl(fd, I2C_SLAVE, address)
        except BaseException:
            os.close(fd)
            raise
        return self._i2c(fd, address)

    def _i2c(self, fd, address):
        try:
            note(fd, READ_LOCK, address)
        except (OSError, AttributeError):
            pass  # it is for others to know: an output must never depend on it
        return I2C(fd)

    def onewire(self, serial):
        if not serial or any(c not in "0123456789abcdef-" for c in serial):
            raise ValueError("a 1-Wire serial looks like 28-0123456789ab")
        return Thermometer("/sys/bus/w1/devices/%s/w1_slave" % serial)


class PoliteIO(LinuxIO):
    """For a program that only reads. One such program can use an address, and none while a program with devices.json does."""

    def __init__(self):
        super().__init__()
        self.parts = {}

    def i2c(self, address):
        if address in self.parts:
            self.parts.pop(address).close()  # opened again after an error
        self.parts[address] = part = super().i2c(address)
        return part

    def _i2c(self, fd, address):
        try:
            note(fd, WRITE_LOCK, READER + address)
        except BaseException as e:
            os.close(fd)
            if isinstance(e, OSError) and e.errno in (errno.EAGAIN, errno.EACCES):
                raise OSError(errno.EBUSY, "another program on this computer reads this I2C address already")
            raise
        return PoliteI2C(fd, address)

    def close(self):
        while self.parts:
            self.parts.popitem()[1].close()
