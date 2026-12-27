// SPDX-License-Identifier: AGPL-3.0-or-later
// Adding, changing and removing a sensor or an output by hand: one at a time, in the design as it is now.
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
const { addChannels, registerChannels } = await import('../server/channels.js');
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
  assert.ok(Math.abs(project.revision - Date.now()) < 60_000, 'a time, so that no number comes twice after an older copy');
  const [made] = project.channelDefs;
  assert.deepEqual([made.label, made.unit, made.min, made.max, made.warnLow, made.warnHigh], ['Tank level', '%', 0, 100, 20, undefined]);
  assert.deepEqual(made.sim, { model: 'noise', base: 60, amplitude: 2 });
  assert.deepEqual(add(id, pump).project.channelDefs.map((c) => c.key), ['tank_level', 'pump']);
  assert.match(auditTail()[0].detail, /output "Pump" \(pump\) added/);
});

test('many at once are counted in the list of changes, so that the sentence keeps its end', () => {
  const { usual, ...ready } = level, { id } = create(), made = Array.from({ length: 24 }, (_, i) => ({ ...ready, key: `k${i}_${'x'.repeat(36)}`, label: `${i} ${'y'.repeat(56)}` }));
  const what = () => db.prepare('SELECT what FROM design_changes WHERE project = ? ORDER BY id DESC').get(id).what;
  addChannels(col.projects.get(id), made, '');
  assert.match(what(), /^sensor "0 y+" \(k0_x+\), sensor "1 y+" \(k1_x+\) and 22 more added$/);
  assert.match(auditTail()[0].detail, /and 22 more added$/);
  addChannels(col.projects.get(id), [pump, { ...pump, key: 'fan', label: 'Fan' }, { ...ready, key: 'ph', label: 'pH' }], '');
  assert.equal(what(), 'output "Pump" (pump), output "Fan" (fan), sensor "pH" (ph) added');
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
    [{ ...level, key: 'Tank' }, /key/], [{ ...level, key: 'constructor' }, /reserved/], [{ ...pump, warnLow: 1 }, /warnings/], [{ ...level, type: 'boolean', usual: 7 }, /on or off/], [{ ...level, warnAfterSec: 60 }, /on\/off/], [{ ...level, type: 'boolean', warnLow: undefined, warnAfterSec: 60 }, /needs warnHigh/], [{ ...pump, warnAfterSec: 60 }, /./], [{ ...pump, type: 'number', min: 0, max: 1, step: 1e-9 }, /step/i], [{ ...pump, type: 'number', min: 0, max: 10, step: 20 }, /step/i], [{ ...level, kind: 'motor' }, /./], [null, /what to add/], [[], /what to add/],
  ];
  for (const [channel, words] of bad) assert.throws(() => add(id, channel), (e) => e.status === 400 && words.test(e.message), JSON.stringify(channel));
  assert.equal(col.projects.get(id).channels.length, 0);
});

test('a full project says so', () => {
  const { id } = create();
  design(id, Array.from({ length: 80 }, (_, i) => ({ key: `s${i}`, kind: 'sensor' })));
  assert.throws(() => add(id, level), { code: 'too_many_channels' });
});

/* ---------- changing and removing ---------- */

const edit = (id, key, channel, revision = col.projects.get(id).revision) => call('PATCH /api/projects/:id/channels/:key', { id, key }, { revision, channel });
const remove = (id, key, revision = col.projects.get(id).revision) => call('POST /api/projects/:id/channels/:key/remove', { id, key }, { revision });
const defOf = (id, key) => col.projects.get(id).channels.find((c) => c.key === key);
const motor = { key: 'motor', label: 'Motor', kind: 'actuator', type: 'number', min: 0, max: 100, step: 5 };

test('only a signed-in browser may change or remove', () => {
  for (const r of ['PATCH /api/projects/:id/channels/:key', 'POST /api/projects/:id/channels/:key/remove']) assert.equal(opts.get(r).auth, 'session');
});

test('a sensor is changed, and what was not sent stays', () => {
  const { id } = create();
  add(id, level);
  edit(id, 'tank_level', { label: 'Main tank', max: 200, warnHigh: 180, usual: 120 });
  let c = defOf(id, 'tank_level');
  assert.deepEqual([c.label, c.unit, c.min, c.max, c.warnLow, c.warnHigh, c.sim.base], ['Main tank', '%', 0, 200, 20, 180, 120]);
  edit(id, 'tank_level', { warnLow: null, warnHigh: null });
  c = defOf(id, 'tank_level');
  assert.deepEqual([c.warnLow, c.warnHigh, c.sim.base], [undefined, undefined, 120]);
  assert.match(auditTail()[0].detail, /sensor "Main tank" \(tank_level\) changed/);
});

