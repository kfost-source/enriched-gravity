// SPDX-License-Identifier: AGPL-3.0-or-later
// Starting the hub, what it writes to disk, and what it serves to whom.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { Hub, Browser, NodeClient, PASSWORD, ROOT, cleanEnv, tempDir, removeDir } from './support/hub.js';

test('unsafe or broken settings stop the start-up with a reason', (t) => {
  const dir = tempDir();
  t.after(() => removeDir(dir));
  // Port 1 with a non-local host: if a check were missing, the hub still could not listen.
  const start = (env) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'server/index.js')], { env: cleanEnv({ EG_DATA_DIR: dir, EG_HOST: '192.0.2.1', EG_PORT: '1', ...env }), encoding: 'utf8', timeout: 20_000 });
  const cases = [
    [{ EG_ORIGIN: 'http://hub.example.org' }, /plain HTTP/],
    [{ EG_ORIGIN: 'http://192.168.1.20:8787' }, /plain HTTP/],
    [{ EG_ORIGIN: 'http://localhost.example.org' }, /plain HTTP/],
    [{ EG_ORIGIN: 'not an address' }, /not a valid URL/],
    [{ EG_MASTER_KEY: 'abc123' }, /EG_MASTER_KEY/],
  ];
  for (const [env, reason] of cases) {
    const r = start(env);
    assert.equal(r.status, 1, JSON.stringify(env));
    assert.match(r.stderr, reason);
  }
  fs.writeFileSync(path.join(dir, 'master.key'), 'damaged');
  const r = start({});
  assert.equal(r.status, 1);
  assert.match(r.stderr, /corrupt/);
  assert.equal(fs.readFileSync(path.join(dir, 'master.key'), 'utf8'), 'damaged', 'a damaged key is never replaced: the data would be lost');
});

test('the database holds no readable password, code, token or key', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const node = await NodeClient.add(hub, owner, id);
  await node.sync({ values: {} });
  const { token } = await owner.token(['read']);
  await hub.stop();
  const files = fs.readdirSync(hub.dataDir).filter((f) => f.startsWith('enriched-gravity.db'));
  const bytes = Buffer.concat(files.map((f) => fs.readFileSync(path.join(hub.dataDir, f))));
  assert.ok(bytes.includes('operator') && bytes.includes(node.id), 'looking in the right place');
  const master = fs.readFileSync(path.join(hub.dataDir, 'master.key'), 'utf8').trim();
  for (const secret of [PASSWORD, hub.secret, token, node.key, owner.jar.eg_s, owner.jar.eg_d, master, ...hub.recovery, ...hub.recovery.map((c) => c.replaceAll('-', ''))]) {
    assert.equal(bytes.includes(secret), false);
  }
  if (process.platform !== 'win32') {
    const mode = (f) => (fs.statSync(path.join(hub.dataDir, f)).mode & 0o777).toString(8);
    assert.deepEqual([mode('.'), mode('master.key'), mode('enriched-gravity.db')], ['700', '600', '600']);
  }
});

test('projects, connections and controllers survive a restart; another master key does not open them', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project({ name: 'Rack' });
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const node = await NodeClient.add(hub, owner, id);
  const { token } = await owner.token(['read']);
  await hub.restart();
  assert.equal((await owner.call('GET', `/api/projects/${id}`)).data.project.name, 'Rack');
  assert.equal((await node.sync({ values: { tank_level: 5 } })).data.accepted, 1);
  assert.equal((await hub.mcp(token, 'ping')).status, 200);

  hub.env = { EG_MASTER_KEY: 'ab'.repeat(32) };
  await hub.restart();
  assert.notEqual((await node.sync({ values: {} })).status, 200);
  assert.notEqual((await owner.stepUp()).status, 200);
});

test('on a public address: secure cookies, HSTS, and only that address', async (t) => {
  const { hub, owner } = await Hub.claimed(t, { EG_ORIGIN: 'https://hub.example.org', EG_TRUST_PROXY: '1' });
  assert.deepEqual(Object.keys(owner.jar).sort(), ['__Host-eg_d', '__Host-eg_s']);
  const login = await owner.signIn(await hub.code());
  for (const c of login.headers['set-cookie']) assert.match(c, /; Path=\/; HttpOnly; SameSite=Strict; .*Secure$/);
  assert.match(login.headers['strict-transport-security'], /max-age=\d{8}/);
  for (const Host of ['localhost', `127.0.0.1:${hub.port}`, 'hub.example.org.evil.example', '']) {
    assert.equal((await hub.request('GET', '/', { headers: { Host } })).status, 421, Host);
  }
  // Behind a proxy, limits count the visitor's address: the last one, which the proxy itself added.
  const guess = (ip) => new Browser(hub).call('POST', '/api/auth/login', { username: 'operator', password: 'x', code: '000000' }, { 'X-Forwarded-For': ip });
  for (let i = 0; i < 10; i++) assert.equal((await guess(`10.0.0.${i}, 203.0.113.5`)).status, 401);
  assert.equal((await guess('10.0.0.99, 203.0.113.5')).status, 429);
  assert.equal((await guess('203.0.113.6')).status, 401);
});

