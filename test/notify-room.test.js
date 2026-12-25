// SPDX-License-Identifier: AGPL-3.0-or-later
// An emergency stop reaches the owner whatever the other alerts and the server do, and nobody is flooded. The hub's parts
// run inside this test, with a clock that the test moves. NOTIFY_SEED and NOTIFY_RUNS repeat or extend the random runs. The server is a pretend one on this computer (see support/pretend-net.js).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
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
const { col, db } = await import('../server/store.js');
const { watch } = await import('../server/alerts.js');
const { seal } = await import('../server/security.js');
after(() => { db.close(); removeDir(dir); });

const PUMPS = ['a', 'b', 'c'], detailOf = (k) => `Stop number ${k} of the hub.`;
let starts = 0;
/** Projects in Simulation, one place for messages, and a server that answers as `r.mode` says. */
async function rig(t, more = {}) {
  const r = { mode: 200, got: [], arrived: [], states: {} };
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (c) => (text += c)).on('end', () => {
      const m = { at: Date.now(), text: JSON.parse(text).text, isStop: /emergency stop/i.test(text) };
      r.got.push(m);
      if (r.mode === 'hangs up') return req.socket.destroy();
      if (r.mode === 200) r.arrived.push(m);
      res.statusCode = r.mode;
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
      r.hub.tick();
      if (i % 5 === 0) await wait(3);
      each?.();
    }
    await wait(40);
  };
  r.reach = (there) => fs.writeFileSync(process.env.TEST_NET, JSON.stringify({ names: { 'push.home': [HOME] }, there: there ? [HOME] : [] }));
  r.stop = (id, k) => Object.assign(r.states[id], { stop: !!k, stopReason: k ? detailOf(k) : null });
  r.pump = (id, detail) => { r.states[id].waiting = detail ? [{ kind: 'pump', subject: 'dosing', label: 'A dosing pump', detail }] : []; };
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
  const id = `place${++starts}`;
  col.notify.put(id, { id, type: 'webhook', host: 'push.home', plain: true, lan: [HOME], token: false, ...PLAIN, detail: 2, enabled: true, why: null, created: 1, ...more, secret: seal(JSON.stringify({ href: `http://push.home:${server.address().port}/` }), `notify:${id}`) });
  t.after(async () => {
    await wait(60);
    server.close();
    col.notify.del(id);
    for (const p of Object.keys(r.states)) col.projects.del(p);
    watch(() => null);
    r.reach(true);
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
    const r = await rig(t, { over: random() < 0.5, remind: pick([0, 60]) }), since = {}; // project -> { k, at } of its open stop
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
        if (since[id]) { r.stop(id, 0); delete since[id]; } else { r.stop(id, ++k); since[id] = { k, at: Date.now() }; }
      } else if (what < 0.8) {
        const next = pick([200, 200, 200, 500, 502, 504, 'hangs up', 'gone']), was = isGood;
        r.reach(next !== 'gone');
        r.mode = next === 'gone' ? 200 : next;
        isGood = next === 200;
        if (isGood && !was) good = Date.now();
        if (!isGood) taken = (was ? false : taken) || next === 504 || next === 'hangs up';
      } else if (what < 0.87) await r.start();
      await r.pass(pick([5, 20, 40, 70, 200, 600, 1300]), check);
    }
    assert.ok(k > 3 && r.got.length > 10);
    assert.ok(r.most(true) <= 60 && r.most(false) <= 30, `${r.most(true)} and ${r.most(false)} in an hour`);
  });
});
