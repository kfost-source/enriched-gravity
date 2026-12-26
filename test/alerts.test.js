// SPDX-License-Identifier: AGPL-3.0-or-later
// Alerts: when they open and end, what never raises one, and acknowledge, snooze and history.
// The watcher runs inside this test with a clock the test moves; the routes use a real hub.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hub, tempDir, removeDir, MINUTE, HOUR, SECOND } from './support/hub.js';
import { openDatabase } from '../tools/lib/database.js';

const dir = tempDir();
for (const k of Object.keys(process.env)) if (k.startsWith('EG_')) delete process.env[k];
process.env.EG_DATA_DIR = dir;
const { col, db } = await import('../server/store.js');
const { ingest, latest, switchSource } = await import('../server/telemetry.js');
const { look, watch, prune } = await import('../server/alerts.js');
const { registerLinks } = await import('../server/links.js'); // says how long equipment on a link may be quiet
const { doubt, hearController, wordsOf } = await import('../server/last-words.js');
const { hear } = await import('../server/word.js');
const { EMPTY } = await import('../server/automation-format.js');
const { newState } = await import('../server/limits.js');
after(() => { db.close(); removeDir(dir); });

const real = Date.now;
let clock = real();
Date.now = () => clock;
after(() => { Date.now = real; });

let n = 0;
const sensor = (key, more = {}) => ({ key, label: key, kind: 'sensor', type: 'number', unit: 'pH', min: 0, max: 14, ...more });
/** A project with its own controller. `run(seconds, values, talks)` lets time pass, a second at a time. */
function rig(channels, sim = false) {
  const id = `p${++n}`, node = `n${n}`;
  const project = col.projects.put(id, { id, name: id, channels, sim: { enabled: sim } });
  if (!sim) col.nodes.put(node, { id: node, projectId: id, name: 'Box', lastSeen: clock, channels: channels.map((c) => c.key) });
  return {
    id, node, project,
    run(seconds, values = {}, talks = true) {
      for (let i = 0; i < seconds; i++) {
        clock += SECOND;
        if (talks) {
          if (!sim) { const box = col.nodes.get(node); box.lastSeen = clock; box.channels = Object.keys(values); }
          ingest(project, values);
          if (!sim) for (const c of project.channels) if (c.type === 'boolean' && c.key in values) hearController(col.nodes.get(node), c, values[c.key], true); // as when a controller reports
        }
        watch();
      }
    },
    rows: () => db.prepare('SELECT * FROM alerts WHERE project = ? ORDER BY id').all(id),
    open: () => db.prepare('SELECT kind, subject FROM alerts WHERE project = ? AND cleared IS NULL ORDER BY id').all(id).map((a) => `${a.kind} ${a.subject}`),
    done() { col.nodes.del(node); col.projects.del(id); watch(); },
  };
}

test('a reading out of range must last a minute, and must be clearly back before it ends', () => {
  const r = rig([sensor('ph', { warnLow: 5.5, warnHigh: 6.5 })]);
  r.run(200, { ph: 6 });
  r.run(50, { ph: 7 });
  r.run(50, { ph: 6 });
  r.run(50, { ph: 7 });
  assert.deepEqual(r.open(), [], 'two short peaks are not one long one');
  r.run(15, { ph: 7 });
  assert.deepEqual(r.open(), ['high ph']);
  r.run(3, { ph: 7.5 });
  r.run(5, { ph: 7.2 });
  r.run(300, { ph: 6.45 });
  assert.deepEqual(r.open(), ['high ph'], 'just inside the limit is not over yet');
  r.run(30, { ph: 6 });
  assert.deepEqual(r.open(), ['high ph']);
  r.run(35, { ph: 6 });
  assert.deepEqual(r.open(), []);
  assert.equal(r.rows().length, 1);
  assert.deepEqual([r.rows()[0].value, r.rows()[0].bound, r.rows()[0].reason], [7.5, 6.5, 'over'], 'the worst reading is kept');
  r.run(70, { ph: 5 });
  assert.deepEqual(r.open(), ['low ph']);
  r.done();
  assert.equal(r.rows().length, 0, 'alerts go with their project');
});

test('a value that hovers around its limit raises one alert, not many', () => {
  const r = rig([sensor('ph', { warnHigh: 6.5 })]);
  r.run(100, { ph: 6.6 });
  for (let i = 0; i < 30; i++) { r.run(20, { ph: 6.49 }); r.run(20, { ph: 6.51 }); }
  assert.equal(r.rows().length, 1);
  r.done();
});

test('an on/off sensor alerts after ten seconds', () => {
  const r = rig([sensor('leak', { type: 'boolean', min: 0, max: 1, unit: '', warnHigh: 0.5 })]);
  r.run(5, { leak: 1 });
  assert.deepEqual(r.open(), []);
  r.run(8, { leak: 1 });
  assert.deepEqual(r.open(), ['high leak']);
  r.run(12, { leak: 0 });
  assert.deepEqual(r.open(), []);
  r.done();
});

test('an on/off sensor can wait: only a time without a break counts, and its last word holds', () => {
  const door = sensor('door', { type: 'boolean', min: 0, max: 1, unit: '', warnHigh: 0.5, warnAfterSec: 60, labels: ['Closed', 'Open'] });
  const r = rig([door, sensor('power', { type: 'boolean', min: 0, max: 1, unit: '', warnLow: 0.5 }), sensor('gate', { type: 'boolean', min: 0, max: 1, unit: '', warnHigh: 0.5, warnAfterSec: 300 })]);
  for (let i = 0; i < 5; i++) { r.run(50, { door: 1, power: 1 }); r.run(2, { door: 0, power: 1 }); }
  assert.deepEqual(r.open(), [], 'opened often is not open for long');
  r.run(58, { door: 1, power: 1 });
  assert.deepEqual(r.open(), []);
  r.run(5, { door: 1, power: 0 });
  assert.deepEqual(r.open(), ['high door']);
  assert.equal(JSON.parse(r.rows()[0].detail).state, 'Open');
  r.run(8, { door: 1, power: 0 });
  assert.deepEqual(r.open(), ['high door', 'low power']);
  assert.equal(JSON.parse(r.rows()[1].detail).state, 'Off');
  r.run(12, { door: 0, power: 1 });
  assert.deepEqual(r.open(), []);
  assert.deepEqual(r.rows().map((x) => x.reason), ['over', 'over']);
  r.run(100, { gate: 1 });
  r.run(400, {}); // not a word from it
  assert.ok(r.open().includes('high gate'), 'it was open when it last spoke');
  assert.ok(r.open().includes('silent gate'), 'silence is an alert of its own');
  r.done();
});

