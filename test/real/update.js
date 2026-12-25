// SPDX-License-Identifier: AGPL-3.0-or-later
// Does updating from one version of the app to another work, and does going back? It runs both for real:
// made-up data grows in the older one, with schedules, limits, an emergency stop and controllers, and then
// has to survive the update, the way back and a second update, by hand and as the installer does it.
//
//   npm run check:update -- FROM          from this commit to the files in this folder
//   npm run check:update -- FROM TO       from one commit to another
//
// FROM can be 84a0ab8 or any commit after it. The end says YES (exit code 0) or NO (1), and with 2 it could not be
// tried. Everything happens in a temporary folder, on this computer alone, with simulated controllers.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual as same } from 'node:util';
import { STATION, TANK } from '../../tools/lib/designs.js';
import { Browser, DAY, HOUR, Hub, MINUTE, NodeClient, PASSWORD, ROOT, SECOND, cleanEnv, freePort, removeDir, tempDir } from '../support/hub.js';

const DB = 'enriched-gravity.db', DB_FILES = [DB, `${DB}-wal`, `${DB}-shm`];
const DAYS = 3; // of made-up readings
const PHRASE = 'a made-up phrase for tests 1';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const work = tempDir();
const at = (...p) => path.join(work, ...p);
const started = new Set(); // programs to end, whatever happens
let good = 0;
const problems = [], notes = new Set();

function check(what, right, detail) {
  if (right) good++;
  else {
    const more = detail === undefined ? '' : ` ${typeof detail === 'string' ? detail.slice(-1500) : JSON.stringify(detail).slice(0, 1500)}`;
    problems.push(what);
    console.log(`PROBLEM  ${what}${more}`);
  }
  return !!right;
}
async function until(fn, ms = 20_000) {
  for (const end = performance.now() + ms; performance.now() < end; await wait(200)) {
    const x = await fn();
    if (x) return x;
  }
  return null;
}
const must = (r, what) => {
  if (r.status !== 200) throw new Error(`${what}: ${r.status} ${r.text}`);
  return r.data;
};

/* ---------- the two versions ---------- */

const git = (args, env = {}) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
/** The files of a commit, in a folder of their own. Nothing in this copy of the repository changes. */
function unpack(commit, name) {
  const id = git(['rev-parse', '--verify', `${commit}^{commit}`]), env = { GIT_INDEX_FILE: at(`${name}.index`) };
  git(['read-tree', id], env);
  git(['checkout-index', '--all', `--prefix=${at(name).replaceAll('\\', '/')}/`], env);
  return { dir: at(name), title: `${versionOf(at(name))} (${id.slice(0, 7)})` };
}
const versionOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;

/** A hub of any version on a data folder that is there already. */
async function open(dir, dataDir, { port, offset = 0 } = {}) {
  const hub = Object.assign(new Hub(), { program: dir, dataDir, offset, date: 0, env: {}, port: port ?? (await freePort()) });
  hub.origin = `http://localhost:${hub.port}`;
  started.add(hub);
  await hub.boot();
  return hub;
}

/* ---------- made-up data ---------- */

const output = (key, more) => ({ key, label: key, kind: 'actuator', type: 'number', unit: '', min: 0, max: 100, step: 1, initial: 0, ...more });
const WEEK = [1, 2, 3, 4, 5, 6, 7];
// What was used today must not begin anew while this runs, so it is noon.
const noon = 12 - new Date().getUTCHours();
const ZONE = noon === 0 ? 'Etc/GMT' : `Etc/GMT${noon > 0 ? '-' : '+'}${Math.abs(noon)}`;
const automationOf = (id) => `/api/projects/${id}/automation`;
const read = async (owner, url) => (await owner.call('GET', url)).data;

async function changeAutomation(owner, id, patch) {
  await owner.stepUp();
  const { doc, base } = await read(owner, automationOf(id));
  must(await owner.call('PUT', automationOf(id), { base, doc: { ...doc, ...patch(doc) } }), 'limits');
}
/** A made-up JPEG: the right parts in the right order. */
function picture() {
  const part = (m, body) => Buffer.concat([Buffer.from([0xff, m, 0, body.length + 2]), body]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]), part(0xdb, Buffer.alloc(65, 1)), part(0xc0, Buffer.from([8, 0, 8, 0, 8, 1, 1, 0x11, 0])), part(0xc4, Buffer.concat([Buffer.from([0, 1]), Buffer.alloc(15), Buffer.from([0])])),
    part(0xda, Buffer.from([1, 1, 0, 0, 63, 0])), Buffer.from([0x12, 0xff, 0, 0x34, 0xff, 0xd0, 0x56, 0xff, 0xd9]),
  ]).toString('base64');
}

