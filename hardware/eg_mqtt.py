# SPDX-License-Identifier: AGPL-3.0-or-later
"""MQTT 3.1.1 for drivers, with the standard library only: messages in, commands out.

The connection is made from here to the MQTT server, never the other way round. Messages that came
before a lost connection are forgotten, because nobody knows what was missed. Commands are never
"retained": the server would repeat an old "on" to a device that has just started.
NEVER RUN WITH REAL DEVICES by this project. See DEVICES.md, "Devices on your network".
"""
import ipaddress
import os
import socket
import ssl
import struct
import threading
import time

from eg_topics import Topics, topic_ok

KEEP_ALIVE = 30           # seconds without a sign of life after which the server may drop this program
ASK_SECONDS = 5           # between questions to the server whether it is still there
SILENT_SECONDS = 10       # without a word from it: its connection is dropped
SETTLE_SECONDS = 5        # at least, after connecting: see Settling
LONGEST_SETTLING = 120    # the longest pause between two attempts of TCP to send the same thing
PROMPT_SECONDS = 2        # a server that takes longer to answer a question may have stood still
LONGEST_WAIT = 5          # between attempts to connect: until then, nothing can be switched off
LARGEST = 256 * 1024      # a longer message is thrown away
SEND_SECONDS = 3
PAUSE_SECONDS = 5          # a wait for a message ends after 1, or 3 at first. Much more means that this program stood still
REFUSALS = {1: "it does not know MQTT 3.1.1", 2: "it does not accept the client's name", 3: "it is not available", 4: "wrong user name or password", 5: "not allowed"}


def check_settings(value):
    """io.mqtt in devices.json. The password is in a file of its own, so that nobody shares it by mistake."""
    if not isinstance(value, dict) or not isinstance(value.get("host"), str) or not value["host"] or any(k not in ("host", "port", "tls", "ca_file", "username", "password_file") for k in value):
        raise ValueError("io.mqtt needs \"host\", and may have \"port\", \"tls\", \"ca_file\", \"username\" and \"password_file\"")
    port = value.get("port", 8883 if value.get("tls") else 1883)
    if isinstance(port, bool) or not isinstance(port, int) or not 0 < port < 65536:
        raise ValueError("io.mqtt.port must be a whole number up to 65535")
    if not isinstance(value.get("tls", False), bool):
        raise ValueError("io.mqtt.tls must be true or false")
    for key in ("host", "ca_file", "username", "password_file"):
        if key in value and (not isinstance(value[key], str) or not value[key] or len(value[key]) > 300 or any(ord(c) < 32 for c in value[key])):
            raise ValueError("io.mqtt.%s must be plain text" % key)
    if "ca_file" in value and not value.get("tls"):
        raise ValueError("io.mqtt.ca_file has no effect without \"tls\"")
    if "password_file" in value and "username" not in value:
        raise ValueError("io.mqtt.password_file needs a \"username\"")
    return dict(value, port=port, tls=value.get("tls", False))


def at_home(address):
    """Is this address on the same computer or a private network?"""
    ip = ipaddress.ip_address(address.split("%")[0])
    ip = getattr(ip, "ipv4_mapped", None) or ip
    return ip.is_loopback or ip.is_private or ip.is_link_local


def string(text):
    raw = text.encode() if isinstance(text, str) else text
    if len(raw) > 65535:
        raise ValueError("too long for MQTT")
    return struct.pack(">H", len(raw)) + raw


def packet(kind, body):
    length, size = len(body), b""
    while True:
        length, digit = length >> 7, length & 127
        size += bytes([digit | (128 if length else 0)])
        if not length:
            return bytes([kind]) + size + body


class Settling:
    """After connecting, a message may have waited in a server that stood still: nothing in it says when it was sent, and the server
    works off its connections in any order. So its age counts as unknown until the server has answered questions promptly for a while,
    which is time enough to empty its queues. A device whose sending failed tries again after pauses that grow, and none is longer than the
    time that has passed by then. So this lasts at least as long as nothing was heard from the server before."""

    def __init__(self):
        self.heard = time.monotonic(), time.time()  # of the clocks, one goes on while the computer sleeps
        self.length = SETTLE_SECONDS
        self.connected()

    def connected(self):
        """A new connection. What an earlier one has not lived to the end of still counts."""
        now = time.monotonic()
        self.lasts(max(now - self.heard[0], time.time() - self.heard[1]))
        self.since, self.asked, self.next, self.over = None, None, now, self.length <= 0

    def lasts(self, seconds):
        self.length = max(self.length, min(seconds, LONGEST_SETTLING))

    def ask(self):
        """Is it time for the next question? One a second, and one at a time, so that each answer belongs to one."""
        now = time.monotonic()
        if self.over or self.asked is not None or now < self.next:
            return False
        self.asked, self.next = (now, time.thread_time()), now + 1
        return True

    def answered(self):
        if self.over or self.asked is None:
            return
        now = time.monotonic()
        # Without this program's own work, or a slow computer would never be done.
        late, self.asked = now - self.asked[0] - (time.thread_time() - self.asked[1]), None
        if late > PROMPT_SECONDS:
            self.lasts(late)
            self.since = None
        if self.since is None:
            self.since = now
        if now - self.since >= self.length:
            self.over, self.length = True, SETTLE_SECONDS