test('an on/off sensor on a link says once that it is open, and once that it is closed', () => {
  const r = rig([sensor('door', { type: 'boolean', min: 0, max: 1, unit: '', warnHigh: 0.5, warnAfterSec: 60 })]);
  col.nodes.del(r.node);
  col.links.put(`l${r.id}`, { id: `l${r.id}`, projectId: r.id, name: 'Door', created: clock, lastSeen: clock, fields: [{ name: 'door', type: 'boolean', channel: 'door', t: clock }] });
  const say = (v) => {
    const link = col.links.get(`l${r.id}`);
    link.lastSeen = link.fields[0].t = clock;
    link.fields[0].value = v;
    ingest(r.project, { door: v });
    for (let i = 0; i < 70; i++) { clock += SECOND; watch(); }
  };
  say(1);
  assert.deepEqual(r.open(), ['high door']);
  say(0);
  assert.deepEqual(r.open(), []);
  col.links.del(`l${r.id}`);
  r.done();
});

/** Sensors that a controller found by itself. `every(s, n, value)`: for n seconds it talks every s seconds, with a reading unless there is none. */
function found(channels, sim = false) {
  const r = rig(channels, sim), key = channels[0].key;
  col.nodes.put(r.node, { id: r.node, projectId: r.id, name: 'Home', lastSeen: clock, channels: [] });
  col.links.put(`l${r.id}`, { id: `l${r.id}`, node: r.node, projectId: r.id, name: 'Home', created: clock, lastSeen: clock, fields: [{ name: key, type: 'boolean', channel: key, t: clock }] });
  const every = (s, n, value) => {
    for (let i = 0; i < n; i++) {
      clock += SECOND;
      if (i % s === 0) {
        col.nodes.get(r.node).lastSeen = clock;
        if (value !== undefined) {
          const [f] = col.links.get(`l${r.id}`).fields;
          hear(f, value, true); // as when a controller reports
          Object.assign(f, { value, t: clock });
          ingest(r.project, { [key]: value });
        }
      }
      watch();
    }
  };
  const pass = (n) => { for (let i = 0; i < n; i++) { clock += SECOND; watch(); } };
  return { ...r, every, pass, has: (a) => r.open().includes(a), done: () => { col.links.del(`l${r.id}`); r.done(); } };
}
const onOff = (key, more = {}) => sensor(key, { type: 'boolean', min: 0, max: 1, unit: '', warnHigh: 0.5, ...more });

test('a leak still warns when the controller that once found the sensor is gone', () => {
  const r = found([onOff('leak')]);
  r.pass(HOUR / SECOND);
  col.nodes.put(`${r.node}b`, { id: `${r.node}b`, projectId: r.id, name: 'New', lastSeen: clock, channels: ['leak'] });
  for (let i = 0; i < 15; i++) { clock += SECOND; col.nodes.get(`${r.node}b`).lastSeen = clock; hearController(col.nodes.get(`${r.node}b`), onOff('leak'), 1, true); watch(); }
  assert.ok(r.has('high leak'));
  col.nodes.del(`${r.node}b`);
  r.done();
  const s = found([onOff('leak')], true);
  col.nodes.get(s.node).lastSeen = clock - HOUR;
  s.run(15, { leak: 1 });
  assert.ok(s.has('high leak'), 'in Simulation too');
  s.done();
});

test('a controller that talks seldom, or misses a few messages, does not start the time of a door again', () => {
  const r = found([onOff('door', { warnAfterSec: 60 })]);
  r.every(30, 70, 1);
  assert.ok(r.has('high door'));
  r.every(30, 70, 0);
  assert.ok(!r.has('high door'));
  r.done();
  const s = found([onOff('door', { warnAfterSec: 600 })]);
  for (let i = 0; i < 2; i++) { s.every(5, 300, 1); s.pass(25); }
  assert.ok(s.has('high door'));
  s.done();
});

test('a door that says only once that it is open still warns after hours, while the controller that found it is there', () => {
  const r = found([onOff('door', { warnAfterSec: 7200 })]);
  r.every(5, 3600, 1);
  r.every(5, 3500); // the program at home leaves out what it has not heard again for an hour
  assert.ok(!r.has('high door'));
  r.every(5, 150);
  assert.ok(r.has('high door'));
  r.every(5, 20, 0);
  assert.ok(!r.has('high door'));
  r.done();
});

test('a word that was lost before a start is in doubt, for a sensor that warns while it is off, too', () => {
  const pump = { ...onOff('pump'), warnHigh: undefined, warnLow: 0.5 }, r = rig([pump]);
  hearController(col.nodes.get(r.node), pump, 1, true);
  const alert = { project: r.id, subject: 'pump', kind: 'low', opened: clock, by: [{ id: r.node, n: 2 }] };
  assert.deepEqual(doubt([alert]), []);
  assert.deepEqual(wordsOf(r.project).pump.map(({ on, off, n }) => [on, off, n]), [[true, true, 2]]);
  col.nodes.get(r.node).words = { pump: { value: 1, t: clock - HOUR } };
  assert.deepEqual(doubt([{ ...alert, by: null }]), [], 'from a version that kept neither numbers nor sources');
  assert.equal(wordsOf(r.project).pump[0].off, true);
  col.nodes.get(r.node).words = {};
  assert.deepEqual(doubt([alert]), []);
  assert.deepEqual(wordsOf(r.project).pump.map(({ on, off }) => [on, off]), [[true, true]], 'also if nothing at all was saved');
  assert.deepEqual(doubt([{ ...alert, by: [{ id: 'gone', n: 1 }] }]).length, 1);
  r.done();
});

test('of two sources, each has its own last word, and the alert names the one that warns', () => {
  const r = rig([onOff('leak')]);
  col.links.put(`l${r.id}`, { id: `l${r.id}`, projectId: r.id, name: 'Cellar', created: clock, lastSeen: clock, fields: [{ name: 'leak', type: 'boolean', channel: 'leak', value: 0, t: clock }] });
  r.run(15, { leak: 1 });
  assert.ok(r.open().includes('high leak'));
  assert.deepEqual(JSON.parse(r.rows()[0].detail).by.map((x) => x.name), [col.nodes.get(r.node).name]);
  const [f] = col.links.get(`l${r.id}`).fields;
  hear(f, 0, true);
  clock -= HOUR;
  r.run(300, {}, false);
  assert.ok(r.open().includes('high leak'), 'the "dry" of another source does not end it');
  hear(f, 1, true);
  f.value = 1;
  r.run(1, { leak: 0 });
  r.run(20, {}, false);
  assert.deepEqual(JSON.parse(r.rows()[0].detail).by.map((x) => x.name), ['Cellar (leak)']);
  hear(f, 0, true);
  f.value = 0;
  r.run(20, {}, false);
  assert.ok(!r.open().includes('high leak'), 'one word is enough, also just before a controller goes away');
  col.links.del(`l${r.id}`);
  r.done();
});

const routes = {};
registerLinks((method, path, options, run) => { routes[`${method} ${path}`] = run; });
const pick = (r, body) => routes['POST /api/links/:id/fields']({ params: { id: `l${r.id}` }, body, ip: 'test' });