const TUB = [
  ...[['ph', 14, 7.2], ['ec', 10, 1.5], ['level', 100, 80]].map(([key, max, value]) => ({ key, label: key, kind: 'sensor', type: 'number', unit: '', min: 0, max, sim: { model: 'constant', value } })),
  ...['mixer', 'acid', 'base', 'feed_a', 'feed_b'].map((key) => ({ key, label: key, kind: 'actuator', type: 'boolean', unit: '', min: 0, max: 1, initial: key === 'mixer' ? 1 : 0 })),
];
const dosingOf = (id) => `/api/projects/${id}/dosing`;
/** A plan that has given one dose into a pretend tank, and now waits until that is mixed. Null if the version cannot dose. */
async function startDosing(hub, owner, id) {
  if ((await owner.call('GET', dosingOf(id))).status !== 200) return null;
  const pump = (output, doseMl, dailyMl) => ({ output, mlPerSec: 0.5, doseMl, dailyMl }), limit = (maxOnSec, maxDailySec) => ({ safe: 0, maxOnSec, restSec: 60, maxDailySec, interlocks: [{ sensor: 'mixer', block: 'off' }, { sensor: 'level', block: 'below', at: 30, clear: 35 }] });
  await changeAutomation(owner, id, () => ({ limits: { acid: limit(25, 130), base: limit(25, 130), feed_a: limit(60, 840), feed_b: limit(60, 840) } }));
  const stages = [{ id: 'one', name: 'One', days: 100, targets: { ph: [5.5, 6.5], ec: [1.2, 1.8] } }], { batch } = must(await owner.call('POST', `/api/projects/${id}/batches`, { plant: 'basil', stages }), 'batch');
  const plan = {
    version: 1, sensors: { ph: 'ph', ec: 'ec', level: 'level' }, mixer: 'mixer', batch: batch.id, litres: 100, acid: pump('acid', 5, 60), base: pump('base', 5, 60),
    feeds: [pump('feed_a', 20, 400), pump('feed_b', 20, 400)], mixSec: 120, steadySec: 30, oppositeSec: 14_400, maxDoses: 10, calibrateDays: 30,
  };
  must(await owner.call('PUT', dosingOf(id), { base: (await read(owner, dosingOf(id))).base, plan }), 'dosing plan');
  for (const probe of ['ph', 'ec']) must(await owner.call('POST', `${dosingOf(id)}/calibrations`, { probe, note: 'made up' }), 'calibration');
  must(await owner.call('POST', `${dosingOf(id)}/preview`, {}), 'preview of the dosing');
  must(await owner.call('POST', `${dosingOf(id)}/on`), 'dosing on');
  for (let i = 0; i < 200; i++) {
    const d = await read(owner, dosingOf(id));
    if (d.status.phase === 'mixing' && d.used.acid.ml > 0) return d;
    await hub.live(1);
  }
  throw new Error(`the older version did not dose: ${JSON.stringify((await read(owner, dosingOf(id))).status)}`);
}

