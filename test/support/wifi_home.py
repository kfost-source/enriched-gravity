# SPDX-License-Identifier: AGPL-3.0-or-later
"""Pretend Wi-Fi devices on this computer, written apart from the program, from the makers' documentation.
As a program: a Shelly thermometer and a Shelly plug for devices.test.js. It prints their ports, then each command."""
import base64
import hashlib
import http.server
import json
import os
import re
import threading
import time
import urllib.parse


class Web:
    """One device: answer(method, path, query, body) gives JSON, (status, JSON or bytes), or None for an unknown path."""

    basic = digest = None  # the password
    slow = 0               # seconds between the bytes of an answer
    down = False

    def __init__(self):
        self.asked, self.sent, self.nonces, web = [], [], {}, self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do(self):
                body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                if web.down:
                    self.close_connection = True
                    return
                web.asked.append((self.command, self.path))
                web.sent.append((self.path, dict(self.headers)))
                status, headers, data = 200, {}, None
                if not self.path.split("?")[0] in web.OPEN and not web.lets_in(self):
                    status, headers, data = 401, web.challenge(), web.REFUSAL
                else:
                    path, _, query = self.path.partition("?")
                    data = web.answer(self.command, path, dict(urllib.parse.parse_qsl(query)), json.loads(body) if body else None)
                    if isinstance(data, tuple):
                        status, data = data
                        if isinstance(data, dict) and "Location" in data:
                            headers = data
                    elif data is None:
                        status, data = 404, b"Not Found"
                raw = data if isinstance(data, bytes) else json.dumps(data).encode()
                self.send_response(status)
                for item in headers.items():
                    self.send_header(*item)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                try:
                    if web.slow:
                        for i in range(len(raw)):
                            self.wfile.write(raw[i:i + 1])
                            time.sleep(web.slow)
                    else:
                        self.wfile.write(raw)
                except OSError:
                    pass

            do_GET = do_PUT = do_POST = do

            def log_message(self, *args):
                pass

        class Server(http.server.ThreadingHTTPServer):
            daemon_threads = True

            def handle_error(self, request, client_address):
                pass

        self.server = Server(("127.0.0.1", 0), Handler)
        self.address = "127.0.0.1:%d" % self.server.server_port
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()

    OPEN = ()
    REFUSAL = b"401 Unauthorized"

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    def lets_in(self, request):
        given = request.headers.get("Authorization") or ""
        if self.basic:
            return given == "Basic " + base64.b64encode(("admin:" + self.basic).encode()).decode()
        if self.digest:
            f = {k: a or b for k, a, b in re.findall(r'(\w+)=(?:"([^"]*)"|([^,\s]+))', given)}
            if not given.startswith("Digest ") or f.get("nonce") not in self.nonces or f["uri"] != request.path or f["algorithm"] != "SHA-256" or f["username"] != "admin":
                return False
            if int(f["nc"], 16) <= self.nonces[f["nonce"]]:
                return False
            self.nonces[f["nonce"]] = int(f["nc"], 16)
            h = lambda text: hashlib.sha256(text.encode()).hexdigest()  # noqa: E731
            return f["response"] == h(":".join((h("admin:%s:%s" % (self.realm, self.digest)), f["nonce"], f["nc"], f["cnonce"], "auth", h(request.command + ":" + f["uri"]))))
        return True

    realm = "shellyplus1pm-a8032ab12345"

    def challenge(self):
        if self.digest:
            nonce = os.urandom(8).hex()
            self.nonces[nonce] = 0
            return {"WWW-Authenticate": 'Digest qop="auth", realm="%s", nonce="%s", algorithm=SHA-256' % (self.realm, nonce)}
        return {"WWW-Authenticate": 'Basic realm="x"'}


