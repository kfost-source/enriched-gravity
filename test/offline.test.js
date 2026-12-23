// SPDX-License-Identifier: AGPL-3.0-or-later
// The offline worker is given exactly the public files, and the page can tell versions apart.
// What happens in a browser is checked by tools/lib/offline-check.js (npm run check:ui).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { Hub, ROOT } from '../tools/lib/hub.js';

const files = (dir, at = '/') => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name), `${at}${e.name}/`) : [at + e.name]));

test('offline worker', async (t) => {
  const hub = await Hub.create();
  t.after(() => hub.destroy());
  await hub.start();
  const get = (url) => fetch(`${hub.origin}${url}`);
  const source = await (await get('/sw.js')).text();
  const shell = JSON.parse(/^const SHELL = (.*);$/m.exec(source)[1]);

  await t.test('it lists every public file with its own checksum, except the large models, and nothing else', async () => {
    const expected = files(path.join(ROOT, 'public')).filter((f) => f !== '/sw.js' && !f.startsWith('/models/') && !f.endsWith('.txt')).map((f) => (f === '/index.html' ? '/' : f));
    assert.deepEqual(Object.keys(shell.files).sort(), expected.sort());
    for (const [url, sum] of Object.entries(shell.files)) {
      const r = await get(url);
      assert.equal(r.headers.get('etag').replace(/^"|(-gz)?"$/g, ''), sum, url);
      await r.arrayBuffer();
    }
  });
  await t.test('the page, the worker and the hub name the same version', async () => {
    assert.match(await (await get('/')).text(), new RegExp(`<html lang="en" data-shell="${shell.version}">`));
    await hub.claim();
    assert.equal((await hub.call('GET', '/api/state')).shell, shell.version);
  });
  await t.test('it answers only for public files, never for hub requests', () => {
    const on = {}, answered = [];
    const self = { addEventListener: (k, fn) => (on[k] = fn), location: { origin: hub.origin } };
    vm.runInNewContext(source, { self, URL, Object, caches: { open: () => new Promise(() => {}) }, fetch: () => assert.fail('no request of its own') });
    const ask = (url, method = 'GET', mode = 'cors') => { answered.length = 0; on.fetch({ request: { url: new URL(url, hub.origin).href, method, mode }, respondWith: () => answered.push(1) }); return answered.length === 1; };
    for (const url of ['/js/app.js', '/css/app.css', '/icons/app-192.png']) assert.equal(ask(url), true, url);
    assert.equal(ask('/', 'GET', 'navigate'), true);
    for (const url of ['/api/state', '/api/projects', '/api/projects/x/stream', '/api/projects/x/history?channel=a', '/mcp', '/oauth/token', '/sw.js', '/js/app.js?x=1', '/constructor', 'https://example.com/js/app.js']) assert.equal(ask(url), false, url);
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.equal(ask('/api/projects/x/commands', m), false, m);
    assert.equal(ask('/api/state', 'GET', 'navigate'), false);
    assert.deepEqual(Object.keys(on).sort(), ['activate', 'fetch', 'install', 'message'], 'no background sync or push');
  });
  await t.test('it installs one whole version or nothing', async () => {
    const run = async (wrong) => {
      const on = {}, put = [], deleted = [];
      const self = { addEventListener: (k, fn) => (on[k] = fn), location: { origin: hub.origin } };
      const caches = { open: async () => ({ put: async (k) => put.push(k) }), delete: async (k) => deleted.push(k) };
      const fetch = async (p) => ({ ok: true, headers: new Map([['etag', p === wrong ? '"other"' : `"${shell.files[p]}-gz"`]]) });
      vm.runInNewContext(source, { self, URL, Object, Promise, Error, caches, fetch });
      let work;
      on.install({ waitUntil: (w) => (work = w) });
      return { ok: await work.then(() => true, () => false), put, deleted };
    };
    const good = await run();
    assert.deepEqual([good.ok, good.put.length, good.deleted], [true, Object.keys(shell.files).length, []]);
    const mixed = await run('/js/app.js');
    assert.deepEqual([mixed.ok, mixed.deleted], [false, [`eg-app-${shell.version}`]]);
  });
  await t.test('the app can be installed: its icons exist at the sizes it names', async () => {
    const m = await (await get('/manifest.webmanifest')).json();
    for (const icon of m.icons.filter((i) => i.type === 'image/png')) {
      const b = Buffer.from(await (await get(icon.src)).arrayBuffer());
      assert.equal(`${b.readUInt32BE(16)}x${b.readUInt32BE(20)}`, icon.sizes, icon.src);
    }
    assert.ok(m.icons.some((i) => i.purpose === 'maskable'));
    assert.equal(m.start_url, '/');
  });
});
