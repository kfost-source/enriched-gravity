# SPDX-License-Identifier: AGPL-3.0-or-later
"""Boards on the USB ports of this computer, with nothing but Python itself.

ports() lists them, and Port(device) talks to one. NEVER TRIED WITH A REAL BOARD by this project: the
tests use a pretend one. No port is opened before the owner has chosen it: some devices restart at that.
"""
import errno
import glob
import os
import re
import sys
import time

BAUD = 115200
WRITE_SECONDS = 10


class SerialError(Exception):
    """The port cannot be used, or the board is no longer there."""


class Gone(SerialError):
    """The board was unplugged, or restarts."""


GONE = "the board is no longer there. Is its cable in place?"
BUSY = "another program uses this port. Close it, such as Thonny, the Arduino program or a terminal"

if os.name == "nt":
    import ctypes
    import winreg
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    INVALID = ctypes.c_void_p(-1).value
    MAXDWORD = 0xFFFFFFFF
    SET_RTS, CLEAR_RTS, SET_DTR, CLEAR_DTR = 3, 4, 5, 6

    class DCB(ctypes.Structure):
        _fields_ = [("DCBlength", wintypes.DWORD), ("BaudRate", wintypes.DWORD), ("flags", wintypes.DWORD),
                    ("wReserved", wintypes.WORD), ("XonLim", wintypes.WORD), ("XoffLim", wintypes.WORD),
                    ("ByteSize", ctypes.c_ubyte), ("Parity", ctypes.c_ubyte), ("StopBits", ctypes.c_ubyte),
                    ("XonChar", ctypes.c_char), ("XoffChar", ctypes.c_char), ("ErrorChar", ctypes.c_char),
                    ("EofChar", ctypes.c_char), ("EvtChar", ctypes.c_char), ("wReserved1", wintypes.WORD)]

    class Timeouts(ctypes.Structure):
        _fields_ = [(name, wintypes.DWORD) for name in ("ReadInterval", "ReadMultiplier", "ReadConstant", "WriteMultiplier", "WriteConstant")]

    kernel32.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    kernel32.CreateFileW.restype = wintypes.HANDLE
    for name in ("ReadFile", "WriteFile"):
        getattr(kernel32, name).argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
    kernel32.GetCommState.argtypes = kernel32.SetCommState.argtypes = [wintypes.HANDLE, ctypes.POINTER(DCB)]
    kernel32.SetCommTimeouts.argtypes = [wintypes.HANDLE, ctypes.POINTER(Timeouts)]
    kernel32.EscapeCommFunction.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]

    def subkeys(key):
        n = 0
        while True:
            try:
                yield winreg.EnumKey(key, n)
            except OSError:
                return
            n += 1

    def value(key, path, name):
        try:
            with winreg.OpenKey(key, path) as k:
                got = winreg.QueryValueEx(k, name)[0]
                return got if isinstance(got, str) else ""
        except OSError:
            return ""

    def names():
        """{port: (what Windows calls it, its maker's number)} for all USB devices that ever were here."""
        out = {}
        for root in ("USB", "FTDIBUS"):
            try:
                top = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, "SYSTEM\\CurrentControlSet\\Enum\\" + root)
            except OSError:
                continue
            with top:
                for kind in subkeys(top):
                    maker = re.search(r"VID_([0-9A-F]{4})", kind.upper())
                    try:
                        with winreg.OpenKey(top, kind) as parent:
                            for one in subkeys(parent):
                                port = value(parent, one + "\\Device Parameters", "PortName")
                                if port:
                                    out[port] = (value(parent, one, "FriendlyName"), maker[1] if maker else "")
                    except OSError:
                        continue
        return out

    def ports():
        """[(device, name, maker's number)] of the ports there are now."""
        found, known, n = [], names(), 0
        try:
            key = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, "HARDWARE\\DEVICEMAP\\SERIALCOMM")
        except OSError:
            return []
        with key:
            while True:
                try:
                    driver, device, _ = winreg.EnumValue(key, n)
                except OSError:
                    break
                n += 1
                if isinstance(device, str) and device in known:
                    found.append((device,) + known[device])
        return sorted(found, key=lambda p: (len(p[0]), p[0]))

    class Port:
        def __init__(self, device):
            if not re.fullmatch(r"COM[0-9]{1,4}", device, re.I):
                raise SerialError("a port on Windows is called COM3, for example")
            self.handle = kernel32.CreateFileW("\\\\.\\" + device.upper(), 0xC0000000, 0, None, 3, 0, None)
            if self.handle in (None, INVALID):
                code = ctypes.get_last_error()
                self.handle = None
                if code == 5:
                    raise SerialError(BUSY)
                raise Gone(GONE) if code == 2 else SerialError("cannot open %s (Windows says %d)" % (device, code))
            try:
                state = DCB(DCBlength=ctypes.sizeof(DCB))
                self.check(kernel32.GetCommState(self.handle, ctypes.byref(state)))
                state.BaudRate, state.ByteSize, state.Parity, state.StopBits = BAUD, 8, 0, 0
                # Some boards restart, or even wait for a new program, when DTR and RTS change at different moments. Windows' driver for
                # CP210x chips does that by itself, unless both are off at first.
                careful = names().get(device.upper(), ("", ""))[1] == "10C4"
                state.flags = 0x0001 if careful else 0x0001 | 0x0010 | 0x1000  # binary, DTR on, RTS on, no flow control
                self.check(kernel32.SetCommState(self.handle, ctypes.byref(state)))
                if careful:
                    kernel32.EscapeCommFunction(self.handle, SET_DTR)
                    kernel32.EscapeCommFunction(self.handle, SET_RTS)
                # A read ends with the first bytes, or after 50 ms without any.
                self.check(kernel32.SetCommTimeouts(self.handle, ctypes.byref(Timeouts(MAXDWORD, MAXDWORD, 50, 0, WRITE_SECONDS * 1000))))
            except BaseException:
                self.close()
                raise

        @staticmethod
        def check(worked):
            if not worked:
                raise Gone(GONE)

        def read(self):
            """What has arrived, or b"" after a moment without anything."""
            room, count = ctypes.create_string_buffer(4096), wintypes.DWORD()
            self.check(kernel32.ReadFile(self.handle, room, len(room), ctypes.byref(count), None))
            return room.raw[:count.value]

        def write(self, data):
            count = wintypes.DWORD()
            while data:
                self.check(kernel32.WriteFile(self.handle, data, len(data), ctypes.byref(count), None))
                if not count.value:
                    raise SerialError("the board takes nothing in")
                data = data[count.value:]

        def close(self):
            if self.handle is not None:
                # In this order, or some boards restart.
                kernel32.EscapeCommFunction(self.handle, CLEAR_RTS)
                kernel32.EscapeCommFunction(self.handle, CLEAR_DTR)
                kernel32.CloseHandle(self.handle)
                self.handle = None