test('a leak that goes to another sensor still warns, also when its controller was away since', () => {
  const r = found([onOff('leak'), onOff('cellar')]);
  col.links.get(`l${r.id}`).fields[0].value = 1;
  r.every(5, 10, 1);
  r.every(5, 600); // the program at home leaves it out
  pick(r, { add: [{ name: 'leak', to: 'cellar' }] });
  r.every(5, 15);
  assert.ok(r.has('high cellar'));
  r.done();
  const s = found([onOff('leak'), onOff('cellar')]);
  col.links.get(`l${s.id}`).fields[0].value = 1;
  s.every(5, 10, 1);
  s.pass(HOUR / SECOND);
  s.every(5, 15);
  pick(s, { add: [{ name: 'leak', to: 'cellar' }] });
  s.every(5, 60);
  assert.ok(s.has('high cellar'), 'an alert that was there stands until there is a new word');
  s.done();
});

test('a leak on a link still warns after a look at Simulation', () => {
  const r = rig([onOff('leak'), sensor('ph')]);
  col.nodes.del(r.node);
  col.links.put(`l${r.id}`, { id: `l${r.id}`, projectId: r.id, name: 'Leak', created: clock, lastSeen: clock, fields: [{ name: 'leak', type: 'boolean', channel: 'leak', value: 1, t: clock }, { name: 'ph', type: 'number', channel: 'ph', value: 6.123456, t: clock }, { name: 'free', type: 'number', value: 1, t: clock }] });
  const said = clock, go = (on) => { clock += SECOND; col.projects.update(r.id, { sim: { enabled: on }, sourceLog: [...(r.project.sourceLog || []), [clock, on]] }); switchSource(r.project); };
  const pass = (n, values) => { for (let i = 0; i < n; i++) { clock += SECOND; if (values) ingest(r.project, values); watch(); } };
  const samples = () => db.prepare('SELECT COUNT(*) AS n FROM samples WHERE project = ?').get(r.id).n;
  ingest(r.project, { leak: 1 });
  pass(15);
  assert.ok(r.open().includes('high leak'));
  go(true);
  pass(5, { leak: 0 });
  assert.deepEqual(r.open(), []);
  const before = samples();
  go(false);
  assert.deepEqual(latest(r.id), { leak: { v: 1, t: said } }, 'a number has to be measured again');
  pass(15);
  assert.ok(r.open().includes('high leak'));
  assert.equal(samples(), before, 'the history has it already');
  col.links.del(`l${r.id}`);
  r.done();
});

test('after a look at Simulation, a leak that a controller found still warns', () => {
  const go = (r, on) => { clock += SECOND; col.projects.update(r.id, { sim: { enabled: on }, sourceLog: [...(r.project.sourceLog || []), [clock, on]] }); switchSource(r.project); };
  for (const away of [0, 1, HOUR / SECOND]) {
    const r = found([onOff('leak')]);
    col.links.get(`l${r.id}`).fields[0].value = 1;
    r.every(5, 20, 1);
    r.every(5, 600); // the program at home leaves it out
    assert.ok(r.has('high leak'));
    go(r, true);
    r.pass(away);
    r.every(5, 10);
    go(r, false);
    r.every(5, 60);
    assert.ok(r.has('high leak'), 'its last word holds, also when the controller was away since');
    r.every(5, 15, 0);
    assert.ok(!r.has('high leak'));
    r.done();
  }
});

test('a sensor that a controller found and that goes elsewhere takes its last word along, and leaves no alert behind', () => {
  const r = found([onOff('leak'), onOff('b'), onOff('c')]);
  r.every(5, 15, 1);
  assert.deepEqual(r.open().filter((x) => x.startsWith('high')), ['high leak']);
  for (const to of ['b', 'c']) {
    pick(r, { add: [{ name: 'leak', to }] });
    r.every(5, 30);
    assert.deepEqual(r.open().filter((x) => x.startsWith('high')), [`high ${to}`]);
  }
  pick(r, { remove: ['leak'] });
  assert.ok(!r.open().some((x) => x.startsWith('high')), 'nobody would hear that it is dry again');
  r.done();
});

test('a state of unknown age can warn, but does not end an alert', () => {
  const r = found([onOff('leak')]), [f] = col.links.get(`l${r.id}`).fields;
  const say = (value, t) => { hear(f, value, t !== null); Object.assign(f, { value, t }); };
  say(1, null);
  r.every(5, 15);
  assert.ok(r.has('high leak'));
  say(0, null);
  r.every(5, 60);
  assert.ok(r.has('high leak'));
  say(0, null);
  r.every(5, 60);
  assert.ok(r.has('high leak'));
  say(0, clock);
  r.every(5, 15);
  assert.ok(!r.has('high leak'));
  r.done();
});

test('a clock that goes back a few seconds does not call a controller offline', () => {
  for (const back of [3000, 5500, 5900, 6500]) {
    const r = rig([sensor('ph')]);
    r.run(300, { ph: 6 });
    clock += 950;
    col.nodes.get(r.node).lastSeen = clock;
    clock -= back - 50;
    r.run(3, {}, false);
    assert.deepEqual(r.open(), [], `${back} ms`);
    r.done();
  }
});

test('a clock that is set right by a moment does not start the time of a door again', () => {
  const r = found([onOff('door', { warnAfterSec: 600 })]);
  r.every(5, 10, 1);
  r.every(5, 400); // it says no more
  clock -= 1500;
  r.every(5, 210);
  assert.ok(r.has('high door'));
  r.done();
});

test('a door that was open before its controller was away counts as open until there is a new word', () => {
  const r = found([onOff('door', { warnAfterSec: 600 })]);
  r.every(5, 5, 1);
  r.pass(HOUR / SECOND);
  assert.ok(r.has('high door'));
  r.every(5, 900); // back, but without a word from the door
  assert.ok(r.has('high door'));
  r.every(5, 1, 0);
  r.pass(15);
  assert.ok(!r.has('high door'), 'one word is enough');
  r.done();
});

test('limits of on/off sensors that an older version saved mean what they say', () => {
  const door = (key, more) => sensor(key, { type: 'boolean', min: 0, max: 1, unit: '', ...more });
  const r = rig([door('at_one', { warnHigh: 1 }), door('range', { warnLow: 0, warnHigh: 1 }), door('nameless', { warnHigh: 0.5, labels: ['Dry', ''] })]);
  r.run(15, { at_one: 1, range: 1, nameless: 1 });
  assert.deepEqual(r.open(), ['high at_one', 'high nameless']);
  assert.equal(JSON.parse(r.rows()[1].detail).state, 'On');
  r.done();
});

test('the end of the scale is reported, but not zero, percentages or what a limit already covers', () => {
  const r = rig([sensor('temp', { min: -40, max: 85, unit: '°C' }), sensor('lux', { max: 1000, unit: 'lx' }), sensor('level', { max: 100, unit: '%' }), sensor('ph', { warnHigh: 6.5 })]);
  r.run(70, { temp: -40, lux: 0, level: 100, ph: 14 });
  assert.deepEqual(r.open().sort(), ['end temp', 'high ph']);
  r.done();
});