class Mqtt(Topics):
    """One connection for all devices, looked after by a thread of its own. `watch(topic, payload)` sees every
    message first, and returns True for those that nobody else needs."""

    def __init__(self, settings, folder=".", log=print, watch=None):
        super().__init__(lambda: int(time.monotonic() * 1000))
        self.settings, self.log, self.watch = check_settings(settings), log, watch
        self.password = None
        if "password_file" in self.settings:
            path = os.path.join(folder, self.settings["password_file"])
            with open(path, encoding="utf-8") as fh:
                self.password = fh.read().strip("\r\n")
            if os.name == "posix" and os.stat(path).st_mode & 0o077:
                raise ValueError("%s can be read by others: chmod 600 it" % path)
        self.tls = ssl.create_default_context(cafile=os.path.join(folder, self.settings["ca_file"]) if "ca_file" in self.settings else None) if self.settings["tls"] else None
        self.name = "eg-" + os.urandom(9).hex()  # another client with the same name would throw this one out
        self.filters, self.sock, self.lock, self.number, self.asked = [], None, threading.Lock(), 0, {}
        self.settling = Settling()
        self.ready, self.closing, self.problem = threading.Event(), threading.Event(), "not connected yet"
        threading.Thread(target=self.run, name="mqtt", daemon=True).start()

    # -- for drivers -------------------------------------------------------- #

    def there(self):
        if not self.ready.is_set():
            raise OSError("no connection to the MQTT server: %s" % self.problem)

    def last(self, topic):
        self.there()
        return self.messages.get(topic)

    def subscribe(self, topic):
        topic_ok(topic, True)
        if topic not in self.filters:
            self.filters.append(topic)
            if self.ready.is_set():
                self.send_subscribe(self.sock, topic)

    def publish(self, topic, payload):
        self.there()
        self.send(self.sock, packet(0x30, string(topic_ok(topic)) + payload.encode()))

    def wait(self, seconds):
        return self.ready.wait(seconds)

    def close(self):
        self.closing.set()
        sock = self.sock
        if sock:
            try:
                self.send(sock, packet(0xE0, b""))
            except OSError:
                pass
            self.drop(sock)

    # -- the thread --------------------------------------------------------- #

    def send(self, sock, data):
        if not self.lock.acquire(timeout=SEND_SECONDS):
            raise OSError("the MQTT server takes nothing any more")
        try:
            sock.sendall(data)
        except OSError:
            self.drop(sock)  # half a packet may have gone out
            raise
        finally:
            self.lock.release()

    @staticmethod
    def drop(sock):
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        sock.close()

    def send_subscribe(self, sock, topic):
        self.number = self.number % 65535 + 1
        self.asked[self.number] = topic
        self.send(sock, packet(0x82, struct.pack(">H", self.number) + string(topic) + b"\0"))

    def connect(self):
        host, port = self.settings["host"], self.settings["port"]
        sock = socket.create_connection((host, port), timeout=SEND_SECONDS)
        self.clocks, self.heard = None, (time.monotonic(), time.thread_time())
        try:
            if not self.tls and not at_home(sock.getpeername()[0]):
                raise OSError("%s is not on your own network, so it needs \"tls\": true" % host)
            if self.tls:
                sock = self.tls.wrap_socket(sock, server_hostname=host)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            flags, more = 2, b""  # begin afresh
            if "username" in self.settings:
                flags, more = flags | 0x80, string(self.settings["username"])
                if self.password is not None:
                    flags, more = flags | 0x40, more + string(self.password)
            self.send(sock, packet(0x10, string("MQTT") + bytes([4, flags]) + struct.pack(">H", KEEP_ALIVE) + string(self.name) + more))
            kind, body = self.receive(sock, self.bytes_from(sock, 1, time.monotonic() + SEND_SECONDS)[0])
            if kind != 0x20 or len(body) != 2:
                raise OSError("this is not an MQTT server")
            if body[1]:
                raise OSError("the MQTT server refused: " + REFUSALS.get(body[1], "reason %d" % body[1]))
            self.settling.connected()
            return sock
        except BaseException:
            self.drop(sock)
            raise

    def look_at_clocks(self):
        """An error if this program stood still since the last look. One of the clocks goes on while the computer sleeps.
        Its own work does not count, so that a slow computer keeps its connection."""
        now = time.monotonic(), time.time(), time.thread_time()
        before, self.clocks = self.clocks, now
        if before and max(now[0] - before[0], now[1] - before[1]) - (now[2] - before[2]) > PAUSE_SECONDS:
            # Nobody knows how long the next message has waited. After a new connection, the server says which ones are old.
            raise OSError("this computer was asleep or paused")

    def take(self, sock, length):
        """What sock.recv() gives, if this program did not stand still meanwhile."""
        self.look_at_clocks()
        try:
            data = sock.recv(length)
        finally:
            self.look_at_clocks()
            now, busy = self.clocks[0], self.clocks[2]
            if now - self.heard[0] - (busy - self.heard[1]) > SILENT_SECONDS:
                # Also if there is something now: it may have waited in a server that stood still.
                raise OSError("the MQTT server has gone silent")
        self.heard = now, busy
        return data

    def bytes_from(self, sock, length, end):
        """`length` bytes, or an error at `end`. More than LARGEST are read and thrown away."""
        parts, left = [], length
        while left:
            if time.monotonic() > end:
                raise OSError("the MQTT server has gone silent")
            try:
                data = self.take(sock, min(left, 65536))
            except socket.timeout:
                continue
            if not data:
                raise OSError("the MQTT server closed the connection")
            left -= len(data)
            if length <= LARGEST:
                parts.append(data)
        return b"".join(parts)

    def receive(self, sock, kind):
        """The rest of a packet, after its first byte."""
        end, length = time.monotonic() + SEND_SECONDS, 0
        for shift in (0, 7, 14, 21):
            digit = self.bytes_from(sock, 1, end)[0]
            length |= (digit & 127) << shift
            if not digit & 128:
                break
        else:
            raise OSError("the MQTT server sent nonsense")
        return kind, self.bytes_from(sock, length, end + min(20, length / 10_000))

    def say(self, line):
        try:
            self.log(line)
        except Exception:
            pass  # nobody is reading

    def run(self):
        pause, told = 1, None
        while not self.closing.is_set():
            try:
                self.sock = sock = self.connect()
                sock.settimeout(1)
                wanted = list(self.filters)
                for topic in wanted:
                    self.send_subscribe(sock, topic)
                self.ready.set()
                for topic in self.filters[len(wanted):]:  # new ones, from just before the line above
                    self.send_subscribe(sock, topic)
                self.say("[mqtt] connected to %s" % self.settings["host"])
                pause, told = 1, None
                self.listen(sock)
            except Exception as e:  # whatever it was: without this thread, nothing could be switched off again
                self.problem = str(e) or type(e).__name__
                if self.problem != told and not self.closing.is_set():
                    self.say("[mqtt] no connection: %s" % self.problem)
                told = self.problem
            finally:
                self.ready.clear()
                self.forget()
                if self.sock:
                    self.drop(self.sock)
            self.closing.wait(pause)
            pause = min(LONGEST_WAIT, pause * 2)

    def listen(self, sock):
        asked = time.monotonic()
        while not self.closing.is_set():
            now = time.monotonic()
            if self.settling.ask() if not self.settling.over else now - asked >= ASK_SECONDS:
                self.send(sock, packet(0xC0, b""))
                asked = now
            try:
                first = self.take(sock, 1)
            except socket.timeout:
                continue
            if not first:
                raise OSError("the MQTT server closed the connection")
            self.settling.heard = self.clocks[:2]
            kind, body = self.receive(sock, first[0])
            if kind == 0xD0:
                self.settling.answered()
            if kind == 0x90 and len(body) == 3 and body[2] == 0x80:
                self.say("[mqtt] the server does not let this user read %s" % self.asked.get(struct.unpack(">H", body[:2])[0]))
            if kind & 0xF0 == 0x30 and body:
                if len(body) < 2:
                    raise OSError("the MQTT server sent nonsense")
                size = struct.unpack(">H", body[:2])[0]
                skip = 2 + size + (2 if kind & 6 else 0)
                if len(body) < skip:
                    raise OSError("the MQTT server sent nonsense")
                topic, payload = body[2:2 + size].decode("utf-8", "replace"), body[skip:]
                if not (self.watch and self.watch(topic, payload)) and topic in self.filters:
                    self.deliver(topic, payload, bool(kind & 1) or not self.settling.over)
