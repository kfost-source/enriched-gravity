// SPDX-License-Identifier: AGPL-3.0-or-later
// Many random hours with two controllers, lost messages, restarts, new controllers and changes between Simulation and Live
// hardware. Once the owner, a limit or the emergency stop wants an output off, its device has to go off within a few syncs of
// being there. Runs in this process, with its own temporary database. For more, or to repeat one: EG_RUNS=500 EG_SEED=7 node --test FILE
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { removeDir, tempDir } from './support/hub.js';

let uptime = 1e6;
const real = Date.now(), dataDir = tempDir();
Date.now = () => Math.floor(real + uptime);
performance.now = () => uptime;
process.env.EG_DATA_DIR = dataDir;
process.env.EG_ORIGIN = '';
process.env.EG_LOG = 'off';
const rounds = [], { setInterval } = globalThis;
globalThis.setInterval = (fn, ms, ...more) => (ms === 1000 ? (rounds.push(fn), { unref() {} }) : setInterval(fn, ms, ...more));
const { col, db } = await import('../server/store.js');
const { registerProjects } = await import('../server/projects.js');
const { registerAutomation, startAutomation } = await import('../server/automation.js');
const { queueCommand, registerTelemetry } = await import('../server/telemetry.js');
const routes = new Map(), on = (method, pattern, _, handler) => routes.set(`${method} ${pattern}`, handler);
for (const register of [registerProjects, registerAutomation, registerTelemetry]) register(on);
startAutomation();
after(() => { db.close(); removeDir(dataDir); });

const call = (key, params, body = {}) => routes.get(key)({ params, body, session: { sudoUntil: Infinity }, ip: '' });
const seconds = (n) => { for (let i = 0; i < n; i++) { uptime += 1000; rounds.forEach((fn) => fn()); } };
const KINDS = [{ type: 'number', min: 0, max: 100, step: 1 }, { type: 'boolean' }];
const RUNS = Number(process.env.EG_RUNS) || 60, FIRST = Number(process.env.EG_SEED) || 1;