test('an older page, a machine, or what cannot be changed is refused', () => {
  const { id } = create();
  add(id, level);
  add(id, pump);
  assert.throws(() => edit(id, 'pump', { label: 'x' }, 2), { code: 'design_changed' });
  assert.throws(() => remove(id, 'pump', 2), { code: 'design_changed' });
  assert.throws(() => edit(id, 'nope', { label: 'x' }), { code: 'unknown_channel' });
  const bad = [['tank_level', { key: 'other' }], ['tank_level', { kind: 'actuator' }], ['tank_level', { type: 'boolean' }], ['tank_level', { sim: {} }], ['tank_level', { label: '' }], ['tank_level', { max: 0 }], ['tank_level', { max: null }],
    ['tank_level', { max: 50 }], ['tank_level', { max: 10, usual: 5 }], ['tank_level', { usual: 101 }], ['tank_level', { warnHigh: 10 }], ['tank_level', null], ['pump', { max: 5 }], ['pump', { warnLow: 1 }], ['pump', { usual: 1 }]];
  for (const [key, change] of bad) assert.throws(() => edit(id, key, change), { code: 'bad_channel' }, JSON.stringify(change));
  assert.equal(defOf(id, 'tank_level').max, 100);
  const machine = col.projects.all().find((p) => p.channels.some((c) => c.sim?.model === 'machine'));
  assert.throws(() => remove(machine.id, machine.channels[0].key), { code: 'from_machine' });
});

test('in Simulation, the range of an output changes only while it is off, and it stays off', () => {
  const { id } = create();
  add(id, motor);
  queueCommand(col.projects.get(id), 'motor', 50, 'owner');
  assert.throws(() => edit(id, 'motor', { min: 20 }), { code: 'output_not_off' });
  assert.throws(() => remove(id, 'motor'), { code: 'output_not_off' });
  edit(id, 'motor', { label: 'Main motor' }); // a name may change while it runs
  assert.equal(latest(id).motor.v, 50);
  queueCommand(col.projects.get(id), 'motor', 0, 'owner');
  edit(id, 'motor', { min: 20, max: 80.5 });
  assert.equal(latest(id).motor.v, 20, 'off is 20 now');
  assert.deepEqual([defOf(id, 'motor').initial, defOf(id, 'motor').precision], [20, 1]);
  remove(id, 'motor');
  assert.equal(col.projects.get(id).channels.length, 0);
  assert.throws(() => add(id, motor), { code: 'key_used' });
});

test('an on/off sensor warns in the state that is chosen, by hand and in a design', () => {
  const { id } = create(), get = (key) => col.projects.get(id).channels.find((c) => c.key === key);
  const limits = () => { const { warnLow, warnHigh, warnAfterSec } = get('door'); return [warnLow, warnHigh, warnAfterSec]; };
  add(id, { key: 'door', label: 'Door', kind: 'sensor', type: 'boolean', warnLow: 1, warnAfterSec: 600 });
  assert.deepEqual([...limits(), get('door').sim.value], [0.5, undefined, 600, 1], 'its usual state is the one that does not warn');
  edit(id, 'door', { warnLow: null, warnHigh: 1 });
  assert.deepEqual(limits(), [undefined, 0.5, 600]);
  for (const bad of [5, 86401, 'x']) assert.throws(() => edit(id, 'door', { warnAfterSec: bad }), { status: 400 });
  edit(id, 'door', { warnHigh: null });
  assert.deepEqual(limits(), [undefined, undefined, undefined], 'no warning, no time');
  edit(id, 'door', { warnAfterSec: 60 });
  assert.deepEqual(limits(), [undefined, undefined, undefined]);
  // As a design, and the same one again after it was exported and imported.
  design(id, [{ key: 'leak', label: 'Leak', kind: 'sensor', type: 'boolean', warnHigh: 0, warnAfterSec: 30, labels: ['Dry', 'Wet'] }]);
  const leak = structuredClone(get('leak'));
  assert.deepEqual([leak.warnHigh, leak.warnAfterSec], [0.5, 30]);
  design(id, JSON.parse(JSON.stringify(col.projects.get(id).channels)));
  assert.deepEqual(get('leak'), leak);
  design(id, [{ key: 'a', label: 'A', kind: 'sensor', type: 'boolean', warnLow: 0, warnHigh: 1 }, { ...pump, warnHigh: 1 }]);
  assert.deepEqual([get('a').warnLow, get('a').warnHigh, get('pump').warnHigh], [undefined, undefined, 1], 'a range is no warning, and an output has none');
  assert.throws(() => design(id, [{ key: 'x', label: 'X', kind: 'sensor', warnHigh: 5, warnAfterSec: 30 }]), { status: 400 });
});

