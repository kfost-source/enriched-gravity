# SPDX-License-Identifier: AGPL-3.0-or-later
"""The controller client's side of the signed link (hardware/README.md), against a simulated
hub on this computer that can lie, stall and answer nonsense. No hardware is touched.
Run with: npm test   (or: python3 test/node_link_test.py)
"""
import contextlib
import hashlib
import hmac
import http.server
import io
import json
import os
import socket
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "hardware"))
import eg_node  # noqa: E402

KEY = "simulated-key-simulated-key-simulated-key"
VALVE = {"id": "c1", "channel": "valve_open", "value": 40, "issued": 0}


def sign(message, key=KEY):
    return hmac.new(key.encode(), message.encode(), hashlib.sha256).hexdigest()


class Hub:
    """Answers each request with the next entry of `script`: a function that gets the request
    and returns (status, body bytes, signature), or None to close without an answer."""

    def __init__(self, *script):
        self.script, self.requests = list(script), []
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                request = {"path": self.path, "headers": self.headers, "raw": body, "body": json.loads(body), "nonce": self.headers["X-EG-Nonce"]}
                outer.requests.append(request)
                answer = outer.script[min(len(outer.requests), len(outer.script)) - 1](request)
                if answer is None:
                    self.close_connection = True
                    return
                status, raw, signature = answer
                self.send_response(status)
                self.send_header("Content-Length", str(len(raw)))
                if signature is not None:
                    self.send_header("X-EG-Signature", signature)
                self.end_headers()
                self.wfile.write(raw)

            def log_message(self, *_):
                pass

        self.server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        self.url = "http://127.0.0.1:%d" % self.server.server_address[1]

    def __enter__(self):
        self.thread = threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True)
        self.thread.start()
        return self

    def __exit__(self, *_):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()

    def node(self, **options):
        return eg_node.Node(self.url + "/", "n_test", KEY, **options)


def reply(data, status=200, key=KEY, nonce=None):
    raw = json.dumps(data).encode()
    return lambda r: (status, raw, sign("v1:reply:%s:%s" % (nonce or r["nonce"], hashlib.sha256(raw).hexdigest()), key))


OK = reply({"ok": True, "commands": []})


class Requests(unittest.TestCase):
    def test_a_request_carries_everything_the_protocol_asks_for(self):
        with Hub(OK) as hub:
            node = hub.node()
            node.sync({"tank_level": 71.4, "refill": True}, ["c9"])
            node.sync({}, describe=True)
        first, second = hub.requests
        self.assertEqual(first["path"], "/api/node/v1/sync")
        self.assertEqual(first["body"], {"values": {"tank_level": 71.4, "refill": True}, "acks": ["c9"]})
        self.assertIs(second["body"]["describe"], True)
        for r in hub.requests:
            h = r["headers"]
            self.assertEqual(h["Content-Type"], "application/json")
            self.assertRegex(h["X-EG-Nonce"], r"^[A-Za-z0-9_-]{8,64}$")
            self.assertLess(abs(int(h["X-EG-Timestamp"]) - time.time() * 1000), 10_000)
            expected = sign("v1:n_test:%s:%s:%s" % (h["X-EG-Timestamp"], h["X-EG-Nonce"], hashlib.sha256(r["raw"]).hexdigest()))
            self.assertEqual(h["X-EG-Signature"], expected)
            self.assertNotIn(KEY, str(h) + r["raw"].decode(), "the key itself is never sent")
        self.assertNotEqual(first["nonce"], second["nonce"])

    def test_plain_http_is_refused_except_on_this_computer(self):
        for url in ("http://farm.example.org", "http://192.168.1.20:8787", "http://localhost.example.org", "ftp://localhost", "farm.example.org", ""):
            with self.subTest(url), self.assertRaises(eg_node.NodeError):
                eg_node.Node(url, "n", KEY)
        node = eg_node.Node("https://farm.example.org", "n", KEY)
        self.assertTrue(node.tls.check_hostname, "certificates are checked")
        self.assertEqual(node.tls.verify_mode, eg_node.ssl.CERT_REQUIRED)


