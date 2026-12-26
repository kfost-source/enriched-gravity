// SPDX-License-Identifier: AGPL-3.0-or-later
// An emergency stop reaches the owner whatever the other alerts and the server do, and nobody is flooded. The hub's parts
// run inside this test, with a clock that the test moves. NOTIFY_SEED and NOTIFY_RUNS repeat or extend the random runs. The server is a pretend one on this computer (see support/pretend-net.js).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { HOUR, MINUTE, SECOND, removeDir, tempDir } from './support/hub.js';
import { HOME, PLAIN, wait } from './support/messages.js';

const dir = tempDir();
for (const k of Object.keys(process.env)) if (k.startsWith('EG_')) delete process.env[k];
Object.assign(process.env, { EG_DATA_DIR: dir, TEST_NET: path.join(dir, 'net.json') });
fs.writeFileSync(process.env.TEST_NET, JSON.stringify({ names: { 'push.home': [HOME] }, there: [HOME] }));
const now = Date.now, elapsed = performance.now.bind(performance);
let ahead = 0;
Date.now = () => now() + ahead;
performance.now = () => elapsed() + ahead;
await import('./support/pretend-net.js');
let begun = 0, good = ''; // messages to the place that the test looks at: each begins with its address being opened
const { createDecipheriv } = crypto;
crypto.createDecipheriv = (...args) => {
  const d = createDecipheriv(...args), { setAAD } = d;
  d.setAAD = (label, ...more) => { if (String(label) === `notify:${good}`) begun++; return setAAD.call(d, label, ...more); };
  return d;
};
const { col, db } = await import('../server/store.js');
const { howEnded, openAlerts, watch } = await import('../server/alerts.js');
const { seal } = await import('../server/security.js');
after(() => { db.close(); removeDir(dir); });

