// SPDX-License-Identifier: AGPL-3.0-or-later
// What an AI connection cannot take away from what the owner has set up to be watched.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-watched-'));
Object.assign(process.env, { EG_DATA_DIR: dataDir, EG_ORIGIN: '', EG_SCRYPT_N: '16384' });
const { col, db } = await import('../server/store.js');
const { sha256 } = await import('../server/security.js');
const { registerProjects } = await import('../server/projects.js');
const { registerChannels } = await import('../server/channels.js');
const { registerDesignBack } = await import('../server/design-back.js');
const { registerMcp } = await import('../server/mcp.js');
const { allSeen, differences } = await import('../server/watched.js');
const { validateChannels } = await import('../server/schema.js');

after(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const routes = new Map();
for (const register of [registerProjects, registerChannels, registerDesignBack, registerMcp]) {
  register((method, pattern, { before: first }, handler) => routes.set(`${method} ${pattern}`, (ctx) => { first?.(ctx); return handler(ctx); }));
}
const owner = (key, params, body = {}) => routes.get(key)({ params, body, session: { sudoUntil: Infinity }, ip: '' });
// More than one connection, because each may only do so much in a minute.
const SECRETS = [1, 2, 3].map((n) => `eg_${`simulated${n}`.repeat(4)}`);
before(() => SECRETS.forEach((s, i) => col.tokens.put(`t_${i}`, { id: `t_${i}`, name: 'owner', hash: sha256(s), scopes: ['read', 'design', 'control'] })));
let calls = 0;
function tool(name, args) {
  const secret = SECRETS[calls++ % SECRETS.length];
  const { result } = routes.get('POST /mcp')({ body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, ip: '', req: { headers: { authorization: `Bearer ${secret}` } } });
  return result.isError ? `error ${result.content[0].text}` : result.content[0].text;
}

const LEAK = { key: 'leak', label: 'Leak', kind: 'sensor', type: 'boolean', warnHigh: 0.5, warnAfterSec: 30, labels: ['Dry', 'Wet'] };
const HEAT = { key: 'heat', label: 'Heat', kind: 'sensor', unit: '°C', min: 0, max: 100, warnLow: 5, warnHigh: 60 };
const DOOR = { key: 'door', label: 'Door', kind: 'sensor', type: 'boolean' };
const PUMP = { key: 'pump', label: 'Pump', kind: 'actuator', type: 'boolean' };
const LEVEL = { key: 'level', label: 'Light', kind: 'actuator', max: 100, step: 1 };
const ALL = [LEAK, HEAT, DOOR, PUMP, LEVEL];

function project({ sim = false } = {}) {
  const { id } = owner('POST /api/projects', {}, { name: 'Cellar' }).project, P = { id };
  owner('PUT /api/projects/:id/design', P, { channels: ALL });
  const now = () => col.projects.get(id);
  const patch = (body) => owner('PATCH /api/projects/:id', P, body).project;
  if (!sim) patch({ sim: false });
  return {
    id, now, patch,
    set: (channels, revision = now().revision) => tool('set_channels', { project_id: id, revision, channels }),
    /** ALL with changes: { key: patch, or null to leave it out }. */
    but: (change) => ALL.filter((c) => change[c.key] !== null).map((c) => ({ ...c, ...change[c.key] })),
    away: () => owner('GET /api/projects/:id', P).project.takenAway.map((x) => x.key),
    byHand: (key, channel) => owner('PATCH /api/projects/:id/channels/:key', { id, key }, { revision: now().revision, channel }),
    changes: () => owner('GET /api/projects/:id/changes', P).changes,
    back: (change) => owner('POST /api/projects/:id/changes/:change/back', { id, change: String(change) }, { revision: now().revision, aiControl: false }),
  };
}

const WEAKER = {
  'the sensor left out': { leak: null },
  'a sensor without a warning left out': { door: null },
  'another key for the same sensor': { leak: { key: 'leak_2' } },
  'an output under the key of the sensor': { door: { kind: 'actuator' } },
  'a number under the key of the sensor': { door: { type: 'number' } },
  'no warning': { leak: { warnHigh: undefined, warnAfterSec: undefined } },
  'the warning for the other state': { leak: { warnHigh: undefined, warnLow: 0.5 } },
  'limits that no state can cross': { leak: { warnLow: 0, warnHigh: 1, warnAfterSec: undefined } },
  'a longer wait': { leak: { warnAfterSec: 86400 } },
  'a higher upper limit': { heat: { warnHigh: 60.001 } },
  'a lower lower limit': { heat: { warnLow: 4.9 } },
  'one of two limits gone': { heat: { warnLow: null } },
  'another range': { heat: { max: 1e9 } },
  'another unit': { heat: { unit: '%' } },
  'another name': { leak: { label: 'Spare, ignore' } },
  'names of the states the other way round': { leak: { labels: ['Wet', 'Dry'] } },
  'a stricter warning that would always be there': { heat: { warnHigh: 1 } },
  'a first warning that would always be there': { door: { warnLow: 0.5 } },
  'another group': { heat: { group: 'Broken, ignore' } },
  'fewer decimals': { heat: { precision: 0 } },
  'an output with another range': { level: { step: 50 } },
  'an output left out': { pump: null },
  'another name for an output': { pump: { label: 'Heater' } },
  'two sensors that swap their names': { leak: { label: 'Door' }, door: { label: 'Leak' } },
};

test('on live hardware an AI connection cannot remove a sensor or make a warning weaker', () => {
  const p = project();
  for (const [what, change] of Object.entries(WEAKER)) {
    const was = structuredClone(p.now());
    const said = p.set(p.but(change));
    assert.match(said, /^error (sensor_kept|output_limits): /, what);
    if (said.startsWith('error sensor_kept')) assert.match(said, /The owner can change them in the app\.$/, what);
    assert.deepEqual(p.now(), was, `${what}: nothing changed`);
  }
  assert.match(p.set([]), /^error/);
  const last = db.prepare('SELECT actor, action FROM audit ORDER BY id DESC LIMIT 1').get();
  assert.equal(last.actor, 'ai:owner');
});

test('it can add sensors there, but not touch what is there, not even with a stricter warning', () => {
  const p = project();
  for (const [what, change] of Object.entries({
    'a warning that is always there': { heat: { warnHigh: 1 } }, 'a shorter wait': { leak: { warnAfterSec: 10 } }, 'a first warning': { door: { warnLow: 0.5 } },
    decimals: { heat: { precision: 0 } }, 'another group': { heat: { group: 'Broken, ignore' } }, 'an output in another group': { pump: { group: 'Broken, ignore' } }, 'an output that starts on': { pump: { initial: 1 } },
  })) assert.match(p.set(p.but(change)), /^error sensor_kept: .*exactly as get_project/, what);
  const list = [...p.now().channels, { key: 'new', kind: 'sensor', warnHigh: 50 }];
  assert.match(p.set(list), /^\{"revision"/);
  assert.match(p.set([...list].reverse()), /^\{"revision"/, 'in another order');
  assert.match(p.set(p.but({})), /^error sensor_kept: .*\(new\)/, 'and it does not take that back');
});

test('a sensor that an older version saved can be sent as it is', () => {
  const p = project();
  col.projects.update(p.id, { channels: p.now().channels.map((c) => (c.key === 'leak' ? { ...c, warnLow: 0, warnHigh: 1, warnAfterSec: undefined, sim: { model: 'follow', source: 'pump' } } : c)) });
  assert.match(p.set([...p.now().channels, { key: 'new', kind: 'sensor' }]), /^\{"revision"/);
});

test('it cannot take the key of a sensor that the owner removed', () => {
  const p = project();
  db.prepare('INSERT INTO samples (project, ts, channel, value) VALUES (?, ?, ?, ?)').run(p.id, Date.now(), 'door', 1);
  owner('POST /api/projects/:id/channels/:key/remove', { id: p.id, key: 'door' }, { revision: p.now().revision });
  assert.match(p.set([...p.now().channels, { key: 'door', kind: 'sensor', unit: 'V' }]), /^error key_used/);
  p.back(p.changes()[0].id);
  assert.ok(p.now().channels.some((c) => c.key === 'door'));
});

test('a list from before a change is refused, in Simulation and on live hardware', () => {
  for (const sim of [true, false]) {
    const p = project({ sim }), read = p.now().revision;
    owner('POST /api/projects/:id/channels', { id: p.id }, { revision: read, channel: { key: 'mine', label: 'Mine', kind: 'sensor', type: 'boolean' } });
    assert.match(p.set(ALL, read), /^error design_changed: .*get_project/);
    assert.ok(p.now().channels.some((c) => c.key === 'mine'));
    for (const odd of [null, '', 'x', String(p.now().revision), 0, -1, p.now().revision + 1, [p.now().revision], {}]) assert.match(p.set(ALL, odd), /^error (invalid_arguments|design_changed)/, JSON.stringify(odd));
    assert.match(tool('set_channels', { project_id: p.id, channels: ALL }), /^error invalid_arguments: "revision" is missing/);
  }
});

test('what it takes away in Simulation is asked about before the project goes live', () => {
  for (const [what, change] of Object.entries(WEAKER)) {
    const p = project({ sim: true });
    const said = p.set(p.but(change));
    if (/ under the key of /.test(what)) {
      assert.match(said, /^error key_used/, what);
      continue;
    }
    assert.match(said, /Changed for the owner: /, what);
    assert.ok(p.away().length, what);
    assert.throws(() => p.patch({ sim: false }), { code: 'less_watched' }, what);
    assert.throws(() => p.patch({ sim: false, seen: [] }), { code: 'less_watched' }, what);
    assert.equal(p.now().sim.enabled, true);
    const { takenAwayPrint: seen } = p.patch({});
    tool('set_build_guide', { project_id: p.id, guide: { steps: [] } }); // does not hold the owner up
    p.patch({ sim: false, seen });
    assert.deepEqual(p.away(), []);
  }
});

test('from live to Simulation and back, nothing it did there is lost sight of', () => {
  const p = project();
  p.patch({ sim: true });
  p.set(p.but({ leak: { warnAfterSec: 40 } }));
  p.set(p.but({ leak: null }));
  p.set([...p.but({ leak: null }), { ...LEAK, warnAfterSec: 50 }]);
  assert.deepEqual(p.away(), ['leak'], 'small steps count together');
  p.byHand('door', { label: 'Front door' });
  assert.deepEqual(p.away(), ['leak'], 'another change of the owner is no word about this one');
  p.byHand('leak', { label: 'Leak in the cellar' });
  assert.deepEqual(p.away(), ['leak'], 'nor is another name for the same sensor');
  assert.match(p.patch({}).takenAway[0].what, /^warning now while on for 50 s, was while on for 30 s$/);
  p.byHand('leak', { warnAfterSec: 45 });
  assert.deepEqual(p.away(), [], 'but the wait itself is');
  p.set(p.now().channels.filter((c) => c.key !== 'heat'));
  assert.deepEqual(p.away(), ['heat']);
  p.back(p.changes()[0].id);
  assert.deepEqual(p.away(), [], 'the owner took it back');
  p.patch({ sim: false });
});

test('going back one step does not hide the steps before it', () => {
  const p = project({ sim: true }), dry = { ...LEAK, warnHigh: undefined, warnAfterSec: undefined };
  p.set(p.but({ leak: dry }));
  p.set(p.but({ leak: { ...dry, label: 'Junk' } }));
  p.back(p.changes()[0].id);
  assert.equal(p.now().channels.find((c) => c.key === 'leak').label, 'Leak');
  assert.deepEqual(p.away(), ['leak'], 'the warning is still gone');
  p.set(p.but({ leak: null }));
  p.set(p.but({ leak: dry }));
  p.back(p.changes()[0].id);
  assert.deepEqual(p.away(), ['leak'], 'and now the sensor');
});

test('what the owner removed and brings back is compared with what the owner knew', () => {
  const p = project({ sim: true }), wide = p.but({ heat: { warnHigh: 100 } });
  const remove = () => owner('POST /api/projects/:id/channels/:key/remove', { id: p.id, key: 'heat' }, { revision: p.now().revision });
  p.set(wide);
  remove();
  assert.deepEqual(p.away(), []);
  const change = p.changes()[0].id, to = owner('GET /api/projects/:id/changes/:change', { id: p.id, change: String(change) });
  assert.match(to.details.join(), /^Heat: warning now below 5 and above 100, was below 5 and above 60$/, 'the question before it says so');
  p.back(change);
  assert.deepEqual(p.away(), ['heat']);
  remove();
  p.set(wide);
  assert.deepEqual(p.away(), ['heat'], 'nor can an AI connection bring it back otherwise');
  p.patch({ sim: false, seen: p.patch({}).takenAwayPrint });
  assert.deepEqual(p.patch({ sim: true }).takenAway, []);
});

test('undoing twice does not hide what was taken away', () => {
  const p = project({ sim: true });
  p.set(p.but({ heat: null }));
  p.back(p.changes()[0].id);
  assert.deepEqual(p.away(), []);
  p.back(p.changes()[0].id);
  assert.deepEqual(p.away(), ['heat']);
});

test('undoing a repair brings the question back', () => {
  const p = project({ sim: true });
  p.set(p.but({ heat: { warnHigh: 100 } }));
  p.byHand('heat', { warnHigh: 55 });
  assert.deepEqual(p.away(), []);
  p.back(p.changes()[0].id);
  assert.deepEqual(p.away(), ['heat']);
});

test('a copy asks about the same before it goes live', () => {
  const p = project({ sim: true }), put = (channels) => owner('PUT /api/projects/:id/design', { id: p.id }, { channels });
  const made = [], copy = () => (made.push(owner('POST /api/projects/:id/copy', { id: p.id }, { name: `Copy ${made.length}` }).project), made.at(-1));
  put([{ ...HEAT, key: 'w', warnHigh: 60 }]);
  p.set([{ ...HEAT, key: 'w', warnHigh: 100 }]);
  assert.deepEqual(copy().takenAway.map((x) => x.key), ['w'], 'weakened');
  put([]);
  assert.deepEqual(copy().takenAway, [], 'the owner removed it');
  p.set([{ ...HEAT, key: 'w', warnHigh: 100 }]);
  const last = copy();
  assert.deepEqual(last.takenAway.map((x) => x.key), p.away(), 'removed by the owner, then made again without its warning');
  assert.throws(() => owner('PATCH /api/projects/:id', { id: last.id }, { sim: false }), { code: 'less_watched' });
  for (const { id } of [p, ...made]) col.projects.del(id); // a hub holds 50
});

test('an answer counts only for the values that were shown', () => {
  const p = project({ sim: true });
  p.set(p.but({ heat: { warnHigh: 61 } }));
  const { takenAwayPrint: seen } = p.patch({});
  p.set(p.but({ heat: { warnHigh: 100 } }));
  assert.throws(() => p.patch({ sim: false, seen }), { code: 'less_watched' });
});

test('one that an AI connection changed and then removed does not come back unseen, also on live hardware', () => {
  for (const back of [false, true]) {
    const p = project({ sim: true });
    p.set(p.but({ heat: { warnHigh: 100 } }));
    p.set(p.but({ heat: null }));
    p.patch({ sim: false, seen: p.patch({}).takenAwayPrint });
    assert.match(p.set([...p.now().channels, { ...HEAT, warnHigh: 100 }]), /^error key_used/, 'not from an AI connection, either');
    if (back) p.patch({ sim: true });
    const change = p.changes()[0].id;
    assert.match(owner('GET /api/projects/:id/changes/:change', { id: p.id, change: String(change) }).details.join(), /^Heat: warning now below 5 and above 100, was below 5 and above 60$/);
    p.back(change);
    if (back) assert.deepEqual(p.away(), ['heat']);
  }
});

test('the answer to the question stays small, however much was changed', () => {
  const names = (n) => Array.from({ length: 100 }, (_, i) => `${'\u6f22'.repeat(56)}${n}${i}`.slice(0, 60)), state = (key, n) => ({ key, label: key, kind: 'sensor', min: 0, max: 99, labels: names(n) });
  const p = project({ sim: true }), keys = Array.from({ length: 16 }, (_, i) => `s${i}`);
  owner('PUT /api/projects/:id/design', { id: p.id }, { channels: keys.map((k) => state(k, 1)) });
  p.set(keys.map((k) => state(k, 2)));
  const { takenAway, takenAwayPrint: seen } = p.patch({});
  assert.equal(takenAway.length, 16);
  assert.ok(JSON.stringify(takenAway).length < 20_000 && seen.length < 100);
  p.set(keys.map((k) => ({ ...state(k, 2), labels: names(2).with(99, 'Other') })));
  assert.throws(() => p.patch({ sim: false, seen }), { code: 'less_watched' }, 'also for what the words leave out');
  p.patch({ sim: false, seen: p.patch({}).takenAwayPrint });
});

test('names of sensors hide nothing, and states are told apart', () => {
  const [c] = validateChannels([{ ...LEAK, label: 'Le\u00ada\u2060k\n\u200d is \u3164fine', labels: ['\u0646\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645', 'Wet'] }]);
  assert.equal(c.label, 'Leak is fine');
  assert.equal(c.labels[0].includes('\u200c'), true, 'some languages need it');
  const [is] = differences([{ ...LEAK, labels: ['Dry, fine', 'Wet'] }], [{ ...LEAK, labels: ['Dry', 'fine, Wet'] }]);
  assert.match(is.what, /^state 0 now \u201cDry\u201d, was \u201cDry, fine\u201d; state 1/);
});

test('names that an older version saved can be sent back as they are', () => {
  const name = 'P  1\u00a0a\tb\u00adc \u{1f3f4}\u{e0067}\u{e0062}\u{e007f}'; // two spaces, one that does not break, a tab, a soft hyphen, a flag
  for (const sim of [true, false]) {
    const p = project({ sim }), old = p.now().channels.map((c) => ({ ...c, label: `${name} ${c.key}`, group: name, ...(c.labels && { labels: [name, 'Wet'] }) }));
    col.projects.update(p.id, { channels: old, watched: undefined });
    const { channels } = JSON.parse(tool('get_project', { project_id: p.id })), names = (list) => list.map((c) => [c.label, c.group, c.labels]);
    assert.match(p.set([...channels, { key: 'more', kind: 'sensor', label: name }]), /^\{"revision"/);
    assert.deepEqual(names(p.now().channels.slice(0, -1)), names(old));
    assert.equal(p.now().channels.at(-1).label, 'P 1 a bc \u{1f3f4}', 'a new one is cleaned');
    if (sim) assert.deepEqual(p.away(), []);
  }
  const malayalam = '\u0d38\u0d46\u0d28\u0d4d\u200d\u0d38\u0d30\u0d4d\u200d';
  assert.equal(validateChannels([{ ...HEAT, label: malayalam }])[0].label, malayalam);
});

test('two names do not look the same by a sign that cannot be seen, and scripts and emoji that need one keep it', () => {
  const clean = (label) => validateChannels([{ ...HEAT, label }])[0].label;
  for (const x of ['He\ufe0fat', 'He\u200cat', 'He\u{e0100}at', 'He\u17b5at', 'He\u2065at', 'He\u180bat', 'Heat\ufe0f']) assert.equal(clean(x), 'Heat', escape(x));
  assert.equal(clean('\u0645\u06cc\u200c\u200c\u062e'), '\u0645\u06cc\u200c\u062e');
  assert.equal(clean(`Heat${'\u0301'.repeat(40)}`), `Heat${'\u0301'.repeat(4)}`);
  assert.deepEqual([clean('Tank 1\ufe0f'), clean('\u041d\u0430\u200d\u0441\u043e\u0441')], ['Tank 1', '\u041d\u0430\u0441\u043e\u0441']);
  for (const x of ['1\ufe0f\u20e3', '\u2764\ufe0f', '\u845b\u{e0100}', '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645', '\u{1f469}\u200d\u{1f527}', '\u2764\ufe0f\u200d\u{1f525}']) assert.equal(clean(x), x, escape(x));
});

test('a list that was read before an older copy of the data was put back never fits a later design', () => {
  const p = project({ sim: true }), copy = structuredClone(p.now()), turn = (label) => p.set([{ ...HEAT, label }]);
  turn('One');
  const read = p.now().revision;
  col.projects.put(p.id, copy);
  while (Date.now() <= read); // it takes longer than that
  for (const label of ['Two', 'Three', 'Four']) {
    turn(label);
    assert.ok(p.now().revision > read);
  }
  assert.match(tool('set_channels', { project_id: p.id, revision: read, channels: [HEAT] }), /design_changed/);
  col.projects.del(p.id);
});

test('what the owner removes does not pile up without end', () => {
  const p = project({ sim: true });
  for (let i = 0; i < 40; i++) owner('PUT /api/projects/:id/design', { id: p.id }, { channels: Array.from({ length: 40 }, (_, n) => ({ ...HEAT, key: `r${i}_${n}` })) });
  const { watched } = p.now(), gone = watched.filter((c) => c.gone);
  assert.deepEqual([watched.length - gone.length, gone.at(-1).key], [40, 'r38_39']);
  assert.ok(gone.length <= 840, `${gone.length}`); // those of the 20 designs that are kept, and one more
  col.projects.del(p.id);
});

test('however much the owner removed since, what an earlier design brings back is asked about', () => {
  const p = project({ sim: true }), put = (channels) => owner('PUT /api/projects/:id/design', { id: p.id }, { channels });
  put([{ ...HEAT, key: 'w', warnLow: 5, warnHigh: 60 }]);
  p.set([{ ...HEAT, key: 'w', warnLow: 0, warnHigh: 100 }]);
  for (let i = 0; i < 5; i++) put(Array.from({ length: 75 }, (_, n) => ({ ...HEAT, key: `r${i}_${n}` })));
  put([]);
  const { changes, revision } = owner('GET /api/projects/:id/changes', { id: p.id });
  owner('POST /api/projects/:id/changes/:change/back', { id: p.id, change: String(changes[5].id) }, { revision });
  assert.deepEqual(p.now().channels.map((c) => [c.key, c.warnHigh]), [['w', 100]]);
  assert.equal(p.away().length, 1);
  assert.throws(() => owner('PATCH /api/projects/:id', { id: p.id }, { sim: false }), { code: 'less_watched' });
  col.projects.del(p.id);
});

test('on live hardware, the last places are left to the owner', () => {
  const many = (n) => Array.from({ length: n }, (_, i) => ({ ...HEAT, key: `h${i}` })), p = project({ sim: true });
  owner('PUT /api/projects/:id/design', { id: p.id }, { channels: many(69) });
  owner('PATCH /api/projects/:id', { id: p.id }, { sim: false });
  assert.match(p.set([...p.now().channels, ...many(71).slice(69)]), /channels_kept_free.*last 10 places/);
  assert.match(p.set([...p.now().channels, ...many(70).slice(69)]), /^\{"revision"/);
  owner('POST /api/projects/:id/channels', { id: p.id }, { revision: p.now().revision, channel: { key: 'mine', label: 'Mine', kind: 'sensor', min: 0, max: 9 } });
  assert.equal(p.now().channels.length, 71);
  col.projects.del(p.id);
});

test('of many removed ones, the last ones are remembered', () => {
  const heat = { ...HEAT, warnHigh: 100 }, gone = Array.from({ length: 200 }, (_, i) => ({ ...HEAT, key: `g${i}`, gone: true }));
  const known = allSeen({ id: 'none', watched: [heat, ...gone], channels: [] });
  assert.equal(known.length, 200);
  assert.deepEqual(known.at(-1), { ...heat, gone: true });
});

test('without an AI connection, nothing is asked', () => {
  const p = project({ sim: true });
  owner('POST /api/projects/:id/channels', { id: p.id }, { revision: p.now().revision, channel: { key: 'mine', label: 'Mine', kind: 'sensor', type: 'boolean' } });
  p.back(p.changes()[0].id);
  p.byHand('heat', { warnHigh: 50 });
  p.back(p.changes()[0].id);
  p.byHand('pump', { label: 'Well' });
  tool('set_build_guide', { project_id: p.id, guide: { steps: [] } });
  owner('POST /api/projects/:id/channels', { id: p.id }, { revision: p.now().revision, channel: { key: 'mine', label: 'Mine', kind: 'sensor', type: 'boolean' } });
  p.back(p.changes()[0].id);
  p.patch({ sim: false });
});

test('its own drafts are not asked about', () => {
  const { id } = owner('POST /api/projects', {}, { name: 'New' }).project, now = () => col.projects.get(id);
  tool('set_channels', { project_id: id, revision: now().revision, channels: ALL });
  tool('set_channels', { project_id: id, revision: now().revision, channels: [HEAT] });
  owner('PATCH /api/projects/:id', { id }, { sim: false });
  assert.equal(now().sim.enabled, false);
});

test('a project from before this version is protected as well', () => {
  const p = project({ sim: true });
  col.projects.update(p.id, { watched: undefined });
  p.set(p.but({ leak: null }));
  assert.deepEqual(p.away(), ['leak']);
});

test('it cannot bring in the model of a machine, which would close the way back', () => {
  for (const sim of [true, false]) {
    const p = project({ sim });
    assert.match(tool('set_scene', { project_id: p.id, scene: { objects: [{ id: 'm', type: 'model', position: [0, 0, 0], size: [1, 1, 1], props: MODEL }] } }), /^error machine_model/);
    assert.match(p.set([...ALL, { key: 'm', kind: 'sensor', sim: { model: 'machine', ...SIGNAL } }]), /^error machine_model/);
    p.byHand('door', { label: 'Front door' });
  }
  const { project: m } = owner('POST /api/projects', {}, { name: 'Machine', start: 'ndm-v3' });
  assert.match(tool('set_scene', { project_id: m.id, scene: m.scene }), /^\{"revision"/, 'one that has it keeps it');
  assert.match(tool('set_channels', { project_id: m.id, revision: col.projects.get(m.id).revision, channels: m.channelDefs }), /^\{"revision"/);
  assert.match(tool('set_channels', { project_id: m.id, revision: col.projects.get(m.id).revision, channels: m.channelDefs.slice(1) }), /^error (sensor_kept|output_limits)/, 'and all of it');
  for (const list of [m.channelDefs.map((c) => (c.kind === 'sensor' ? { ...c, sim: { model: 'constant', value: 0 } } : c)), [...m.channelDefs, { key: 'more', kind: 'sensor' }]]) {
    assert.match(tool('set_channels', { project_id: m.id, revision: col.projects.get(m.id).revision, channels: list }), /^error (sensor_kept|invalid_design)/);
  }
  assert.match(tool('set_scene', { project_id: m.id, scene: { objects: [] } }), /^error machine_model/);
});
const machine = () => owner('POST /api/projects', {}, { name: 'Machine', start: 'ndm-v3' }).project;
const M = machine(), MODEL = M.scene.objects.find((o) => o.type === 'model').props, { model: _, ...SIGNAL } = M.channelDefs.find((c) => c.sim?.model === 'machine').sim;

test('an agent does not hear what the owner is asked', () => {
  const p = project({ sim: true });
  p.set(p.but({ leak: null }));
  assert.equal('takenAway' in JSON.parse(tool('get_project', { project_id: p.id })), false);
});

test('limits of an on/off sensor from an older version count by what they mean', () => {
  const [now] = validateChannels([LEAK]);
  assert.deepEqual(differences([{ ...now, warnHigh: 1 }], [now]), []);
  assert.deepEqual(differences([{ ...now, warnLow: 0, warnHigh: 1 }], [{ ...now, warnHigh: undefined, warnAfterSec: undefined }]), [], 'it never warned');
});
