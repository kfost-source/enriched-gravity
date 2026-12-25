// SPDX-License-Identifier: AGPL-3.0-or-later
// How messages outside the app share the most that the hub sends in an hour. The hub's parts run inside this test, with
// a clock that the test moves. The server is a pretend one on this computer (see support/pretend-net.js).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { SECOND, removeDir, tempDir } from './support/hub.js';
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
const { tick } = await import('../server/notify.js');
const { seal } = await import('../server/security.js');
after(() => { db.close(); removeDir(dir); });

test('a pump that starts and stops again and again does not hold back an emergency stop', async (t) => {
  const got = [], server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (c) => (text += c)).on('end', () => { got.push(JSON.parse(text)); res.end(); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const states = { a: { stop: false, limited: [], unprotected: [], waiting: [] }, b: { stop: false, limited: [], unprotected: [], waiting: [] } };
  for (const id of Object.keys(states)) col.projects.put(id, { id, name: `Line ${id}`, channels: [], sim: { enabled: true } });
  col.notify.put('d', { id: 'd', type: 'webhook', host: 'push.home', plain: true, lan: [HOME], token: false, ...PLAIN, detail: 1, enabled: true, why: null, created: 1, secret: seal(JSON.stringify({ href: `http://push.home:${server.address().port}/` }), 'notify:d') });
  const pass = async (seconds) => {
    for (let i = 0; i < seconds; i++) {
      ahead += SECOND;
      watch((p) => states[p.id]);
      tick();
      if (i % 5 === 4 || i === seconds - 1) await wait(4);
    }
    await wait(60);
  };
  const say = (detail) => { states.a.waiting = [{ kind: 'pump', subject: 'dosing', label: 'A dosing pump', detail }]; };
  for (let i = 0; i < 40; i++) {
    say(i % 2 ? '"base" runs.' : '"acid" runs. "base" runs.'); // each time, something else runs than was said last
    await pass(35);
  }
  const most = got.length;
  assert.ok(most >= 20 && most < 30, `${most} messages`);
  Object.assign(states.b, { stop: true, stopReason: 'The hub found an older copy.' });
  await pass(3);
  assert.equal(got.length, most + 1);
  assert.match(got.at(-1).text, /Line b: The emergency stop is on/);
});