/** An owner, two browsers, AI connections, seven projects, three controllers and some days of readings. */
async function furnish(dir) {
  const data = at('made');
  fs.mkdirSync(data);
  const hub = await open(dir, data, { offset: -DAYS * DAY });
  const owner = await hub.claim();
  const project = async (name, design, more = {}) => {
    const { id } = must(await owner.call('POST', '/api/projects', { name, tier: 1, ...more }), name).project;
    if (design) must(await owner.call('PUT', `/api/projects/${id}/design`, design), name);
    return id;
  };
  // "Off" is not always 0, and names are not always plain letters.
  const outputs = [output('heat', { min: 10, max: 90, initial: 10 }), { key: 'vent', label: 'vent', kind: 'actuator', type: 'boolean' }, output('flap')];
  const ids = {
    live: await project('Tänk <b>one</b> 🌊', { ...TANK, channels: [...TANK.channels, ...outputs] }, { description: 'zażółć', settings: { retentionDays: 365 } }),
    timed: await project('With schedules', STATION), stopped: await project('Stopped', TANK), machine: await project('Machine', null, { start: 'ndm-v3' }),
    board: await project('With a controller program', TANK), empty: await project('Empty', null),
    dosing: await project('With dosing', { scene: { objects: [] }, channels: TUB }),
  };
  for (const id of [ids.live, ids.board]) must(await owner.call('PATCH', `/api/projects/${id}`, { sim: false }), 'live hardware');
  const node = async (id, name) => {
    await owner.stepUp();
    return must(await owner.call('POST', `/api/projects/${id}/nodes`, { name }), 'controller');
  };
  const nodes = [await node(ids.live, 'First controller'), await node(ids.live, 'Second controller'), await node(ids.board, 'Controller program')];
  await owner.stepUp();
  const tokens = [];
  for (const scopes of [['read', 'design', 'control'], ['read']]) tokens.push((await owner.token(scopes)).token);

  await changeAutomation(owner, ids.live, () => ({ timeZone: ZONE, limits: {
    refill: { maxOnSec: 600, maxDailySec: 60, interlocks: [{ sensor: 'tank_level', block: 'above', at: 95, clear: 90 }] }, valve_open: { maxOnSec: 900, restSec: 60 }, heat: { maxOnSec: 600 }, vent: { safe: 1, maxOnSec: 600 }, flap: { safe: 40, maxOnSec: 300 },
  } }));
  await changeAutomation(owner, ids.timed, () => ({ timeZone: ZONE, limits: { pump: { maxOnSec: 86_400 }, fan: { maxOnSec: 3600 } }, programs: [
    { id: 'a', name: 'All day', on: true, output: 'lights', value: 60, type: 'schedule', days: WEEK, from: '00:00', to: '23:59' }, { id: 'b', name: 'When warm', on: true, output: 'fan', value: 1, type: 'rule', sensor: 'air_temp', when: 'above', start: 30, stop: 25 },
    { id: 'c', name: 'Switched off', on: false, output: 'pump', value: 1, type: 'schedule', days: [1], from: '06:00', to: '07:00', everySec: 600, forSec: 60 },
  ] }));
  await changeAutomation(owner, ids.stopped, () => ({ limits: { refill: { maxOnSec: 60 } } }));
  await changeAutomation(owner, ids.board, () => ({ timeZone: ZONE, limits: { refill: { maxOnSec: 600 }, valve_open: { maxOnSec: 600 } } }));
  must(await owner.call('POST', `${automationOf(ids.timed)}/preview`, {}), 'preview');
  must(await owner.call('POST', `${automationOf(ids.timed)}/on`), 'schedules on');
  must(await owner.call('POST', `/api/projects/${ids.stopped}/stop`), 'emergency stop');

  const P = `/api/projects/${ids.live}`, { batch } = must(await owner.call('POST', `${P}/batches`, { plant: 'basil', name: 'Batch', notes: 'x' }), 'batch');
  must(await owner.call('POST', `${P}/log`, { kind: 'note', batch: batch.id, note: 'made up' }), 'log');
  const { photo } = must(await owner.call('POST', `${P}/batches/${batch.id}/photos`, { image: picture(), thumb: picture(), note: '' }), 'photo');

  const [first, second] = nodes.map((n) => new NodeClient(hub, n));
  for (let h = 0, level = 90; h < DAYS * 24 - 1; h++) {
    await hub.advance(HOUR - 4 * MINUTE);
    for (let m = 0; m < 4; m++) {
      await hub.advance(MINUTE);
      level = level < 10 ? 90 : level - 0.37;
      must(await first.sync({ values: { tank_level: level, water_temp: 18 + Math.sin(h), valve_open: 0 } }), 'readings');
    }
  }
  await hub.advance(-hub.offset - 20 * MINUTE);
  must(await owner.signIn(await hub.code()), 'sign-in');
  await owner.refresh();
  const phone = new Browser(hub), asked = must(await phone.signIn(await hub.code(), { deviceName: 'Phone' }), 'second browser');
  const { devices } = await read(owner, '/api/security');
  await owner.stepUp();
  must(await owner.call('POST', `/api/devices/${devices.find((d) => d.name === 'Phone').id}/approve`, { code: asked.approvalCode }), 'approval');
  must(await phone.call('POST', '/api/auth/continue'), 'second browser');

  const dosing = await startDosing(hub, owner, ids.dosing);
  // One output uses up its time for today.
  await hub.advance(-hub.offset - 3 * MINUTE);
  const values = { tank_level: 50, water_temp: 18, valve_open: 0 };
  let on = null, runs = false;
  for (let i = 0; i < 40 && on?.status !== 200; i++) {
    await hub.live(2);
    await first.sync({ values });
    await second.sync({ values: { refill: false } });
    on = await owner.call('POST', `${P}/commands`, { channel: 'refill', value: true, source: 'live hardware' });
  }
  must(on, 'an output is switched on');
  const used = async () => (await read(owner, automationOf(ids.live))).outputs.refill.todayMs;
  for (let i = 0; i < 40; i++) {
    const acks = [];
    for (const c of (await second.sync({ values: { refill: runs } })).data.commands || []) {
      runs = !!c.value;
      acks.push(c.id);
    }
    await second.sync({ values: { refill: runs }, acks });
    if (!runs && (await used()) >= MINUTE) break;
    await first.sync({ values });
    await hub.live(4);
  }
  if (runs || (await used()) < MINUTE) throw new Error('the daily limit of the older version did not work');
  // After the break it is still refused, and only because of the day.
  let refused = null;
  for (let i = 0; i < 40 && !/today/.test(refused?.text); i++) {
    await hub.live(5);
    await first.sync({ values });
    await second.sync({ values: { refill: false } });
    refused = await owner.call('POST', `${P}/commands`, { channel: 'refill', value: true, source: 'live hardware' });
  }
  if (!/today/.test(refused.text)) throw new Error(`the older version does not refuse an output that has used up its day: ${refused.text}`);
  const made = { data, ids, nodes, tokens, batch: batch.id, photo: photo.id, secret: hub.secret, jars: { owner: owner.jar, phone: phone.jar }, dosing, was: await look(owner, { ids, photo: photo.id }), offset: hub.offset, at: Date.now() };
  await hub.stop('SIGKILL'); // like a power cut: a part of the data is still in the -wal file
  return made;
}

