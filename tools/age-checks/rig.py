# Simulated hardware behind the real eg_node.py. Its "relays" keep their state in a file, as real ones would when the program dies.
import json, os, random, sys, threading, time
sys.dont_write_bytecode = True
app, folder, name, outs, sensors = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4].split(","), sys.argv[5].split(",")
sys.argv = [sys.argv[0]] + sys.argv[6:]
sys.path.insert(0, os.path.join(app, "hardware"))
import eg_node
lock = threading.Lock(); REST = {'motor': 20}
state_file, journal, control = (os.path.join(folder, name + x) for x in (".state.json", ".journal.jsonl", ".control.json"))
try:
    hw = json.load(open(state_file))
except (OSError, ValueError):
    hw = {o: REST.get(o, 0) for o in outs}
levels = {s: 50.0 for s in sensors}
def write(kind, **more):
    with open(journal, "a") as fh:
        fh.write(json.dumps({"t": time.time(), "kind": kind, **more}) + "\n")
def put(channel, value, why):
    with lock:
        if channel not in hw:
            raise eg_node.CommandRefused("no such output here")
        was, hw[channel] = hw[channel], value
        with open(state_file + ".new", "w") as fh:
            json.dump(hw, fh)
        os.replace(state_file + ".new", state_file)
        write(why, channel=channel, value=value, was=was)
def ctl():
    try:
        return json.load(open(control))
    except (OSError, ValueError):
        return {}
moved = set()
def physics():
    last = time.time()
    while True:
        time.sleep(0.5)
        now = time.time(); dt, last = now - last, now
        if "tank_level" in levels:
            levels["tank_level"] += dt * ((1.5 if hw.get("refill") else 0) - 0.01 * hw.get("valve_open", 0))
        if "res_level" in levels:
            levels["res_level"] += dt * (-1.0 if hw.get("pump") else 0.35)
        for k in ("tank_level", "res_level"):
            if k in levels:
                levels[k] = min(100, max(0, levels[k]))
        for i, m in enumerate(ctl().get("move", [])):
            if m["id"] not in moved:
                moved.add(m["id"]); put(m["channel"], m["value"], "moved")
def sensor(k):
    if k in ctl().get("broken", []):
        raise OSError("wire came off")
    base = {"tank_level": levels.get(k), "res_level": levels.get(k), "ph": 6.0, "ec": 1.6}.get(k)
    return round((base if base is not None else 20.0) + random.random() * 0.05, 2) if base is None or base < 99 else 99
eg_node.read_sensors = lambda: {**{o: (lambda o=o: hw[o]) for o in outs}, **{s: (lambda s=s: sensor(s)) for s in sensors}}
eg_node.apply_command = lambda c, v: put(c, v, "apply")
def safe():
    for o in outs:
        put(o, REST.get(o, 0), "safe")
eg_node.fail_safe = safe
eg_node.LIMITS.update(json.loads(os.environ.get("RIG_LIMITS", "{}")))
write("start")
threading.Thread(target=physics, daemon=True).start()
sys.exit(eg_node.main())
