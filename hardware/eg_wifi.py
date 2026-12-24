# SPDX-License-Identifier: AGPL-3.0-or-later
"""Wi-Fi devices that are asked directly in the home network, with the standard library only.

What each make understands is in eg_wifi_kinds.py, and finding them in eg_wifi_find.py. A device is known by its own
number, not by its address, because a router can give the address to another one: each answer is checked for that number.
NEVER RUN WITH REAL DEVICES by this project. See DEVICES.md, "Wi-Fi devices without a server".
"""
import base64
import hashlib
import http.client
import io
import ipaddress
import json
import os
import re
import socket
import threading
import time

from eg_mqtt import at_home
from eg_wifi_kinds import KINDS

LARGEST = 128 * 1024   # bytes in one answer
ASK_SECONDS = 2        # for one question
LOOK_SECONDS = 4       # for all questions of one look or one command
EVERY_SECONDS = 5      # between looks, while somebody wants the readings
WANTED_SECONDS = 120   # after that, nobody does
GONE_SECONDS = 30      # an answer older than this counts no longer
MOST_WAIT = 60         # between tries with a device that does not answer
PASSWORDS = "wifi-passwords.json"


class Locked(OSError):
    """It wants a password, or another one."""


def place(address):
    """(host, port) from "192.168.1.20" or "192.168.1.20:8080". Only at home: these devices use no encryption."""
    host, colon, port = address.partition(":") if isinstance(address, str) else ("", "", "")
    try:
        ip = ipaddress.IPv4Address(host)
        number = int(port) if colon and re.fullmatch(r"\d{1,5}", port) else 0 if colon else 80
    except ValueError:
        ip, number = None, 0
    if ip is None or not 0 < number < 65536:
        raise ValueError("%r is not an address such as 192.168.1.20" % (address,))
    if not at_home(host) or ip.is_unspecified or ip == ipaddress.IPv4Address(0xFFFFFFFF):
        raise ValueError("%s is not in your own network" % host)
    return host, number


class Timed(io.RawIOBase):
    """Reads from a socket until `end` and no longer, however slowly the bytes come."""

    def __init__(self, sock, end):
        self.sock, self.end = sock, end

    def readable(self):
        return True

    def readinto(self, buffer):
        left = self.end - time.monotonic()
        if left <= 0:
            raise OSError("it answers too slowly")
        self.sock.settimeout(left)
        return self.sock.recv_into(buffer)

    def makefile(self, *args):  # http.client asks for this
        return io.BufferedReader(self)


def fetch(address, method, path, headers, body, seconds):
    """One question: (status, headers, body). It follows no redirect and uses no proxy."""
    end = time.monotonic() + seconds
    sock = socket.create_connection(place(address), timeout=seconds)
    try:
        lines = ["%s %s HTTP/1.1" % (method, path), "Host: " + address, "Connection: close", "Accept: application/json"]
        if body is not None:
            lines += ["Content-Type: application/json", "Content-Length: %d" % len(body)]
        lines += ["%s: %s" % item for item in headers.items()]
        sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode() + (body or b""))
        answer = http.client.HTTPResponse(Timed(sock, end), method=method)
        answer.begin()
        data = answer.read(LARGEST + 1)
        if len(data) > LARGEST:
            raise OSError("its answer is too long")
        return answer.status, answer.headers, data
    except http.client.HTTPException:
        raise OSError("it gives no proper answer")
    finally:
        sock.close()


def sha(*parts):
    return hashlib.sha256(":".join(parts).encode()).hexdigest()


