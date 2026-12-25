import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import http from 'node:http';
// node readings.mjs <new empty folder for the run> [case,case]   APP=<checkout to test> STARTER=<checkout of b73edd2> [PYTHON=python3]
const S = import.meta.dirname, APP = path.resolve(process.env.APP), PY = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), run = path.resolve(process.argv[2]);
if (fs.existsSync(path.join(run, 'events.jsonl'))) throw new Error('This folder has a run already. Name a new one.');
const { Hub, PASSWORD, cleanEnv, freePort } = await import(pathToFileURL(path.join(APP, 'test/support/hub.js')).href);
fs.mkdirSync(run, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pick = (a) => a[Math.floor(Math.random() * a.length)];
const { starterFor } = await import(pathToFileURL(path.join(path.resolve(process.env.STARTER), 'server/templates.js')).href); // new projects start empty now
const ev = (kind, more = {}) => fs.appendFileSync(path.join(run, 'events.jsonl'), JSON.stringify({ t: Date.now() / 1000, kind, ...more }) + '\n');
const T0 = Date.now() / 1000; let down = true, over = false, quiet = false; // quiet: nobody presses anything at random
const check = (what, ok, more = {}) => ev('check', { what, ok: !!ok, ...more });

class SoakHub extends Hub {
  async boot() {
    this.log = '';
    this.proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', pathToFileURL(path.join(S, 'clock.js')).href, path.join(APP, 'server/index.js')], {
      env: cleanEnv({ EG_PORT: String(this.port), EG_DATA_DIR: this.dataDir, EG_SCRYPT_N: '16384', EG_ORIGIN: this.origin, SOAK_OFFSET: String(this.offset), SOAK_TANK: pathToFileURL(path.join(APP, 'server/dosing-sim.js')).href, SOAK_PUMPS: path.join(run, 'pumps.jsonl') }), stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
    const proc = this.proc;
    for (const s of [proc.stdout, proc.stderr]) s.on('data', (c) => { this.log += c; if (this.log.length > 1e5) this.log = this.log.slice(-5e4); fs.appendFileSync(path.join(run, 'hub.log'), c); });
    proc.on('exit', (code, signal) => { ev('hub-exit', { code, signal, expected: down }); });
    for (let i = 0; ; i++) {
      if (await this.request('GET', '/').then((r) => r.status === 200, () => false)) break;
      if (i > 800 || proc.exitCode !== null) throw new Error('the hub did not start: ' + this.log);
      await sleep(25);
    }
    down = false;
    ev('hub-up', { offset: this.offset, pid: proc.pid });
  }
  async kill() { down = true; const gone = once(this.proc, 'exit'); this.proc.kill('SIGKILL'); await gone; ev('hub-down', { how: 'kill' }); }
  async clean() { down = true; ev('hub-stopping'); const code = await this.stopCleanly(); ev('hub-down', { how: 'clean', code }); }
  async setClock(offset) { const was = this.offset; this.offset = offset; const d = once(this.proc, 'message'); this.proc.send({ offset }); await d; ev('clock', { was, offset }); }
  async nap(ms, pause) { const was = this.offset; ev('nap', { ms, pause }); const d = once(this.proc, 'message'); this.proc.send({ sleep: ms, pause }); await d; this.offset += ms; this.right += ms; ev('clock', { was, offset: this.offset, nap: true }); }
  async code() { // each code works once, and this clock is not moved for it
    while (Math.floor(this.now() / 30_000) === this.lastStep) await sleep(500);
    this.lastStep = Math.floor(this.now() / 30_000);
    const adv = this.advance; this.advance = async () => {};
    try { return await super.code(); } finally { this.advance = adv; }
  }
}
const hub = new SoakHub();
hub.dataDir = path.join(run, 'data'); fs.mkdirSync(hub.dataDir); hub.port = await freePort(); hub.origin = `http://127.0.0.1:${hub.port}`; hub.offset = ((23 * 3600 + 600) * 1000 - Date.now() % 86400_000 + 86400_000) % 86400_000; hub.right = hub.offset;
await hub.boot();
const owner = await hub.claim();
hub.lastStep = Math.floor(hub.now() / 30_000);
async function call(method, url, body, tries = 2) {
  if (down) return { status: 0 };
  let r;
  try { r = await owner.call(method, url, body); } catch (e) { if (!down) ev('request-failed', { url, error: e.message }); return { status: 0 }; }
  // A real phone has the right date, so its codes do not fit while the hub's is wrong.
  if ([401, 403].includes(r.status) && hub.offset !== hub.right) return r;
  if (r.status === 401 && tries) { const s = await owner.signIn(await hub.code()); ev('sign-in', { status: s.status, why: r.data?.error }); await owner.refresh(); return call(method, url, body, tries - 1); }
  if (r.status === 403 && r.data?.error === 'step_up_required' && tries) { const s = await owner.stepUp(); if (s.status !== 200) ev('step-up', { status: s.status, text: s.text }); return call(method, url, body, tries - 1); }
  if (r.status >= 500 || (r.status >= 400 && ![401, 403, 409, 429].includes(r.status))) ev('odd-answer', { method, url, status: r.status, text: r.text.slice(0, 300) });
  return r;
}
const every = (output, value, everySec, forSec) => ({ id: output, name: output, on: true, output, value, type: 'schedule', days: [1, 2, 3, 4, 5, 6, 7], from: '00:00', to: '00:00', everySec, forSec });
const rule = (output, sensor, when, start, stop) => ({ id: output, name: output, on: true, output, value: 1, type: 'rule', sensor, when, start, stop });
const PLAN = {
  S1: { tier: 3, sim: true, limits: { top_up: { maxOnSec: 20, restSec: 40 }, pump: { maxOnSec: 120, minOffSec: 10 } }, programs: [every('lights', 80, 120, 30), every('pump', 1, 300, 60), rule('fan', 'air_temp', 'above', 21.5, 20.5), rule('top_up', 'res_level', 'below', 74, 76)] },
  S2: { tier: 1, sim: true, limits: { refill: { maxOnSec: 15, restSec: 30 } }, programs: [every('valve_open', 50, 60, 20), rule('refill', 'tank_level', 'below', 40, 70)] },
  S3: { tier: 1, sim: true, limits: { valve_open: { maxOnSec: 25, restSec: 50 } }, programs: [every('valve_open', 100, 90, 60)] },
  L1: { tier: 1, limits: { valve_open: { maxOnSec: 40, restSec: 20 }, refill: { maxOnSec: 30, restSec: 15, maxDailySec: 900 } }, programs: [] },
  L2: { tier: 3, limits: { pump: { maxOnSec: 40, restSec: 20, interlocks: [{ sensor: 'res_level', block: 'below', at: 15, clear: 25 }] }, lights: { maxOnSec: 60, restSec: 10 }, fan: { maxOnSec: 50, minOffSec: 5, restSec: 10 }, top_up: { maxOnSec: 30, interlocks: [{ sensor: 'res_level', block: 'above', at: 90, clear: 80 }] } }, programs: [] },
};
PLAN.H1 = { tier: 1, home: true, limits: { plug: { maxOnSec: 40, restSec: 10 } }, programs: [] };
PLAN.L4 = { tier: 1, dose: true, limits: { dose: { maxOnSec: 25, restSec: 60, maxDailySec: 50 } }, programs: [] };
PLAN.L3 = { tier: 1, motor: true, limits: { motor: { maxOnSec: 60 } }, programs: [] };
const MOTOR = { key: 'motor', label: 'Motor', kind: 'actuator', type: 'number', min: 20, max: 100, step: 1 }, withMotor = (m, more) => { const s = structuredClone(starterFor(1)); return { ...s, channels: [...s.channels.map((c) => (more && c.key === 'valve_open' ? { ...c, ...more } : c)), ...(m ? [{ ...MOTOR, ...m }] : [])] }; };
const withPlug = (key = 'plug') => { const s = structuredClone(starterFor(1)); return { ...s, channels: [...s.channels, { key, label: key, kind: 'actuator', type: 'boolean' }] }; };
const ids = {}, nodes = {};
async function enable(name) {
  const url = `/api/projects/${ids[name]}/automation`;
  const p = await call('POST', `${url}/preview`, {}), r = await call('POST', `${url}/on`, {});
  ev('enable', { project: name, preview: p.status, on: r.status, text: r.status === 200 ? undefined : r.text });
}
for (const [name, p] of Object.entries(PLAN)) {
  const project = (await call('POST', '/api/projects', { name, tier: p.tier })).data.project;
  ids[name] = project.id;
  const { scene, channels, guide } = p.motor ? withMotor({}) : p.dose ? withPlug('dose') : p.home ? withPlug() : starterFor(p.tier), d = await call('PUT', `/api/projects/${project.id}/design`, { scene, channels, guide });
  if (d.status !== 200) throw new Error(name + ' design: ' + d.text);
  if (!p.sim) await call('PATCH', `/api/projects/${project.id}`, { sim: false });
  const url = `/api/projects/${project.id}/automation`, a = (await call('GET', url)).data;
  const r = await call('PUT', url, { base: a.base, doc: { ...a.doc, timeZone: 'UTC', limits: p.limits, programs: p.programs } });
  if (r.status !== 200) throw new Error(name + ': ' + r.text);
}
const token = (await call('POST', '/api/ai/tokens', { name: 'Reader', scopes: ['read'] })).data;
const RIGS = { A: ['L1', 'valve_open,refill', 'tank_level,water_temp', {}], B: ['L2', 'pump', 'res_level,ph,ec', { pump: { maxOnSec: 25, restSec: 20 } }], C: ['L2', 'lights,fan,top_up', 'air_temp,humidity', {}], D: ['L3', 'motor', 'water_temp', {}], E: ['L4', 'dose', 'water_temp', {}] };
for (const [n, [p]] of Object.entries(RIGS)) nodes[n] = (await call('POST', `/api/projects/${ids[p]}/nodes`, { name: n })).data;
function startRig(n) {
  const [, outs, sensors, limits] = RIGS[n], { node, key } = nodes[n];
  const proc = spawn(PY, [path.join(S, 'rig.py'), APP, run, n, outs, sensors, '--interval', '1', '--limits-file', path.join(run, n + '.limits.json')],
    { env: cleanEnv({ EG_URL: hub.origin, EG_NODE_ID: node.id, EG_NODE_KEY: key, RIG_LIMITS: JSON.stringify(limits) }), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [proc.stdout, proc.stderr]) s.on('data', (c) => fs.appendFileSync(path.join(run, n + '.log'), String(c).replace(/^/gm, `${(Date.now() / 1000).toFixed(1)} `).replace(/\d+\.\d $/, '')));
  proc.on('exit', (code) => ev('rig-exit', { n, code, expected: !!proc.wanted }));
  nodes[n].proc = proc;
  ev('rig-up', { n, pid: proc.pid });
}
async function killRig(n) { const { proc } = nodes[n]; proc.wanted = true; if (proc.exitCode === null) { const g = once(proc, 'exit'); proc.kill('SIGKILL'); await g; } ev('rig-down', { n }); }
for (const n of Object.keys(RIGS)) startRig(n);
fs.writeFileSync(path.join(run, 'plan.json'), JSON.stringify({ PLAN, ids, RIGS }));
for (const n of ['S1', 'S2', 'S3']) await enable(n);
/* ---------- dosing, in Simulation only: that is all the hub allows ---------- */
const dSensor = (key, max, value) => ({ key, label: key, kind: 'sensor', type: 'number', unit: '', min: 0, max, sim: { model: 'constant', value } }), dOut = (key, initial = 0) => ({ key, label: key, kind: 'actuator', type: 'boolean', unit: '', min: 0, max: 1, initial });
const dPump = (output, doseMl, dailyMl, mlPerSec) => ({ output, mlPerSec, doseMl, dailyMl }), dHeld = (sec, daily) => ({ safe: 0, maxOnSec: sec, restSec: 60, maxDailySec: daily, interlocks: [{ sensor: 'mixer', block: 'off' }, { sensor: 'level', block: 'below', at: 30, clear: 35 }] });
const DOSE = { // Q1: nutrients all the time, Q2: acid all the time, Q3: nutrients until the small amount of the day is used up
  Q1: { targets: { ph: [3.2, 9.5], ec: [8, 9] }, feed: 2000 }, Q2: { targets: { ph: [3.1, 3.3], ec: [0.1, 9] }, feed: 400 }, Q3: { targets: { ph: [3.2, 9.5], ec: [8, 9] }, feed: 60 } };
const Q = (p, x = '') => `/api/projects/${ids[p]}/dosing${x}`, must = (r, what) => { if (r.status !== 200) throw new Error(`${what}: ${r.status} ${r.text}`); return r.data; };
for (const [p, x] of Object.entries(DOSE)) {
  const n = p.toLowerCase(), k = { acid: n + '_acid', a: n + '_a', b: n + '_b' }; Object.assign(x, { keys: Object.values(k), sec: { [k.acid]: 10, [k.a]: 20, [k.b]: 20 }, ml: { [k.acid]: 200, [k.a]: x.feed, [k.b]: x.feed } });
  ids[p] = must(await call('POST', '/api/projects', { name: p, tier: 1 }), 'project').project.id; const url = `/api/projects/${ids[p]}`;
  must(await call('PUT', `${url}/design`, { scene: { objects: [] }, channels: [dSensor('ph', 14, 7.2), dSensor('ec', 10, 1.5), dSensor('level', 100, 80), dOut('mixer', 1), ...x.keys.map((y) => dOut(y))] }), 'design');
  const { batch } = must(await call('POST', `${url}/batches`, { plant: 'basil', stages: [{ id: 'one', name: 'One', days: 100, targets: x.targets }] }), 'batch');
  const a = must(await call('GET', `${url}/automation`), 'automation'); PLAN[p] = { sim: true, dosing: true, limits: { [k.acid]: dHeld(25, 400), [k.a]: dHeld(40, x.feed + 20), [k.b]: dHeld(40, x.feed + 20) }, programs: [] };
  must(await call('PUT', `${url}/automation`, { base: a.base, doc: { ...a.doc, timeZone: 'UTC', limits: PLAN[p].limits } }), 'limits');
  x.plan = { version: 1, sensors: { ph: 'ph', ec: 'ec', level: 'level' }, mixer: 'mixer', batch: batch.id, litres: 100, acid: dPump(k.acid, 5, 200, 0.5), feeds: [dPump(k.a, 20, x.feed, 1), dPump(k.b, 20, x.feed, 1)], mixSec: 120, steadySec: 30, oppositeSec: 14_400, maxDoses: 50, calibrateDays: 30 };
  must(await call('PUT', Q(p), { base: must(await call('GET', Q(p)), 'dosing').base, plan: x.plan }), 'plan');
  for (const probe of ['ph', 'ec']) must(await call('POST', Q(p, '/calibrations'), { probe, note: 'made up' }), 'calibration');
  must(await call('POST', Q(p, '/preview'), {}), 'preview'); must(await call('POST', Q(p, '/on'), {}), 'on'); ev('dosing-on', { p });
}
globalThis.saveKeys = () => fs.writeFileSync(path.join(run, 'keys.json'), JSON.stringify({ T0, keys, H1: ids.H1 }));
fs.writeFileSync(path.join(run, 'dose.json'), JSON.stringify({ DOSE: Object.fromEntries(Object.entries(DOSE).map(([p, x]) => [p, { ...x, id: ids[p] }])) }));
/* ---------- the new ways in ---------- */
const HOME = path.join(run, 'home');
fs.mkdirSync(HOME);
const lines = (n) => (c) => fs.appendFileSync(path.join(run, n + '.log'), String(c).replace(/^/gm, `${(Date.now() / 1000).toFixed(1)} `).replace(/\d+\.\d $/, ''));
const broker = { state: {}, port: await freePort() }, homeProg = {};
async function startBroker(old = false) {
  const p = broker.proc = spawn(PY, [path.join(S, 'mqttsoak.py'), APP, run, String(broker.port), String(T0), old ? 'old' : 'new'], { env: cleanEnv({ PYTHONUNBUFFERED: '1' }), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  p.stdin.on('error', () => {}); p.stderr.on('data', lines('M'));
  p.on('exit', (code) => ev('broker-exit', { code, expected: !!p.wanted }));
  await once(p.stdout, 'data'); ev('broker-up', { old }); tell(broker.state);
}
const tell = (state) => { broker.state = state; ev('devices', { state }); broker.proc.stdin.write(JSON.stringify(state) + '\n'); };
async function killBroker() { broker.proc.wanted = true; const g = once(broker.proc, 'exit'); broker.proc.kill('SIGKILL'); await g; ev('broker-down'); }
// Everything between the program at home and the hub goes through here, and is read.
const picked = new Map(); // name -> until when it may be sent (Infinity: it is picked)
const SENT = [], worstSent = (from) => Math.round(10 * Math.max(0, ...SENT.filter((x) => x[0] >= from).map((x) => x[1]))) / 10; // how much older a reading was than the program said
const wire = { last: null, syncs: 0, away: false }, tap = http.createServer((req, res) => {
  const parts = []; req.on('data', (c) => parts.push(c)); req.on('error', () => {});
  req.on('end', () => {
    const body = Buffer.concat(parts);
    if (wire.away) return req.socket.destroy();
    if (req.url.endsWith('/sync')) {
      wire.syncs++; let m = {}; try { m = JSON.parse(body); } catch { ev('wire', { bad: 'not JSON' }); }
      const wrong = [];
      if (body.includes('777777')) wrong.push('a value of a sensor that was not picked');
      for (const n of Object.keys(m.readings || {})) if (!((picked.get(n) ?? 0) > Date.now())) wrong.push('reading ' + n);
      for (const f of m.found || []) if (Object.keys(f).some((k) => !['name', 'label', 'unit', 'type'].includes(k)) || /plug/i.test(f.name)) wrong.push('offered ' + JSON.stringify(f));
      for (const n of Object.keys(m.values || {})) if (n !== 'plug') wrong.push('value ' + n);
      for (const [n, x] of Object.entries(m.readings || {})) { const [v, a] = Array.isArray(x) ? x : [x, 0]; if (typeof v !== 'number') continue; const old = Date.now() / 1000 - T0 - v; ev('sent', { n, old: Math.round(old * 10) / 10, says: a }); if (a !== null) SENT.push([Date.now() / 1000, old - a]); }
      if (wrong.length) check('wire: only what was picked is sent', false, { wrong });
      if (Object.keys(m.readings || {}).length) wire.last = { headers: { ...req.headers }, body, url: req.url, t: Date.now() };
    }
    const q = http.request({ host: '127.0.0.1', port: hub.port, method: req.method, path: req.url, agent: false, headers: { ...req.headers, host: new URL(hub.origin).host } }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); r.on('error', () => res.destroy()); });
    q.on('error', () => req.socket.destroy()); q.end(body);
  });
});
await new Promise((r) => tap.listen(0, '127.0.0.1', r));
const TAP = `http://127.0.0.1:${tap.address().port}`;
await startBroker();
fs.writeFileSync(path.join(HOME, 'devices.json'), JSON.stringify({ interface: 1, devices: [{ id: 'plug', driver: 'mqtt_switch', settings: { state: 'plug/state', command: 'plug/set', online: 'plug/status=online' }, channels: { on: 'plug' }, limits: { on: { maxOnSec: 60, restSec: 10 } } }], io: { mqtt: { host: '127.0.0.1', port: broker.port } } }, null, 2) + '\n');
{ const p = spawn(PY, [path.join(APP, 'hardware/devices.py'), 'approve', path.join(HOME, 'devices.json')], { env: cleanEnv({ PYTHONIOENCODING: 'utf-8' }), windowsHide: true }); let said = ''; for (const s of [p.stdout, p.stderr]) s.on('data', (c) => (said += c)); p.stdin.end('yes\n'); const [code] = await once(p, 'exit'); if (code) throw new Error('approval: ' + said); }
function startHome(first = []) {
  const p = homeProg.proc = spawn(PY, [path.join(APP, 'hardware/home.py'), ...first, '--name', 'Cellar', '--folder', HOME, '--interval', '1'], { env: cleanEnv({ PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' }), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  p.stdin.on('error', () => {}); for (const s of [p.stdout, p.stderr]) s.on('data', lines('H'));
  p.on('exit', (code) => ev('home-exit', { code, expected: !!p.wanted })); ev('home-up');
  return p;
}
async function killHome() { const p = homeProg.proc; p.wanted = true; if (p.exitCode === null) { const g = once(p, 'exit'); p.kill('SIGKILL'); await g; } ev('home-down'); }
const H = `/api/projects/${ids.H1}`, plugOn = () => { for (let i = 0; i < 20; i++) try { return JSON.parse(fs.readFileSync(path.join(run, 'plug.json'), 'utf8')).on; } catch (e) { if (e.code === 'ENOENT') return false; } return null; };
const waitFor = async (sec, fn) => { const at = Date.now(); while (Date.now() - at < sec * 1000) { if (await fn()) return Date.now() - at; await sleep(200); } return null; };
{ const { code } = (await call('POST', `${H}/pairing`, {})).data; startHome([TAP, code]).stdin.end(`127.0.0.1:${broker.port}\nyes\n`); }
const SENSORS = { water: 'zigbee2mqtt/water#temperature', door: 'zigbee2mqtt/door#contact', esp1: 'esp1/sensor/temp/state', tas1: 'tele/tas1/SENSOR#DS18B20.Temperature' };
const homeLink = async () => (await call('GET', `${H}/links`)).data?.links?.find((l) => l.node);
const keys = {}; // name of a sensor -> its channel in the hub
async function pickSensor(name, number = true) {
  const l = await homeLink(); picked.set(name, Infinity);
  const r = await call('POST', `/api/links/${l.id}/fields`, { add: [{ name, ...(number && { min: 0, max: 1e6 }) }] });
  if (r.status !== 200) throw new Error('pick ' + name + ': ' + r.text);
  keys[name] = r.data.link.fields.find((f) => f.name === name).channel; ev('picked', { name, key: keys[name] });
}
if (await waitFor(60, async () => (await homeLink())?.fields.length >= 7) === null) throw new Error('the list of sensors did not come: ' + JSON.stringify(await homeLink()));
for (const [k, n] of Object.entries(SENSORS)) await pickSensor(n, k !== 'door');
// Secret addresses: one in H1 with a picked reading, one in L1 (its outputs are on controller A) that only tries things.
const makeLink = async (p, name) => { const d = (await call('POST', `/api/projects/${ids[p]}/links`, { name })).data; return { id: d.link.id, secret: d.secret, p }; };
const raw = (method, url, { body, from = '127.0.0.1', headers = {}, timeout = 8000 } = {}) => new Promise((done) => {
  const at = Date.now(), q = http.request({ host: '127.0.0.1', port: hub.port, localAddress: from, method, path: url, agent: false, timeout, headers: { Host: new URL(hub.origin).host, ...(body !== undefined && !headers['Transfer-Encoding'] && { 'Content-Length': Buffer.byteLength(body) }), ...headers } }, (r) => { let t = ''; r.on('data', (c) => (t += c)); r.on('end', () => done({ status: r.statusCode, text: t, ms: Date.now() - at })); r.on('error', () => done({ status: 0 })); });
  q.on('timeout', () => q.destroy(new Error('timeout'))); q.on('error', (e) => done({ status: 0, error: e.code || e.message, ms: Date.now() - at })); q.end(body);
});
const send = (l, b, more) => raw('POST', `/api/in/${l.secret}`, { body: typeof b === 'string' ? b : JSON.stringify(b), ...more });
const stamp = () => Math.round((Date.now() / 1000 - T0) * 10) / 10;
const TRY = { valve_open: 100, refill: 1, plug: 1, pump: 1, commands: [{ channel: 'refill', value: 1 }], channel: 'refill', value: 888888, stop: false, values: { refill: 1, plug: 1 }, readings: { plug: 1 }, tank_level: 888888, found: [{ name: 'x', type: 'boolean' }] };
const shed = await makeLink('H1', 'Shed'), tries = await makeLink('L1', 'Tries');
await send(shed, { shed_temp: stamp(), other: 888888, ...TRY }); await send(tries, TRY);
async function pickShed(l, name = 'shed_temp') { const r = await call('POST', `/api/links/${l.id}/fields`, { add: [{ name, ...(keys[name] ? { to: keys[name] } : { min: 0, max: 1e6 }) }] }); if (r.status !== 200) throw new Error('pick shed: ' + r.text); keys[name] = r.data.link.fields.find((f) => f.name === name).channel; }
await pickShed(shed);
for (const [l, to] of [[tries, 'refill'], [tries, 'valve_open'], [shed, 'plug']]) { const r = await owner.call('POST', `/api/links/${l.id}/fields`, { add: [{ name: 'refill', to }] }); check('address: a reading cannot be given to an output', r.status === 400, { to, status: r.status, text: r.text.slice(0, 200) }); }
let shedQuiet = false;


const loop = async (ms, fn) => { while (!over) { try { await fn(); } catch (e) { if (!down) ev('driver-error', { error: String(e.stack || e).slice(0, 500) }); } await sleep(ms); } };
const OUT = [['L1', 'valve_open', 70], ['L1', 'refill', 1], ['L2', 'pump', 1], ['L2', 'lights', 60], ['L2', 'fan', 1], ['L2', 'top_up', 1], ['L3', 'motor', 80], ['H1', 'plug', 1], ['H1', 'plug', 1]];
const presses = loop(4000, async () => {
  if (down || quiet) return;
  const [p, channel, on] = pick(OUT), value = Math.random() < 0.7 ? on : channel === 'motor' ? 20 : 0;
  const at = Date.now(), r = await call('POST', `/api/projects/${ids[p]}/commands`, { channel, value, source: 'live hardware' });
  ev('press', { p, channel, value, status: r.status, why: r.data?.error, ms: Date.now() - at });
});
const viewer = loop(1000, async () => {
  if (down) return;
  const s = await owner.listen({ after() {} }, ids[pick(Object.keys(ids))]);
  const end = Date.now() + 90_000 + Math.random() * 120_000;
  while (!s.closed && Date.now() < end && !over) { s.all.length = 0; await sleep(500); }
  s.res.destroy();
});
const agent = loop(20_000, async () => { if (down) return; const r = await hub.mcp(token.token, 'tools/call', { name: 'get_project', arguments: { project_id: ids.S1 } }); if (r.status !== 200 || r.data?.result?.isError) ev('agent', { status: r.status, text: r.text.slice(0, 200) }); });
let lastId = 0;
const readLog = async (always) => {
  if (down && always !== true) return;
  const db = new DatabaseSync(path.join(hub.dataDir, 'enriched-gravity.db'), { readOnly: true, timeout: 5000 });
  try {
    for (const r of db.prepare('SELECT * FROM automation_log WHERE id > ? ORDER BY id').all(lastId)) { lastId = r.id; fs.appendFileSync(path.join(run, 'automation.jsonl'), JSON.stringify({ ...r, seen: Date.now() / 1000, offset: hub.offset }) + '\n'); }
  } finally { db.close(); }
};
const tail = loop(5000, readLog);
const size = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
const measure = loop(60_000, () => new Promise((done) => {
  const pids = { hub: hub.proc.pid, ...Object.fromEntries(Object.entries({ ...nodes, H: homeProg, M: broker }).map(([n, x]) => [n, x.proc?.pid ?? 0])) };
  execFile('powershell', ['-NoProfile', '-Command', `Get-Process -Id ${Object.values(pids).join(',')} -ErrorAction SilentlyContinue | % { "$($_.Id) $($_.PrivateMemorySize64) $($_.HandleCount) $($_.CPU)" }`], { windowsHide: true }, (_, out = '') => {
    const m = Object.fromEntries(out.trim().split(/\r?\n/).map((l) => l.split(' ')).map(([id, ...x]) => [id, x.map(Number)]));
    const db = path.join(hub.dataDir, 'enriched-gravity.db');
    ev('measure', { mem: Object.fromEntries(Object.entries(pids).map(([n, id]) => [n, m[id]])), db: size(db), wal: size(db + '-wal') });
    done();
  });
}));
// How busy the computer is, every 5 seconds, and what keeps it busy, once a minute.
let cpu = os.cpus(), due = Date.now() + 5000;
const load = loop(5000, async () => {
  const now = os.cpus(), sum = (c, k) => c.reduce((n, x) => n + (k ? x.times[k] : Object.values(x.times).reduce((a, b) => a + b)), 0);
  const all = sum(now) - sum(cpu), idle = sum(now, 'idle') - sum(cpu, 'idle'); cpu = now;
  let ms = null; const at = Date.now();
  if (!down) { await hub.request('GET', '/').then(() => (ms = Date.now() - at), () => {}); }
  ev('load', { busy: Math.round(100 * (1 - idle / (all || 1))), free: Math.round(os.freemem() / 1048576), late: Math.max(0, at - due), answer: ms });
  due = Date.now() + 5000;
});
let before = {};
const top = loop(60_000, () => new Promise((done) => execFile('powershell', ['-NoProfile', '-Command', 'Get-Process | ? CPU | % { "$($_.Id) $($_.ProcessName) $($_.CPU)" }'], { windowsHide: true, maxBuffer: 1e7 }, (_, out = '') => {
  const now = {}, sum = {};
  for (const l of out.trim().split(/\r?\n/)) { const [id, name, s] = [l.split(' ')[0], l.split(' ').slice(1, -1).join(' '), Number(l.split(' ').at(-1))]; now[id] = s; if (id in before) sum[name] = (sum[name] || 0) + s - before[id]; }
  if (Object.keys(before).length) ev('top', { cpuSeconds: Object.entries(sum).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([n, s]) => `${n} ${s.toFixed(0)}`) });
  before = now; done();
})));
const setCtl = (n, v) => fs.writeFileSync(path.join(run, n + '.control.json'), JSON.stringify(v));
const press = async (p) => { const r = await call('POST', `/api/projects/${ids[p]}/stop`, {}); ev('stop', { p, status: r.status }); return r; };
const release = async (p) => { const r = await call('POST', `/api/projects/${ids[p]}/stop/release`, {}); ev('release', { p, status: r.status }); if (PLAN[p].sim) await enable(p); };
let moveId = 0;
const RIG_OUTS = { L1: ['valve_open', 'refill'], L2: ['pump', 'lights', 'fan', 'top_up'], L3: ['motor'], L4: ['dose'] }, RIG_OF = Object.fromEntries(Object.entries(RIGS).flatMap(([n, x]) => x[1].split(',').map((o) => [o, n])));
const rigHas = (o) => JSON.parse(fs.readFileSync(path.join(run, RIG_OF[o] + '.state.json'), 'utf8'))[o]; // what the simulated relay does
const hushed = async (fn) => { quiet = true; try { await sleep(4000); await fn(); } finally { quiet = false; } };
const sql = (text) => { const db = new DatabaseSync(path.join(hub.dataDir, 'enriched-gravity.db'), { timeout: 5000 }); try { db.exec(text); } finally { db.close(); } };
function row(p) { const db = new DatabaseSync(path.join(hub.dataDir, 'enriched-gravity.db'), { timeout: 5000 }); try { const r = db.prepare('SELECT * FROM automation WHERE project = ?').get(ids[p]); return { ...r, doc: JSON.parse(r.doc), state: JSON.parse(r.state) }; } finally { db.close(); } }
async function switchOn(p) { // an output that the hub allows and the controller did switch on
  for (let i = 0; i < 12; i++) for (const o of RIG_OUTS[p].filter((x) => x !== 'top_up')) {
    const r = await call('POST', `/api/projects/${ids[p]}/commands`, { channel: o, value: { valve_open: 70, lights: 60 }[o] ?? 1, source: 'live hardware' });
    ev('press', { p, channel: o, value: 1, status: r.status, why: r.data?.error }); if (r.status !== 200) { await sleep(500); continue; }
    for (let j = 0; j < 10; j++) { await sleep(400); if (rigHas(o)) return o; }
  }
  return null;
}
const PUMPS = path.join(run, 'pumps.jsonl'), gave = () => { try { return fs.readFileSync(PUMPS, 'utf8').split('\n').filter((l) => l.endsWith('}')).map((l) => JSON.parse(l)); } catch { return []; } };
const really = (pump, from = 0) => { const e = gave().filter((x) => x.pump === pump && x.t >= from); return { ml: e.reduce((n, x) => n + x.ml, 0), sec: e.reduce((n, x) => n + x.ms, 0) / 1000, last: e.at(-1)?.t ?? 0 }; };
const ofDose = (p) => Object.keys(DOSE[p].ml), held = new Set(); // projects in which nobody presses Continue for now
const dosingOf = async (p) => (await call('GET', Q(p))).data;
// The owner looks every few seconds, and goes on after a stop or a switch-off.
const keeper = loop(5000, async () => { if (down || quiet) return; for (const p of Object.keys(DOSE)) { if (held.has(p)) continue; const d = await dosingOf(p); if (!d?.plan) continue; if (d.stopId) { const r = await call('POST', Q(p, '/continue'), { stopId: d.stopId }); ev('continued', { p, why: d.stopped, status: r.status }); } else if (!d.enabled) { if (!d.previewed) await call('POST', Q(p, '/preview'), {}); const r = await call('POST', Q(p, '/on'), {}); if (r.status !== 409) ev('dosing-on', { p, after: d.offReason, status: r.status }); } } });
/** Wait until a pump of one of these projects has run for some seconds of a dose. */
async function midDose(projects = ['Q1', 'Q2'], sec = 4) {
  for (let i = 0; i < 1500; i++) { for (const p of projects) { const d = await dosingOf(p); if (d?.status?.phase !== 'dosing') continue; const pump = ofDose(p).find((k) => really(k).last > Date.now() / 1000 - 1.6); if (pump && really(pump, Date.now() / 1000 - 30).sec >= sec) return { p, pump, from: Date.now() / 1000 - 30 }; } await sleep(250); }
  throw new Error('no dose began');
}
/** The hub never counts less than the pretend tank got, and never gives more than the plan allows. */
async function amounts(what) {
  const wrong = [];
  for (const p of Object.keys(DOSE)) { const d = await dosingOf(p); if (!d?.used) continue; for (const [k, most] of Object.entries(DOSE[p].ml)) { const r = really(k).ml, u = d.used[k]?.ml; if (!(u >= Math.min(most, r) - 0.1) || r > most + 0.1) wrong.push({ k, really: Math.round(r * 10) / 10, counted: u, most }); } }
  check('dosing: amounts are counted in full and never above the plan', !wrong.length, { what, wrong });
}
const noneSince = (p, t) => ofDose(p).every((k) => really(k, t).sec === 0);
async function afterCut(what, m, act, { boot = true, limit = 3 } = {}) { // a dose that ends in the middle, and what must not follow
  held.add(m.p); try {
    const at = Date.now() / 1000; await act(); const up = Date.now() / 1000; await sleep(2500);
    const run_ = really(m.pump, m.from); check(`${what}: the pump stopped`, run_.last < (boot ? up : at) + limit, { ...m, after: run_.last - at }); check(`${what}: it did not run longer than planned`, run_.sec <= DOSE[m.p].sec[m.pump] + 4, { sec: run_.sec });
    await sleep(25_000); check(`${what}: no dose goes on or runs again`, noneSince(m.p, up + limit), { m });
    const d = await dosingOf(m.p); if (boot) check(`${what}: it waits for the owner`, !!d.stopId, { status: d.status, stopped: d.stopped }); else check(`${what}: dosing is off or waits`, !d.enabled || d.status?.phase !== 'dosing', { status: d.status });
    const line = d.log.find((e) => e.type === 'dose' && e.output === m.pump); check(`${what}: the dose is in the log with all it gave`, line && line.ml >= run_.ml - 0.1, { line, really: run_.ml }); await amounts(what);
  } finally { held.delete(m.p); }
}
const toMidnight = () => 86400_000 - (hub.now() % 86400_000);
// The equipment behind the addresses, every 2 seconds.
const senders = loop(2000, async () => { if (down) return; if (!shedQuiet) { const r = await send(shed, { shed_temp: stamp(), other: 888888, ...TRY }); if (r.status !== 200) ev('address-answer', { status: r.status, error: r.error }); } await send(tries, TRY); });
// What a page would show, every second. The readings carry their own time, so an old one that looks new is seen.
let project = null, lastClock = 0, watching = true;
const watcher = loop(1000, async () => {
  if (down || !watching) return;
  const o = hub.offset, r = await owner.call('GET', H); if (r.status !== 200 || down || hub.offset !== o) return;
  project = r.data.project; const now = Date.now();
  for (const [name, key] of Object.entries(keys)) {
    const x = project.values[key]; if (!x || name === SENSORS.door) continue;
    if (x.t === null) { ev('shown', { name, unknown: true, late: 0, age: Math.round(now / 100 - (T0 + x.v) * 10) / 10, fresh: false, quiet: 0 }); continue; }
    const said = (x.t - o) / 1000, made = T0 + x.v, silent = Math.max(20_000, project.quiet[key] || 0) / 1000;
    ev('shown', { name, late: Math.round((said - made) * 10) / 10, age: Math.round(now / 100 - made * 10) / 10, fresh: now / 1000 - said < silent && now / 1000 - said > -60, quiet: silent });
  }
});
const age = (name) => { const x = project?.values[keys[name]]; return x ? Date.now() / 1000 - T0 - x.v : null; };
const samplesOf = (k) => { const db = new DatabaseSync(path.join(hub.dataDir, 'enriched-gravity.db'), { readOnly: true, timeout: 5000 }); try { return db.prepare('SELECT ts, value FROM samples WHERE project = ? AND channel = ? ORDER BY ts').all(ids.H1, k); } finally { db.close(); } };
/** An alert above `high` and a condition for the plug, both on this sensor; or neither. */
async function watchFor(k, high) {
  const p = (await call('GET', H)).data.project, channels = p.channelDefs.map(({ warnHigh, ...c }) => (c.key === k ? { ...c, warnHigh: high } : c));
  let r = await call('PUT', `${H}/design`, { channels }); if (r.status !== 200) throw new Error('design: ' + r.text);
  const a = (await call('GET', `${H}/automation`)).data, limits = structuredClone(a.doc.limits); delete limits.plug.interlocks; if (k) limits.plug.interlocks = [{ sensor: k, block: 'above', at: 900000, clear: 800000 }];
  r = await call('PUT', `${H}/automation`, { base: a.base, doc: { ...a.doc, limits } }); if (r.status !== 200) throw new Error('limits: ' + r.text);
}
// Lets a browser look at the hub as the owner. Reading only.
const look = http.createServer((req, res) => { if (req.method !== 'GET') return res.writeHead(403).end(); const q = http.request({ host: '127.0.0.1', port: hub.port, method: 'GET', path: req.url, agent: false, headers: { ...req.headers, host: new URL(hub.origin).host, cookie: owner.cookie } }, (r) => { res.writeHead(r.statusCode, { ...r.headers, date: new Date(hub.now()).toUTCString() }); r.pipe(res); }); q.on('error', () => res.destroy()); q.end(); });
await new Promise((r) => look.listen(0, '127.0.0.1', r));
async function plugGoesOn() { for (let i = 0; i < 40; i++) { const r = await call('POST', `${H}/commands`, { channel: 'plug', value: 1, source: 'live hardware' }); ev('press', { p: 'H1', channel: 'plug', value: 1, status: r.status, why: r.data?.error }); if (r.status === 200 && (await waitFor(5, plugOn)) !== null) return true; await sleep(1000); } return false; }
const plugOff = async () => { const at = Date.now(), r = await call('POST', `${H}/commands`, { channel: 'plug', value: 0, source: 'live hardware' }); ev('press', { p: 'H1', channel: 'plug', value: 0, status: r.status, why: r.data?.error, ms: Date.now() - at }); return { status: r.status, ms: Date.now() - at }; };
// How fast "off" and the emergency stop are while something else goes on.
async function urgent(what) {
  const on = await switchOn('L2'), plug = await plugGoesOn(); let at = Date.now();
  const off = on ? await call('POST', `/api/projects/${ids.L2}/commands`, { channel: on, value: 0, source: 'live hardware' }) : null, answer = Date.now() - at, done = on ? await waitFor(15, () => !rigHas(on)) : null;
  check(`${what}: off is answered and done`, !on || (off.status === 200 && answer < 1500 && done !== null && done < 5000), { on, status: off?.status, answer, done });
  at = Date.now(); const s = await press('H1'), ms = Date.now() - at, gone = await waitFor(20, () => plugOn() === false);
  check(`${what}: the emergency stop is answered and done`, plug && s.status === 200 && ms < 1500 && gone !== null && gone < 6000, { plug, status: s.status, ms, gone });
  await sleep(2000); await release('H1');
}
const flood = (n, fn) => { let on = true; const said = {}; const all = Array.from({ length: n }, async (_, i) => { while (on && !over) { const r = await fn(i).catch((e) => ({ status: e.message })); const k = r.status || r.error; said[k] = (said[k] || 0) + 1; await sleep(120); } }); return async () => { on = false; await Promise.all(all); return said; }; };
const mem = () => new Promise((r) => execFile('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${hub.proc.pid}).PrivateMemorySize64`], { windowsHide: true }, (_, o) => r(Math.round(Number(o) / 1e6))));
const word = () => Array.from({ length: 12 }, () => pick([...'ABCDEFGHJKMNPQRSTVWXYZ23456789'])).join('');

const D = {
  async mqttFrozen() { // it is there, but says nothing any more
    await hushed(async () => {
      check('mqtt frozen: the plug is on', await plugGoesOn()); tell({ freeze: true }); await sleep(1500);
      const off = await plugOff(); check('mqtt frozen: off is still answered', off.status === 200 && off.ms < 1500, off);
      await sleep(50_000); tell({});
      check('mqtt frozen: afterwards the plug is off', (await waitFor(75, () => plugOn() === false)) !== null);
      check('mqtt frozen: the readings are back', (await waitFor(90, () => ['water', 'esp1', 'tas1'].every((k) => age(SENSORS[k]) < 8))) !== null);
    });
  },
  async ownerSilent() { // a device behind a bridge falls silent. What the page, the history, an alert and a condition make of it
    await hushed(async () => {
      const k = keys[SENSORS.water]; await watchFor(k, stamp() + 12); tell({ silent: ['water'] }); await sleep(75_000);
      const x = project.values[k], seen = { age: Math.round(age(SENSORS.water)), stamped: x.t === null ? null : Math.round((hub.now() - x.t) / 1000), quiet: project.quiet[k] };
      check('owner, silent: the page has the real age', x.t === null || Math.abs(seen.age - seen.stamped) < 6, seen);
      const r = await call('POST', `${H}/commands`, { channel: 'plug', value: 1, source: 'live hardware' }); check('owner, silent: a condition does not go by it', r.status === 409 && /stopped sending|unknown age/.test(r.text), { status: r.status, text: r.text.slice(0, 200) });
      tell({}); await waitFor(60, () => age(SENSORS.water) < 8); await watchFor(null);
    });
  },
  async ownerRestart() { // the program at home starts again. What it finds then was kept by the MQTT server, and is newer than what the hub had
    await hushed(async () => {
      const n = SENSORS.esp1, k = keys[n]; await watchFor(k, stamp() + 15); await killHome(); await sleep(28_000); tell({ silent: ['water', 'tas1'], dead: ['esp1'] }); await sleep(1500);
      const from = hub.now(); startHome(); await sleep(80_000); if (process.env.SOAK_LOOK) { ev('look', { port: look.address().port, id: ids.H1 }); await sleep(Number(process.env.SOAK_LOOK) * 1000); }
      const x = project.values[k], a = (await call('GET', '/api/alerts')).data, alert = a.open.filter((z) => z.subject === k && z.kind === 'high');
      check('owner, restart: the page says that nobody knows the age', x.t === null, { x, age: age(n) }); check('owner, restart: no alert goes by it', !alert.length, { alert });
      const r = await call('POST', `${H}/commands`, { channel: 'plug', value: 1, source: 'live hardware' }); check('owner, restart: a condition does not go by it', r.status === 409 && /stopped sending|unknown age/.test(r.text), { status: r.status, text: r.text.slice(0, 200) });
      const rows = samplesOf(k).filter((s) => s.ts >= from); check('owner, restart: it is not in the history', !rows.length, { rows: rows.slice(0, 3) });
      for (const w of ['water', 'tas1']) { const y = project.values[keys[SENSORS[w]]]; check('owner, restart: the others keep their own time', y.t === null || Math.abs((hub.now() - y.t) / 1000 - age(SENSORS[w])) < 6, { w, y }); }
      tell({}); check('owner, restart: the readings are back', (await waitFor(150, () => ['water', 'esp1', 'tas1'].every((w) => age(SENSORS[w]) < 8 && project.values[keys[SENSORS[w]]].t !== null))) !== null); await watchFor(null);
    });
  },
  async homeOften() { // frozen, killed and started in quick turns, while one device dies
    tell({ dead: ['esp1'] }); const t = Date.now() / 1000, before = stamp();
    for (let i = 0; i < 4; i++) { const p = spawn(PY, [path.join(S, 'pause.py'), String(homeProg.proc.pid), '7'], { windowsHide: true, stdio: 'ignore' }); await once(p, 'exit'); await sleep(4000); await killHome(); await sleep(2000); startHome(); await sleep(5000); }
    check('restarts: no old reading goes out as new', worstSent(t) <= 3.5, { late: worstSent(t) }); const x = project.values[keys[SENSORS.esp1]]; check('restarts: the dead device keeps its own time', x.t === null || Math.abs((hub.now() - x.t) / 1000 - age(SENSORS.esp1)) < 6, { x, age: age(SENSORS.esp1), before });
    tell({}); check('restarts: the readings are back', (await waitFor(60, () => ['water', 'esp1', 'tas1'].every((w) => age(SENSORS[w]) < 8))) !== null);
  },
  async homeAsleep() { // the program at home stands still, while messages go on arriving and then stop
    for (const sec of [3, 7, 12, 45]) {
      const t = Date.now() / 1000; ev('home-asleep', { sec }); const p = spawn(PY, [path.join(S, 'pause.py'), String(homeProg.proc.pid), String(sec)], { windowsHide: true, stdio: 'ignore' }), g = once(p, 'exit');
      await sleep(sec * 500); tell({ silent: ['water', 'tas1'], dead: ['esp1'] }); const [code] = await g; ev('home-awake', { sec, code }); await sleep(15_000);
      check(`home asleep: no old reading goes out as new`, worstSent(t) <= 3.5, { sec, late: worstSent(t) }); tell({});
      check('home asleep: the readings are back', (await waitFor(60, () => ['water', 'esp1', 'tas1'].every((k) => age(SENSORS[k]) < 8))) !== null, { sec });
    }
  },
  async pickedSilent() { // three kinds of device say nothing any more: only the device behind the bridge, with its own word, and with neither
    const seen = {}; tell({ silent: ['water'], offline: ['esp1', 'tas1'] }); shedQuiet = true; await sleep(75_000);
    for (const [k, n] of [...Object.entries(SENSORS).filter(([k]) => k !== 'door'), ['shed', 'shed_temp']]) seen[k] = { unknown: project.values[keys[n]].t === null, age: Math.round(age(n)), stamped: Math.round((hub.now() - project.values[keys[n]].t) / 1000) };
    ev('silent-for-75', seen);
    for (const k of ['esp1', 'tas1', 'shed']) check('silent: an old reading keeps its own time', (seen[k].unknown || Math.abs(seen[k].age - seen[k].stamped) < 6), { k, ...seen[k] });
    check('silent behind a bridge: an old reading keeps its own time', (seen.water.unknown || Math.abs(seen.water.age - seen.water.stamped) < 6), seen.water);
    shedQuiet = false; tell({}); check('silent: the readings are back', (await waitFor(60, () => [...['water', 'esp1', 'tas1'].map((k) => SENSORS[k]), 'shed_temp'].every((n) => age(n) < 8))) !== null);
  },
  async mqttOldState() { // the MQTT server restarts with what it had kept, while one device is dead
    await killBroker(); await sleep(30_000); broker.state = { dead: ['esp1'] }; await startBroker(true); await sleep(50_000);
    const x = project.values[keys[SENSORS.esp1]], seen = { unknown: x.t === null, age: Math.round(age(SENSORS.esp1)), stamped: Math.round((hub.now() - x.t) / 1000) };
    check('kept by the MQTT server: an old reading keeps its own time', seen.unknown || Math.abs(seen.age - seen.stamped) < 6, seen);
    tell({}); check('kept: the readings are back', (await waitFor(60, () => age(SENSORS.esp1) < 8)) !== null);
  },
};
const only = process.argv[3]?.split(',') ?? Object.keys(D);
const SQL = () => { const db = new DatabaseSync(path.join(hub.dataDir, 'enriched-gravity.db'), { readOnly: true, timeout: 5000 }); try {
  const id = ids.H1, l = db.prepare("SELECT data FROM docs WHERE col = 'links'").all().map((x) => JSON.parse(x.data)), n = l.find((x) => x.node);
  const allowed = new Set([...Object.values(keys), 'plug']);
  check('hub: nothing of an unpicked sensor is kept', !JSON.stringify(n).includes('777777') && n.fields.every((f) => f.channel || (f.value === undefined && f.t === undefined)), { fields: n.fields.filter((f) => !f.channel && f.value !== undefined) });
  check('hub: history has only what was picked', !db.prepare('SELECT count(*) n FROM samples WHERE value IN (777777, 888888)').get().n && db.prepare('SELECT DISTINCT channel c FROM samples WHERE project = ?').all(id).every((x) => allowed.has(x.c)), { channels: db.prepare('SELECT DISTINCT channel c FROM samples WHERE project = ?').all(id).map((x) => x.c) });
} finally { db.close(); } };
saveKeys(); let awake = 0; const awakeLoop = loop(1000, () => { awake++; }); // a sleep of the computer does not count
await sleep(15_000);
let bag = [], round = 0;
while (round < 1 || bag.length) {
  if (!bag.length) { round++; bag = only.map((k) => [Math.random(), k]).sort().map((x) => x[1]); }
  const k = bag.pop(); ev('disturb', { k });
  try { await D[k](); } catch (e) { ev('driver-error', { k, error: String(e.stack || e).slice(0, 600) }); wire.away = false; if (down) await hub.boot().catch((x) => ev('driver-error', { k, error: String(x) })); if (broker.proc.exitCode !== null || broker.proc.signalCode) await startBroker(); if (homeProg.proc.exitCode !== null || homeProg.proc.signalCode) startHome(); tell({}); held.clear(); }
  ev('disturb-end', { k }); SQL(); if (!down) await amounts(k);
  await sleep(8000);
}
over = true;
await Promise.all([presses, viewer, agent, tail, measure, load, top, senders, watcher, keeper, awakeLoop]);
await killHome(); await killBroker(); for (const n of Object.keys(RIGS)) await killRig(n);
await readLog(); await hub.clean(); tap.close(); ev('awake', { minutes: awake / 60 });
ev('done');
process.exit();