test('a silent sensor and an offline controller are told apart', () => {
  const r = rig([sensor('ph'), sensor('ec')]);
  r.run(200, { ph: 6, ec: 1 });
  r.run(115, { ph: 6 });
  assert.deepEqual(r.open(), []);
  r.run(10, { ph: 6 });
  assert.deepEqual(r.open(), ['silent ec']);
  r.run(100, { ph: 6, ec: 1 });
  assert.deepEqual(r.open(), ['silent ec'], 'not back until it lasts');
  r.run(25, { ph: 6, ec: 1 });
  assert.deepEqual(r.open(), []);
  r.run(130, {}, false);
  assert.deepEqual(r.open(), ['offline ' + r.node], 'one alert for the controller, none for each sensor');
  r.run(125, { ph: 6, ec: 1 });
  assert.deepEqual(r.open(), []);
  r.done();
});

test('a sensor that came back gets its time to report, but not from a clock that was set back since', () => {
  const t = clock, p = { id: 'x', name: 'x', channels: [sensor('ph')] }, node = [{ id: 'n', name: 'Box', online: true, lastSeen: t, channels: ['ph'] }];
  const state = (back) => look(p, {}, node, t, () => t - HOUR, null, [], {}, {}, () => back).find((x) => x.kind === 'silent').state;
  assert.deepEqual([state(undefined), state(t - MINUTE), state(t - 3 * MINUTE), state(t + HOUR)], ['bad', 'between', 'bad', 'bad']);
});

test('a sensor that never reported raises nothing', () => {
  const r = rig([sensor('ph'), sensor('ec')]);
  r.run(400, { ph: 6 });
  assert.deepEqual(r.open(), []);
  r.done();
});

test('after a start, a sleep or a clock change, controllers get time to come back', () => {
  const r = rig([sensor('ph')]);
  r.run(200, { ph: 6 });
  clock += 2 * HOUR;
  r.run(100, {}, false);
  assert.deepEqual(r.open(), []);
  r.run(100, {}, false);
  assert.deepEqual(r.open(), ['offline ' + r.node], 'it did not come back');
  clock -= 3 * HOUR;
  r.run(400, {}, false);
  assert.deepEqual([r.open(), r.rows().length], [['offline ' + r.node], 1], 'setting the clock back is not contact');
  r.run(125, { ph: 6 });
  assert.deepEqual(r.open(), []);
  clock -= 3 * HOUR;
  r.run(100, {}, false);
  assert.deepEqual(r.open(), []);
  r.run(100, {}, false);
  assert.deepEqual(r.open(), ['offline ' + r.node], 'gone since before the clock was set back');
  r.done();
});

test('a jump of the clock is not time spent out of range', () => {
  const r = rig([sensor('ph', { warnHigh: 6.5 })]);
  r.run(50, { ph: 7 });
  clock += HOUR;
  r.run(50, { ph: 7 });
  assert.deepEqual(r.open(), []);
  r.run(15, { ph: 7 });
  assert.deepEqual(r.open(), ['high ph']);
  r.done();
});

test('a sensor that reports slowly, or with a stray reading now and then, still alerts', () => {
  for (const every of [15, 22, 30, 60, 110]) {
    const r = rig([sensor('ph', { warnHigh: 6.5 }), sensor('ec')]);
    r.run(1, { ph: 9, ec: 1 });
    r.run(every - 1, { ec: 1 });
    assert.deepEqual(r.open(), [], 'one reading is not enough');
    for (let i = 0; i < 4; i++) { r.run(1, { ph: 9, ec: 1 }); r.run(every - 1, { ec: 1 }); }
    assert.deepEqual(r.open(), ['high ph'], `every ${every} s`);
    r.done();
  }
  const r = rig([sensor('ph', { warnHigh: 6.5 })]);
  for (let i = 0; i < 4; i++) { r.run(29, { ph: 7.2 }); r.run(1, { ph: 6 }); }
  assert.deepEqual(r.open(), ['high ph']);
  r.done();
  const calm = rig([sensor('ph', { warnHigh: 6.5 })]);
  for (let i = 0; i < 60; i++) { calm.run(1, { ph: 9 }); calm.run(13, { ph: 6 }); }
  assert.deepEqual(calm.open(), [], 'a stray bad reading now and then is not a problem that lasts');
  calm.done();
});

test('a poor connection is one alert, not hundreds', () => {
  const r = rig([sensor('ph')]);
  r.run(200, { ph: 6 });
  for (let i = 0; i < 20; i++) { r.run(150, {}, false); r.run(1, { ph: 6 }); }
  assert.equal(r.rows().length, 1);
  r.done();
});

test('a retired controller does not hide a sensor that died on the new one', () => {
  const r = rig([sensor('ec'), sensor('ph')]);
  r.run(5, { ec: 1, ph: 6 });
  col.nodes.put('spare', { id: 'spare', projectId: r.id, name: 'Old box', lastSeen: clock - HOUR, channels: ['ec'] });
  r.run(200, { ec: 1, ph: 6 });
  r.run(150, { ph: 6 });
  assert.ok(r.open().includes('silent ec'));
  col.nodes.del('spare');
  r.done();
});

test('only readings of real hardware can go silent, also after switching back and forth', () => {
  const r = rig([sensor('ph'), sensor('ec')], true);
  const go = (on) => { col.projects.update(r.id, { sim: { enabled: on }, sourceLog: [...(r.project.sourceLog || []), [clock, on]] }); switchSource(r.project); };
  col.nodes.put(r.node, { id: r.node, projectId: r.id, name: 'Box', lastSeen: null, channels: [] });
  const hardware = (seconds, values) => { for (let i = 0; i < seconds; i++) { clock += SECOND; const box = col.nodes.get(r.node); box.lastSeen = clock; box.channels = Object.keys(values); ingest(r.project, values); watch(); } };
  r.run(60, { ph: 6, ec: 1 });
  go(false);
  hardware(400, { ph: 6 });
  assert.deepEqual(r.open(), [], 'ec was only ever simulated');
  hardware(60, { ph: 6, ec: 1 });
  clock += SECOND;
  go(true);
  r.run(5, { ph: 6 });
  clock += SECOND;
  go(false);
  hardware(200, { ph: 6 });
  assert.deepEqual(r.open(), ['silent ec']);
  r.done();
});

test('an alert at the end of the scale ends when the value is anywhere else', () => {
  const r = rig([sensor('lux', { max: 1000, unit: 'lx' })]);
  r.run(70, { lux: 1000 });
  assert.deepEqual(r.open(), ['end lux']);
  r.run(70, { lux: 0 });
  assert.deepEqual(r.open(), []);
  r.done();
});

test('a changed limit is shown, and is not mistaken for a recovery', () => {
  const r = rig([sensor('ph', { warnHigh: 6.5 })]);
  r.run(70, { ph: 7 });
  r.run(70, { ph: 9 });
  col.projects.update(r.id, { channels: [sensor('ph', { warnHigh: 6 })] });
  r.run(1, { ph: 7 });
  assert.deepEqual([r.open(), r.rows()[0].bound, r.rows()[0].value], [['high ph'], 6, 9], 'the worst reading is saved while it lasts');
  col.projects.update(r.id, { channels: [sensor('ph', { warnHigh: 9 })] });
  r.run(1, { ph: 7 });
  assert.deepEqual([r.open(), r.rows()[0].reason, r.rows()[0].value], [[], 'limit', 9]);
  r.done();
});