else:
    import fcntl
    import select
    import struct
    import termios

    def ports():
        """[(device, name, maker's number)] of the ports there are now."""
        if sys.platform == "darwin":
            kinds = ("usbmodem", "usbserial", "wchusbserial", "SLAB_USBtoUART")
            return [(p, "", "") for p in sorted({p for k in kinds for p in glob.glob("/dev/cu.%s*" % k)})]
        named = {os.path.realpath(p): os.path.basename(p) for p in glob.glob("/dev/serial/by-id/*")}
        found = []
        for p in sorted(glob.glob("/dev/ttyACM*") + glob.glob("/dev/ttyUSB*")):
            folder = os.path.realpath("/sys/class/tty/%s/device" % os.path.basename(p))
            maker = ""
            for _ in range(3):  # the port, its part of the device, the device
                try:
                    with open(os.path.join(folder, "idVendor"), encoding="ascii") as fh:
                        maker = fh.read().strip().upper()
                    break
                except (OSError, ValueError):
                    folder = os.path.dirname(folder)
            found.append((p, named.get(p, ""), maker))
        return found

    class Port:
        def __init__(self, device):
            self.fd = None
            try:
                self.fd = os.open(device, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
                fcntl.ioctl(self.fd, termios.TIOCEXCL)
                mode = termios.tcgetattr(self.fd)
                mode[0] = mode[1] = mode[3] = 0  # every byte as it is, both ways, and no echo
                mode[2] = termios.CS8 | termios.CREAD | termios.CLOCAL
                mode[4] = mode[5] = termios.B115200
                mode[6][termios.VMIN], mode[6][termios.VTIME] = 0, 0
                termios.tcsetattr(self.fd, termios.TCSANOW, mode)
            except (OSError, termios.error) as e:
                self.close()
                code = e.args[0] if e.args else None
                if code == errno.EBUSY:
                    raise SerialError(BUSY)
                if code == errno.EACCES:
                    raise SerialError("you may not use %s yet. On Linux, run  sudo usermod -aG dialout $USER  (on Arch: uucp), then sign out and in again" % device)
                raise Gone(GONE) if code in (errno.ENOENT, errno.ENXIO, errno.EIO, errno.ENODEV) else SerialError("cannot open %s: %s" % (device, e))

        def read(self):
            """What has arrived, or b"" after a moment without anything."""
            try:
                if not select.select([self.fd], [], [], 0.05)[0]:
                    return b""
                got = os.read(self.fd, 4096)
            except BlockingIOError:
                return b""
            except OSError:
                raise Gone(GONE)
            if not got:
                raise Gone(GONE)  # ready to read, and nothing there: unplugged
            return got

        def write(self, data):
            end = time.monotonic() + WRITE_SECONDS
            while data:
                try:
                    if not select.select([], [self.fd], [], 0.5)[1]:
                        if time.monotonic() > end:
                            raise SerialError("the board takes nothing in")
                        continue
                    data = data[os.write(self.fd, data):]
                except BlockingIOError:
                    pass
                except OSError:
                    raise Gone(GONE)

        def close(self):
            if self.fd is not None:
                for line in (termios.TIOCM_RTS, termios.TIOCM_DTR):  # in this order, or some boards restart
                    try:
                        fcntl.ioctl(self.fd, termios.TIOCMBIC, struct.pack("I", line))
                    except OSError:
                        break  # such as the pretend port of a test
                try:
                    os.close(self.fd)
                finally:
                    self.fd = None
