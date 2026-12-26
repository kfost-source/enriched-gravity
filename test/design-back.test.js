// SPDX-License-Identifier: AGPL-3.0-or-later
// Going back to an earlier design, and "Undo". Runs in this process, with its own temporary database.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-test-'));
process.env.EG_DATA_DIR = dataDir;
process.env.EG_ORIGIN = '';
const { col, db, auditTail } = await import('../server/store.js');
const { applyDesign, registerProjects, summary, view } = await import('../server/projects.js');
const { registerChannels } = await import('../server/channels.js');
const { registerDesignBack } = await import('../server/design-back.js');
const { KEEP } = await import('../server/design-history.js');
const { registerAutomation } = await import('../server/automation.js');
const { hubClock } = await import('../server/clock.js');
const { watch } = await import('../server/alerts.js');
const { latest, queueCommand, registerTelemetry, startTelemetry } = await import('../server/telemetry.js');

after(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const routes = new Map(), opts = new Map();
const on = (method, pattern, o, handler) => { routes.set(`${method} ${pattern}`, handler); opts.set(`${method} ${pattern}`, o); };
for (const register of [registerProjects, registerChannels, registerDesignBack, registerAutomation, registerTelemetry]) register(on);
const call = (key, params, body = {}) => routes.get(key)({ params, body, session: { sudoUntil: Infinity }, ip: '' });
const CH = '/api/projects/:id/channels', BACK = '/api/projects/:id/changes';
const create = (start) => call('POST /api/projects', {}, { name: 'Bench', tier: 1, ...(start && { start }) }).project;
const rev = (id) => col.projects.get(id).revision;
const add = (id, channel) => call(`POST ${CH}`, { id }, { revision: rev(id), channel }).change;
const edit = (id, key, channel) => call(`PATCH ${CH}/:key`, { id, key }, { revision: rev(id), channel }).change;
const remove = (id, key) => call(`POST ${CH}/:key/remove`, { id, key }, { revision: rev(id) }).change;
const design = (id, d) => call('PUT /api/projects/:id/design', { id }, d);
const ai = (id, d) => applyDesign(col.projects.get(id), d, 'ai:Claude', '', rev(id));
const live = (id, enabled) => call('PATCH /api/projects/:id', { id }, { sim: enabled });
const list = (id) => call(`GET ${BACK}`, { id }).changes;
const ask = (id, change) => call(`GET ${BACK}/:change`, { id, change: String(change) });
const back = (id, change, revision = rev(id)) => call(`POST ${BACK}/:change/back`, { id, change: String(change) }, { revision });
const keys = (id) => col.projects.get(id).channels.map((c) => c.key);
const defOf = (id, key) => col.projects.get(id).channels.find((c) => c.key === key);
const state = (id) => { const { channels, scene, guide } = col.projects.get(id); return JSON.stringify({ channels, scene, guide }); };
const level = { key: 'level', label: 'Tank level', kind: 'sensor', unit: '%', min: 0, max: 100, usual: 60, warnLow: 20 };
const { usual: _, ...plain } = level; // as a whole design has it
const pump = { key: 'pump', label: 'Pump', kind: 'actuator', type: 'boolean' };
const motor = { key: 'motor', label: 'Motor', kind: 'actuator', type: 'number', min: 0, max: 100, step: 1 };
const step = (id, title = id) => ({ id, title });
const connected = (id, more) => col.nodes.put(`n_${id}`, { id: `n_${id}`, projectId: id, name: 'Board', key: '', created: 1, lastSeen: Date.now(), channels: ['pump', 'motor'], ...more });
const automation = (id, doc) => { const a = call('GET /api/projects/:id/automation', { id }); return call('PUT /api/projects/:id/automation', { id }, { base: a.base, doc: { ...a.doc, ...doc } }); };

test('only a signed-in browser sees earlier designs or goes back, and an AI connection gets no trace of them', () => {
  for (const [route, o] of opts) if (route.includes('/changes')) assert.equal(o.auth, 'session', route);
  assert.equal([...opts.keys()].filter((r) => r.includes('/changes')).length, 3);
  const { id } = create(), p = col.projects.get(id);
  add(id, { ...level, label: 'Very private' });
  remove(id, 'level');
  const seen = JSON.stringify([ai(id, { guide: { steps: [step('a')] } }), view(p), summary(p)]);
  assert.doesNotMatch(seen, /private|change"/i);
  const mcp = fs.readFileSync(new URL('../server/mcp.js', import.meta.url), 'utf8');
  assert.doesNotMatch(mcp, /design_changes|design-history|design-back/);
});

test('adding, changing and removing by hand can be undone, and so can that', () => {
  const { id } = create(), empty = state(id), a = add(id, level), one = state(id);
  const b = edit(id, 'level', { label: 'Main tank', unit: 'cm', max: 200 }), two = state(id);
  assert.equal(back(id, b).project.revision, rev(id));
  assert.equal(state(id), one, 'also its unit, because it was the same sensor all the time');
  const undone = list(id)[0];
  assert.equal(undone.what, 'Went back to before: sensor "Main tank" (level) changed');
  back(id, undone.id);
  assert.equal(state(id), two);
  assert.equal(list(id)[0].what, 'Undid going back');
  const c = remove(id, 'level');
  assert.equal(back(id, c).change, list(id)[0].id);
  assert.equal(state(id), two);
  back(id, a);
  assert.equal(state(id), empty);
  assert.match(auditTail()[0].detail, /Went back to before: sensor "Tank level" \(level\) added/);
});

test('it is done only on the design that the page showed', () => {
  const { id } = create(), a = add(id, level);
  add(id, pump);
  for (const revision of [2, null, '3']) assert.throws(() => back(id, a, revision), { code: 'design_changed' });
  assert.deepEqual(keys(id), ['level', 'pump']);
  for (const no of [a + 1000, 'x', '-1', '']) assert.throws(() => back(id, no), { code: 'change_gone' });
  const other = create().id;
  assert.throws(() => back(other, a), { code: 'change_gone' }, 'a change of another project');
});

test('the whole design comes back over several changes, and the ticks in the guide stay', () => {
  const { id } = create();
  design(id, { guide: { steps: [step('a'), step('b')] }, channels: [plain], scene: { objects: [{ id: 'box', type: 'box', position: [0, 0, 0], size: [1, 1, 1] }] } });
  const was = col.projects.get(id), objects = was.scene.objects.length, tick = (s, done) => call('POST /api/projects/:id/steps/:step', { id, step: s }, { done });
  tick('b', true);
  ai(id, { scene: { objects: [] } });
  const [first] = list(id);
  assert.deepEqual([first.actor, first.how, first.what], ['ai:Claude', 'design', 'scene (0 objects, 0 links) replaced']);
  ai(id, { guide: { steps: [step('a'), step('c')] } });
  ai(id, { channels: [plain, pump] });
  tick('a', true);
  const q = ask(id, first.id);
  assert.deepEqual([q.added, q.changed, q.removed, q.scene, q.guide, q.ai], [[], [], ['Pump'], true, true, []]);
  back(id, first.id);
  assert.equal(col.projects.get(id).scene.objects.length, objects);
  assert.deepEqual(keys(id), ['level']);
  assert.deepEqual(col.projects.get(id).guide.steps.map((s) => [s.id, s.done]), [['a', true], ['b', true]]);
});

test('a design that changes nothing is not in the list', () => {
  const { id } = create();
  add(id, level);
  const n = list(id).length;
  ai(id, { channels: structuredClone(col.projects.get(id).channels) });
  assert.equal(list(id).length, n);
});

test('in Simulation, an output that runs is not touched, and one that comes back is off', () => {
  const { id } = create(), a = add(id, motor), b = edit(id, 'motor', { max: 50 });
  startTelemetry();
  queueCommand(col.projects.get(id), 'motor', 30, 'owner');
  for (const change of [a, b]) assert.throws(() => back(id, change), { code: 'output_not_off' });
  assert.match(ask(id, b).refused, /Motor is on/);
  const c = edit(id, 'motor', { label: 'Mixer' });
  back(id, c);
  assert.equal(latest(id).motor.v, 30, 'another name does not switch it');
  queueCommand(col.projects.get(id), 'motor', 0, 'owner');
  back(id, b);
  assert.equal(defOf(id, 'motor').max, 100);
  const d = remove(id, 'motor');
  back(id, d);
  assert.equal(latest(id).motor.v, 0);
  design(id, { channels: [{ ...motor, initial: 80 }] });
  queueCommand(col.projects.get(id), 'motor', 0, 'owner');
  back(id, remove(id, 'motor'));
  assert.equal(latest(id).motor.v, 0, 'also when it would start with another value');
  assert.equal(defOf(id, 'motor').initial, 0, 'nor does the next start of the hub switch it');
});

test('an earlier design brings back no start value but "off", and always one that fits', () => {
  for (const [narrow, wide, start, after] of [[{ min: 20 }, { min: 0, max: 10 }, 0, 20], [{ max: 100 }, { max: 200 }, 150, 0]]) {
    const { id } = create();
    add(id, { ...motor, ...narrow });
    const change = edit(id, 'motor', wide);
    design(id, { channels: [{ ...defOf(id, 'motor'), initial: start }] });
    automation(id, { limits: { motor: { maxOnSec: 60 } } });
    queueCommand(col.projects.get(id), 'motor', 0, 'owner');
    back(id, change);
    assert.equal(defOf(id, 'motor').initial, after);
    add(id, pump); // refused if the design as it is saved were not valid
  }
});

/** A controller that speaks the signed protocol. */
const board = (id) => {
  const { node, key } = call('POST /api/projects/:id/nodes', { id }, { name: 'Board' });
  let n = 0;
  return { id: node.id, sync(body) {
    const raw = Buffer.from(JSON.stringify(body)), time = String(Date.now()), nonce = `nonce_${++n}_${time}`;
    const sum = crypto.createHash('sha256').update(raw).digest('hex'), signature = crypto.createHmac('sha256', key).update(`v1:${node.id}:${time}:${nonce}:${sum}`).digest('hex');
    let sent;
    const said = routes.get('POST /api/node/v1/sync')({ req: { headers: { 'x-eg-node': node.id, 'x-eg-nonce': nonce, 'x-eg-signature': signature, 'x-eg-timestamp': time } }, raw, params: {}, body: {}, res: { writeHead() {}, end(x) { sent = JSON.parse(x); } } });
    return sent ?? said;
  } };
};
const press = (id, key, value) => queueCommand(col.projects.get(id), key, value, 'owner', '', null, { source: 'live hardware' });

test('an output whose real controller still runs it neither goes nor comes back', () => {
  const { id } = create();
  live(id, false);
  const added = add(id, motor), b = board(id);
  b.sync({ values: { motor: 0 }, acks: [] });
  press(id, 'motor', 70);
  b.sync({ values: { motor: 70 }, acks: b.sync({ values: { motor: 0 }, acks: [] }).commands.map((c) => c.id) });
  assert.throws(() => back(id, added), { code: 'output_not_off' });
  live(id, true);
  ai(id, { channels: [] });
  const gone = list(id)[0].id;
  assert.throws(() => back(id, gone), { code: 'output_not_off' });
  assert.match(ask(id, gone).refused, /has not said yet/);
  col.nodes.del(b.id);
  back(id, gone);
  assert.deepEqual(keys(id), ['motor']);
});

test('an output whose "off" is still open comes back only once its controller has answered', () => {
  const { id } = create();
  live(id, false);
  add(id, motor);
  const b = board(id), told = (more) => b.sync({ values: {}, acks: [], ...more }).commands;
  b.sync({ values: { motor: 0 }, acks: [] });
  press(id, 'motor', 0);
  live(id, true);
  ai(id, { channels: [] });
  const gone = list(id)[0].id, off = () => told().map((c) => [c.channel, c.value]);
  assert.deepEqual(off(), [['motor', 0]], 'also while it is not in the design');
  assert.throws(() => back(id, gone), { code: 'output_not_off' });
  assert.match(ask(id, gone).refused, /has not said yet that the real Motor is off/);
  assert.deepEqual(off(), [['motor', 0]]);
  told({ acks: told().map((c) => c.id) });
  back(id, gone);
  assert.deepEqual(keys(id), ['motor']);
  assert.deepEqual(off(), []);
  live(id, false);
  assert.deepEqual(b.sync({ values: { motor: 0 }, acks: [] }).commands.filter((c) => c.value !== 0), []);
});

test('on live hardware, undoing works once the controller confirms "off"', () => {
  const { id } = create();
  live(id, false);
  const b = board(id);
  b.sync({ values: {}, acks: [] });
  const added = add(id, motor);
  b.sync({ values: { motor: 0 }, acks: [] });
  const wide = edit(id, 'motor', { max: 200 });
  b.sync({ values: { motor: 0 }, acks: [] });
  back(id, wide);
  assert.equal(defOf(id, 'motor').max, 100);
  b.sync({ values: { motor: 0 }, acks: [] });
  back(id, remove(id, 'motor'));
  assert.deepEqual(b.sync({ values: { motor: 0 }, acks: [] }).commands.filter((c) => c.value !== 0), [], 'nothing but "off" is ever sent');
  back(id, added);
  assert.deepEqual(keys(id), []);
});

test('another order alone is a change, too, and is said', () => {
  const { id } = create();
  add(id, level);
  add(id, pump);
  ai(id, { channels: [...col.projects.get(id).channels].reverse() });
  const [{ id: change }] = list(id), q = ask(id, change);
  assert.deepEqual([q.order, q.added, q.changed, q.removed], [true, [], [], []]);
  back(id, change);
  assert.deepEqual(keys(id), ['level', 'pump']);
});

test('the question is asked again if AI control was switched meanwhile', () => {
  const { id } = create(), a = add(id, level), q = ask(id, a);
  call('PATCH /api/projects/:id', { id }, { aiControl: true });
  assert.throws(() => call(`POST ${BACK}/:change/back`, { id, change: String(a) }, { revision: q.revision, aiControl: q.aiControl }), { code: 'design_changed' });
});

test('on live hardware, an output goes only while its controller confirms "off"', () => {
  const { id } = create();
  live(id, false);
  connected(id);
  const a = add(id, pump);
  assert.throws(() => back(id, a), { code: 'output_not_off' });
  assert.deepEqual(keys(id), ['pump']);
});

test('"off" is never moved', () => {
  const { id } = create();
  add(id, { ...motor, min: 20, max: 80 });
  const wide = edit(id, 'motor', { min: 0 });
  assert.equal(view(col.projects.get(id)).safe.motor, 0);
  connected(id);
  assert.throws(() => back(id, wide), { code: 'off_would_move' });
  assert.match(ask(id, wide).refused, /would be 20 instead of 0/);
  // Removed with "off" at 0 and wanted back with a range that has no 0.
  col.nodes.del(`n_${id}`);
  col.projects.update(id, { hadController: true });
  remove(id, 'motor');
  assert.throws(() => back(id, wide), { code: 'off_would_move' });
  assert.deepEqual(keys(id), []);
});

test('a safe value that the owner set stays through removing and coming back', () => {
  const { id } = create();
  add(id, motor);
  col.projects.update(id, { hadController: true });
  automation(id, { limits: { motor: { safe: 10 } } });
  queueCommand(col.projects.get(id), 'motor', 10, 'owner');
  automation(id, { limits: {} });
  const off = view(col.projects.get(id)).safe.motor;
  queueCommand(col.projects.get(id), 'motor', off, 'owner');
  const gone = remove(id, 'motor');
  back(id, gone);
  assert.equal(view(col.projects.get(id)).safe.motor, off);
  assert.equal(latest(id).motor.v, off);
});

test('an output whose "off" is not 0 comes back with that as its start', () => {
  const { id } = create();
  add(id, { ...motor, min: 10 });
  col.projects.update(id, { hadController: true });
  design(id, { channels: [{ ...defOf(id, 'motor'), min: 0 }] });
  assert.equal(view(col.projects.get(id)).safe.motor, 10);
  back(id, remove(id, 'motor'));
  assert.deepEqual([defOf(id, 'motor').initial, view(col.projects.get(id)).safe.motor, latest(id).motor.v], [10, 10, 10]);
});

test('without a controller, an "off" that nobody can take does not hold up the way back', () => {
  const { id } = create();
  live(id, false);
  add(id, motor);
  press(id, 'motor', 0);
  back(id, remove(id, 'motor'));
  assert.deepEqual(keys(id), ['motor']);
  const b = board(id);
  b.sync({ values: { motor: 0 }, acks: [] });
  press(id, 'motor', 0);
  b.sync({ values: { motor: 0 }, acks: b.sync({ values: { motor: 0 }, acks: [] }).commands.map((c) => c.id) });
  b.sync({ values: { motor: 0 }, acks: [] });
  const gone = remove(id, 'motor');
  col.nodes.del(b.id);
  back(id, gone);
  assert.deepEqual(keys(id), ['motor']);
});

test('a press that still waits for a first controller does not come back with its output', () => {
  const { id } = create();
  live(id, false);
  add(id, motor);
  press(id, 'motor', 70);
  const gone = remove(id, 'motor');
  assert.throws(() => back(id, gone), { code: 'output_not_off' });
  assert.deepEqual(board(id).sync({ values: {}, acks: [] }).commands, []);
});

test('a press from before an output was removed is refused once it is back, and an old reading does not come back', () => {
  for (const simulated of [true, false]) {
    const { id } = create();
    live(id, simulated);
    add(id, motor);
    add(id, plain);
    if (!simulated) board(id).sync({ values: { motor: 0, level: 33 }, acks: [] });
    const pressed = hubClock();
    design(id, { channels: [] });
    back(id, list(id)[0].id);
    assert.deepEqual(keys(id), ['motor', 'level']);
    if (!simulated) assert.equal(latest(id).level, undefined);
    const send = (at) => call('POST /api/projects/:id/commands', { id }, { channel: 'motor', value: 70, source: simulated ? 'simulation' : 'live hardware', pressed: at });
    assert.throws(() => send(pressed), { code: 'overtaken' });
    assert.ok(send(hubClock() + 1), 'one from now counts');
  }
});

test('a sensor that comes back is silent only once it has had time to report, and never if it never did', () => {
  const real = Date.now, { id } = create();
  let clock = real();
  Date.now = () => clock;
  try {
    live(id, false);
    add(id, plain);
    add(id, { ...plain, key: 'spare', label: 'Spare' });
    const box = board(id);
    // Lets time pass, a second at a time, with a controller that reports every tenth.
    const pass = (seconds, values) => { for (let i = 0; i < seconds; i++) { clock += 1000; if (i % 10 === 0) box.sync({ values, acks: [] }); watch(); } };
    const silent = () => db.prepare("SELECT subject FROM alerts WHERE project = ? AND kind = 'silent' AND cleared IS NULL").all(id).map((a) => a.subject);
    pass(200, { level: 33 });
    assert.deepEqual(silent(), []);
    design(id, { channels: [] });
    pass(600, {});
    back(id, list(id)[0].id);
    assert.deepEqual(keys(id), ['level', 'spare']);
    pass(100, {});
    assert.deepEqual(silent(), [], 'it has only just come back');
    pass(40, {});
    assert.deepEqual(silent(), ['level']);
    const { value } = db.prepare("SELECT value FROM alerts WHERE project = ? AND kind = 'silent'").get(id);
    assert.ok(clock - value > 700_000, 'and it still says when it really was last heard from');
  } finally {
    Date.now = real;
  }
});

test('the last tick of a step counts, also when the change that knew it is no longer kept', () => {
  const { id } = create(), tick = (s, done) => call('POST /api/projects/:id/steps/:step', { id, step: s }, { done });
  design(id, { guide: { steps: [step('a')] } });
  tick('a', true);
  design(id, { guide: { steps: [step('a'), step('b')] } });
  const [{ id: change }] = list(id);
  tick('a', false);
  for (let i = 0; i < KEEP + 2; i++) ai(id, { guide: { steps: [step(`s${i}`)] } });
  back(id, change);
  assert.deepEqual(col.projects.get(id).guide.steps.map((s) => [s.id, s.done]), [['a', false]]);
});

test('the last tick of a step finds the guide that has it, also past one that does not', () => {
  const { id } = create(), tick = (s, done) => call('POST /api/projects/:id/steps/:step', { id, step: s }, { done });
  design(id, { guide: { steps: [step('a'), step('b')] } });
  design(id, { guide: { steps: [step('b')] } });
  const [{ id: change }] = list(id);
  design(id, { guide: { steps: [step('a'), step('c')] } });
  tick('a', true);
  for (let i = 0; i < KEEP + 1; i++) ai(id, { guide: { steps: [step(`s${i}`)] } });
  back(id, change);
  assert.deepEqual(col.projects.get(id).guide.steps.map((s) => [s.id, s.done]), [['a', true], ['b', false]]);
});

test('a step that comes back has the last tick it had', () => {
  const { id } = create(), tick = (s, done) => call('POST /api/projects/:id/steps/:step', { id, step: s }, { done });
  design(id, { guide: { steps: [step('a'), step('b')] } });
  tick('a', true);
  design(id, { guide: { steps: [step('a'), step('b'), step('c')] } });
  const [{ id: change }] = list(id);
  tick('b', true);
  tick('a', false);
  ai(id, { guide: { steps: [step('c')] } });
  back(id, change);
  assert.deepEqual(col.projects.get(id).guide.steps.map((s) => [s.id, s.done]), [['a', false], ['b', true]]);
});

test('two histories are never mixed', () => {
  const other = { ...plain, unit: 'bar', max: 10, warnLow: undefined, label: 'Pressure' };
  for (const [name, between] of [
    ['a sensor with another unit is there', (id) => design(id, { channels: [other] })],
    ['it came back with the same unit, and got another one later', (id) => { design(id, { channels: [plain] }); design(id, { channels: [other] }); }],
    ['it was there, and is gone', (id) => { design(id, { channels: [other] }); design(id, { channels: [] }); }],
    ['an output is there', (id) => design(id, { channels: [{ ...motor, key: 'level' }] })],
    ['nobody can see it in the list any more', (id) => { design(id, { channels: [other] }); design(id, { channels: [] }); for (let i = 0; i < KEEP + 3; i++) ai(id, { guide: { steps: [step(`s${i}`)] } }); }],
  ]) {
    const { id } = create();
    add(id, level);
    const gone = remove(id, 'level');
    between(id);
    const now = state(id);
    assert.throws(() => back(id, gone), { code: 'key_used' }, name);
    assert.equal(state(id), now);
  }
  const { id } = create();
  add(id, level);
  const change = list(id)[0].id;
  design(id, { channels: [{ key: 'level', label: 'Level', kind: 'sensor', type: 'boolean' }] });
  assert.throws(() => back(id, list(id)[0].id), { code: 'key_used' }, 'changed into something else in one step');
  back(id, change);
  assert.deepEqual(keys(id), [], 'without it, there is nothing to mix');
});

test('an AI connection cannot give a key of the owner another meaning, which would close the way back', () => {
  const { id } = create();
  add(id, level);
  const { channels: [mine] } = col.projects.get(id);
  assert.throws(() => ai(id, { channels: [{ ...mine, type: 'boolean', unit: '', min: 0, max: 1, warnLow: undefined }] }), { code: 'key_used' });
  ai(id, { channels: [] });
  assert.throws(() => ai(id, { channels: [{ ...mine, unit: 'bar' }] }), { code: 'key_used' });
  const gone = list(id)[0].id;
  ai(id, { channels: [{ key: 'other', label: 'Other', kind: 'sensor', unit: 'bar' }] });
  back(id, gone);
  assert.deepEqual(keys(id), ['level']);
});

test('whatever an AI connection does with keys, every design of the owner can come back', () => {
  let seed = 7;
  const any = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff, (seed >> 8) % n), done = { saved: 0, refused: 0 };
  const as = [{ unit: '%' }, { unit: 'bar' }, { unit: '', type: 'boolean' }, { kind: 'actuator' }];
  for (let round = 0; round < 40; round++) {
    const { id } = create();
    for (let i = 0; i < 14; i++) {
      const channels = ['a', 'b'].filter(() => any(4)).map((key) => ({ key, label: key, kind: 'sensor', ...as[any(4)] }));
      if (!any(5)) { // the owner goes on with what is there
        const { channels: now } = col.projects.get(id);
        if (now.length) edit(id, now[0].key, { label: `Mine ${i}` });
        continue;
      }
      try {
        ai(id, { channels });
        done.saved++;
      } catch (e) {
        assert.equal(e.code, 'key_used', e.message);
        done.refused++;
      }
    }
    for (const c of list(id).filter((x, i, all) => x.actor === 'owner' || all[i + 1]?.actor === 'owner')) assert.equal(ask(id, c.id).refused, undefined);
    col.projects.del(id); // a hub holds a limited number
  }
  assert.ok(done.saved > 100 && done.refused > 50, JSON.stringify(done));
});

test('an AI connection cannot mix the readings of a sensor that the owner took live', () => {
  const { id } = create();
  ai(id, { channels: [{ key: 'level', label: 'Level', kind: 'sensor', unit: '%' }] });
  live(id, false);
  live(id, true);
  assert.throws(() => ai(id, { channels: [{ key: 'level', label: 'Level', kind: 'sensor', type: 'boolean' }] }), { code: 'key_used' });
  ai(id, { channels: [] });
  assert.throws(() => ai(id, { channels: [{ key: 'level', label: 'Level', kind: 'sensor', unit: 'bar' }] }), { code: 'key_used' });
  ai(id, { channels: [{ key: 'level', label: 'Level', kind: 'sensor', unit: '%' }] });
  col.projects.del(id);
});

test('a design of the owner still counts after its own row has gone', () => {
  const { id } = create(), guide = (title) => ({ guide: { summary: title, steps: [step('s', title)] } });
  ai(id, guide('First'));
  add(id, level);
  ai(id, { channels: [] });
  const removal = list(id)[0].id;
  for (let i = 0; i < KEEP + 1; i++) design(id, guide(`Mine ${i}`));
  assert.equal(ask(id, removal).refused, undefined);
  assert.throws(() => ai(id, { channels: [{ key: 'level', label: 'Level', kind: 'sensor', type: 'boolean' }] }), { code: 'key_used' });
  assert.equal(ask(id, removal).refused, undefined);
  col.projects.del(id);
});

test('an AI connection can change its own sensor however many changes it has made', () => {
  const { id } = create(), mine = (more) => ({ channels: [{ key: 'level', label: 'Level', kind: 'sensor', ...more }] });
  add(id, { ...level, key: 'own' });
  const own = col.projects.get(id).channels, send = (more) => ai(id, { channels: [...own, ...mine(more).channels] });
  for (let i = 0; i < KEEP + 5; i++) send({ label: `Level ${i}` });
  send({ type: 'boolean' });
  assert.equal(defOf(id, 'level').type, 'boolean');
  col.projects.del(id);
});

test('what an AI connection changed under an older version can be sent back as it is', () => {
  const { id } = create();
  ai(id, { channels: [{ key: 'level', label: 'Level', kind: 'sensor' }] });
  live(id, false);
  live(id, true);
  col.projects.update(id, { channels: col.projects.get(id).channels.map((c) => ({ ...c, type: 'boolean', unit: '', labels: ['Low', 'High'], min: 0, max: 1 })) });
  ai(id, { channels: [...col.projects.get(id).channels, { key: 'more', label: 'More', kind: 'sensor' }] });
  assert.deepEqual(keys(id), ['level', 'more']);
  assert.throws(() => ai(id, { channels: [{ key: 'level', label: 'Level', kind: 'actuator' }] }), { code: 'key_used' });
  col.projects.del(id);
});

test('on live hardware, a key that the owner removed before its first reading stays free', () => {
  const { id } = create();
  live(id, false);
  ai(id, { channels: [{ key: 'leak', label: 'Leak', kind: 'sensor', type: 'boolean' }] });
  remove(id, 'leak');
  assert.throws(() => ai(id, { channels: [{ key: 'leak', label: 'Leak', kind: 'sensor', type: 'boolean' }] }), { code: 'key_used' });
  col.projects.del(id);
});

test('an output does not go while it has limits', () => {
  const { id } = create(), a = add(id, motor), now = state(id);
  automation(id, { limits: { motor: { maxOnSec: 60 } } });
  assert.throws(() => back(id, a), { code: 'design_conflict', message: /Motor has limits of its own.*, and try again\./ });
  assert.match(ask(id, a).refused, /limits of its own/);
  assert.equal(state(id), now);
  automation(id, { limits: {} });
  back(id, a);
  assert.deepEqual(keys(id), []);
});

test('nothing goes that a schedule uses, and an emergency stop holds', () => {
  const { id } = create(), a = add(id, pump);
  automation(id, { timeZone: 'UTC', programs: [{ id: 'day', name: 'By day', on: true, output: 'pump', value: 1, type: 'schedule', days: [1], from: '08:00', to: '09:00' }] });
  assert.throws(() => back(id, a), { code: 'channel_used', message: /By day/ });
  automation(id, { programs: [] });
  const gone = remove(id, 'pump'), sensor = add(id, level);
  call('POST /api/projects/:id/stop', { id }, {});
  assert.throws(() => back(id, gone), { code: 'design_conflict' });
  back(id, sensor);
  assert.deepEqual(keys(id), [], 'a sensor may go');
  assert.equal(call('GET /api/projects/:id/automation', { id }).stop, true);
});

test('with AI control on, the question names the outputs that the AI gets back', () => {
  const { id } = create();
  add(id, motor);
  add(id, level);
  const less = edit(id, 'motor', { max: 50 });
  call('PATCH /api/projects/:id', { id }, { aiControl: true });
  assert.deepEqual(ask(id, less).ai, ['Motor']);
});

test('an AI cannot push the owner\'s changes out, and what goes takes nothing with it', () => {
  const { id } = create();
  add(id, level);
  const mine = add(id, pump), then = JSON.parse(state(id));
  ai(id, { guide: { steps: [step('first')] } });
  const first = list(id)[0].id;
  for (let i = 0; i < 2 * KEEP; i++) ai(id, i % 2 ? { scene: { objects: [{ id: `o${i}`, type: 'box', position: [0, 0, 0], size: [1, 1, 1] }] } } : { guide: { steps: [step(`s${i}`)] } });
  const kept = list(id);
  assert.deepEqual([kept.filter((c) => c.actor === 'owner').length, kept.filter((c) => c.actor !== 'owner').length], [2, KEEP]);
  assert.equal(kept.filter((c) => c.gone).length, 1, 'the list says so');
  assert.equal(kept.at(KEEP - 1).id, first, 'the way back to before the first one stays');
  assert.equal(ask(id, first).scene, true);
  back(id, mine);
  assert.deepEqual(JSON.parse(state(id)), { ...then, channels: then.channels.slice(0, 1) }, 'scene and guide of that time, though the changes to them are no longer kept');
  for (let i = 0; i < KEEP; i++) edit(id, 'level', { label: `Level ${i}` });
  assert.equal(list(id).filter((c) => c.actor === 'owner').length, KEEP);
  assert.throws(() => back(id, mine), { code: 'change_gone' });
});

test('large designs are kept up to a size, the newest always', () => {
  const { id } = create(), big = (n) => ({ scene: { objects: Array.from({ length: 300 }, (_, i) => ({ id: `o${i}`, type: 'box', info: `${n} `.padEnd(300, 'x'), position: [0, 0, 0], size: [1, 1, 1] })),
    links: Array.from({ length: 300 }, (_, i) => ({ id: `l${i}`, path: Array.from({ length: 40 }, () => [1.123, 2.123, 3.123]) })) } });
  add(id, level);
  for (let i = 0; i < 15; i++) ai(id, big(i));
  const kept = list(id), sum = db.prepare("SELECT sum(bytes) AS n FROM design_changes WHERE project = ? AND actor <> 'owner'").get(id).n;
  assert.ok(sum < 4 * 1024 * 1024 && kept.length > 3 && kept.length < 16, `${kept.length} rows, ${sum} bytes`);
  assert.equal(kept.at(-1).what, 'sensor "Tank level" (level) added');
  back(id, kept[0].id);
});

test('a failed save changes nothing, and a deleted project leaves nothing', () => {
  const { id } = create(), a = add(id, level), now = state(id), n = list(id).length, number = rev(id);
  db.exec("CREATE TRIGGER full BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
  try {
    assert.throws(() => back(id, a), /disk is full/);
  } finally {
    db.exec('DROP TRIGGER full');
  }
  assert.deepEqual([state(id), list(id).length, rev(id)], [now, n, number]);
  call('DELETE /api/projects/:id', { id });
  assert.equal(db.prepare('SELECT count(*) AS n FROM design_changes WHERE project = ?').get(id).n, 0);
});