test('ending a snooze also counts for the next time', () => {
  const r = rig([sensor('ph', { warnHigh: 6.5 })]);
  const snooze = db.prepare('UPDATE alerts SET snoozed = ? WHERE id = (SELECT MAX(id) FROM alerts WHERE project = ?)');
  r.run(70, { ph: 7 });
  snooze.run(clock + 7 * 24 * HOUR, r.id);
  r.run(70, { ph: 6 });
  r.run(70, { ph: 7 });
  assert.ok(r.rows()[1].snoozed);
  snooze.run(null, r.id);
  r.run(70, { ph: 6 });
  r.run(70, { ph: 7 });
  assert.equal(r.rows()[2].snoozed, null);
  r.done();
});

test('history is kept for a year and up to 5000 alerts a project, and a locked database is survived', () => {
  const r = rig([sensor('ph')]), add = db.prepare("INSERT INTO alerts (project, kind, subject, simulated, label, unit, opened, cleared) VALUES (?, 'high', 'ph', 0, 'pH', '', ?, ?)");
  db.exec('BEGIN');
  add.run(r.id, 1, clock - 366 * 24 * HOUR);
  for (let i = 0; i < 5010; i++) add.run(r.id, i, clock - HOUR);
  add.run(r.id, 1, null);
  db.exec('COMMIT');
  prune();
  assert.equal(r.rows().length, 5000);
  assert.equal(r.rows().at(-1).cleared, null);
  const other = new DatabaseSync(path.join(dir, 'enriched-gravity.db'));
  db.exec('PRAGMA busy_timeout = 10');
  other.exec('BEGIN IMMEDIATE');
  const say = process.stderr.write;
  process.stderr.write = () => true;
  try { assert.doesNotThrow(prune); } finally { process.stderr.write = say; other.exec('ROLLBACK'); other.close(); db.exec('PRAGMA busy_timeout = 5000'); }
  r.done();
});

test('silence after a reading is not evidence, neither for a problem nor for its end', () => {
  const r = rig([sensor('ph', { warnHigh: 6.5 }), sensor('leak', { type: 'boolean', min: 0, max: 1, unit: '', warnHigh: 0.5 }), sensor('ec')]);
  r.run(2, { ph: 9, leak: 0, ec: 1 });
  r.run(100, { ec: 1 });
  assert.deepEqual(r.open(), []);
  r.run(60, { ec: 1 });
  r.run(1, { ph: 9, leak: 0, ec: 1 });
  assert.ok(!r.open().includes('high ph'), 'two readings far apart say nothing about the time between');
  r.run(300, { ph: 9, leak: 1, ec: 1 });
  assert.deepEqual(r.open().sort(), ['high leak', 'high ph']);
  r.run(2, { ph: 6, ec: 1 });
  r.run(1, { leak: 0, ec: 1 });
  r.run(110, { ec: 1 });
  assert.deepEqual(r.open(), ['high ph'], 'an on/off sensor has to say it only once');
  r.done();
});

test('a leak that is reported just once still alerts', () => {
  const r = rig([sensor('leak', { type: 'boolean', min: 0, max: 1, unit: '', warnHigh: 0.5 }), sensor('ec')]);
  r.run(5, { leak: 0, ec: 1 });
  r.run(1, { leak: 1, ec: 1 });
  r.run(15, { ec: 1 });
  assert.deepEqual(r.open(), ['high leak']);
  r.done();
});

test('a dead controller is one alert, also when its last contact was saved before its last reading', () => {
  const r = rig([sensor('ph'), sensor('ec')]);
  r.run(200, { ph: 6, ec: 1 });
  col.nodes.put('other', { id: 'other', projectId: r.id, name: 'Other', lastSeen: clock, channels: ['ph'] });
  for (let i = 0; i < 200; i++) { col.nodes.get('other').lastSeen = clock + SECOND; if (!i) col.nodes.get(r.node).lastSeen -= 55 * SECOND; clock += SECOND; ingest(r.project, { ph: 6 }); watch(); }
  assert.deepEqual(r.open(), ['offline ' + r.node]);
  col.nodes.del('other');
  r.done();
});

test('contact now and then: one alert, which says when that was, and ends once contact is regular', () => {
  for (const every of [125, 138, 151]) {
    const r = rig([sensor('ph')]);
    r.run(200, { ph: 6 });
    let heard;
    for (let i = 0; i < 60; i++) { r.run(every - 1, {}, false); r.run(1, { ph: 6 }); heard = clock; }
    r.run(124, {}, false);
    assert.equal(r.rows().length, 1, `every ${every} s`);
    r.run(60, {}, false);
    assert.equal(r.rows()[0].value, heard);
    for (let i = 0; i < 4; i++) { r.run(1, { ph: 6 }); r.run(99, {}, false); }
    assert.deepEqual(r.open(), []);
    r.done();
  }
});

test('a limit changed while the controller is away is shown', () => {
  const r = rig([sensor('ph', { warnHigh: 6.5 })]);
  r.run(70, { ph: 9 });
  r.run(200, {}, false);
  col.projects.update(r.id, { channels: [sensor('ph', { warnHigh: 8 })] });
  r.run(1, {}, false);
  assert.deepEqual([r.rows()[0].bound, r.rows()[0].cleared], [8, null]);
  col.projects.update(r.id, { channels: [sensor('ph', { warnHigh: 10 })] });
  r.run(1, {}, false);
  assert.equal(r.rows()[0].reason, 'limit');
  r.done();
});

test('old readings neither open nor end an alert', () => {
  const r = rig([sensor('ph', { warnHigh: 6.5 })]);
  r.run(100, { ph: 7 });
  r.run(100, {}, false);
  assert.ok(r.open().includes('high ph'), 'still the last thing known');
  r.done();
});

test('emergency stop, limits and controllers without them, as automation reports them', () => {
  const r = rig([sensor('ph'), { key: 'pump', label: 'Pump', kind: 'actuator', type: 'boolean', min: 0, max: 1 }]);
  const state = { stop: false, limited: [], unprotected: [] };
  const box = col.nodes.get(r.node);
  const run = (seconds, here = true) => { for (let i = 0; i < seconds; i++) { clock += SECOND; if (here) box.lastSeen = clock; watch((p) => (p.id === r.id ? state : null)); } };
  const limit = (reason) => { state.limited = reason ? [{ key: 'pump', label: 'Pump', reason }] : []; };
  clock += HOUR; // the computer slept: controllers and sensors get time, a stop does not need it
  state.stop = true;
  limit('Level has not sent a reading');
  run(3);
  assert.deepEqual(r.open(), ['stop project']);
  state.stop = false;
  limit(null);
  run(1);
  assert.deepEqual(r.open(), [], 'over as soon as it is released');
  run(200);

  limit('it has only just stopped');
  run(60);
  assert.deepEqual(r.open(), [], 'an ordinary pause');
  limit('Level is too low');
  run(1);
  limit(null);
  assert.deepEqual(r.open(), ['limited pump'], 'also when it stopped the output only for a moment');
  run(10 * 60);
  limit('its running time for today is used up');
  run(2);
  limit(null);
  run(14 * 60);
  assert.deepEqual([r.open(), r.rows().at(-1).detail], [['limited pump'], 'its running time for today is used up'], 'again within 15 minutes is the same alert');
  run(2 * 60);
  assert.deepEqual(r.open(), []);

  state.unprotected = [{ id: r.node, name: 'Box' }];
  run(30);
  state.unprotected = [];
  run(30);
  state.unprotected = [{ id: r.node, name: 'Box' }];
  run(50);
  assert.deepEqual(r.open(), [], 'time to confirm new limits');
  run(20);
  assert.deepEqual(r.open(), [`unprotected ${r.node}`]);
  run(10, false);
  watch(() => { throw new Error('made-up failure'); });
  assert.deepEqual(r.open(), [`unprotected ${r.node}`], 'not known is not over');
  state.unprotected = [];
  run(15);
  assert.deepEqual(r.open(), []);
  r.done();
});

