// SPDX-License-Identifier: AGPL-3.0-or-later
// The app's own files are sent compressed when the browser accepts it; private replies never are.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { Hub, ROOT } from '../tools/lib/hub.js';

const get = (hub, url, headers = {}, method = 'GET') => new Promise((resolve, reject) => {
  http.request({ host: '127.0.0.1', port: hub.port, path: url, method, agent: false, headers: { Host: `localhost:${hub.port}`, ...headers } }, (r) => {
    const parts = [];
    r.on('data', (c) => parts.push(c)).on('error', reject).on('end', () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(parts) }));
  }).on('error', reject).end();
});

test('static files: compression, caching and what is left alone', async (t) => {
  const hub = await Hub.create();
  t.after(() => hub.destroy());
  await hub.start();
  const file = fs.readFileSync(path.join(ROOT, 'public/js/app.js'));
  const plain = await get(hub, '/js/app.js'), gz = await get(hub, '/js/app.js', { 'Accept-Encoding': 'br, gzip' });

  await t.test('both forms hold the same file, and caches can tell them apart', () => {
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.deepEqual(plain.body, file);
    assert.equal(gz.headers['content-encoding'], 'gzip');
    assert.equal(Number(gz.headers['content-length']), gz.body.length);
    assert.ok(gz.body.length < file.length / 2);
    assert.deepEqual(zlib.gunzipSync(gz.body), file);
    assert.notEqual(gz.headers.etag, plain.headers.etag);
    for (const r of [plain, gz]) assert.equal(r.headers.vary, 'Accept-Encoding');
  });
  await t.test('an unchanged file is not sent again, in either form', async () => {
    const same = await get(hub, '/js/app.js', { 'Accept-Encoding': 'gzip', 'If-None-Match': gz.headers.etag });
    assert.deepEqual([same.status, same.body.length], [304, 0]);
    assert.equal((await get(hub, '/js/app.js', { 'If-None-Match': gz.headers.etag })).status, 200);
  });
  await t.test('a browser that refuses gzip gets the plain file', async () => {
    for (const v of ['gzip;q=0', 'gzip; q=0.0, br', 'identity', 'x-gzipped']) assert.equal((await get(hub, '/js/app.js', { 'Accept-Encoding': v })).headers['content-encoding'], undefined, v);
    assert.equal((await get(hub, '/js/app.js', { 'Accept-Encoding': 'gzip;q=0.5' })).headers['content-encoding'], 'gzip');
  });
  await t.test('HEAD sends the size without the file', async () => {
    const r = await get(hub, '/js/app.js', { 'Accept-Encoding': 'gzip' }, 'HEAD');
    assert.deepEqual([r.status, r.body.length, r.headers['content-length']], [200, 0, gz.headers['content-length']]);
  });
  await t.test('a 3D model is always sent compressed, and only once while it is unchanged', async () => {
    for (const name of ['ndm-v3-light', 'ndm-v3']) {
      const { status, body } = await get(hub, `/models/${name}.bin`);
      assert.ok(status === 200 && zlib.gunzipSync(body).equals(fs.readFileSync(path.join(ROOT, `public/models/${name}.bin`))), name);
    }
    const url = '/models/ndm-v3.bin', file = fs.readFileSync(path.join(ROOT, 'public/models/ndm-v3.bin'));
    const [r, second] = await Promise.all([get(hub, url), get(hub, url, { 'Accept-Encoding': 'gzip' })]);
    assert.deepEqual([r.status, r.headers['content-encoding'], Number(r.headers['content-length'])], [200, 'gzip', r.body.length]);
    assert.ok(zlib.gunzipSync(r.body).equals(file) && second.body.equals(r.body));
    const same = await get(hub, url, { 'If-None-Match': r.headers.etag });
    assert.deepEqual([same.status, same.body.length], [304, 0]);
    assert.deepEqual([(await get(hub, url, {}, 'POST')).status, (await get(hub, '/models/')).status, (await get(hub, '/models/other.bin')).status], [405, 404, 404]);
  });
  await t.test('answers from the hub itself are not compressed, and the page rules are unchanged', async () => {
    const api = await get(hub, '/api/session', { 'Accept-Encoding': 'gzip' });
    assert.equal(api.headers['content-encoding'], undefined);
    const page = await get(hub, '/', { 'Accept-Encoding': 'gzip' });
    assert.match(page.headers['content-security-policy'], /script-src 'self'(;|$)/);
    assert.doesNotMatch(zlib.gunzipSync(page.body).toString(), /<script(?![^>]*\bsrc=)/);
  });
});