test('a cleared usual value or group is the ordinary one again', () => {
  const { id } = create();
  add(id, { ...level, group: 'Tanks' });
  edit(id, 'tank_level', { usual: null, group: null });
  assert.deepEqual([defOf(id, 'tank_level').sim.base, defOf(id, 'tank_level').group], [50, 'Sensors']);
});

test('removing keeps the history, and says what still needs it', () => {
  const { id } = create();
  add(id, level);
  add(id, pump);
  queueCommand(col.projects.get(id), 'pump', 0, 'owner');
  const samples = () => db.prepare('SELECT COUNT(*) AS n FROM samples WHERE project = ? AND channel = ?').get(id, 'pump').n;
  const before = samples();
  assert.ok(before > 0);
  const saveDoc = (more) => { const { doc, base } = call('GET /api/projects/:id/automation', { id }); return call('PUT /api/projects/:id/automation', { id }, { base, doc: { ...doc, ...more } }); };
  saveDoc({ programs: [{ id: 'r', name: 'Drain', output: 'pump', on: true, value: 1, type: 'rule', sensor: 'tank_level', when: 'above', start: 80, stop: 70 }] });
  for (const key of ['pump', 'tank_level']) assert.throws(() => remove(id, key), (e) => e.code === 'channel_used' && /Drain/.test(e.message));
  saveDoc({ programs: [], limits: { pump: { maxOnSec: 60 } } });
  assert.throws(() => remove(id, 'pump'), { code: 'design_conflict' });
  saveDoc({ limits: {} });
  remove(id, 'pump');
  assert.equal(samples(), before);
  assert.equal(latest(id).pump, undefined);
  design(id, [{ key: 'tank_level', kind: 'sensor' }, { key: 'copy', label: 'Copy', kind: 'sensor', sim: { model: 'follow', source: 'tank_level' } }]);
  assert.throws(() => remove(id, 'tank_level'), (e) => e.code === 'channel_used' && /Copy/.test(e.message));
});

test('nothing is changed or removed during an emergency stop, but a sensor may', () => {
  const { id } = create();
  add(id, level);
  add(id, pump);
  call('POST /api/projects/:id/stop', { id }, {});
  assert.throws(() => remove(id, 'pump'), (e) => e.code === 'output_not_off' && /emergency stop/.test(e.message));
  remove(id, 'tank_level');
});

test('a failed save changes nothing', () => {
  const { id } = create();
  add(id, motor);
  queueCommand(col.projects.get(id), 'motor', 0, 'owner');
  const before = structuredClone(col.projects.get(id));
  db.exec("CREATE TEMP TRIGGER broken BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'simulated disk error'); END");
  try {
    for (const run of [() => edit(id, 'motor', { max: 50 }), () => remove(id, 'motor')]) assert.throws(run, /simulated disk error/);
  } finally {
    db.exec('DROP TRIGGER broken');
  }
  assert.deepEqual(col.projects.get(id), before);
});

test('the states of an on/off sensor have names, which change nothing else', () => {
  const { id } = create(), revision = () => col.projects.get(id).revision;
  const patch = (key, channel) => call('PATCH /api/projects/:id/channels/:key', { id, key }, { revision: revision(), channel }).project.channelDefs.find((c) => c.key === key);
  add(id, { key: 'door', label: 'Door', kind: 'sensor', type: 'boolean', labels: ['Closed', 'Open'], warnHigh: 0.5 }); add(id, level); add(id, pump);
  const was = col.projects.get(id).channels[0];
  assert.deepEqual(was.labels, ['Closed', 'Open']);
  assert.deepEqual(patch('door', { labels: ['Shut', 'Open'] }), { ...was, labels: ['Shut', 'Open'] });
  assert.equal(patch('door', { warnAfterSec: 60, warnHigh: 0.5, warnLow: null }).labels[0], 'Shut', 'they stay when something else changes');
  assert.ok(!('labels' in patch('door', { labels: null })));
  for (const [key, labels] of [['door', ['Open']], ['door', 'x'], ['door', ['', 'Open']], ['pump', ['Off', 'On']], ['tank_level', ['Low', 'High']]]) assert.throws(() => patch(key, { labels }), { code: 'bad_channel' }, `${key} ${labels}`);
  assert.throws(() => add(id, { ...pump, key: 'fan', labels: ['Off', 'On'] }), { code: 'bad_channel' });
});

