# A real freeze of the server's process. The device goes on sending into it for half of that time, then falls silent.
import os, sys, time, struct, socket, subprocess, threading
app = os.path.abspath(sys.argv[1]); role = sys.argv[2]; sys.dont_write_bytecode = True
sys.path[:0] = [os.path.join(app, "test"), os.path.join(app, "hardware")]
from mqtt_test import Broker
if role == "server":
    b = Broker(); print(b.port, flush=True)
    while True:
        time.sleep(0.005)
        while b.got: t, p, _ = b.got.pop(0); b.send(t, p)
import eg_mqtt
eg_mqtt.SETTLE_SECONDS, eg_mqtt.LONGEST_SETTLING = 5, 120  # mqtt_test sets them to 0
from eg_mqtt import Mqtt
import tempfile
def pub(t, p): t = t.encode(); return Broker.made(0x30, struct.pack(">H", len(t)) + t + p)
def one(freeze):
    srv = subprocess.Popen([sys.executable, __file__, app, "server"], stdout=subprocess.PIPE, text=True); port = int(srv.stdout.readline())
    dev = socket.create_connection(("127.0.0.1", port)); dev.sendall(Broker.made(0x10, b"\0\4MQTT\4\2\0\0\0\3dev")); assert dev.recv(4)[3] == 0
    T0 = time.time(); m = Mqtt({"host": "127.0.0.1", "port": port}, tempfile.gettempdir(), lambda *_: None); s = m.source("dev/x"); until = [1e18]
    def device():
        while time.time() < until[0]: dev.sendall(pub("dev/x", b"%.2f" % (time.time() - T0))); time.sleep(1)
    threading.Thread(target=device, daemon=True).start(); time.sleep(12); s.get(); assert s.age is not None and s.age < 2, 'age not known before the freeze'; settled = m.settling.over
    until[0] = time.time() + freeze / 2; p = subprocess.Popen([sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), "pause.py"), str(srv.pid), str(freeze)]); worst = fresh = 0; end = time.time() + freeze * 2 + 25
    while time.time() < end:
        try:
            v, _, _ = s.get(); old = time.time() - T0 - float(v)
            if s.age is not None: worst = max(worst, old - s.age); fresh += old - s.age > 2
        except OSError: pass
        time.sleep(0.1)
    p.wait(); over = m.settling.over; m.close(); srv.kill(); assert settled; return round(worst, 1), over
from concurrent.futures import ThreadPoolExecutor
F = [6, 9, 12, 20, 40] * 6
with ThreadPoolExecutor(20) as ex: R = list(ex.map(one, F))
for f in (6, 9, 12, 20, 40): print("frozen %d s: older than said, by (s):" % f, sorted(w for g, (w, _) in zip(F, R) if g == f), 'ages known again at the end:', sum(o for g, (_, o) in zip(F, R) if g == f))