test('automation settings that cannot be read end no alert about limits: nobody knows', () => {
  const r = rig([sensor('ph'), { key: 'pump', label: 'Pump', kind: 'actuator', type: 'boolean', min: 0, max: 1 }]);
  let state = { stop: false, limited: [{ key: 'pump', label: 'Pump', reason: 'Level is too low' }], unprotected: [{ id: r.node, name: 'Box' }] };
  const run = (seconds) => { for (let i = 0; i < seconds; i++) { clock += SECOND; col.nodes.get(r.node).lastSeen = clock; watch((p) => (p.id === r.id ? state : null)); } };
  run(300);
  const both = ['limited pump', `unprotected ${r.node}`];
  assert.deepEqual(r.open().sort(), both);
  state = { stop: true, unreadable: true, limited: [], unprotected: [] };
  run(30 * 60);
  assert.deepEqual(r.open().sort(), [...both, 'stop project'].sort());
  state = { stop: false, limited: [], unprotected: [] };
  run(20 * 60);
  assert.deepEqual(r.open(), []);
  r.done();
});

test('switching between simulation and hardware ends the alerts of the other', () => {
  const r = rig([sensor('ph', { warnHigh: 6.5 })], true);
  r.run(100, { ph: 7 });
  assert.deepEqual([r.open(), r.rows()[0].simulated], [['high ph'], 1]);
  col.projects.update(r.id, { sim: { enabled: false } });
  switchSource(r.project);
  r.run(2, {}, false);
  assert.deepEqual([r.open(), r.rows()[0].reason], [[], 'source']);
  r.done();
});

test('a removed channel ends its alerts', () => {
  const r = rig([sensor('ph', { warnHigh: 6.5 })]);
  r.run(100, { ph: 7 });
  col.projects.update(r.id, { channels: [sensor('ec')] });
  r.run(1, { ec: 1 });
  assert.deepEqual([r.open(), r.rows()[0].reason], [[], 'removed']);
  r.done();
});

test('a snooze lasts as long as promised, even when the problem comes back', () => {
  const r = rig([sensor('ph', { warnHigh: 6.5 })]);
  r.run(100, { ph: 7 });
  const until = clock + 10 * MINUTE;
  db.prepare('UPDATE alerts SET snoozed = ? WHERE project = ?').run(until, r.id);
  r.run(100, { ph: 6 });
  r.run(100, { ph: 7 });
  assert.equal(r.rows().at(-1).snoozed, until);
  assert.ok(clock < until);
  r.run(500, { ph: 6 });
  r.run(100, { ph: 7 });
  assert.equal(r.rows().at(-1).snoozed, null, 'and no longer');
  r.done();
});

test('a controller that never confirms the limits of its project raises an alert', () => {
  const r = rig([sensor('ph'), { key: 'pump', label: 'Pump', kind: 'actuator', type: 'boolean', min: 0, max: 1, unit: '' }]);
  const doc = { ...EMPTY, limits: { pump: { maxOnSec: 600 } } };
  db.prepare("INSERT INTO automation (project, doc, state, stop, set_print, revision) VALUES (?, ?, ?, 0, '', 1)").run(r.id, JSON.stringify(doc), JSON.stringify(newState()));
  r.run(70, { ph: 6 });
  assert.deepEqual(r.open(), [`unprotected ${r.node}`]);
  // Another one of the same name, which has confirmed them.
  const { revision } = db.prepare('SELECT revision FROM automation WHERE project = ?').get(r.id), twin = `${r.node}b`;
  col.nodes.put(twin, { id: twin, projectId: r.id, name: 'Box', limits: revision, lastSeen: clock, channels: [] });
  for (let i = 0; i < 90; i++) { clock += SECOND; col.nodes.get(twin).lastSeen = clock; col.nodes.get(r.node).lastSeen = clock; watch(); }
  assert.ok(!r.open().includes(`unprotected ${twin}`), 'told apart by more than the name');
  assert.ok(r.open().includes(`unprotected ${r.node}`));
  col.nodes.del(twin);
  r.done();
});