class Device:
    """One device. No locks: after a hang, another thread must be able to switch it off."""

    def __init__(self, kind, address, number, login=None, fetch=fetch, clock=time.monotonic):
        self.kind, self.address, self.id, self.login = KINDS[kind], address, number, login
        self.fetch, self.clock, self.challenge = fetch, clock, None

    def ask(self, path, method="GET", body=None, login=True, end=None):
        """The JSON it answers with. The password never goes into an address or an error."""
        body = None if body is None else json.dumps(body).encode()
        for again in (False, True):
            left = ASK_SECONDS if end is None else min(ASK_SECONDS, end - self.clock())
            if left <= 0:
                raise OSError("it answers too slowly")
            sent = self.header(method, path) if login and self.login else {}
            status, headers, data = self.fetch(self.address, method, path, sent, body, left)
            # A digest needs a question from the device first, and that wears out.
            if status == 401 and login and self.login and self.kind.login == "digest" and not again:
                self.challenge = self.read_challenge(headers.get("WWW-Authenticate"))
                continue
            break
        if status == 401 and login:
            raise Locked("wrong password" if self.login else "it wants a password")
        if status != 200 and not (status == 401 and not login):
            raise OSError("it refused (HTTP %d)" % status)
        try:
            data = json.loads(data.decode())
        except (ValueError, RecursionError):
            raise OSError("it gives no proper answer")
        if not isinstance(data, dict):
            raise OSError("it gives no proper answer")
        return data

    @staticmethod
    def read_challenge(text):
        found = {k.lower(): a or b for k, a, b in re.findall(r'(\w+)=(?:"([^"]*)"|([^\s,"]+))', str(text)[:1000])}
        if found.get("algorithm", "").upper() != "SHA-256" or not found.get("nonce") or "realm" not in found:
            raise OSError("it asks for the password in a way this program does not know")
        return {"realm": found["realm"], "nonce": found["nonce"], "count": 0}

    def header(self, method, path):
        user, password = self.login
        if self.kind.login == "basic":
            return {"Authorization": "Basic " + base64.b64encode(("%s:%s" % (user, password)).encode()).decode()}
        challenge = self.challenge
        if self.kind.login != "digest" or not challenge:
            return {}
        challenge["count"] += 1
        count, own = "%08x" % challenge["count"], os.urandom(8).hex()
        answer = sha(sha(user, challenge["realm"], password), challenge["nonce"], count, own, "auth", sha(method, path))
        return {"Authorization": 'Digest username="%s", realm="%s", nonce="%s", uri="%s", algorithm=SHA-256, qop=auth, nc=%s, cnonce="%s", response="%s"'
                % (user, challenge["realm"], challenge["nonce"], path, count, own, answer)}

    def asking(self, seconds=LOOK_SECONDS):
        end = self.clock() + seconds
        return lambda path, method="GET", body=None, login=True: self.ask(path, method, body, login, end)

    def look(self, ask=None):
        """All it says now, once it is known to be the right device."""
        try:
            data = self.kind.look(ask or self.asking())
        except (KeyError, TypeError, ValueError, AttributeError):
            raise OSError("it gives no proper answer")
        if data["id"] != self.id:
            raise OSError("another device has the address %s now" % self.address)
        return data


class Reading:
    """One value of a device, with its age."""

    def __init__(self, watch, key, stale_after=0):
        self.watch, self.key, self.stale_after = watch, key, stale_after

    def get(self):
        """(value, age in seconds, or None if nobody knows)."""
        points, waited = self.watch.points()
        if self.key not in points:
            raise OSError("the device has no \"%s\"" % self.key)
        value, age = points[self.key][2:4]
        if not isinstance(value, (bool, int, float)) or value - value != 0:
            raise ValueError("the device has no reading there")
        return value, None if age is None else age + waited

    def recent(self):
        """The value, if it is known to be recent enough."""
        value, age = self.get()
        if age is None or age > self.stale_after:
            raise OSError("nobody knows how old it is" if age is None else "it is %d seconds old" % age)
        return value


class Watch:
    """Looks at a device every few seconds, for as long as somebody wants its readings."""

    def __init__(self, device, log, background, closing):
        self.device, self.log, self.background, self.closing = device, log, background, closing
        self.seen, self.problem, self.wanted, self.thread = None, "not asked yet", 0, None
        self.starting, self.asked = threading.Lock(), threading.Event()

    def look(self):
        before = self.device.clock()
        points = self.device.kind.points(self.device.look())
        self.seen = (points, before)

    def points(self):
        """(what it said last, how many seconds ago it was asked). It waits for the device only if there is no thread for that."""
        now = self.wanted = self.device.clock()
        if not self.background:
            self.look()
        elif not self.thread:
            with self.starting:  # held for a moment only: nothing in there waits
                if not self.thread:
                    self.thread = threading.Thread(target=self.run, name="wifi", daemon=True)
                    self.thread.start()
        seen = self.seen
        if not seen or now - seen[1] > GONE_SECONDS:
            raise OSError(self.problem)
        return seen[0], max(0, self.device.clock() - seen[1])

    def run(self):
        pause, told = EVERY_SECONDS, None
        while not self.closing.is_set():
            if self.device.clock() - self.wanted > WANTED_SECONDS:
                self.closing.wait(1)
                continue
            try:
                self.look()
                if told:
                    self.log("[wifi] %s answers again" % self.device.address)
                pause, told = EVERY_SECONDS, None
            except Exception as e:  # whatever it sent, the next look may be better
                self.problem = str(e) or type(e).__name__
                if self.problem != told:
                    self.log("[wifi] %s: %s" % (self.device.address, self.problem))
                pause, told = min(MOST_WAIT, pause * 2), self.problem
            self.asked.set()
            self.closing.wait(pause)