/** What the owner sees. */
async function look(owner, { ids, photo }) {
  const out = { automation: {}, projects: {} };
  for (const id of Object.values(ids)) {
    out.automation[id] = await read(owner, automationOf(id));
    out.projects[id] = (await read(owner, `/api/projects/${id}`)).project;
  }
  out.days = (await read(owner, `/api/projects/${ids.live}/summary?channel=tank_level&days=60`)).points.slice(0, -1);
  out.devices = (await read(owner, '/api/security')).devices;
  out.photo = (await owner.call('GET', `/api/projects/${ids.live}/photos/${photo}`)).text;
  return out;
}

async function signedIn(hub, made, who = 'owner') {
  hub.secret = made.secret;
  const b = Object.assign(new Browser(hub), { jar: { ...made.jars[who] } });
  return { browser: b, is: (await b.refresh()).authenticated };
}

/* ---------- comparing ---------- */

/** Every row of every table, read from a copy so that nothing is changed. */
function rowsOf(data) {
  const copy = fs.mkdtempSync(at('rows-'));
  for (const f of DB_FILES) if (fs.existsSync(path.join(data, f))) fs.copyFileSync(path.join(data, f), path.join(copy, f));
  const db = new DatabaseSync(path.join(copy, DB));
  try {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
    return { form: db.prepare('PRAGMA user_version').get().user_version, whole: db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', tables: Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()])) };
  } finally {
    db.close();
    removeDir(copy);
  }
}
/** Rows that only ever get more must all still be there. The others must at least still exist. */
const CHANGING = { docs: (r) => `${r.col}/${r.id}`, automation: (r) => r.project, alerts: (r) => r.id, dosing: (r) => r.project };
function compareRows(where, before, after) {
  check(`${where}: the database is whole`, after.whole);
  for (const [name, rows] of Object.entries(before.tables)) {
    const keyOf = CHANGING[name] || ((r) => JSON.stringify(Object.entries(r).filter(([k]) => rows[0] && k in rows[0])));
    const there = new Set((after.tables[name] || []).map((r) => keyOf(rows[0] ? Object.fromEntries(Object.keys(rows[0]).map((k) => [k, r[k]])) : r)));
    const lost = rows.filter((r) => !there.has(keyOf(r)));
    check(`${where}: nothing is missing in "${name}"`, !lost.length, lost.slice(0, 3));
  }
}

/** Everything that has to be as before, and to go on working. `now` says what was changed on purpose. */
async function inspect(where, hub, made, { stops = [made.ids.stopped], automation = made.was.automation, program } = {}) {
  const { ids, was } = made, { browser: owner, is } = await signedIn(hub, made);
  check(`${where}: the owner is still signed in`, is);
  check(`${where}: the second browser is still signed in`, (await signedIn(hub, made, 'phone')).is);
  for (const id of Object.values(ids)) {
    const a = await read(owner, automationOf(id)), p = (await read(owner, `/api/projects/${id}`)).project, old = was.projects[id], stop = stops.includes(id);
    if (!check(`${where}: "${old.name}" is there`, a && p)) continue;
    check(`${where}: limits and schedules of "${old.name}"`, same(a.doc, automation[id].doc), [a.doc, automation[id].doc]);
    check(`${where}: emergency stop of "${old.name}" is ${stop ? 'on' : 'off'}`, !!a.stop === stop, a.stop);
    check(`${where}: schedules of "${old.name}" are switched as before`, a.enabled === (stop ? false : was.automation[id].enabled), [a.enabled, a.offReason]);
    for (const k of ['name', 'description', 'settings', 'scene', 'guide', 'safe', 'sim', 'created']) check(`${where}: ${k} of "${old.name}"`, same(p[k], old[k]) || (k === 'settings' && Object.keys(old[k]).every((x) => same(p[k][x], old[k][x]))), [old[k], p[k]]);
    const less = old.channelDefs.filter((c) => !p.channelDefs.some((x) => x.key === c.key && Object.keys(c).every((k) => same(x[k], c[k]))));
    check(`${where}: sensors and outputs of "${old.name}"`, !less.length, less.slice(0, 2));
    check(`${where}: controllers of "${old.name}"`, old.nodeList.every((n) => p.nodeList.some((x) => x.id === n.id && x.name === n.name)));
  }
  if (made.dosing) {
    const d = await read(owner, dosingOf(ids.dosing));
    check(`${where}: the dosing plan`, same(d?.plan, made.dosing.plan), d?.plan);
    check(`${where}: dosing is still on`, d?.enabled === true, [d?.enabled, d?.offReason]);
    check(`${where}: what was given today still counts`, d?.used?.acid.ml >= made.dosing.used.acid.ml - 0.01, [d?.used, made.dosing.used]);
  }
  const press = (channel, value) => owner.call('POST', `/api/projects/${ids.live}/commands`, { channel, value, source: 'live hardware' });
  const { todayMs } = (await read(owner, automationOf(ids.live))).outputs.refill;
  check(`${where}: the time used up today stays used up`, todayMs >= was.automation[ids.live].outputs.refill.todayMs, todayMs);
  const values = { tank_level: 50, water_temp: 18, valve_open: 0 }, first = new NodeClient(hub, made.nodes[0]), second = new NodeClient(hub, made.nodes[1]), told = [];
  for (const n of [first, second]) {
    const sync = n.sync.bind(n);
    n.sync = async (body) => {
      const r = await sync(body);
      told.push(...(r.data?.commands || []));
      return r;
    };
  }
  const answers = [await first.sync({ values }), await second.sync({ values: { refill: false } })];
  check(`${where}: controllers get signed answers`, answers.every((r) => r.status === 200 && r.signed) && answers[0].data.accepted === 3, answers.map((r) => r.text));
  // Other reasons, such as a break after the start, end by themselves. This one has to stay.
  const more = await until(async () => {
    await hub.live(5);
    await first.sync({ values });
    await second.sync({ values: { refill: false } });
    const r = await press('refill', true);
    return (r.status === 200 || /today/.test(r.text)) && r;
  });
  check(`${where}: that output is refused for today`, more?.status === 409, more?.text);
  must(await press('valve_open', 30), 'a press');
  const got = await until(async () => ((await first.sync({ values })).data.commands || []).find((c) => c.channel === 'valve_open'), 5000);
  check(`${where}: a press reaches its controller`, got?.value === 30, got);
  if (got) await first.sync({ values: { ...values, valve_open: 30 }, acks: [got.id] });
  must(await press('valve_open', 0), 'a press');
  await until(async () => {
    const { commands = [] } = (await first.sync({ values })).data;
    if (commands.length) await first.sync({ values, acks: commands.map((c) => c.id) });
    return commands.length;
  }, 5000);
  const itself = told.filter((c) => c.value !== was.projects[ids.live].safe[c.channel] && !(c.channel === 'valve_open' && c.id === got?.id));
  check(`${where}: no output is switched on by itself`, !itself.length, itself);
  if (program) check(`${where}: the controller program is connected again`, await until(async () => (await read(owner, `/api/projects/${ids.board}`)).project.nodeList[0].online), program.log);
  if (!stops.includes(ids.timed)) check(`${where}: the schedule goes on`, await until(async () => (await read(owner, `/api/projects/${ids.timed}`)).project.values.lights?.v === 60));
  const { points = [] } = (await read(owner, `/api/projects/${ids.live}/summary?channel=tank_level&days=60`)) || {};
  check(`${where}: summaries of the days before`, was.days.length >= DAYS - 1 && was.days.every((d) => points.some((x) => Object.keys(d).every((k) => same(x[k], d[k])))), [was.days[0], points[0]]);
  const { devices } = await read(owner, '/api/security');
  check(`${where}: trusted browsers`, was.devices.every((d) => devices.some((x) => x.id === d.id && x.status === d.status)));
  for (const t of made.tokens) check(`${where}: an AI connection`, (await hub.mcp(t, 'tools/list')).status === 200);
  check(`${where}: the photo`, (await owner.call('GET', `/api/projects/${ids.live}/photos/${made.photo}`)).text === was.photo);
  check(`${where}: the batch`, (await owner.call('GET', `/api/projects/${ids.live}/batches/${made.batch}`)).status === 200);
  check(`${where}: nobody is asked about the date`, !(await read(owner, '/api/alerts')).open.some((a) => a.kind === 'date'));
  return owner;
}

/* ---------- by hand: stop, replace the files, start ---------- */

/** The older version's own program for a controller. It runs through all of it, and has to find the hub again each time. */
function controllerProgram(dir, name, port, { node, key }) {
  const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))']).status === 0);
  if (!python) throw new Error('Python 3.8 or newer is needed for the controller program.');
  const env = at(`${name}.env`);
  fs.writeFileSync(env, `EG_URL=http://localhost:${port}\nEG_NODE_ID=${node.id}\nEG_NODE_KEY=${key}\n`, { mode: 0o600 });
  const proc = spawn(python, ['-u', path.join(dir, 'hardware/eg_node.py'), '--env', env, '--simulate', '--interval', '0.5', '--limits-file', at(`${name}.limits.json`)], { env: cleanEnv({ PYTHONIOENCODING: 'utf-8' }), windowsHide: true });
  const program = { log: '', stop: () => proc.kill() };
  for (const s of [proc.stdout, proc.stderr]) s.on('data', (d) => (program.log += d));
  started.add(program);
  return program;
}