/** One device with the motor, at one controller at a time. The other controller knows nothing of it. */
function play(seed) {
  let a = seed * 7919;
  const random = () => { a = (a + 0x6d2b79f5) | 0; let x = Math.imul(a ^ (a >>> 15), 1 | a); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 2 ** 32; };
  const chance = (p) => random() < p, motor = { key: 'motor', label: 'Motor', kind: 'actuator', ...KINDS[seed % 2] }, log = [], says = chance(0.7), far = motor.type === 'boolean' ? 1 : 40;
  const { id } = call('POST /api/projects', {}, { name: 'P', tier: 1 }).project, P = { id }, project = () => col.projects.get(id);
  const design = (channels) => call('PUT /api/projects/:id/design', P, { channels }), live = (yes) => call('PATCH /api/projects/:id', P, { sim: !yes });
  design([motor]);
  const pair = (has) => ({ ...call('POST /api/projects/:id/nodes', P, { name: 'C' }), has, value: 0, acks: [], n: 0 });
  const nodes = [pair(true), pair(chance(0.3))]; // sometimes both have one
  const post = (c) => {
    const body = { values: c.has && (says || c.value) && says ? { motor: motor.type === 'boolean' ? !!c.value : c.value } : {}, acks: c.acks };
    const raw = Buffer.from(JSON.stringify(body)), time = String(Date.now()), nonce = `nonce_${++c.n}_${time}`, sum = crypto.createHash('sha256').update(raw).digest('hex');
    const signature = crypto.createHmac('sha256', c.key).update(`v1:${c.node.id}:${time}:${nonce}:${sum}`).digest('hex');
    let sent;
    const said = routes.get('POST /api/node/v1/sync')({ req: { headers: { 'x-eg-node': c.node.id, 'x-eg-nonce': nonce, 'x-eg-signature': signature, 'x-eg-timestamp': time } }, raw, params: {}, body: {}, res: { writeHead() {}, end(x) { sent = JSON.parse(x); } } });
    return (sent ?? said).commands;
  };
  const sync = (c, lossy) => {
    if (lossy && chance(0.15)) return; // the message gets lost
    const commands = post(c);
    if (lossy && chance(0.25)) return; // the reply gets lost. What was to be confirmed is confirmed again
    c.acks = [];
    for (const x of commands) if (x.channel === 'motor' && c.has) { c.value = Number(x.value); c.acks.push(x.id); log.push(`${c.node.id} := ${x.value}`); } else c.acks.push(x.id);
  };
  const quietly = (fn) => { try { fn(); return true; } catch (e) { if (!e.status) throw e; return false; } };
  const press = (value) => quietly(() => queueCommand(project(), 'motor', value, 'owner', '', null, { source: project().sim.enabled ? 'simulation' : 'live hardware' }));
  live(true);
  for (const c of nodes) sync(c);
  for (let i = 0; i < 60; i++) {
    const r = random(), c = nodes[chance(0.5) ? 0 : 1], isLive = !project().sim.enabled, had = project().channels.length > 0;
    if (r < 0.15) log.push(`press on ${had && press(far)}`);
    else if (r < 0.25) log.push(`press off ${had && press(0)}`);
    else if (r < 0.35) { live(!isLive); log.push(`live ${!isLive}`); }
    else if (r < 0.42) log.push(`design ${quietly(() => design(had ? [] : [motor])) ? !had : 'refused'}`);
    else if (r < 0.5 && c.has) { c.value = far; log.push(`${c.node.id} started at the device`); }
    for (const x of nodes) if (chance(0.7)) sync(x, true);
    seconds(1 + Math.floor(random() * 4));
  }
  // Now it is wanted off, in one of the ways there are, and may be taken out of the design, or the source may change.
  if (project().sim.enabled) live(true);
  if (!project().channels.length) { design([motor]); seconds(1); }
  for (const c of nodes) for (let i = 0; i < 2; i++) sync(c, true); // it was seen to run, or not
  const how = ['press', 'stop', 'limit'][seed % 3];
  if (how === 'limit') {
    for (const c of nodes) { c.value = 0; for (let i = 0; i < 3; i++) { sync(c); seconds(1); } }
    if (!says) return null; // the hub cannot know that it was started at the device
    const { base, doc } = call('GET /api/projects/:id/automation', P);
    if (!quietly(() => call('PUT /api/projects/:id/automation', P, { base, doc: { ...doc, limits: { motor: { maxOnSec: 20, restSec: 60 } } } }))) return null;
    nodes[0].value = far;
    log.push('started at the device, with a limit');
    seconds(1);
    for (let i = 0; i < 12; i++) { sync(nodes[0], true); seconds(2); }
  } else {
    if (chance(0.5) && (says || !nodes[1].has)) nodes[0].value = far;
    if (nodes[1].has) sync(nodes[0]); // that one of two runs has to be known: the other one could confirm the "off"
    seconds(1);
    if (how === 'stop') call('POST /api/projects/:id/stop', P);
    else press(0);
    log.push(how);
  }
  if (how === 'press') for (let i = 0; i < 6; i++) {
    const was = project().sim.enabled;
    if (chance(0.4)) { live(was); log.push(`live ${was}`); }
    if (chance(0.4)) log.push(`design ${quietly(() => design(project().channels.length ? [] : [motor]))}`);
    if (chance(0.4)) for (const c of nodes) sync(c, true);
    if (chance(0.2)) { press(0); log.push('off again'); }
    seconds(chance(0.2) ? 400 : 3);
  }
  // Nobody touches anything any more. What was told is lost less and less.
  for (let i = 0; i < 14; i++) { for (const c of nodes) sync(c, i < 6); seconds(3); }
  const left = nodes.filter((c) => c.has && c.value && (how !== 'limit' || c === nodes[0]));
  assert.deepEqual(left.map((c) => c.node.id), [], `run ${seed}, ${how}, reported: ${says}\n${log.join('\n')}`);
  return how;
}

test(`${RUNS} random runs: nothing goes on running after an "off", a limit or the emergency stop`, () => {
  const done = {};
  for (let i = FIRST; i < FIRST + RUNS; i++) { const how = play(i); for (const { id, channels } of col.projects.all()) call('DELETE /api/projects/:id', { id }, { accepted: channels.map((c) => c.key) }); done[how] = (done[how] || 0) + 1; }
  assert.ok(done.press && done.stop && done.limit, JSON.stringify(done));
});