const PUMPS = ['a', 'b', 'c'], detailOf = (k) => `Stop number ${k} of the hub.`;
let starts = 0;
/** Projects in Simulation, a place for messages, and a server that answers as `r.mode` says. `r.others` are more places, at names that a test can make dead or slow. */
async function rig(t, more = {}, others = []) {
  const r = { mode: 200, got: [], arrived: [], states: {}, net: {} };
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (c) => (text += c)).on('end', () => {
      if (req.url !== '/') return res.end(); // another place
      const m = { at: Date.now(), ...JSON.parse(text), isStop: /emergency stop/i.test(text) };
      r.got.push(m);
      const mode = typeof r.mode === 'function' ? r.mode(m) : r.mode;
      if (mode === 'hangs up') return req.socket.destroy();
      if (mode === 'nothing') return;
      if (mode === 200) r.arrived.push(m);
      res.statusCode = mode;
      res.end();
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  /** A new start of the hub: all that it only had in memory is gone. */
  r.start = async () => {
    await wait(60);
    r.hub = await import(`../server/notify.js?start=${++starts}`);
  };
  r.pass = async (seconds, each) => {
    for (let i = 1; i <= seconds; i++) {
      ahead += SECOND;
      watch((p) => r.states[p.id]);
      const { length } = r.got, before = begun;
      r.hub.tick();
      if (begun > before) { // time stands still until it is there, however slow this computer is
        for (let n = 0; n < 400 && r.isThere && r.got.length < length + begun - before; n++) await wait(5);
        await wait(15);
      }
      each?.();
    }
    await wait(40);
  };
  r.reach = (there, net) => {
    r.isThere = there;
    Object.assign(r.net, net);
    fs.writeFileSync(process.env.TEST_NET, JSON.stringify({ names: Object.fromEntries(['push.home', ...others].map((x) => [x, [HOME]])), there: there ? [HOME] : [], hurry: others.length > 0, ...r.net }));
  };
  r.settle = () => wait(others.length ? 700 : 0);
  r.stop = (id, k) => Object.assign(r.states[id], { stop: !!k, stopReason: k ? detailOf(k) : null, press: k || null });
  r.pump = (id, detail) => { r.states[id].waiting = detail ? [{ kind: 'pump', subject: 'dosing', label: 'A dosing pump', detail }] : []; };
  /** An ordinary alert, that something waits for the owner. */
  r.other = (id, detail) => { r.states[id].waiting = detail ? [{ kind: 'dosing', subject: 'dosing', label: 'Dosing', detail }] : []; };
  /** One that comes and goes, so that there is a message about it every minute. */
  r.flap = async (id, times) => {
    for (let i = 0; i < times; i++) {
      r.other(id, 'It waits.');
      await r.pass(62);
      r.other(id, null);
      await r.pass(2);
    }
  };
  r.has = (k) => r.arrived.some((m) => m.text.includes(detailOf(k)));
  /** The most that the server got within an hour. */
  r.most = (isStop) => {
    const at = r.got.filter((m) => m.isStop === isStop).map((m) => m.at);
    return Math.max(0, ...at.map((x) => at.filter((y) => y >= x && y < x + HOUR - 5 * SECOND).length));
  };
  for (const id of [...PUMPS, 'd', 'e', 'f', 'g']) {
    r.states[id] = { stop: false, limited: [], unprotected: [], waiting: [] };
    col.projects.put(id, { id, name: `Line ${id}`, channels: [], sim: { enabled: true } });
  }
  const ids = [];
  for (const host of [...others, 'push.home']) { // the one that the test looks at comes last
    const id = `place${++starts}`;
    ids.push(id);
    col.notify.put(id, { id, type: 'webhook', host, plain: true, lan: [HOME], token: false, ...PLAIN, detail: 2, enabled: true, why: null, created: 1, ...more, secret: seal(JSON.stringify({ href: `http://${host}:${server.address().port}/${host === 'push.home' ? '' : host}` }), `notify:${id}`) });
  }
  good = ids.at(-1);
  t.after(async () => {
    await wait(60);
    server.close();
    server.closeAllConnections();
    for (const id of ids) col.notify.del(id);
    for (const p of Object.keys(r.states)) col.projects.del(p);
    watch(() => null);
    r.reach(true, { dead: [], slow: 0, other: {} });
    await wait(150);
  });
  r.reach(true);
  await r.start();
  return r;
}

test('a pump that starts and stops again and again does not hold back an emergency stop', async (t) => {
  const r = await rig(t);
  for (let i = 0; i < 40; i++) {
    r.pump('a', i % 2 ? '"base" runs.' : '"acid" runs. "base" runs.'); // each time, something else runs than was said last
    await r.pass(35);
  }
  assert.ok(r.got.length >= 20 && r.got.length < 30, `${r.got.length} messages`);
  r.stop('b', 1);
  await r.pass(3);
  assert.ok(r.has(1));
});

test('a server that says nothing, and a pump that starts and stops: the stop does not lose its tries to it', async (t) => {
  const r = await rig(t);
  r.mode = 504;
  r.stop('b', 1);
  for (let i = 0; i < 80; i++) {
    r.pump('a', i % 2 ? '"base" runs.' : '"acid" runs.');
    await r.pass(35);
  }
  r.mode = 200;
  await r.pass(16 * 60);
  assert.ok(r.has(1));
});

test('a server with errors: a second stop within the hour arrives soon after they are over', async (t) => {
  const r = await rig(t);
  r.mode = 500;
  r.stop('b', 1);
  for (let i = 0; i < 50; i++) {
    r.pump('a', i % 2 ? '"base" runs.' : '"acid" runs.');
    if (i === 40) r.stop('b', 0);
    if (i === 42) r.stop('b', 2);
    await r.pass(35);
  }
  r.mode = 200;
  await r.pass(6 * 60);
  assert.ok(r.has(2));
  r.stop('b', 0);
  await r.pass(90);
  r.stop('b', 3);
  await r.pass(5);
  assert.ok(r.has(3), 'and with a server that works, the next one arrives at once');
});

for (const other of ['says', 'does not say']) test(`two places whose names never get an answer do not hold up a third one, and a name server ${other} where that is`, async (t) => {
  const r = await rig(t, {}, ['one.home', 'two.home']);
  if (other !== 'says') { // then only what was found before can help
    r.stop('b', 1);
    await r.pass(5);
    assert.ok(r.has(1));
    r.stop('b', 0);
    await r.pass(60);
  }
  r.reach(true, { dead: ['one.home', 'two.home'], ...(other === 'says' ? {} : { other: { 'push.home': null } }) });
  r.stop('a', 2);
  await r.pass(10 * 60);
  await wait(1200);
  r.stop('c', 3);
  await r.pass(3 * 60);
  assert.ok(r.has(2) && r.has(3));
});

test('each name is looked up once at a time', async (t) => {
  const r = await rig(t, {}, ['one.home']), log = `${process.env.TEST_NET}.log`;
  r.reach(true, { dead: ['one.home'] });
  fs.rmSync(log, { force: true });
  r.stop('a', 1);
  for (let i = 0; i < 5; i++) {
    await r.pass(6 * 60);
    await wait(600);
  }
  assert.equal(fs.readFileSync(log, 'utf8').split('\n').filter((x) => x === 'name one.home').length, 1);
});

test('stops in two projects, two seconds apart: neither waits for the other', async (t) => {
  const r = await rig(t);
  r.stop('a', 1);
  await r.pass(2);
  assert.ok(r.has(1));
  r.stop('b', 2);
  await r.pass(3);
  assert.ok(r.has(2));
  // A hub that starts again and again does not say the same each time.
  r.mode = 504;
  r.stop('d', 3);
  await r.pass(2);
  const { length } = r.got;
  for (let i = 0; i < 5; i++) {
    await r.start();
    await r.pass(8);
  }
  assert.equal(r.got.length, length);
});

/** Nothing can be written into the database. */
const full = (is) => db.exec(`PRAGMA query_only = ${is ? 'ON' : 'OFF'}`);

test('a stop is told also while the database cannot be written, and is saved later', async (t) => {
  const r = await rig(t, { over: true }), rows = () => db.prepare("SELECT id, acked, cleared FROM alerts WHERE project = 'a' AND kind = 'stop' ORDER BY id").all().map((x) => ({ ...x }));
  t.after(() => full(false));
  const stopOf = () => openAlerts().find((x) => x.project === 'a' && x.kind === 'stop'), old = rows().length;
  r.stop('a', 1);
  await r.pass(5);
  db.prepare('UPDATE alerts SET acked = 1 WHERE id = ?').run(stopOf().id);
  full(true);
  // Released and pressed again, and another alert that cannot be saved.
  r.pump('a', 'It runs.');
  r.states.a.press = 2;
  await r.pass(5);
  assert.equal(r.arrived.filter((m) => m.isStop).length, 2);
  assert.equal(stopOf().acked, null);
  r.stop('d', 3);
  await r.pass(70);
  assert.ok(r.has(3));
  const n = r.arrived.length, { opened } = stopOf();
  full(false);
  await r.pass(15);
  assert.deepEqual([rows().length - old, rows().at(-2).cleared > 0, rows().at(-1).cleared], [2, true, null]);
  assert.deepEqual([stopOf().id, stopOf().opened], [rows().at(-1).id, opened]);
  await r.pass(90);
  assert.equal(r.arrived.slice(n).filter((m) => m.isStop).length, 0, 'it is the same alert');
  // One that also ended before it could be saved.
  full(true);
  r.stop('e', 4);
  await r.pass(70);
  assert.ok(r.has(4));
  r.stop('e', 0);
  await r.pass(70);
  assert.match(r.arrived.at(-1).text, /over in Line e/);
  full(false);
  await r.pass(15);
  assert.equal(openAlerts().some((x) => x.project === 'e' && x.kind === 'stop'), false);
  const past = db.prepare("SELECT reason, cleared FROM alerts WHERE project = 'e' AND kind = 'stop' ORDER BY id DESC").get();
  assert.ok(past.cleared && past.reason === 'over', 'it is in the history');
});

test('an alert of the other source that cannot be closed now does not keep back a stop', async (t) => {
  const r = await rig(t);
  t.after(() => full(false));
  r.other('a', 'It waits.');
  await r.pass(3);
  full(true);
  col.projects.get('a').sim.enabled = false;
  r.stop('a', 1);
  await r.pass(70);
  assert.ok(r.has(1));
  full(false);
  await r.pass(15);
  assert.equal(db.prepare("SELECT count(*) AS n FROM alerts WHERE project = 'a' AND cleared IS NULL").get().n, 1);
});

test('one wrong answer, and nobody knows the name after it: the message goes where the last one arrived', async (t) => {
  const r = await rig(t, { lan: [HOME, '192.168.7.99'] }), names = (address) => ({ names: { 'push.home': [address] } });
  r.reach(true, { hurry: true });
  r.stop('a', 1);
  await r.pass(3);
  assert.ok(r.has(1));
  r.isThere = false; // the rig must not wait for this one
  fs.writeFileSync(process.env.TEST_NET, JSON.stringify({ ...names('192.168.7.99'), there: [HOME], hurry: true }));
  r.stop('b', 2);
  await r.pass(3);
  await wait(300);
  assert.ok(!r.has(2));
  r.reach(true, { dead: ['push.home'], other: { 'push.home': null } });
  await r.pass(8 * 60);
  assert.ok(r.has(2));
  // It moves, and only a name server knows that. After that, nobody does.
  r.reach(true, { dead: ['push.home'], other: { 'push.home': '192.168.7.99' }, there: ['192.168.7.99'] });
  r.stop('c', 3);
  await r.pass(8 * 60);
  assert.ok(r.has(3));
  r.reach(true, { other: { 'push.home': null } });
  r.stop('d', 4);
  await r.pass(3);
  assert.ok(r.has(4));
});

test('many stops at once: each is named, in more than one message if need be', async (t) => {
  const r = await rig(t);
  const ids = Array.from({ length: 19 }, (_, i) => `m${i}`);
  t.after(() => { for (const id of ids) col.projects.del(id); });
  for (const [i, id] of ids.entries()) {
    r.states[id] = { stop: false, limited: [], unprotected: [], waiting: [] };
    col.projects.put(id, { id, name: `Hall ${i} ${'with a long name '.repeat(4)}`, channels: [], sim: { enabled: true } });
  }
  r.mode = 504;
  ids.forEach((id, i) => r.stop(id, i + 1));
  const named = () => ids.filter((_, i) => r.got.some((m) => m.text.includes(`Hall ${i} `)));
  await r.pass(10);
  assert.equal(named().length, 19);
  assert.ok(r.got.every((m) => !m.text.endsWith('…')));
  assert.ok(r.got.length <= 4, `${r.got.length}`);
  await r.pass(120 * 60);
  const tries = ids.map((_, i) => r.got.filter((m) => m.text.includes(`Hall ${i} `)).length);
  assert.ok(Math.max(...tries) - Math.min(...tries) <= 1, `each gets its turn: ${tries}`);
  assert.match(r.got[0].text, /^8 things need attention .* 11 more follow\./);
  // Also when the hub starts again after each try.
  const { length } = r.got;
  for (let i = 0; i < 6; i++) {
    await r.start();
    await r.pass(66);
  }
  assert.ok(ids.every((_, i) => r.got.slice(length).some((m) => m.text.includes(`Hall ${i} `))));
});

test('another reason for the same stop goes out at once, but not again and again', async (t) => {
  const r = await rig(t);
  r.stop('a', 1);
  await r.pass(3);
  for (let i = 0; i < 6; i++) {
    r.states.a.stopReason = detailOf(i % 2 ? 1 : 2);
    await r.pass(3);
    if (!i) assert.ok(r.has(2));
  }
  assert.equal(r.got.length, 2);
});

test('a quiet alert only goes to a place that wants them', async (t) => {
  const quiet = (r, on) => { r.states.a.waiting = on ? [{ kind: 'wait', subject: 'water', label: 'Dosing', detail: 'EC is too high. Add fresh water.' }] : []; };
  const r = await rig(t);
  quiet(r, true);
  await r.pass(100);
  assert.equal(r.got.length, 0);
  quiet(r, false);
  await r.pass(3);
  const other = await rig(t, { quiet: true, over: true });
  quiet(other, true);
  await other.pass(100);
  assert.match(other.arrived[0].text, /Dosing has waited more than a day for you\. EC is too high/);
  quiet(other, false);
  await other.pass(100);
  assert.match(other.arrived.at(-1).text, /over/);
  assert.equal(other.arrived.length, 2);
});

test('a hub that starts again before the server has answered does not send a stop each time', async (t) => {
  const r = await rig(t);
  r.mode = 'nothing';
  r.stop('a', 1);
  for (let i = 0; i < 12; i++) {
    await r.pass(8);
    await r.start();
  }
  assert.ok(r.got.length >= 1 && r.got.length <= 3, `${r.got.length} messages in a minute and a half`);
});

test('a stop that is released and pressed again at once is another one', async (t) => {
  const r = await rig(t), reason = detailOf(1), stopOf = () => openAlerts().find((a) => a.project === 'a' && a.kind === 'stop');
  r.stop('a', 1);
  await r.pass(5);
  const first = stopOf();
  db.prepare('UPDATE alerts SET acked = 1 WHERE id = ?').run(first.id);
  Object.assign(r.states.a, { press: 2, stopReason: reason });
  await r.pass(3);
  assert.equal(r.arrived.length, 2);
  assert.notEqual(stopOf().id, first.id);
  assert.deepEqual([stopOf().acked, stopOf().value, howEnded(first.id)], [null, null, 'over']);
  // Also while the message about the first one still fails.
  r.mode = 500;
  r.states.a.press = 3;
  await r.pass(8 * 60);
  r.mode = 200;
  r.states.a.press = 4;
  await r.pass(3);
  assert.equal(r.arrived.length, 3);
  await r.pass(20 * 60);
  assert.equal(r.arrived.length, 3);
});

test('a server that takes stops and refuses all else: the others are tried no more often than before', async (t) => {
  const r = await rig(t);
  r.mode = (m) => (m.isStop ? 200 : 500);
  r.other('b', 'It waits.');
  for (let i = 0; i < 60; i++) {
    r.stop('a', i % 2 ? 0 : i + 1);
    await r.pass(60);
  }
  const rest = r.got.filter((m) => !m.isStop).length;
  assert.ok(rest <= 5, `${rest} tries in an hour`);
  assert.ok(r.got.length > 25);
  // The app says that they do not arrive, and no longer once nothing is left to send.
  const failing = () => routes.get('GET /api/notify')().destinations[0].failing, routes = new Map();
  r.hub.registerNotify((method, where, _, fn) => routes.set(`${method} ${where}`, fn));
  assert.equal(failing(), true);
  r.other('b', null);
  await r.pass(5);
  assert.equal(failing(), false);
});

test('many new alerts use up the reserve, and a stop goes out all the same', async (t) => {
  const r = await rig(t);
  for (let i = 0; i < 28; i++) {
    r.pump('a', `Run ${i}.`);
    await r.pass(35);
  }
  for (const id of ['b', 'c', 'd', 'e', 'g']) {
    r.pump(id, 'It runs.');
    await r.pass(65);
  }
  assert.equal(r.got.length, 30);
  r.stop('f', 1);
  await r.pass(3);
  assert.ok(r.has(1));
});

test('a restart does not start the count of an hour anew', async (t) => {
  const r = await rig(t);
  for (let i = 0; i < 80; i++) {
    r.pump('a', `Run ${i}.`);
    await r.pass(35);
    if (i % 10 === 9) await r.start();
  }
  assert.ok(r.most(false) >= 20 && r.most(false) <= 30, `${r.most(false)}`);
});

test('whatever happens, an open stop arrives soon after the server is back, and nobody is flooded', { timeout: 600_000 }, async (t) => {
  const first = Number(process.env.NOTIFY_SEED) || 1, runs = Number(process.env.NOTIFY_RUNS) || 2;
  for (let seed = first; seed < first + runs; seed++) await t.test(`seed ${seed}`, async (t) => {
    let x = seed * 2654435761 % 4294967296;
    const random = () => { x = (x * 1664525 + 1013904223) % 4294967296; return x / 4294967296; };
    const pick = (list) => list[Math.floor(random() * list.length)];
    const r = await rig(t, { over: random() < 0.5, remind: pick([0, 60]) }, pick([[], ['one.home', 'two.home'], ['one.home', 'two.home']])), since = {}; // project -> { k, at } of its open stop
    let k = 0, good = Date.now(), isGood = true, taken = false;
    /** After a server that said nothing, the hub may wait a quarter of an hour, and otherwise five minutes. */
    const check = () => {
      if (!isGood) return;
      for (const s of Object.values(since)) {
        const from = Math.max(good, s.at), most = from === s.at ? 2 * MINUTE : (taken ? 17 : 7) * MINUTE;
        if (Date.now() - from > most) assert.ok(r.has(s.k), `stop ${s.k}, ${Math.round((Date.now() - s.at) / MINUTE)} min old, server back for ${Math.round((Date.now() - good) / MINUTE)} min`);
      }
    };
    const until = Date.now() + 5 * HOUR;
    while (Date.now() < until) {
      const what = random();
      if (what < 0.45) r.pump(pick(PUMPS), random() < 0.3 ? null : `Pump ${Math.floor(random() * 3)} runs.`);
      else if (what < 0.65) {
        const id = pick(['a', 'd', 'e']);
        if (since[id] && random() < 0.7) { r.stop(id, 0); delete since[id]; } else { r.stop(id, ++k); since[id] = { k, at: Date.now() }; }
      } else if (what < 0.8) {
        const next = pick([200, 200, 200, 500, 502, 504, 'hangs up', 'gone']), was = isGood;
        await r.settle(); // a try that has begun ends as things were
        r.reach(next !== 'gone');
        r.mode = next === 'gone' ? 200 : next;
        isGood = next === 200;
        if (isGood && !was) good = Date.now();
        if (!isGood) taken = (was ? false : taken) || next === 504 || next === 'hangs up';
      } else if (what < 0.87) await r.start();
      else if (what < 0.95) { // names that are slow, or get no answer. That of the good place is known to a name server, so it always has a way
        await r.settle();
        r.reach(r.isThere, { dead: pick([[], ['one.home'], ['one.home', 'two.home'], ['one.home', 'two.home']]), slow: pick([0, 0, 30, 250]) });
      }
      await r.pass(pick([5, 20, 40, 70, 200, 600, 1300]), check);
    }
    assert.ok(k > 1 && r.got.length > 10, `${k} stops, ${r.got.length} messages`);
    assert.ok(r.most(true) <= 60 && r.most(false) <= 30, `${r.most(true)} and ${r.most(false)} in an hour`);
  });
});

for (const how of ['a file that could not be written', 'a crash']) test(`a new stop right after a restart is not taken for an old one, after ${how}`, async (t) => {
  const r = await rig(t), file = path.join(dir, 'notified'), block = `${file}.new`;
  r.stop('b', 1);
  await r.pass(5);
  const old = fs.readFileSync(file), before = r.arrived.length;
  assert.equal(before, 1);
  if (how !== 'a crash') fs.mkdirSync(block);
  r.stop('b', 0);
  await r.pass(5);
  if (how === 'a crash') fs.writeFileSync(file, old);
  else fs.rmdirSync(block);
  await r.start();
  r.stop('b', 1); // for the same reason
  await r.pass(90);
  assert.equal(r.arrived.length, before + 1);
  await r.start();
  await r.pass(20 * 60);
  assert.equal(r.arrived.length, before + 1, 'and once is enough');
});

test('other alerts: twenty messages an hour at most, the last one says so, and none keeps the others back', async (t) => {
  const r = await rig(t);
  await r.flap('a', 24);
  assert.equal(r.got.length, 20);
  assert.match(r.got[19].text, /in an hour at the latest/);
  assert.doesNotMatch(r.got[18].text, /at the latest/);
  r.other('b', 'It waits.');
  await r.pass(2 * 60);
  assert.equal(r.got.length, 21);
  assert.match(r.got[20].text, /in Line b\./);
  r.other('a', 'It waits.');
  await r.pass(HOUR / SECOND);
  assert.equal(r.got.length, 22);
});

test('other alerts: tried after 1, 5 and 30 minutes, then every hour, until they arrive', async (t) => {
  const r = await rig(t);
  r.mode = 502;
  r.other('a', 'It waits.');
  await r.pass(5 * HOUR / SECOND);
  const gaps = r.got.slice(1).map((m, i) => Math.round((m.at - r.got[i].at) / MINUTE));
  assert.deepEqual(gaps, [1, 5, 30, 60, 60, 60, 60].slice(0, gaps.length));
  assert.ok(gaps.length >= 6);
  r.mode = 200;
  await r.pass(3 * HOUR / SECOND);
  assert.equal(r.arrived.length, 1);
});

for (const mode of [504, 'hangs up']) test(`other alerts, and a server that takes them without an answer (${mode}): five times, always with the same id`, async (t) => {
  const r = await rig(t);
  r.mode = mode;
  r.other('a', 'It waits.');
  await r.pass(5 * HOUR / SECOND);
  assert.equal(r.got.length, 5);
  assert.equal(new Set(r.got.map((m) => m.id)).size, 1);
  await r.flap('b', 24);
  assert.equal(r.got.length, 25, 'and these tries count for the hour');
  assert.ok(new Set(r.got.map((m) => m.id)).size > 10, 'another alert has another id');
});

test('other alerts: an error answer counts for the hour, and holds back no other alert', async (t) => {
  const r = await rig(t);
  r.mode = 502;
  await r.flap('a', 25);
  assert.equal(r.got.length, 20);
  r.other('b', 'It waits.');
  await r.pass(2 * 60);
  assert.ok(r.got.length > 20);
});

test('a pump with a new name is no news, and what runs on is', async (t) => {
  const r = await rig(t), out = (key, label) => ({ key, label, kind: 'actuator', type: 'boolean' });
  const said = (...keys) => keys.map(runsOn).join(' '), { runsOn } = await import('../server/dosing.js');
  const name = (...channels) => col.projects.update('a', { channels });
  name(out('acid', 'pH down'));
  r.pump('a', said('acid'));
  await r.pass(100);
  assert.equal(r.got.length, 1);
  assert.match(openAlerts().find((a) => a.kind === 'pump').detail, /^The pump “pH down” runs/);
  name(out('acid', 'Acid pump'));
  await r.pass(100);
  name(out('acid', 'Acid pump'), out('other', 'Acid pump'));
  await r.pass(100);
  assert.match(openAlerts().find((a) => a.kind === 'pump').detail, /^The pump “Acid pump \(acid\)” runs/, 'the page has the name of today');
  assert.equal(r.got.length, 1, 'and nobody hears of it twice');
  r.pump('a', said('acid', 'other'));
  await r.pass(100);
  assert.equal(r.got.length, 2);
});