/** Use what only the newer version has, so that the older one meets data that it does not know. */
async function useWhatIsNew(hub, owner, made) {
  const P = `/api/projects/${made.ids.live}`;
  await owner.stepUp();
  const link = await owner.call('POST', `${P}/links`, { name: 'Equipment' }), code = await owner.call('POST', `${P}/pairing`);
  if (link.status !== 200 || code.status !== 200) return null;
  const send = async (h) => h.json('POST', `/api/in/${link.data.secret}`, { outside: 7.5, door: true });
  must(await send(hub), 'equipment');
  must(await owner.call('POST', `/api/links/${link.data.link.id}/fields`, { add: [{ name: 'outside' }] }), 'a reading of the equipment');
  // A change by hand, and the way back. In the end the design is as it was. An older version does not know where these are kept.
  if ((await owner.call('GET', `${P}/changes`)).status === 200) {
    const now = async () => (await read(owner, P)).project, before = (await now()).channelDefs;
    const { change } = must(await owner.call('POST', `${P}/channels`, { revision: (await now()).revision, channel: { key: 'by_hand', label: 'By hand', kind: 'sensor', type: 'number', min: 0, max: 10 } }), 'a sensor by hand');
    must(await owner.call('POST', `${P}/changes/${change}/back`, { revision: (await now()).revision }), 'undoing it');
    check('a design change can be undone', same((await now()).channelDefs, before));
  }
  const pair = must(await hub.json('POST', '/api/node/v1/pair', { code: code.data.code, name: 'Paired program' }), 'pairing');
  must(await new NodeClient(hub, { node: { id: pair.node }, key: pair.key }).sync({ values: {}, found: [{ name: 'soil', unit: '%', type: 'number' }] }), 'a paired program');
  return { send, node: pair.node };
}