class Output:
    """One switch of a device. It is asked directly each time: a command needs the truth of now."""

    def __init__(self, device, number):
        self.device, self.number = device, number

    def look(self, ask=None):
        """(is it on, is a timer running that will switch it)."""
        found = self.device.kind.outputs(self.device.look(ask)).get(self.number)
        if not found or not isinstance(found[1], bool):
            raise OSError("the device doesn't say whether switch %d is on" % self.number)
        return found[1], found[2]

    def switch(self, on, seconds, ask):
        """Returns whether the device goes back by itself after `seconds`. A time that its owner has set there is left alone."""
        try:
            if seconds and self.device.kind.limited(ask, self.number, on):
                seconds = 0
            return self.device.kind.switch(ask, self.number, on, seconds)
        except (KeyError, TypeError, ValueError, AttributeError, IndexError):
            raise OSError("it gives no proper answer")


class Wifi:
    """What drivers see."""

    def __init__(self, folder=".", log=print, background=True, fetch=fetch, clock=time.monotonic):
        self.folder, self.log, self.background, self.fetch, self.clock = folder, log, background, fetch, clock
        self.logins, self.watches, self.closing = None, {}, threading.Event()

    def passwords(self):
        if self.logins is None:
            self.logins = load_passwords(self.folder)
        return self.logins

    def close(self):
        self.closing.set()

    def wait(self, seconds):
        """Until each device whose readings are used was asked once, or could not be reached."""
        end = time.monotonic() + seconds
        for watch in list(self.watches.values()):
            try:
                watch.points()
            except (OSError, ValueError):
                pass  # reading it will say why
        for watch in list(self.watches.values()):
            watch.asked.wait(max(0, end - time.monotonic()))

    def device(self, kind, address, number):
        if kind not in KINDS:
            raise ValueError("there is no kind \"%s\"" % kind)
        place(address)
        return Device(kind, address, number, self.passwords().get(number), self.fetch, self.clock)

    def reading(self, kind, address, number, key, stale_after=0):
        name = (kind, address, number)
        if name not in self.watches:
            self.watches[name] = Watch(self.device(*name), self.log, self.background, self.closing)
        return Reading(self.watches[name], key, stale_after)

    def output(self, kind, address, number, n):
        return Output(self.device(kind, address, number), n)


class Claimed:
    """The Wi-Fi devices for one driver: no two may have the same switch."""

    def __init__(self, wifi, claim):
        self.reading, self._wifi, self._claim = wifi.reading, wifi, claim

    def output(self, kind, address, number, n):
        self._claim("switch %d of the Wi-Fi device %s" % (n, number))
        return self._wifi.output(kind, address, number, n)


def load_passwords(folder):
    """{device: (user, password)}. They stay in this file: not in devices.json, a log or a message to the hub."""
    path = os.path.join(folder, PASSWORDS)
    if not os.path.exists(path):
        return {}
    with open(path, encoding="utf-8") as fh:
        try:
            kept = json.load(fh)
        except (ValueError, RecursionError):
            kept = None
    if not isinstance(kept, dict) or not all(isinstance(v, list) and len(v) == 2 and all(isinstance(x, str) for x in v) for v in kept.values()):
        raise ValueError("%s is not in order" % path)
    if os.name == "posix" and os.stat(path).st_mode & 0o077:
        raise ValueError("%s can be read by others: chmod 600 it" % path)
    return {number: tuple(login) for number, login in kept.items()}


def save_passwords(folder, logins):
    """In one step, and readable by this user only (on Windows, as private as its folder)."""
    path = os.path.join(folder, PASSWORDS)
    if os.path.lexists(path + ".new"):
        os.unlink(path + ".new")  # left by a start that was cut off
    with open(os.open(path + ".new", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8", newline="\n") as fh:
        fh.write(json.dumps(logins, indent=2) + "\n")
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(path + ".new", path)
