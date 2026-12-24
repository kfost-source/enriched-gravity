// SPDX-License-Identifier: AGPL-3.0-or-later
// Adding a sensor or an output by hand: one at a time, onto the design as it is now.
// Runs in this process, with its own temporary database.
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
const { registerChannels } = await import('../server/channels.js');
const { registerAutomation } = await import('../server/automation.js');
const { commandWaits, ingestOld, latest, queueCommand, registerTelemetry, startTelemetry } = await import('../server/telemetry.js');

after(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const routes = new Map(), opts = new Map();
const on = (method, pattern, o, handler) => { routes.set(`${method} ${pattern}`, handler); opts.set(`${method} ${pattern}`, o); };
for (const register of [registerProjects, registerChannels, registerAutomation, registerTelemetry]) register(on);
const call = (key, params, body = {}) => routes.get(key)({ params, body, session: { sudoUntil: Infinity }, ip: '' });
const create = (start) => call('POST /api/projects', {}, { name: 'Bench', tier: 1, ...(start && { start }) }).project;
const add = (id, channel, revision = col.projects.get(id).revision) => call('POST /api/projects/:id/channels', { id }, { revision, channel });
const level = { key: 'tank_level', label: 'Tank level', kind: 'sensor', unit: '%', min: 0, max: 100, usual: 60, warnLow: 20 };
const pump = { key: 'pump', label: 'Pump', kind: 'actuator', type: 'boolean' };
const design = (id, channels) => call('PUT /api/projects/:id/design', { id }, { channels });
const live = (id, enabled) => call('PATCH /api/projects/:id', { id }, { sim: enabled });

test('only a signed-in browser may add', () => {
  assert.equal(opts.get('POST /api/projects/:id/channels').auth, 'session');
});

test('a sensor and an output are added to what is there, and written down', () => {
  const { id } = create();
  const { project, key } = add(id, level);
  assert.equal(key, 'tank_level');
  assert.equal(project.revision, 2);
  const [made] = project.channelDefs;
  assert.deepEqual([made.label, made.unit, made.min, made.max, made.warnLow, made.warnHigh], ['Tank level', '%', 0, 100, 20, undefined]);
  assert.deepEqual(made.sim, { model: 'noise', base: 60, amplitude: 2 });
  assert.deepEqual(add(id, pump).project.channelDefs.map((c) => c.key), ['tank_level', 'pump']);
  assert.match(auditTail()[0].detail, /output "Pump" \(pump\) added/);
});

test('a page that shows an older design changes nothing', () => {
  const { id } = create();
  add(id, level);
  for (const revision of [1, undefined, '2', 3]) assert.throws(() => add(id, pump, revision === undefined ? null : revision), { code: 'design_changed' });
  assert.equal(col.projects.get(id).channels.length, 1);
});

test('an output starts at its "off" value, whatever its range, and nothing is sent', () => {
  for (const [min, max, off] of [[-100, 100, 0], [20, 80, 20], [-50, -10, -10], [0, 255, 0]]) {
    const { id } = create();
    const { project } = add(id, { key: 'motor', label: 'Motor', kind: 'actuator', type: 'number', min, max, step: 1 });
    assert.equal(project.channelDefs[0].initial, off);
    assert.equal(project.safe.motor, off);
  }
  const odd = add(create().id, { key: 'motor', label: 'Motor', kind: 'actuator', type: 'number', min: 20.5, max: 80, step: 1 });
  assert.equal(odd.project.channelDefs[0].precision, 1, 'shows the value it has');
  const { id } = create();
  live(id, false);
  add(id, pump);
  assert.equal(commandWaits(id, 'pump'), false);
  assert.equal(latest(id).pump, undefined, 'nobody claims a value that no controller reported');
});

test('adding leaves what runs in Simulation as it is', async () => {
  const { id } = create();
  add(id, pump);
  queueCommand(col.projects.get(id), 'pump', 1, 'owner');
  add(id, level);
  startTelemetry();
  const { t } = latest(id).pump;
  for (let i = 0; i < 100 && !(latest(id).tank_level && latest(id).pump.t > t); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(latest(id).pump.v, 1);
  assert.ok(Math.abs(latest(id).tank_level.v - 60) < 10);
});

test('a key that had a history is refused, also when only the hub remembers it', () => {
  const { id } = create();
  design(id, [{ key: 'old', kind: 'sensor' }]);
  db.prepare('INSERT INTO samples (project, channel, ts, value) VALUES (?, ?, ?, ?)').run(id, 'old', 1, 5);
  assert.throws(() => add(id, { ...level, key: 'old' }), { code: 'key_used' }, 'in use');
  design(id, []);
  assert.throws(() => add(id, { ...level, key: 'old' }), (e) => e.code === 'key_used' && /earlier/.test(e.message));
  add(id, pump);
  live(id, false);
  queueCommand(col.projects.get(id), 'pump', 0, 'owner');
  design(id, []);
  assert.throws(() => add(id, pump), (e) => e.code === 'key_used' && /earlier/.test(e.message));
  add(id, { ...pump, key: 'pump_2' });

  // Readings of unknown age are not in the history, but the last one is still there.
  add(id, { ...level, key: 'cellar' });
  assert.equal(ingestOld(col.projects.get(id), { cellar: { v: 7, t: null } }), 1);
  design(id, []);
  assert.throws(() => add(id, { ...level, key: 'cellar' }), (e) => e.code === 'key_used' && /earlier/.test(e.message));
});

test('what an earlier output left for the other data source, or a schedule, is not taken over', () => {
  const { id } = create();
  live(id, false);
  add(id, pump);
  queueCommand(col.projects.get(id), 'pump', 1, 'owner', '', null, { source: 'live hardware' });
  queueCommand(col.projects.get(id), 'pump', 0, 'owner');
  design(id, []);
  live(id, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM samples WHERE project = ? AND channel = ?').get(id, 'pump').n, 0);
  live(id, false);
  live(id, true);
  assert.equal(commandWaits(id, 'pump'), false, 'only the running times are left');
  assert.throws(() => add(id, pump), (e) => e.code === 'key_used' && /earlier/.test(e.message));

  const other = create().id;
  add(other, pump);
  const { doc, base } = call('GET /api/projects/:id/automation', { id: other });
  const program = { id: 'old', name: 'Old', output: 'pump', on: true, value: 1, type: 'schedule', days: [1], from: '06:00', to: '22:00', everySec: 3600, forSec: 600 };
  call('PUT /api/projects/:id/automation', { id: other }, { base, doc: { ...doc, programs: [program] } });
  design(other, []);
  assert.throws(() => add(other, pump), { code: 'key_used' });

  // A rule that is kept names its sensor, and nothing else remembers that one.
  const third = create().id;
  add(third, pump);
  add(third, level);
  const a = call('GET /api/projects/:id/automation', { id: third });
  const rule = { id: 'r', name: 'Drain', output: 'pump', on: true, value: 1, type: 'rule', sensor: 'tank_level', when: 'above', start: 80, stop: 70 };
  const saved = call('PUT /api/projects/:id/automation', { id: third }, { base: a.base, doc: { ...a.doc, programs: [rule] } });
  db.prepare('DELETE FROM samples WHERE project = ?').run(third);
  design(third, col.projects.get(third).channels.filter((c) => c.key === 'pump'));
  const { doc: kept } = call('PUT /api/projects/:id/automation', { id: third }, { base: saved.base, doc: { ...saved.doc, sensors: {} } });
  assert.deepEqual([kept.sensors, kept.programs[0].sensor], [{}, 'tank_level']);
  assert.throws(() => add(third, level), { code: 'key_used' });
});

test('the "off" of an earlier output and the equipment of an earlier sensor stay their own', () => {
  const { id } = create(), motor = { key: 'motor', label: 'Motor', kind: 'actuator', type: 'number', min: 20, max: 80, step: 1 };
  live(id, false);
  col.projects.update(id, { hadController: true });
  add(id, motor);
  design(id, []);
  assert.throws(() => add(id, { ...motor, min: 0, max: 100 }), { code: 'key_used' }, 'its "off" was 20');

  const other = create().id;
  add(other, level);
  col.links.put('l1', { id: 'l1', projectId: other, name: 'Station', connector: 'web', fields: [{ name: 'level', type: 'number', channel: 'tank_level' }] });
  design(other, []);
  assert.throws(() => add(other, level), { code: 'key_used' }, 'its equipment would go on into the new one');
  assert.equal(add(create().id, level).key, 'tank_level', 'other projects have their own keys');
});

test('no output is added during an emergency stop, but a sensor is', () => {
  const { id } = create();
  add(id, pump);
  call('POST /api/projects/:id/stop', { id }, {});
  assert.throws(() => add(id, { ...pump, key: 'fan', label: 'Fan' }), (e) => e.code === 'design_conflict' && /emergency stop/.test(e.message));
  add(id, level);
});

test('a project of a machine keeps the devices of the machine', () => {
  const machine = col.projects.all().find((p) => p.channels.some((c) => c.sim?.model === 'machine')) ?? create('ndm-v3');
  assert.throws(() => add(machine.id, level), { code: 'from_machine' });
});

test('what makes no sense is refused in words', () => {
  const { id } = create();
  const bad = [
    [{ ...level, label: '  ' }, /name/], [{ ...level, max: 0 }, /highest/i], [{ ...level, min: undefined }, /highest/i], [{ ...level, usual: 101 }, /usual/i], [{ ...level, usual: '5' }, /usual/i],
    [{ ...level, warnLow: 50, warnHigh: 50 }, /lower/], [{ ...level, warnHigh: 200 }, /warning/i], [{ ...level, sim: { model: 'machine' } }, /cannot be set/], [{ ...level, initial: 5 }, /cannot be set/],
    [{ ...level, key: 'Tank' }, /key/], [{ ...level, key: 'constructor' }, /reserved/], [{ ...pump, warnLow: 1 }, /warnings/], [{ ...level, type: 'boolean', usual: 1 }, /warnings/], [{ ...pump, type: 'number', min: 0, max: 1, step: 1e-9 }, /step/i], [{ ...pump, type: 'number', min: 0, max: 10, step: 20 }, /step/i], [{ ...level, kind: 'motor' }, /./], [null, /what to add/], [[], /what to add/],
  ];
  for (const [channel, words] of bad) assert.throws(() => add(id, channel), (e) => e.status === 400 && words.test(e.message), JSON.stringify(channel));
  assert.equal(col.projects.get(id).channels.length, 0);
});

test('a full project says so', () => {
  const { id } = create();
  design(id, Array.from({ length: 80 }, (_, i) => ({ key: `s${i}`, kind: 'sensor' })));
  assert.throws(() => add(id, level), { code: 'too_many_channels' });
});