async function byHand(older, newer, made, how) {
  const name = how.replace(' ', '-'), data = at(name), { ids } = made;
  fs.cpSync(made.data, data, { recursive: true });
  let hub = await open(older.dir, data);
  const again = async (dir) => {
    hub = await open(dir, data, { port: hub.port, offset: hub.offset });
    return hub;
  };
  const program = controllerProgram(older.dir, name, hub.port, made.nodes[2]);
  check(`${how}: the controller program has the limits`, await until(() => /limits are in force/.test(program.log)), program.log);
  if (how === 'after a clean stop') await hub.stopCleanly();
  else await hub.stop('SIGKILL');
  const before = rowsOf(data);

  await again(newer.dir);
  let where = `updated ${how}`;
  let owner = await inspect(where, hub, made, { program });
  const extra = await useWhatIsNew(hub, owner, made);
  await changeAutomation(owner, ids.live, (doc) => ({ limits: { ...doc.limits, heat: { ...doc.limits.heat, maxOnSec: 300 } } }));
  must(await owner.call('POST', `/api/projects/${ids.timed}/stop`), 'emergency stop');
  must(await owner.call('POST', `/api/projects/${ids.live}/log`, { kind: 'note', batch: made.batch, note: 'after the update' }), 'log');
  const changed = { stops: [ids.stopped, ids.timed], automation: (await look(owner, made)).automation, program };
  await hub.stopCleanly();
  const after = rowsOf(data);
  compareRows(where, before, after);

  // Going back. The older version either knows the form of the data, or refuses it and needs the copy from before.
  where = `gone back ${how}`;
  let expected = changed;
  if (after.form !== before.form) {
    const copies = fs.readdirSync(path.join(data, 'backups')).filter((n) => /^before-upgrade-.*\.db$/.test(n));
    if (!check(`${where}: the update saved one copy of the data`, copies.length === 1, copies)) return;
    const refused = await again(older.dir).then(() => '', (e) => e.message);
    check(`${where}: the older version refuses the newer data, and says so`, /newer/.test(refused), refused || 'it started');
    check(`${where}: and it changes nothing`, same(rowsOf(data).tables, after.tables));
    // As in "Updating" in README.md.
    fs.mkdirSync(path.join(data, 'aside'));
    for (const f of DB_FILES) if (fs.existsSync(path.join(data, f))) fs.renameSync(path.join(data, f), path.join(data, 'aside', f));
    const putCopy = () => fs.copyFileSync(path.join(data, 'backups', copies[0]), path.join(data, DB));
    putCopy();
    compareRows(`${where}: the copy`, before, rowsOf(data));
    expected = { program };
    if (fs.existsSync(path.join(data, 'last-used')) && fs.existsSync(path.join(older.dir, 'server/older-copy.js'))) {
      // This version notices that, and stops everything. Once that is seen, the copy is put there again without the
      // file by which it is noticed, to look at the rest.
      await again(older.dir);
      const { browser } = await signedIn(hub, made);
      for (const id of Object.values(ids)) {
        const a = await read(browser, automationOf(id));
        const { name, channelDefs } = made.was.projects[id], stop = channelDefs.some((c) => c.kind === 'actuator');
        check(`${where}: the older copy is noticed, and "${name}" is ${stop ? 'stopped' : 'left alone, without outputs'}`, a.stop === stop && !a.enabled, [a.stop, a.enabled]);
      }
      await hub.stop();
      for (const f of [...DB_FILES, 'last-used']) fs.rmSync(path.join(data, f), { force: true });
      putCopy();
    } else notes.add('Going back by hand puts the copy from before the update in place. An emergency stop pressed after the update is not in it, and schedules that were on then run again. The installer keeps such a stop.');
  } else notes.add('The form of the database stays the same, so the hub saves no copy before this update, and the older version goes on with the newer data.');
  await again(older.dir);
  owner = await inspect(where, hub, made, expected);
  const goesOn = extra && after.form === before.form;
  if (goesOn) {
    await owner.stepUp();
    must(await owner.call('DELETE', `/api/nodes/${extra.node}`), 'removing the paired program');
  }
  await hub.stopCleanly();

  await again(newer.dir);
  where = `updated again ${how}`;
  owner = await inspect(where, hub, made, expected);
  if (goesOn) {
    check(`${where}: the equipment can send readings again`, (await extra.send(hub)).data?.accepted === 1);
    const { links } = await read(owner, `/api/projects/${ids.live}/links`);
    check(`${where}: nothing is left of a controller that the older version removed`, !links.some((l) => l.node === extra.node), links);
  }
  await owner.stepUp();
  check(`${where}: the emergency stop can be released`, (await owner.call('POST', `/api/projects/${ids.stopped}/stop/release`)).status === 200);
  program.stop();
  check(`${how}: the controller program had no fault`, !/Traceback|not understood|could not be used/.test(program.log), program.log);
  await hub.stopCleanly();
  check(`${where}: the database is whole`, rowsOf(data).whole);
}