test('a number is shown as the owner chooses, and nothing but that changes', () => {
  const { id } = create(), revision = () => col.projects.get(id).revision;
  const patch = (key, channel) => call('PATCH /api/projects/:id/channels/:key', { id, key }, { revision: revision(), channel }).project.channelDefs.find((c) => c.key === key);
  add(id, { ...level, widget: 'level', precision: 3 }); add(id, { ...level, key: 'flow', label: 'Flow' }); add(id, pump); add(id, { key: 'door', label: 'Door', kind: 'sensor', type: 'boolean' });
  const [was, plain] = col.projects.get(id).channels;
  assert.deepEqual([was.widget, was.precision, plain.widget, plain.precision], ['level', 3, 'gauge', 1]);
  assert.deepEqual(patch('tank_level', { widget: 'stat', precision: 0 }), { ...was, widget: 'stat', precision: 0 });
  assert.equal(patch('tank_level', { warnLow: 20.25 }).warnLow, 20.25, 'a limit keeps its decimals');
  ingestOld(col.projects.get(id), { tank_level: { v: 21.4567, t: null } });
  assert.equal(latest(id).tank_level.v, 21.4567);
  for (const [key, channel] of [['tank_level', { widget: 'slider' }], ['tank_level', { widget: null }], ['tank_level', { precision: 5 }], ['tank_level', { precision: '1' }], ['pump', { widget: 'toggle' }], ['door', { precision: 1 }]]) assert.throws(() => patch(key, channel), { code: 'bad_channel' }, `${key} ${JSON.stringify(channel)}`);
});

test('the dashboard is arranged in one step: order, groups, and what is hidden', async () => {
  const { id } = create(), key = 'POST /api/projects/:id/arrange';
  add(id, level); add(id, pump); add(id, { ...level, key: 'flow', label: 'Flow', warnLow: undefined });
  const revision = () => col.projects.get(id).revision, all = (...keys) => keys.map((k) => ({ key: k, group: k === 'pump' ? 'Water' : 'Yard' }));
  const arrange = (order, hidden, r = revision()) => call(key, { id }, { revision: r, order, hidden });
  assert.equal(opts.get(key).auth, 'session');
  const before = revision(), { project, change } = arrange(all('flow', 'pump', 'tank_level'), ['flow']);
  assert.deepEqual([project.channelDefs.map((c) => `${c.group}/${c.key}`), project.hidden], [['Yard/flow', 'Water/pump', 'Yard/tank_level'], ['flow']]);
  assert.equal(project.channelDefs[2].warnLow, 20, 'nothing else changes');
  assert.ok(change, 'it can be undone');
  assert.throws(() => arrange(all('flow', 'pump', 'tank_level'), [], before), { code: 'design_changed' });
  for (const bad of [null, all('flow', 'pump'), all('flow', 'flow', 'pump'), all('flow', 'pump', 'other'), [...all('flow', 'pump'), { key: 'tank_level', group: ' ' }], [...all('flow', 'pump'), null]]) assert.throws(() => arrange(bad, []), { code: 'bad_order' });
  for (const bad of [null, ['other'], ['flow', 'pump', 'flow', 'pump']]) assert.throws(() => arrange(all('flow', 'pump', 'tank_level'), bad), { code: 'bad_order' });

  // Only hiding is no change of the design, so no list of an AI becomes too old by it.
  const r = revision(), only = arrange(all('flow', 'pump', 'tank_level'), ['pump', 'pump']);
  assert.deepEqual([only.project.hidden, only.change, revision()], [['pump'], undefined, r]);
  arrange(all('flow', 'pump', 'tank_level'), []);
  // An output that is on is not hidden, and one that is hidden already may be on: the dashboard shows it then.
  queueCommand(col.projects.get(id), 'pump', 1, 'owner');
  assert.throws(() => arrange(all('flow', 'pump', 'tank_level'), ['pump']), { code: 'output_not_off' });
  assert.deepEqual(col.projects.get(id).hidden, []);
  call('POST /api/projects/:id/channels/:key/remove', { id, key: 'flow' }, { revision: revision() });
});
