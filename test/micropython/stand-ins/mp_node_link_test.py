# SPDX-License-Identifier: AGPL-3.0-or-later
"""The pretend hub of node_link_test.py, on MicroPython's own sockets."""
import _thread
import json
import os
import socket

import mp_hashlib
import mp_hmac

KEY = "simulated-key-simulated-key-simulated-key"


class Hub:
    def __init__(self, *script):
        self.script, self.requests, self.open = list(script), [], True
        for _ in range(50):
            number = os.urandom(2)
            self.port = 20000 + (number[0] << 8 | number[1]) % 12000
            self.address = socket.getaddrinfo("127.0.0.1", self.port, 0, socket.SOCK_STREAM)[0][-1]
            self.server = socket.socket()
            try:
                self.server.bind(self.address)
                break
            except OSError:
                self.server.close()
        self.server.listen(5)
        self.url = "http://127.0.0.1:%d" % self.port

    def __enter__(self):
        self.ended = _thread.allocate_lock()
        self.ended.acquire()
        _thread.start_new_thread(self.serve, ())
        return self

    def __exit__(self, *_):
        self.open = False
        knock = socket.socket()
        knock.connect(self.address)
        knock.close()
        self.ended.acquire()
        self.server.close()

    def serve(self):
        try:
            self.serve_all()
        finally:
            self.ended.release()

    def serve_all(self):
        while True:
            caller = self.server.accept()[0]
            if not self.open:
                caller.close()
                break
            try:
                self.answer(caller)
            except OSError:
                pass  # it hung up
            except Exception as e:
                print("the pretend hub got something it cannot read: %r" % e)
            caller.close()

    def answer(self, stream):
        path, headers = stream.readline().decode().split(" ")[1], {}
        while True:
            name, found, value = stream.readline().decode().partition(":")
            if not found:
                break
            headers[name] = value.strip()
        body = stream.read(int(headers["Content-Length"]))
        request = {"path": path, "headers": headers, "raw": body, "body": json.loads(body.decode()), "nonce": headers["X-EG-Nonce"]}
        self.requests.append(request)
        answer = self.script[min(len(self.requests), len(self.script)) - 1](request)
        if answer:
            status, raw, signature = answer
            line = "" if signature is None else "X-EG-Signature: %s\r\n" % signature
            data = ("HTTP/1.0 %d x\r\nContent-Length: %d\r\n%s\r\n" % (status, len(raw), line)).encode() + raw
            while data:
                data = data[stream.write(data):]


def reply(data, status=200, key=KEY, nonce=None):
    raw = json.dumps(data).encode()

    def answer(r):
        message = "v1:reply:%s:%s" % (nonce or r["nonce"], mp_hashlib.sha256(raw).hexdigest())
        return status, raw, mp_hmac.new(key.encode(), message.encode(), mp_hashlib.sha256).hexdigest()

    return answer


OK = reply({"ok": True, "commands": []})