/* ---------- as the installer does it ---------- */

async function byInstaller(older, newer, made) {
  const root = at('installed'), data = path.join(root, 'data'), app = path.join(root, 'app'), { ids } = made;
  fs.mkdirSync(app, { recursive: true });
  fs.cpSync(made.data, data, { recursive: true });
  const port = await freePort(), settings = path.join(root, 'hub.env');
  fs.writeFileSync(settings, `EG_PORT=${port}\n`);
  // Named like the installer names them, by version and content.
  const names = {};
  const add = async ({ dir }, key) => {
    const { readSource } = await import(pathToFileURL(path.join(dir, 'tools/service.js')).href), { files, version } = readSource(dir);
    const name = names[key] = Object.values(names).includes(version) ? `${version}-${key}` : version;
    for (const f of files) {
      const to = path.join(app, 'versions', name, f);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(path.join(dir, f), to);
    }
    return path.join(app, 'versions', name, 'server/index.js');
  };
  await add(older, 'older');
  await add(newer, 'newer');
  // A version that starts, in which somebody presses the emergency stop, and which then ends for no reason.
  fs.appendFileSync(await add(newer, 'broken'), `\n(await import('./store.js')).db.prepare('UPDATE automation SET stop = 1, enabled = NULL WHERE project = ?').run('${ids.timed}');\nprocess.exit(3);\n`);

  const change = async (current, to, result, more = {}) => {
    const state = { current: current && names[current], change: { id: more.id, from: current && names[current], to: names[to], ...(more.restore && { restore: more.restore }) } };
    const supervisor = names[current ? 'newer' : to];
    fs.writeFileSync(path.join(app, 'state.json'), JSON.stringify(state));
    const proc = spawn(process.execPath, [path.join(app, 'versions', supervisor, 'tools/service/supervisor.js'), '--app', app, '--data', data, '--settings', settings], {
      env: cleanEnv({ EG_SERVICE_STEADY_MS: '1500', EG_SERVICE_PATIENCE_MS: '30000', EG_SERVICE_SECOND_MS: '50' }), stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true,
    });
    const gone = once(proc, 'exit');
    let log = '';
    for (const s of [proc.stdout, proc.stderr]) s.on('data', (d) => (log += d));
    started.add({ stop: () => proc.kill() });
    const said = `version ${names[to]} ${result}`;
    await until(() => log.includes(said) || proc.exitCode !== null, 90_000);
    const healthy = await until(() => fetch(`http://localhost:${port}/api/health`).then((r) => r.status === 200, () => false), 15_000);
    if (proc.connected) proc.disconnect();
    if (!(await Promise.race([gone, wait(20_000)]))) proc.kill('SIGKILL');
    check(`installer: "${said}", and a hub runs afterwards`, log.includes(said) && healthy, log);
    return JSON.parse(fs.readFileSync(path.join(data, 'service.json'), 'utf8'));
  };
  const sql = (fn) => {
    const db = new DatabaseSync(path.join(data, DB));
    try {
      return fn(db);
    } finally {
      db.close();
    }
  };
  const press = (on) => sql((db) => db.prepare('UPDATE automation SET stop = ? WHERE project = ?').run(on, ids.timed));
  const state = () => sql((db) => ({ form: db.prepare('PRAGMA user_version').get().user_version, readings: db.prepare('SELECT count(*) AS n FROM samples').get().n, ...Object.fromEntries(['timed', 'stopped'].map((k) => [k, db.prepare('SELECT stop, enabled FROM automation WHERE project = ?').get(ids[k])])) }));

  await change(null, 'older', 'works', { id: 'c1' });
  const first = state();
  check('installer: schedules are on before', first.timed.enabled !== null && !first.timed.stop && first.stopped.stop, first);

  await change('older', 'broken', 'does not work', { id: 'c2' });
  const undone = state();
  check('installer: an update that does not work leaves the data as it was', undone.form === first.form && undone.readings >= first.readings, [first, undone]);
  check('installer: an emergency stop pressed while it was tried stays on', undone.timed.stop && undone.timed.enabled === null && undone.stopped.stop, undone);

  press(0);
  const report = await change('older', 'newer', 'works', { id: 'c3' });
  const updated = state(), copy = report.copies?.c3;
  check('installer: the update keeps readings and the emergency stop', updated.readings >= undone.readings && updated.stopped.stop && !updated.timed.stop, updated);
  check('installer: it remembers a copy of the data if its form changed', !!copy === (updated.form !== undone.form), report);

  press(1);
  await change('newer', 'older', 'works', { id: 'c4', restore: copy && 'c3' });
  const back = state();
  check('installer: going back keeps an emergency stop pressed since the update', back.timed.stop && back.stopped.stop, back);
  check('installer: the older version has data in its own form', back.form === first.form, back);

  await change('older', 'newer', 'works', { id: 'c5' });
  const last = state();
  check('installer: updating again keeps it too', last.timed.stop && last.stopped.stop && last.form === updated.form, last);
}