test('the emergency stop raises an alert at once, and releasing it ends the alert', async (t) => {
  Date.now = real;
  const { hub, owner } = await Hub.claimed(t);
  const p = await owner.project(), url = `/api/projects/${p.id}`;
  const until = async (kind, there, not = null) => {
    for (let i = 0; i < 80; i++) {
      const a = (await owner.call('GET', '/api/alerts')).data.open.find((x) => x.kind === kind && x.id !== not);
      if (!!a === there) return a;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail(`${kind} ${there ? 'did not open' : 'did not end'}`);
  };
  assert.equal((await owner.call('POST', `${url}/stop`, {})).status, 200);
  assert.equal((await until('stop', true)).simulated, true);
  await owner.stepUp();
  // Released and pressed again between two looks: that is another stop, and the owner has not seen it. Also over a restart.
  const { id } = await until('stop', true);
  assert.equal((await owner.call('POST', `/api/alerts/${id}/acknowledge`, {})).status, 200);
  assert.equal((await owner.call('POST', `${url}/stop/release`, {})).status, 200);
  assert.equal((await owner.call('POST', `${url}/stop`, {})).status, 200);
  const second = await until('stop', true, id);
  assert.deepEqual([second.acked, second.value], [null, null]);
  await hub.restart();
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal((await until('stop', true)).id, second.id, 'a restart alone makes no other stop');
  const released = await owner.call('POST', `${url}/stop/release`, {});
  assert.equal(released.status, 200, JSON.stringify(released.data));
  await until('stop', false);
});

test('a dosing pump that nobody stops is an alert, whatever dosing is switched to', async () => {
  Date.now = () => clock;
  let { run, waitsForOwner } = await import('../server/dosing-hub.js');
  const pump = (output) => ({ output, mlPerSec: 0.5, doseMl: 5, dailyMl: 60 });
  const plan = { version: 1, sensors: { ph: 'ph', ec: 'ec', level: 'level' }, mixer: 'mixer', batch: 'b', litres: 100, acid: pump('acid'), base: pump('base'), feeds: [pump('feed')], mixSec: 120, steadySec: 30, oppositeSec: 14_400, maxDoses: 10, calibrateDays: 30 };
  const act = (key) => ({ key, label: key, kind: 'actuator', type: 'boolean', unit: '', min: 0, max: 1 });
  const p = rig([sensor('ph'), sensor('ec'), sensor('level'), act('mixer'), act('acid'), act('base'), act('feed')], true), other = rig([sensor('ph')], true);
  const doc = { ...EMPTY, limits: {} };
  let stop = false, gap = SECOND;
  const go = (seconds, on = {}) => {
    for (let i = 0; i < seconds; i++) {
      clock += SECOND;
      const readings = Object.fromEntries(Object.entries({ ph: 6, ec: 1.5, level: 80, mixer: 1, acid: 0, base: 0, feed: 0, ...on }).filter(([, v]) => v !== null).map(([k, v]) => [k, { v, age: 500 }]));
      run(p.project, { elapsed: gap, stop, byHub: false, readings, usable: Object.fromEntries(Object.keys(readings).map((k) => [k, { ok: true }])), outs: {}, manual: {}, doc });
      gap = SECOND;
      watch((x) => (x.id === p.id ? { stop, limited: [], unprotected: [], waiting: waitsForOwner(x) } : null));
    }
  };
  const acknowledge = async (id) => {
    let fn;
    const { registerAlerts } = await import('../server/alerts.js');
    registerAlerts((method, where, _, f) => (where.endsWith('/acknowledge') ? (fn = f) : null));
    fn({ params: { id: String(id) } });
    return db.prepare('SELECT acked FROM alerts WHERE id = ?').get(id);
  };
  const pumps = () => db.prepare("SELECT * FROM alerts WHERE project = ? AND kind = 'pump' AND cleared IS NULL").all(p.id);
  db.prepare("INSERT INTO dosing (project, plan, state, enabled, off_reason) VALUES (?, ?, ?, NULL, 'You switched it off.')").run(p.id, JSON.stringify(plan), '{"phase":"x"}');
  // What is saved is no state yet, so dosing is stopped already, for another reason, and off. Nothing of that waits for the owner.
  go(5);
  assert.deepEqual(p.open(), []);
  go(40, { acid: 1 });
  assert.match(pumps()[0].detail, /"acid" runs although it should be off\. Cut its power/);
  assert.deepEqual(p.open(), ['pump dosing']);
  stop = true;
  go(20, { acid: 1 });
  assert.deepEqual(p.open(), ['pump dosing', 'stop project'].sort(), 'a stop does not hide it');
  stop = false;
  go(5, { acid: 0 });
  go(5, { acid: 1 });
  go(20, { acid: 0 });
  assert.equal(pumps().length, 1, 'a relay that chatters is one alert');
  go(65);
  assert.deepEqual(p.open(), []);
  // And one that begins during the emergency stop.
  stop = true;
  go(40, { base: 1 });
  assert.equal(pumps().length, 1);
  stop = false;
  // Not heard from is not off.
  go(200, { base: null });
  assert.equal(pumps().length, 1, 'it ran when it was last heard from');
  // A second one that chatters is said once. What the owner has seen stays seen.
  go(20, { acid: 1, base: 1 });
  assert.match(pumps()[0].detail, /"acid" runs[^]*"base" runs/);
  assert.ok((await acknowledge(pumps()[0].id)).acked);
  for (let i = 0; i < 6; i++) go(20, { acid: i % 2, base: 1 });
  assert.ok(pumps()[0].acked);
  clock += 70 * SECOND; // the computer slept
  gap = 70 * SECOND;
  go(60, { acid: 1, base: 1 });
  assert.ok(pumps()[0].acked, 'a sleep changes nothing');
  go(70, { base: 1 });
  assert.doesNotMatch(pumps()[0].detail, /acid/);
  // Dosing stopped because of one pump, another runs on as well, and the hub starts again. At first it has no readings.
  const first = { run, waitsForOwner }, { runsOn } = await import('../server/dosing.js');
  const { state } = db.prepare('SELECT state FROM dosing WHERE project = ?').get(p.id);
  const saved = state === '{"phase":"x"}' ? (await import('../server/dosing.js')).newDosing() : JSON.parse(state);
  db.prepare('UPDATE dosing SET state = ? WHERE project = ?').run(JSON.stringify({ ...saved, plan: JSON.stringify(plan), phase: 'stopped', why: runsOn('acid') }), p.id);
  for (const start of ['one', 'two']) {
    ({ run, waitsForOwner } = await import(`../server/dosing-hub.js?${start}`));
    go(3, { acid: null, base: null });
    if (start === 'two') assert.ok(pumps()[0].acked, 'a restart changes nothing');
    go(40, { acid: 1, base: 1 });
    assert.match(pumps()[0].detail, /"acid" runs[^]*"base" runs[^]*Continue/);
    if (start === 'one') await acknowledge(pumps()[0].id);
    else assert.ok(pumps()[0].acked);
  }
  ({ run, waitsForOwner } = first);
  go(70, { base: 1 });
  // Out of the plan, nobody would watch it. Without a plan, somebody still does.
  const { registerDosing } = await import('../server/dosing-hub.js'), { sha256 } = await import('../server/security.js');
  const held = (sec) => ({ safe: 0, maxOnSec: sec, restSec: 60, maxDailySec: 130, interlocks: [{ sensor: 'mixer', block: 'off' }, { sensor: 'level', block: 'below', at: 30, clear: 35 }] });
  const routes = new Map(), limits = Object.fromEntries(['acid', 'base', 'feed'].map((k) => [k, held(25)]));
  registerDosing((method, where, _, fn) => routes.set(`${method} ${where}`, fn), { docOf: () => ({ ...doc, limits }), stopped: () => stop, look: () => {} });
  db.prepare("INSERT INTO batches (id, project, plant, name, variety, place, notes, stages, stage, stage_started, started, created) VALUES ('b', ?, 'x', 'x', '', '', '', '[]', '', 0, 0, 0)").run(p.id);
  const put = (from, next) => routes.get('PUT /api/projects/:id/dosing')({ params: { id: p.id }, ip: '', body: { base: sha256(JSON.stringify(from)), plan: next } });
  const { base: _, ...without } = plan;
  assert.throws(() => put(plan, without), (e) => e.code === 'pump_running' && /“base” still runs/.test(e.message));
  go(70, { base: null });
  assert.throws(() => put(plan, without), (e) => e.code === 'pump_running', 'nobody knows that it is off');
  go(40, { base: 1 });
  put(plan, null);
  go(130, { base: 1 });
  assert.equal(pumps().length, 1, 'the last plan still counts');
  assert.throws(() => put(null, without), (e) => e.code === 'pump_running');
  go(70);
  assert.deepEqual(p.open(), []);
  put(null, without);
  p.done();
  other.done();
});

test('reading, acknowledging and snoozing over the network', async (t) => {
  Date.now = real; // the hub runs on real time
  const { hub, owner } = await Hub.claimed(t);
  const p = await owner.project();
  await owner.call('PATCH', `/api/projects/${p.id}`, { sim: false });
  const c = p.channelDefs.find((x) => x.kind === 'sensor' && (x.warnHigh ?? x.warnLow) !== undefined);
  await hub.restart(() => {
    const d = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
    const add = d.prepare("INSERT INTO alerts (project, kind, subject, simulated, label, value, bound, unit, opened, cleared, reason) VALUES (?, ?, ?, 0, 'Made-up', 9, 8, 'pH', ?, ?, ?)");
    for (let i = 0; i < 60; i++) add.run(p.id, 'high', c.key, hub.now() - HOUR + i, hub.now() - HOUR + i + 1, 'over');
    // The restarted hub has no reading of it, so it can neither end nor repeat.
    add.run(p.id, c.warnHigh !== undefined ? 'high' : 'low', c.key, hub.now() - 1000, null, null);
    d.close();
  });
  const list = async () => (await owner.call('GET', '/api/alerts')).data.open;
  const [a, ...rest] = await list();
  assert.deepEqual([rest.length, a.projectName, a.acked, a.snoozed], [0, p.name, null, null]);

  const first = (await owner.call('POST', `/api/alerts/${a.id}/acknowledge`)).data.alert.acked;
  assert.ok(first > 0);
  assert.equal((await owner.call('POST', `/api/alerts/${a.id}/acknowledge`)).data.alert.acked, first, 'the first time counts');
  const { snoozed } = (await owner.call('POST', `/api/alerts/${a.id}/snooze`, { minutes: 60 })).data.alert;
  assert.ok(Math.abs(snoozed - hub.now() - HOUR) < 5000);
  assert.equal((await list())[0].snoozed, snoozed);
  await hub.restart();
  assert.deepEqual([(await list())[0].acked, (await list())[0].snoozed], [first, snoozed], 'both are remembered after a restart');
  assert.equal((await owner.call('POST', `/api/alerts/${a.id}/snooze`, { minutes: 0 })).data.alert.snoozed, null);
  for (const minutes of [-1, 1.5, 1e9, '60', null]) assert.equal((await owner.call('POST', `/api/alerts/${a.id}/snooze`, { minutes })).status, 400, String(minutes));
  assert.equal((await owner.call('POST', '/api/alerts/1/acknowledge')).status, 404, 'one that is over');

  const page1 = (await owner.call('GET', '/api/alerts/history')).data;
  const page2 = (await owner.call('GET', `/api/alerts/history?before=${page1.alerts.at(-1).id}&project=${p.id}`)).data;
  assert.deepEqual([page1.alerts.length, page1.more, page2.alerts.length, page2.more], [50, true, 10, false]);
  assert.equal((await owner.call('GET', '/api/alerts/history?project=other')).data.alerts.length, 0);

  // Signed out, or without the anti-forgery header: nothing.
  for (const [m, url] of [['GET', '/api/alerts'], ['GET', '/api/alerts/history'], ['POST', `/api/alerts/${a.id}/acknowledge`], ['POST', `/api/alerts/${a.id}/snooze`]]) {
    assert.equal((await owner.call(m, url, m === 'POST' ? { minutes: 5 } : undefined, { Cookie: undefined })).status, 401, url);
    if (m === 'POST') assert.equal((await owner.call(m, url, { minutes: 5 }, { 'X-EG-CSRF': 'wrong' })).status, 403, url);
  }
  assert.equal((await owner.call('DELETE', `/api/projects/${p.id}`)).status, 200);
  assert.equal((await owner.call('GET', '/api/alerts/history')).data.alerts.length, 0);
});

test('after a start, the alert of a running pump keeps its words until the pumps were heard, for 45 seconds at most', async (t) => {
  Date.now = () => clock;
  const elapsed = performance.now.bind(performance);
  let passed = 0;
  t.mock.method(performance, 'now', () => elapsed() + passed); // the stopwatch of the hub goes with the clock of this test
  const { newDosing, runsOn } = await import('../server/dosing.js');
  const pump = (output) => ({ output, mlPerSec: 0.5, doseMl: 5, dailyMl: 60 });
  const plan = { version: 1, sensors: { ph: 'ph', ec: 'ec', level: 'level' }, mixer: 'mixer', batch: 'b', litres: 100, acid: pump('acid'), base: pump('base'), feeds: [pump('feed')], mixSec: 120, steadySec: 30, oppositeSec: 14_400, maxDoses: 10, calibrateDays: 30 };
  const act = (key) => ({ key, label: key, kind: 'actuator', type: 'boolean', unit: '', min: 0, max: 1 });
  let starts = 0;
  for (const [why, used, now] of [['The time since the last look is not known.', [{ output: 'acid', role: 'acid', feeds: 1, ml: 70, age: 0, span: 0 }], plan], [runsOn('acid'), [], plan], [runsOn('acid'), [], null]]) { // null: the owner has deleted the plan
    const p = rig([sensor('ph'), sensor('ec'), sensor('level'), act('mixer'), act('acid'), act('base'), act('feed')], true);
    db.prepare("INSERT INTO dosing (project, plan, state, enabled) VALUES (?, ?, ?, ?)").run(p.id, JSON.stringify(now), JSON.stringify({ ...newDosing(), plan: JSON.stringify(plan), phase: 'stopped', why, stops: 1, used }), now ? 1 : null);
    let hub;
    const start = async () => (hub = await import(`../server/dosing-hub.js?early${++starts}`));
    const go = (seconds, on) => {
      const said = new Set();
      for (let i = 0; i < seconds; i++) {
        clock += SECOND;
        passed += SECOND;
        const readings = Object.fromEntries(Object.entries({ ph: 6, ec: 1.5, level: 80, mixer: 1, feed: 0, ...on }).filter(([, v]) => v !== null).map(([k, v]) => [k, { v, age: 500 }]));
        hub.run(p.project, { elapsed: SECOND, stop: false, byHub: false, readings, usable: Object.fromEntries(Object.keys(readings).map((k) => [k, { ok: true }])), outs: {}, manual: {}, doc: { ...EMPTY, limits: {} } });
        watch((x) => (x.id === p.id ? { stop: false, limited: [], unprotected: [], waiting: hub.waitsForOwner(x) } : null));
        said.add(row()?.detail);
      }
      return [...said];
    };
    const row = () => p.rows().find((a) => a.kind === 'pump' && a.cleared === null);
    await start();
    go(60, { acid: 1, base: 1 });
    const { id, detail } = row();
    assert.match(detail, /"acid" runs[^]*"base" runs/);
    db.prepare('UPDATE alerts SET acked = ? WHERE id = ?').run(clock, id);
    // Both are heard again at once.
    await start();
    assert.deepEqual(go(60, { acid: 1, base: 1 }), [detail], why);
    // Only the other one is.
    await start();
    assert.deepEqual(go(44, { acid: null, base: 1 }), [detail], why);
    go(60, { acid: 1, base: 1 });
    // One is not heard from again. After a while, the alert says only what the hub knows.
    await start();
    assert.deepEqual(go(44, { acid: 1, base: null }), [detail], why);
    go(3, { acid: 1, base: null });
    assert.match(row().detail, /"acid" runs/);
    assert.doesNotMatch(row().detail, /"base"/, why);
    p.done();
  }
});