class Replies(unittest.TestCase):
    def refused(self, answer, pattern):
        with Hub(answer) as hub:
            with self.assertRaisesRegex(eg_node.NodeError, pattern):
                hub.node().sync({})

    def test_a_reply_that_is_not_from_the_hub_is_never_acted_on(self):
        command = {"commands": [VALVE], "serverTime": 0}
        raw = json.dumps(command).encode()
        self.refused(lambda r: (200, raw, None), "signature")
        self.refused(lambda r: (200, raw, ""), "signature")
        self.refused(reply(command, key="another key"), "signature")
        self.refused(reply(command, nonce="an-earlier-nonce"), "signature")
        self.refused(lambda r: (200, raw.replace(b"40", b"99"), reply(command)(r)[2]), "signature")

    def test_a_good_reply_is_returned(self):
        with Hub(reply({"commands": [VALVE]})) as hub:
            self.assertEqual(hub.node().sync({})["commands"], [VALVE])

    def test_errors_nonsense_and_silence_are_ordinary_failures(self):
        self.refused(reply({"error": "node_unauthorized"}, 401), "401 node_unauthorized")
        self.refused(lambda r: (502, b"<html>Bad gateway</html>", None), "502")
        with Hub(lambda r: time.sleep(1.5)) as hub:
            with self.assertRaisesRegex(eg_node.NodeError, "cannot reach"):
                hub.node(timeout=0.3).sync({})
        with socket.socket() as s:  # a port nobody listens on
            s.bind(("127.0.0.1", 0))
            with self.assertRaisesRegex(eg_node.NodeError, "cannot reach"):
                eg_node.Node("http://127.0.0.1:%d" % s.getsockname()[1], "n", KEY, timeout=5).sync({})


class Clock(unittest.TestCase):
    def test_a_wrong_clock_is_corrected_once_from_a_signed_reply(self):
        hour = 3_600_000
        skew = lambda r: reply({"error": "clock_skew", "serverTime": int(time.time() * 1000) + hour}, 401)(r)  # noqa: E731
        with Hub(skew, OK) as hub:
            node = hub.node()
            node.sync({"a": 1}, ["c1"])
            node.sync({})
        self.assertEqual(len(hub.requests), 3)
        self.assertEqual(hub.requests[1]["body"], {"values": {"a": 1}, "acks": ["c1"]}, "nothing is lost in the retry")
        for r in hub.requests[1:]:
            self.assertLess(abs(int(r["headers"]["X-EG-Timestamp"]) - time.time() * 1000 - hour), 10_000)
        with Hub(skew) as hub:
            with self.assertRaisesRegex(eg_node.NodeError, "clock_skew"):
                hub.node().sync({})
        self.assertEqual(len(hub.requests), 2, "no endless retry")

    def test_an_unsigned_clock_correction_is_ignored(self):
        with Hub(lambda r: (401, b'{"error":"clock_skew","serverTime":1}', None)) as hub:
            node = hub.node()
            with self.assertRaises(eg_node.NodeError):
                node.sync({})
        self.assertEqual((node.clock_offset_ms, len(hub.requests)), (0, 1))


class Settings(unittest.TestCase):
    def load(self, text, mode=0o600, env=None):
        err = io.StringIO()
        with tempfile.TemporaryDirectory() as folder, mock.patch.dict(os.environ, env or {}, clear=True), contextlib.redirect_stderr(err):
            path = os.path.join(folder, "node.env")
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(text)
            os.chmod(path, mode)
            eg_node.load_env(path)
            self.assertTrue(eg_node.LOGGER.flush(10))  # the log is written by a thread of its own
            return dict(os.environ), err.getvalue()

    def test_settings_file(self):
        env, _ = self.load("# comment\n\nEG_URL = https://farm.example.org \nEG_NODE_KEY='a=b'\nEG_NODE_ID=\"n_1\"\nnonsense\n", env={"EG_NODE_ID": "n_env"})
        self.assertEqual({k.upper(): v for k, v in env.items()}, {"EG_URL": "https://farm.example.org", "EG_NODE_KEY": "a=b", "EG_NODE_ID": "n_env"})

    @unittest.skipIf(os.name == "nt", "Windows has no such file modes")
    def test_a_key_file_others_can_read_gets_a_warning(self):
        self.assertIn("chmod 600", self.load("", 0o644)[1])
        self.assertEqual(self.load("", 0o600)[1], "")


class DemoReadings(unittest.TestCase):
    CHANNELS = [
        {"key": "level", "kind": "sensor", "type": "number", "min": 0, "max": 100, "warnLow": 15},
        {"key": "ph", "kind": "sensor", "type": "number", "min": 5, "max": 7},
        {"key": "door", "kind": "sensor", "type": "boolean", "min": 0, "max": 1},
        {"key": "valve", "kind": "actuator", "type": "number", "min": 0, "max": 50, "initial": 25},
    ]

    def test_made_up_readings_stay_in_range_and_leave_actuators_alone(self):
        demo = eg_node.Demo()
        self.assertEqual(demo.read(), {}, "nothing before the hub has named the channels")
        with contextlib.redirect_stdout(io.StringIO()):
            demo.describe(self.CHANNELS)
            self.assertTrue(eg_node.LOGGER.flush(10))
        for _ in range(2000):
            r = demo.read()
            self.assertTrue(0 <= r["level"] <= 100 and 5 <= r["ph"] <= 7)
            self.assertIsInstance(r["door"], bool)
            self.assertEqual(r["valve"], 25)


if __name__ == "__main__":
    unittest.main()