test('without a proxy setting, a visitor cannot pretend to have another address', async (t) => {
  const { hub } = await Hub.claimed(t);
  const guess = (i) => new Browser(hub).call('POST', '/api/auth/login', { username: 'operator', password: 'x', code: '000000' }, { 'X-Forwarded-For': `203.0.113.${i}` });
  for (let i = 0; i < 10; i++) assert.equal((await guess(i)).status, 401);
  assert.equal((await guess(99)).status, 429);
});

/** Send bytes exactly as written, because ordinary clients tidy up the path first. */
const raw = (hub, text) =>
  new Promise((resolve, reject) => {
    let out = '';
    const s = net.connect(hub.port, '127.0.0.1', () => s.write(text));
    s.setTimeout(10_000, () => s.destroy(new Error('no answer')));
    s.on('data', (c) => (out += c)).on('error', reject).on('close', () => resolve(out));
  });

test('only the app itself is served, whatever the path says', async (t) => {
  const hub = await Hub.start(t);
  const host = new URL(hub.origin).host;
  for (const p of ['/../server/config.js', '/..%2fserver/config.js', '/%2e%2e/package.json', '/js/../../package.json', '//etc/passwd', '/..\\package.json', '/js/%00app.js', '/data/master.key', '/../data/master.key', '/package.json', '/.git/config', '/.gitignore', 'http://localhost/../package.json', '/%']) {
    const res = await raw(hub, `GET ${p} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
    assert.match(res, /^HTTP\/1\.1 (404|400) /, p);
  }
  assert.equal((await hub.request('GET', `/${'a'.repeat(3000)}`)).status, 414);
  assert.equal((await hub.request('OPTIONS', '/api/state')).status, 405);
  assert.equal((await hub.request('POST', '/')).status, 405);
});

test('oversized, mistyped and malformed messages are refused, and the hub keeps running', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const big = await owner.call('POST', '/api/projects', { name: 'x', tier: 1, brief: 'x'.repeat(200_000) }).catch((e) => e.code);
  assert.ok(big === 'ECONNRESET' || big === 'EPIPE' || big === 'ECONNABORTED' || big.status === 413, String(big.status ?? big));
  const base = { Cookie: owner.cookie, Origin: hub.origin, 'X-EG-Request': 'fetch', 'X-EG-CSRF': owner.csrf };
  const send = (type, body) => hub.request('POST', '/api/projects', { headers: { ...base, 'Content-Type': type }, body });
  assert.equal((await send('text/plain', '{}')).status, 415);
  assert.equal((await send('application/x-www-form-urlencoded', 'name=x&tier=1')).status, 415);
  for (const body of ['{', 'null', '7', '"x"']) assert.equal((await send('application/json', body)).data.error, 'bad_json', body);
  assert.equal((await owner.call('GET', '/api/projects')).data.projects.length, 0);
  assert.doesNotMatch(hub.log, /unhandled error|Error:/);
});

test('every file the pages ask for exists', () => {
  const dir = path.join(ROOT, 'public');
  const files = fs.readdirSync(dir, { recursive: true }).map((f) => path.join(dir, f)).filter((f) => /\.(js|css|html)$/.test(f));
  assert.ok(files.length > 10);
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const refs = [...text.matchAll(/(?:\bfrom|\bimport|\bimport\()\s*['"]([./][^'"]+)['"]|(?:src|href)="([./][^"#]*)"/g)].map((m) => m[1] ?? m[2]);
    for (const ref of refs) {
      const target = ref.startsWith('/') ? path.join(dir, ref) : path.resolve(path.dirname(file), ref);
      assert.ok(fs.existsSync(target), `${path.relative(ROOT, file)} -> ${ref}`);
    }
    if (file.endsWith('.js')) {
      const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    }
  }
});