class Shelly(Web):
    OPEN = ("/shelly", "/rpc/Shelly.GetDeviceInfo")
    addon = None

    def __init__(self, mac="A8032AB12345", name="Refill", parts=None, config=None):
        super().__init__()
        self.mac, self.name, self.on, self.back_at, self.auto_off, self.auto_on, self.keeps_timer = mac, name, False, None, False, False, False
        self.parts, self.config = parts or {}, config or {}
        self.plug = parts is None

    def now(self):
        if self.back_at and time.time() >= self.back_at:
            self.on, self.back_at = not self.on, None
        return self.on

    def answer(self, method, path, query, body):
        if path in self.OPEN:
            return {"name": self.name, "id": self.realm, "mac": self.mac, "gen": 2, "app": "Plus1PM", "auth_en": bool(self.digest), "auth_domain": self.realm if self.digest else None}
        if path == "/rpc/Shelly.GetStatus":
            out = {"cloud": {"connected": False}, "sys": {"mac": self.mac, "unixtime": int(time.time()), "uptime": 5}, "wifi": {"sta_ip": "192.168.1.20"}}
            if self.plug:
                on = self.now()
                out["switch:0"] = {"id": 0, "source": "HTTP_in", "output": on, "apower": 12.5 if on else 0.0, "voltage": 230.1, "current": 0.1, "aenergy": {"total": 1100.5}, "temperature": {"tC": 40.2, "tF": 104.4}}
                if self.back_at:
                    out["switch:0"].update(timer_started_at=time.time(), timer_duration=120)
            return dict(out, **self.parts)
        if path == "/rpc/Shelly.GetConfig":
            return dict({"sys": {"device": {"name": self.name, "mac": self.mac}}}, **self.config)
        if path == "/rpc/SensorAddon.GetPeripherals":
            return self.addon if self.addon != 503 else (503, b"")
        if path == "/rpc/Switch.GetConfig" and query == {"id": "0"} and self.plug:
            return {"id": 0, "name": None, "auto_on": self.auto_on, "auto_on_delay": 60.0, "auto_off": self.auto_off, "auto_off_delay": 60.0}
        if path == "/rpc/Switch.Set" and query["id"] == "0" and self.plug:
            was, self.on = self.now(), {"true": True, "false": False}[query["on"]]
            if "toggle_after" in query:
                self.back_at = time.time() + float(query["toggle_after"])
            elif not self.keeps_timer:
                self.back_at = None
            print("SET", query["on"], query.get("toggle_after", "-"), flush=True) if __name__ == "__main__" else None
            return {"was_on": was}
        return None


class OldShelly(Web):
    OPEN = ("/shelly",)

    def __init__(self):
        super().__init__()
        self.on, self.timer, self.auto_off, self.mode = [False, False], False, 0.0, "relay"

    def answer(self, method, path, query, body):
        if path == "/shelly":
            return {"type": "SHSW-25", "mac": "98F4ABB929CC", "auth": bool(self.basic), "fw": "20230913-112003", "num_outputs": 2}
        if path == "/settings":
            return {"device": {"type": "SHSW-25"}, "name": "Cellar", "mode": self.mode, "relays": [{"name": "Fan", "auto_off": self.auto_off, "auto_on": 0.0}, {"name": None, "auto_off": 0.0, "auto_on": 0.0}]}
        if path == "/status":
            return {"mac": "98F4ABB929CC", "unixtime": 0, "relays": [{"ison": on, "has_timer": self.timer and i == 0} for i, on in enumerate(self.on)],
                    "meters": [{"power": 23.5, "is_valid": True, "total": 1200}, {"power": 0, "is_valid": False, "total": 0}], "inputs": [{"input": 1}, {"input": 0}],
                    "ext_temperature": {"0": {"hwID": "28aa", "tC": 18.5}}, "ext_humidity": {}, "temperature": 51.2}
        if path == "/relay/0":
            self.on[0] = {"on": True, "off": False}[query["turn"]]
            self.timer = "timer" in query
            return {"ison": self.on[0], "has_timer": self.timer}
        return None


