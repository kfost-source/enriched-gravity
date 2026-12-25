# A pretend MQTT server and the pretend devices behind it. Number readings are "seconds since the run began", so their real age is always known.
import json, os, struct, sys, threading, time, socket
sys.dont_write_bytecode = True
app, folder, port, T0, old = sys.argv[1], sys.argv[2], int(sys.argv[3]), float(sys.argv[4]), sys.argv[5] == "old"
sys.path.insert(0, os.path.join(app, "test"))
from mqtt_test import Broker
SECRET = 777777
kept_file, plug_file = os.path.join(folder, "kept.json"), os.path.join(folder, "plug.json")
def journal(kind, **more):
    with open(os.path.join(folder, "plug.journal.jsonl"), "a") as fh: fh.write(json.dumps({"t": time.time(), "kind": kind, **more}) + "\n")
def load(path, other):
    try: return json.load(open(path))
    except (OSError, ValueError): return other
def store(path, value):
    with open(path + ".new", "w") as fh: json.dump(value, fh)
    for _ in range(50):
        try: return os.replace(path + ".new", path)
        except PermissionError: time.sleep(0.01)  # it is being read
class Fixed(Broker):
    def __init__(self):
        self.refuse, self.user, self.forbidden = 0, None, (); self.awake = threading.Event(); self.awake.set()
        self.kept, self.got, self.clients, self.asked, self.answers = {}, [], [], [], True
        if old: self.kept = {k: v.encode() for k, v in load(kept_file, {}).items()}
        self.server = socket.create_server(("127.0.0.1", port)); self.port = port
        threading.Thread(target=self.accept, daemon=True).start()
b, state, news = Fixed(), {}, threading.Event()
def orders():
    global state
    for line in sys.stdin:
        state = json.loads(line); news.set()
    os._exit(0)
bridge = [{"topic": "zigbee2mqtt/bridge/state", "value_template": "{{ value_json.state }}"}]
def devices():  # {device: (its description's topic, description, [(topic, payload, kept)], [(topic, payload)] about being there)}
    n = state.get("rename", {}); now = round(time.time() - T0, 1); w, e = n.get("water", "water"), n.get("esp1", "esp1")
    z = lambda kind, name, field, more: ("homeassistant/%s/%s/%s/config" % (kind, name, field), {"name": field, "state_topic": "zigbee2mqtt/" + name, "value_template": "{{ value_json.%s }}" % field, "availability": bridge, "device": {"name": name.title()}, **more})
    C = {"unit_of_measurement": "°C"}; D = {"payload_on": False, "payload_off": True}
    return {
        "water": (*z("sensor", w, "temperature", C), [("zigbee2mqtt/" + w, {"temperature": now}, False)], []),
        "door": (*z("binary_sensor", "door", "contact", D), [("zigbee2mqtt/door", {"contact": int(now) % 60 < 30}, False)], []),
        "bedroom": (*z("sensor", "bedroom", "temperature", C), [("zigbee2mqtt/bedroom", {"temperature": SECRET}, True)], []),
        "bedroom_door": (*z("binary_sensor", "bedroom_door", "contact", D), [("zigbee2mqtt/bedroom_door", {"contact": True}, True)], []),
        "esp1": ("homeassistant/sensor/%s/temp/config" % e, {"name": "temp", "stat_t": e + "/sensor/temp/state", "unit_of_meas": "°C", "avty_t": e + "/status", "dev": {"name": e}}, [(e + "/sensor/temp/state", str(now), True)], [(e + "/status", "online")]),
        "esp2": ("homeassistant/sensor/esp2/temp/config", {"name": "temp", "stat_t": "esp2/sensor/temp/state", "unit_of_meas": "°C", "avty_t": "esp2/status", "dev": {"name": "esp2"}}, [("esp2/sensor/temp/state", str(SECRET), True)], [("esp2/status", "online")]),
        "tas1": ("tasmota/discovery/AA01/config", {"dn": "Tas", "fn": ["Tas"], "t": "tas1", "ft": "%prefix%/%topic%/", "tp": ["cmnd", "stat", "tele"], "ofln": "Offline", "onln": "Online", "state": ["OFF", "ON", "TOGGLE", "HOLD"], "rl": [0]},
                 [("tele/tas1/SENSOR", {"DS18B20": {"Temperature": now}, "TempUnit": "C"}, False)], [("tele/tas1/LWT", "Online"), ("tasmota/discovery/AA01/sensors", json.dumps({"sn": {"DS18B20": {"Temperature": 1}, "TempUnit": "C"}}))]),
        "plug": ("homeassistant/switch/plug/switch/config", {"name": None, "state_topic": "plug/state", "command_topic": "plug/set", "availability_topic": "plug/status", "device": {"name": "Plug"}}, [], [("plug/status", "online")]),
    }
def plug_state(): return load(plug_file, {"on": False})["on"]
def tell_plug(): b.send("plug/state", "ON" if plug_state() else "OFF", True)
def commands():
    while True:
        time.sleep(0.02)
        while b.got:
            topic, payload, kind = b.got.pop(0)
            on = payload == b"ON"
            if state.get("freeze"): continue
            journal("command", topic=topic, on=on, retained=bool(kind & 1), was=plug_state())
            if topic == "plug/set": store(plug_file, {"on": on}); tell_plug()
def nonsense():
    big = b"x" * 300_000
    for p in (b"nan", b'{"temperature": NaN}', b'{"temperature": 1e999}', b'{"temperature": "off"}', b"\xff\xfe\x00", b"[" * 50_000, b'{"temperature": {"a": 1}}', big, b"", b'{"temperature": true}'):
        b.send("zigbee2mqtt/water", p); time.sleep(0.05)
    for i in range(300): b.send("homeassistant/sensor/flood%d/x/config" % i, b"{" * 200); b.send("homeassistant/flood%d" % i, big[:2000])
threading.Thread(target=orders, daemon=True).start(); threading.Thread(target=commands, daemon=True).start()
print("up", flush=True); news.wait(5); told, last = None, {}
while True:
    if state.get("hold"):
        b.answers = False; n = state.pop("hold"); waited = devices(); time.sleep(n)
        for _, _, values, _ in waited.values():
            for topic, payload, keep in values:
                try: b.send(topic, payload, keep)
                except OSError: pass
        time.sleep(0.5); b.answers = True; continue
    if state.get("freeze"): b.answers = False; time.sleep(0.3); continue
    b.answers = True
    if news.is_set():
        news.clear(); told = None
    now, away = devices(), set(state.get("gone", [])) | set(state.get("dead", []))
    if told is None:
        b.send("zigbee2mqtt/bridge/state", {"state": "online"}, True)
        for name, (topic, text, _, here) in now.items():
            if name in last and last[name] != topic: b.send(last[name], b""); b.kept.pop(last[name], None)
            if name in state.get("dead", []): continue
            if name in state.get("gone", []): b.send(topic, b""); b.kept.pop(topic, None); continue
            last[name] = topic
            for t, p in here: b.send(t, "offline" if name in state.get("offline", []) and "status" in t else "Offline" if name in state.get("offline", []) and "LWT" in t else p, True)
            b.send(topic, text, True)
        tell_plug(); told = True
    for name, (_, _, values, _) in now.items():
        if name in away or name in state.get("silent", []) or name in state.get("offline", []): continue
        for topic, payload, keep in values: b.send(topic, payload, keep)
    if state.get("nonsense"): state["nonsense"] = False; nonsense()
    store(kept_file, {k: v.decode() for k, v in b.kept.items()})
    news.wait(1)
