// SPDX-License-Identifier: AGPL-3.0-or-later
// Test mode opens signed in; the ordinary start never does, whatever it is given.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { Hub, ROOT, freePort } from '../tools/lib/hub.js';

const clean = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^EG_/i.test(k) && k !== 'NODE_ENV'));
const launcher = path.join(ROOT, 'tools/test-mode.js');

function call(port, method, url, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, agent: false, headers: { Host: `localhost:${port}`, ...headers } }, (r) => {
      const parts = [];
      r.on('data', (c) => parts.push(c)).on('error', reject).on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        let data = null;
        try { data = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: r.statusCode, headers: r.headers, text, data });
      });
    }).on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function openTestMode(t) {
  const port = await freePort();
  const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', launcher, '--port', String(port)], { env: clean(), stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
  const exited = new Promise((r) => proc.once('exit', r));
  const info = await new Promise((resolve, reject) => { proc.once('message', resolve); exited.then(() => reject(new Error('test mode did not start'))); });
  const close = async () => { if (proc.connected) proc.disconnect(); await exited; };
  t.after(close);
  return { port, close, ...info };
}

test('test mode opens signed in, on throwaway simulated data, and says so', async (t) => {
  const tm = await openTestMode(t);
  const page = await call(tm.port, 'GET', '/');
  assert.match(page.text, /<body><p class="test-mode-bar"[^>]*><b>LOCAL SESSION<\/b>/);
  assert.match(page.headers['content-security-policy'], /script-src 'self'(;|$)/, 'the strict browser policy is unchanged');
  assert.equal((await call(tm.port, 'GET', '/test-mode.css')).status, 200);

  for (const url of ['/index.html', '/oauth/authorize?x=1']) assert.match((await call(tm.port, 'GET', url)).text, /<b>LOCAL SESSION<\/b>/, `${url} is marked too`);

  // A real hub's cookies on the same computer are not used.
  const st = await call(tm.port, 'GET', '/api/state', { headers: { Cookie: 'eg_s=real-session; eg_d=real-device' } });
  assert.equal(st.data.authenticated, true);
  assert.equal(st.data.username, 'operator');

  // A real hub at this address may have left its offline worker, which would show the app unmarked.
  assert.doesNotMatch(page.text, /data-shell/, 'the page starts no worker of its own');
  const worker = (await call(tm.port, 'GET', '/sw.js')).text;
  assert.match(worker, /registration\.unregister\(\)/);
  assert.doesNotMatch(worker, /addEventListener\('fetch'/);
  assert.equal(st.data.shell, 'test-mode', 'never the version of a saved page');
  assert.equal((await call(tm.port, 'GET', '/api/projects', { headers: { 'X-EG-CSRF': 'of-a-real-hub' } })).status, 401, 'a page left open must start again');
  assert.equal((await call(tm.port, 'GET', '/api/projects', { headers: { 'X-EG-CSRF': st.data.csrf } })).status, 200);

  const { projects } = (await call(tm.port, 'GET', '/api/projects')).data;
  assert.deepEqual(projects.map((p) => p.name), ['Nutrient Dosing Machine']);
  assert.ok(projects.every((p) => p.sim && !p.nodes));

  const write = { Origin: tm.origin, 'X-EG-Request': 'fetch', 'X-EG-CSRF': st.data.csrf, 'Content-Type': 'application/json' };
  const send = (method, url, body, headers = write) => call(tm.port, method, url, { headers, body });
  const id = projects[0].id;
  await t.test('sensitive screens work without a code', async () => {
    assert.equal((await send('POST', '/api/ai/pairing', { open: true })).status, 200);
  });
  await t.test('a request as large as a detailed photo reaches the hub', async () => {
    assert.equal((await send('POST', `/api/projects/${id}/batches/b_missing/photos`, { data: 'x'.repeat(2 * 1024 * 1024) })).status, 404);
  });
  await t.test('live hardware, paid AI and sign-out are refused', async () => {
    for (const sim of [false, 0, null, 'live']) assert.equal((await send('PATCH', `/api/projects/${id}`, { sim })).data.error, 'test_mode');
    assert.equal((await send('POST', `/api/projects/${id}/nodes`, { name: 'x' })).data.error, 'test_mode');
    assert.equal((await send('POST', `/x/../api/projects/${id}/nodes`, { name: 'x' })).data.error, 'test_mode');
    assert.equal((await send('POST', '/api/node/v1/sync', {})).data.error, 'test_mode');
    assert.equal((await send('POST', '/api/ai/brainstorm', { messages: [] })).data.error, 'test_mode');
    assert.equal((await send('POST', '/api/backups', {})).data.error, 'test_mode');
    assert.equal((await send('POST', '/api/auth/logout')).data.error, 'test_mode');
    // Addresses that two programs could read differently never reach the hub.
    for (const prefix of ['//y//x', '/.//x', '//x', `http://localhost:${tm.port}//x`, 'http://x', '/\\x', '/\\/x']) {
      for (const [method, url, body] of [['PATCH', `/api/projects/${id}`, { sim: false }], ['POST', `/api/projects/${id}/nodes`, { name: 'x' }], ['POST', '/api/node/v1/sync', {}], ['POST', '/api/ai/brainstorm', { messages: [] }], ['GET', '/']]) {
        const r = await send(method, prefix + url, method === 'GET' ? undefined : body);
        assert.deepEqual([r.status, r.data?.error], [400, 'test_mode'], prefix + url);
      }
    }
    const { project } = (await call(tm.port, 'GET', `/api/projects/${id}`)).data;
    assert.deepEqual([project.sim, project.nodes], [true, 0]);
  });
  await t.test('it cannot sign itself out', async () => {
    const sec = (await call(tm.port, 'GET', '/api/security')).data;
    assert.equal((await send('DELETE', `/api/sessions/${sec.sessions[0].id}`)).data.error, 'test_mode');
    assert.equal((await send('POST', `/api/devices/${sec.devices[0].id}/revoke`)).data.error, 'test_mode');
    assert.equal((await send('DELETE', `/api/devices/${sec.devices[0].id}`)).data.error, 'test_mode');
    assert.equal((await call(tm.port, 'GET', '/api/state')).data.authenticated, true);
  });
  await t.test('Host, Origin, cross-site and CSRF checks still apply', async () => {
    assert.equal((await call(tm.port, 'GET', '/api/projects', { headers: { Host: `evil.example:${tm.port}` } })).status, 421);
    assert.equal((await call(tm.port, 'GET', '/api/projects', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await send('PATCH', `/api/projects/${id}`, { name: 'x' }, { ...write, Origin: 'https://evil.example' })).status, 403);
    assert.equal((await send('PATCH', `/api/projects/${id}`, { name: 'x' }, { ...write, 'X-EG-CSRF': 'wrong' })).status, 403);
  });
  await t.test('the hub behind it still wants a sign-in', async () => {
    assert.equal((await call(tm.hubPort, 'GET', '/api/projects')).status, 421);
    assert.equal((await call(tm.hubPort, 'GET', '/api/projects', { headers: { Host: `localhost:${tm.port}` } })).status, 401);
  });
  await t.test('closing it deletes its data', async () => {
    assert.ok(fs.existsSync(tm.dataDir));
    await tm.close();
    assert.equal(fs.existsSync(tm.dataDir), false);
  });
});

test('test mode answers on this computer only', async (t) => {
  const tm = await openTestMode(t);
  assert.equal(tm.address, '127.0.0.1');
  const others = Object.values((await import('node:os')).networkInterfaces()).flat().filter((a) => !a.internal && a.family === 'IPv4');
  for (const a of others) {
    const reached = await new Promise((resolve) => {
      const s = net.connect({ host: a.address, port: tm.port, timeout: 1500 }, () => { s.destroy(); resolve(true); });
      s.on('error', () => resolve(false)).on('timeout', () => { s.destroy(); resolve(false); });
    });
    assert.equal(reached, false);
  }
});

test('test mode refuses real hub settings', async () => {
  const real = [{ EG_ORIGIN: 'https://hub.example.org' }, { EG_HOST: '0.0.0.0' }, { EG_TLS_CERT: 'x.pem' }, { EG_TRUST_PROXY: '1' }, { EG_DATA_DIR: 'data' }, { EG_MASTER_KEY: 'a'.repeat(64) }, { EG_PORT: '8787' }, { NODE_ENV: 'production' }];
  for (const env of real) {
    const p = spawn(process.execPath, [launcher], { env: { ...clean(), ...env }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    p.stderr.on('data', (c) => (err += c));
    assert.equal(await new Promise((r) => p.once('close', r)), 1, Object.keys(env)[0]);
    assert.match(err, /Refusing to start/);
  }
  for (const [args, why] of [[['--host', '0.0.0.0'], /only option is --port/], [['--port', '8787'], /real hub/]]) {
    const p = spawn(process.execPath, [launcher, ...args], { env: clean(), stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    p.stderr.on('data', (c) => (err += c));
    assert.equal(await new Promise((r) => p.once('close', r)), 1);
    assert.match(err, why);
  }
});

test('test mode does not share a port with another program', async (t) => {
  const other = http.createServer((_q, r) => r.end('other')).listen(0, '0.0.0.0');
  await new Promise((r) => other.once('listening', r));
  t.after(() => other.close());
  const p = spawn(process.execPath, [launcher, '--port', String(other.address().port)], { env: clean(), stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let err = '';
  p.stderr.on('data', (c) => (err += c));
  assert.equal(await new Promise((r) => p.once('close', r)), 1);
  assert.match(err, /already in use/);
});

test('the ordinary start cannot be switched to test mode', async (t) => {
  const hub = await Hub.create();
  t.after(() => hub.destroy());
  await hub.start({ EG_TEST_MODE: '1', EG_TEST: '1', EG_DEV: '1', EG_AUTOLOGIN: '1', EG_SKIP_AUTH: '1', NODE_ENV: 'test' });
  const headers = { 'X-Test-Mode': '1', 'X-EG-Test-Mode': '1' };
  const st = await call(hub.port, 'GET', '/api/state?test-mode=1', { headers });
  assert.equal(st.data.setupRequired, true);
  assert.notEqual(st.data.authenticated, true);
  assert.equal((await call(hub.port, 'GET', '/api/projects?test-mode=1', { headers })).status, 401);
  assert.doesNotMatch((await call(hub.port, 'GET', '/')).text, /test-mode/);
  assert.equal((await call(hub.port, 'GET', '/test-mode.css')).status, 404);

  // The same holds once there is an owner.
  await hub.claim();
  assert.equal((await call(hub.port, 'GET', '/api/projects', { headers })).status, 401);
});

test('nothing the server loads or serves knows about test mode', () => {
  for (const dir of ['server', 'public']) {
    for (const f of fs.readdirSync(path.join(ROOT, dir), { recursive: true })) {
      const file = path.join(ROOT, dir, f);
      if (!fs.statSync(file).isFile()) continue;
      const text = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(text, /test[-_ ]?mode/i, f);
      if (dir === 'server') assert.doesNotMatch(text, /(from|import\()\s*['"][^'"]*tools\//, f);
    }
  }
  const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.match(scripts.start, /server\/index\.js$/);
});