class Tasmota(Web):
    REFUSAL = {"WARNING": "Need user=<username>&password=<password>"}
    closed = old = False
    start = 3  # PowerOnState

    def __init__(self, sensors=None):
        super().__init__()
        self.on, self.pulse, self.commands = False, 0, []
        self.sensors = sensors or {"ENERGY": {"TotalStartTime": "2026-01-01T00:00:00", "Total": 3.185, "Power": [5, 6], "Voltage": 221}, "DS18B20": {"Id": "011", "Temperature": 19.7},
                                   "LYWSD03-1c2b3c": {"mac": "a4c1381c2b3c", "Temperature": 21.0, "RSSI": -70}, "Switch1": "OFF", "TempUnit": "C"}

    def answer(self, method, path, query, body):
        if path == "/":
            return 200, b"<html><title>Plug - Tasmota</title></html>"
        if path != "/cm" or self.closed:
            return None if path != "/cm" else (200, b"")
        words = query["cmnd"].split()
        self.commands.append(query["cmnd"])
        status = {"Module": 1, "DeviceName": "Heater", "FriendlyName": ["Heater"], "PowerOnState": self.start, "Power": "1" if self.on else "0"}
        word = "ON" if self.on else "OFF"
        if words == ["Status"]:
            return {"Status": status}
        if words == ["Status", "5"]:
            return {"StatusNET": {"Mac": "2C:3A:E8:01:02:03"}}
        if words == ["Status", "0"]:
            return {"Status": status, "StatusNET": {"Mac": "2C:3A:E8:01:02:03"}, "StatusSNS": dict({"Time": "2026-12-24T00:15:00"}, **self.sensors), "StatusSTS": {"Time": "2026-12-24T00:15:00", "POWER": word}}
        if words == ["PulseTime1"]:
            return {"PulseTime1": {"Set": self.pulse, "Remaining": 0}}
        if words[0] == "TimedPower1":
            if self.old:
                return {"Command": "Unknown"}
            self.on = words[1].split(",")[1] == "1"
            return {"POWER": "ON" if self.on else "OFF"}
        if words[0] == "Power1":
            self.on = words[1] == "1"
            return {"POWER": "ON" if self.on else "OFF"}
        return {"Command": "Unknown"}


class HomeWizard(Web):
    enabled, on, kind, late = True, False, "HWE-SKT-21", 0  # late: seconds that the readings take

    def answer(self, method, path, query, body):
        if path == "/api":
            return {"product_type": self.kind, "product_name": "Energy Socket", "serial": "3c39e7aabbcc", "firmware_version": "4.07", "api_version": "v1"}
        if not self.enabled:
            return 403, {"error": {"id": 202, "description": "API not enabled"}}
        if path == "/api/v1/data":
            time.sleep(self.late)
            return {"wifi_ssid": "home", "wifi_strength": 80, "total_power_import_kwh": 30.5, "active_power_w": 543.3, "active_voltage_v": 231.5, "total_gas_m3": 100.5, "gas_timestamp": 261224001500,
                    "external": [{"unique_id": "4730", "type": "water_meter", "timestamp": 261224001500, "value": 7.5, "unit": "m3"}]}
        if path == "/api/v1/state":
            if method == "PUT":
                self.on = body["power_on"]
                return {"power_on": self.on}
            return {"power_on": self.on, "switch_lock": False, "brightness": 255}
        return None


class Air(Web):
    def answer(self, method, path, query, body):
        return {"wifi": -46, "serialno": "ecda3b1eaaaf", "rco2": 447, "pm02": 7, "atmp": 25.87, "rhum": 43, "model": "I-9PSL", "firmware": "3.1.3"} if path == "/measures/current" else None


class Awair(Web):
    ago = 5

    def answer(self, method, path, query, body):
        if path == "/settings/config/data":
            return {"device_uuid": "awair-element_1", "wifi_mac": "70:88:6B:00:00:00"}
        if path == "/air-data/latest":
            return {"timestamp": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() - self.ago)), "score": 88, "temp": 21.3, "humid": 44.5, "co2": 612, "voc": 120, "pm25": 3}
        return None


class Wled(Web):
    on, power = True, 420

    def answer(self, method, path, query, body):
        if path == "/json/info":
            return {"ver": "0.15.0", "leds": {"count": 60, "pwr": self.power, "maxpwr": 850}, "name": "Shelf", "live": False, "wifi": {"signal": 76}, "uptime": 32, "brand": "WLED", "product": "FOSS", "mac": "60019423b441"}
        return {"on": self.on, "bri": 127, "transition": 7} if path == "/json/state" else None


if __name__ == "__main__":
    water = Shelly("A8032AB99999", "Water", {"temperature:100": {"id": 100, "tC": 19.5, "tF": 67.1}}, {"temperature:100": {"id": 100, "name": "temp"}})
    refill = Shelly()
    refill.digest = "a-secret"
    print(water.address, refill.address, flush=True)
    while True:
        time.sleep(1)
