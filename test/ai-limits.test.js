// SPDX-License-Identifier: AGPL-3.0-or-later
// While AI control is on, an AI connection may use the outputs the owner allowed, within
// their limits, but never change those limits. Runs in this process; every project here is simulated.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-test-'));
process.env.EG_DATA_DIR = dataDir;
process.env.EG_ORIGIN = '';
const { col, db, auditTail } = await import('../server/store.js');
const { registerProjects } = await import('../server/projects.js');
const { registerMcp } = await import('../server/mcp.js');
const { registerTelemetry } = await import('../server/telemetry.js');
const S = await import('../server/security.js');
const { sha256 } = S;

after(() => {
  db.close(); // Windows cannot delete an open database
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const routes = new Map();
const add = (method, pattern, { before }, handler) => routes.set(`${method} ${pattern}`, (ctx) => {
  before?.(ctx);
  return handler(ctx);
});
registerProjects(add);
registerMcp(add);
registerTelemetry(add);

const secret = 'eg_' + 'simulated'.repeat(5);
// Named "owner" on purpose: a connection's name must not earn it the owner's rights.
col.tokens.put('t_1', { id: 't_1', name: 'owner', hash: sha256(secret), scopes: ['read', 'design', 'control'] });
/** What an AI connection sees: the tool's text, or an error starting with its code. */
function ai(name, args) {
  const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
  const { result } = routes.get('POST /mcp')({ body, ip: '', req: { headers: { authorization: `Bearer ${secret}` } } });
  return result.isError ? `error ${result.content[0].text}` : 'ok';
}
const owner = (key, params, body) => routes.get(key)({ params, body, session: { sudoUntil: Infinity }, ip: '' });

const pump = { key: 'pump', kind: 'actuator', min: 10, max: 40 };
const light = { key: 'light', kind: 'actuator', type: 'boolean' };
const level = { key: 'level', kind: 'sensor', max: 100 };
const outputs = [pump, light, level];
function project({ aiControl = true, sim = true } = {}) {
  const { id } = owner('POST /api/projects', {}, { name: 'Tank', tier: 1 }).project;
  owner('PUT /api/projects/:id/design', { id }, { channels: outputs });
  owner('PATCH /api/projects/:id', { id }, { aiControl, sim });
  return { id, set: (...channels) => ai('set_channels', { project_id: id, revision: col.projects.get(id).revision, channels }), send: (channel, value) => ai('send_command', { project_id: id, channel, value, source: sim ? 'simulation' : 'live hardware' }) };
}

test('an AI connection cannot widen a limit and then use it', () => {
  const p = project();
  assert.match(p.send('pump', 90), /^error out_of_range/);
  const before = structuredClone(col.projects.get(p.id));
  assert.match(p.set({ ...pump, max: 100 }, light, level), /^error output_limits: .*pump/);
  assert.match(p.send('pump', 90), /^error out_of_range/);
  assert.deepEqual(col.projects.get(p.id), before, 'nothing changed');
  assert.equal(p.send('pump', 30), 'ok', 'the allowed range still works');
});

test('every other way to change what an output allows is refused too', () => {
  const p = project();
  const refused = /^error output_limits/;
  assert.match(p.set({ ...pump, min: 0 }, light, level), refused, 'lower minimum');
  assert.match(p.set(pump, { ...light, type: 'number', min: 0, max: 1 }, level), refused, 'on/off to variable');
  assert.match(p.set(...outputs, { key: 'heater', kind: 'actuator' }), refused, 'a new output');
  assert.match(p.set(pump, light, { ...level, kind: 'actuator' }), refused, 'a sensor turned into an output');
  assert.match(p.set(light, level), refused, 'a removed output');
  assert.match(p.set({ ...pump, kind: 'sensor' }, light, level), refused, 'an output turned into a sensor');
});

test("an agent cannot take away the owner's way to switch an output off", () => {
  const p = project();
  const stop = () => owner('POST /api/projects/:id/commands', { id: p.id }, { channel: 'pump', value: 10 }).status;
  assert.equal(p.send('pump', 40), 'ok');
  assert.match(p.set({ ...pump, min: 39 }, light, level), /^error output_limits/);
  assert.match(p.set(light, level), /^error output_limits/);
  assert.equal(stop(), 'acked');
});

test('a queued command is dropped if the owner has since ruled it out', () => {
  const sync = (project) => {
    const node = { id: `n_${project}`, projectId: project, name: 'Simulated node' };
    if (!col.nodes.get(node.id)) col.nodes.put(node.id, { ...node, key: S.seal('k', `node:${node.id}`) });
    const raw = Buffer.from('{"values":{}}');
    const [ts, nonce] = [String(Date.now()), S.rid(12)];
    const sig = S.hmacHex('k', `v1:${node.id}:${ts}:${nonce}:${sha256(raw)}`);
    let reply;
    const res = { writeHead: () => {}, end: (text) => (reply = JSON.parse(text)) };
    routes.get('POST /api/node/v1/sync')({ req: { headers: { 'x-eg-node': node.id, 'x-eg-timestamp': ts, 'x-eg-nonce': nonce, 'x-eg-signature': sig } }, res, raw, body: JSON.parse(raw) });
    return reply.commands.map((c) => [c.channel, c.value]);
  };
  const design = (id, ...channels) => owner('PUT /api/projects/:id/design', { id }, { channels });
  const byOwner = (id, value) => owner('POST /api/projects/:id/commands', { id }, { channel: 'pump', value, source: 'live hardware' });
  const live = () => {
    const p = project({ sim: false });
    assert.equal(p.send('pump', 40), 'ok');
    return p;
  };
  assert.deepEqual(sync(live().id), [['pump', 40]], 'normally it is delivered');

  let p = live();
  design(p.id, { ...pump, max: 20 });
  assert.deepEqual(sync(p.id), [], 'the limit was lowered');
  p = live();
  design(p.id, light);
  assert.deepEqual(sync(p.id), [], 'the output was removed');
  p = live();
  design(p.id, { ...pump, kind: 'sensor' });
  assert.deepEqual(sync(p.id), [], 'it is no longer an output');
  p = live();
  owner('PATCH /api/projects/:id', { id: p.id }, { aiControl: false });
  assert.deepEqual(sync(p.id), [], 'AI control was switched off');
  byOwner(p.id, 25);
  assert.deepEqual(sync(p.id), [['pump', 25]], "the owner's own commands still go through");
});

test('live projects are protected as well', () => {
  assert.match(project({ sim: false }).set({ ...pump, max: 100 }, light, level), /^error output_limits/);
});

test('an output keeps the name, unit and step that the owner knows', () => {
  const named = { ...pump, label: 'Main pump', unit: 'L/min', step: 5 }, off = { sim: true, aiControl: false };
  for (const how of [{ sim: true }, { sim: false }, { sim: false, aiControl: false }]) {
    const p = project(off);
    assert.equal(p.set(named, light, level), 'ok', 'free to design in Simulation, with AI control off');
    const { takenAwayPrint: seen } = owner('GET /api/projects/:id', { id: p.id }).project;
    owner('PATCH /api/projects/:id', { id: p.id }, { aiControl: true, ...how, seen });
    for (const change of [{ label: 'Fan' }, { label: undefined }, { unit: '%' }, { step: 30 }, { step: undefined }, { precision: 0 }]) {
      assert.match(p.set({ ...named, ...change }, light, level), /^error output_limits: .*name.*pump/, JSON.stringify([how, change]));
    }
    assert.match(p.set({ ...named, label: 'light' }, { ...light, label: 'Main pump' }, level), /^error output_limits/, 'names swapped');
    assert.equal(p.set({ ...named, ...(how.sim && { group: 'Water' }) }, light, { ...level, ...(how.sim && { group: 'Water', label: 'Tank level', unit: 'cm' }) }), 'ok');
    owner('PUT /api/projects/:id/design', { id: p.id }, { channels: [{ ...named, label: 'Pump 1', unit: '%', step: 1 }, light, level] });
    assert.equal(col.projects.get(p.id).channels[0].label, 'Pump 1', 'the owner may');
  }
});

test('design work that leaves the output limits alone still goes through', () => {
  const p = project();
  assert.equal(p.set(light, { ...pump, group: 'Water' }, { ...level, max: 500 }, { key: 'ph', kind: 'sensor' }), 'ok');
  assert.equal(p.set(pump, light), 'ok', 'sensors can go');
});

test('the owner decides: directly, or by switching AI control off for a redesign', () => {
  const p = project();
  owner('PUT /api/projects/:id/design', { id: p.id }, { channels: [{ ...pump, max: 80 }] });
  assert.equal(p.send('pump', 80), 'ok');
  owner('PATCH /api/projects/:id', { id: p.id }, { aiControl: false });
  assert.equal(p.set({ ...pump, max: 100 }), 'ok');
  assert.match(p.send('pump', 100), /^error ai_control_disabled/, 'no use until the owner allows it again');
});

test('AI control cannot be switched on for limits the owner was not shown', () => {
  const p = project({ aiControl: false });
  const { revision } = col.projects.get(p.id);
  assert.equal(p.set({ ...pump, max: 100 }), 'ok');
  const enable = (r) => owner('PATCH /api/projects/:id', { id: p.id }, { aiControl: true, revision: r });
  assert.throws(() => enable(revision), { code: 'design_changed' });
  assert.equal(col.projects.get(p.id).aiControl, false);
  assert.equal(enable(col.projects.get(p.id).revision).project.aiControl, true);
});

test('a refused attempt is recorded', () => {
  const p = project();
  p.set({ ...pump, max: 100 }, light, level);
  const [last] = auditTail(1);
  assert.deepEqual([last.actor, last.action], ['ai:owner', 'output_limits_refused']);
});
