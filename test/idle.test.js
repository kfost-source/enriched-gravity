// SPDX-License-Identifier: AGPL-3.0-or-later
// An unattended page must still be signed out: its own refreshes do not count as activity.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Hub } from '../tools/lib/hub.js';

const status = (hub, url, headers = {}) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: hub.port, path: url, agent: false, headers: { Host: `localhost:${hub.port}`, Cookie: hub.cookieHeader, ...headers } }, (r) => { resolve(r.statusCode); r.destroy(); }).on('error', reject);
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Ask every half second for longer than the 3-second idle limit, then see whether the sign-in is alive. */
async function after(t, url, headers) {
  const hub = await Hub.create();
  t.after(() => hub.destroy());
  await hub.start({ EG_SESSION_IDLE_MIN: '0.05' });
  await hub.claim();
  const p = await hub.project('Demo', 1);
  for (let i = 0; i < 9; i++) { await status(hub, url.replace(':id', p.id), headers); await wait(500); }
  return status(hub, '/api/projects');
}

test('a page refreshing itself does not keep the sign-in alive', { concurrency: true }, async (t) => {
  await Promise.all([
    t.test('a person using the app stays signed in', async (t) => assert.equal(await after(t, '/api/projects'), 200)),
    t.test('background refreshes do not count', async (t) => assert.equal(await after(t, '/api/projects', { 'X-EG-Background': '1' }), 401)),
    t.test('nor do live streams reconnecting', async (t) => assert.equal(await after(t, '/api/projects/:id/stream'), 401)),
  ]);
});