/* ---------- backups ---------- */

async function byBackup(older, newer, made) {
  const run = ({ dir }, data, ...args) => {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(dir, 'tools/backup.js'), ...args], { env: cleanEnv({ EG_DATA_DIR: data, EG_BACKUP_PASSPHRASE: PHRASE, EG_SCRYPT_N: '16384' }), encoding: 'utf8', timeout: 120_000 });
    return { code: r.status, text: r.stdout + r.stderr };
  };
  for (const [what, from, to] of [['a backup from the older version', older, newer], ['a backup from the newer version', newer, older]]) {
    const name = from === older ? 'b1' : 'b2', data = at(name), target = at(`${name}-new`), out = at(`${name}-out`);
    fs.cpSync(made.data, data, { recursive: true });
    for (const d of [target, out]) fs.mkdirSync(d);
    const hub = await open(from.dir, data);
    const saved = run(from, data, 'backup', out);
    await hub.stopCleanly();
    if (!check(`${what} is made`, saved.code === 0, saved.text)) continue;
    const sameForm = rowsOf(data).form <= rowsOf(made.data).form, r = run(to, target, 'restore', path.join(out, fs.readdirSync(out).find((f) => f.endsWith('.egbackup'))));
    if (to === older && !sameForm) {
      check(`${what} is refused by the older one, with the reason`, r.code !== 0 && /newer version/.test(r.text) && !fs.existsSync(path.join(target, DB)), r.text);
      continue;
    }
    if (!check(`${what} is restored`, r.code === 0, r.text)) continue;
    const next = await open(to.dir, target, { offset: 2 * MINUTE });
    next.secret = made.secret;
    const owner = Object.assign(new Browser(next), { jar: { ...made.jars.owner } });
    check(`${what}: the owner can sign in`, (await owner.signIn(await next.code())).status === 200);
    await owner.refresh();
    for (const id of Object.values(made.ids)) {
      const a = await read(owner, automationOf(id)), was = made.was.automation[id];
      check(`${what}: limits, schedules and stop`, a && same(a.doc, was.doc) && !!a.stop === !!was.stop && !a.enabled, a);
    }
    check(`${what}: a controller is known`, (await new NodeClient(next, made.nodes[0]).sync({ values: { tank_level: 50 } })).status === 200);
    await next.stop();
  }
}

/* ---------- all of it ---------- */

let code = 2;
try {
  const args = process.argv.slice(2).filter((a) => a !== '--');
  if (!args.length || args.length > 2 || args.some((a) => a.startsWith('-'))) throw new Error('Use: npm run check:update -- FROM [TO], with a commit, branch or tag for each.');
  const older = unpack(args[0], 'older'), newer = args[1] ? unpack(args[1], 'newer') : { dir: ROOT, title: `${versionOf(ROOT)} (this folder)` };
  if (!fs.existsSync(path.join(older.dir, 'server/automation-restore.js')) || !fs.existsSync(path.join(older.dir, 'server/machine.js'))) throw new Error('The older version has to be 84a0ab8 or a commit after it.');
  console.log(`From ${older.title} to ${newer.title}. This takes about a minute.`);
  const made = await furnish(older.dir);
  console.log(`Made ${rowsOf(made.data).tables.samples.length} readings in the older version. Now updating, going back and updating again.`);
  const parts = { 'by hand after a clean stop': () => byHand(older, newer, made, 'after a clean stop'), 'by hand after a power cut': () => byHand(older, newer, made, 'after a power cut'), 'as the installer does it': () => byInstaller(older, newer, made), 'with backups': () => byBackup(older, newer, made) };
  await Promise.all(Object.entries(parts).map(([name, part]) => part().then(() => console.log(`done     ${name}`), (e) => check(`${name}: it could not go on`, false, e.stack))));
  for (const n of notes) console.log(`note     ${n}`);
  console.log(problems.length ? `NO: ${problems.length} of ${good + problems.length} checks failed. Do not update from ${older.title} to ${newer.title}.` : `YES: all ${good} checks passed. Updating from ${older.title} to ${newer.title} works, and so does going back.`);
  code = problems.length ? 1 : 0;
} catch (e) {
  console.log(`It could not be tried: ${e.stderr || e.message}`);
} finally {
  for (const x of started) await x.stop();
  await wait(300);
  try {
    removeDir(work);
  } catch {
    console.log(`Please delete ${work} yourself.`);
  }
}
process.exit(code);
