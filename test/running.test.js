// SPDX-License-Identifier: AGPL-3.0-or-later
// Running as a service: the health check, the log, and stopping without losing anything.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hub, NodeClient, PASSWORD, ROOT, cleanEnv, freePort, removeDir, tempDir, atEnd } from './support/hub.js';
import { openDatabase } from '../tools/lib/database.js';

const rid = (n) => crypto.randomBytes(n).toString('base64url');

/** A signed-in browser that begins to send something and then says no more. */
function neverEnding(hub, owner) {
  const headers = { Host: new URL(hub.origin).host, Cookie: owner.cookie, Origin: hub.origin, 'X-EG-Request': 'fetch', 'X-EG-CSRF': owner.csrf, 'Content-Type': 'application/json', 'Content-Length': 100 };
  http.request({ host: '127.0.0.1', port: hub.port, method: 'POST', path: '/api/projects', agent: false, headers }).on('error', () => {}).write('{');
}

test('the health check says whether the hub works, and nothing else', async (t) => {
  const { hub } = await Hub.claimed(t);
  const ok = await hub.request('GET', '/api/health');
  assert.deepEqual([ok.status, ok.text], [200, '{"status":"ok"}']);
  assert.equal(ok.headers['cache-control'], 'no-store');
  assert.equal(ok.headers['set-cookie'], undefined);
  assert.equal((await hub.request('GET', '/api/health', { headers: { Host: 'example.org' } })).status, 421);

  // Another program holds the database: nothing can be saved.
  const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
  db.exec('BEGIN IMMEDIATE');
  let bad, slowest = 0;
  for (let i = 0; i < 150; i++) {
    const t0 = performance.now();
    bad = await hub.request('GET', '/api/health');
    slowest = Math.max(slowest, performance.now() - t0);
    if (bad.status !== 200) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(slowest < 2000, `the hub is not held up (${Math.round(slowest)} ms)`);
  db.exec('ROLLBACK');
  db.close();
  assert.equal((await hub.request('GET', '/api/health')).status, 503, 'the answer is kept for a few seconds');
  assert.deepEqual([bad.status, bad.text], [503, '{"status":"failing"}']);
  assert.match(hub.log, /The database cannot be used/);
});

test('the health check notices a full disk, but not a disk that does not say how full it is', () => {
  const ask = (disk) => {
    const dir = tempDir();
    const code = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const { registerHealth } = await import('./server/health.js');
      fs.statfsSync = () => (${disk});
      syncBuiltinESMExports();
      registerHealth((_m, _p, _o, handler) => console.log('answer', handler().status));
      process.exit();`;
    const { stdout, stderr } = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code], { cwd: ROOT, env: cleanEnv({ EG_DATA_DIR: dir }), encoding: 'utf8' });
    removeDir(dir);
    return /answer (\S+)/.exec(stdout)?.[1] ?? stderr;
  };
  assert.equal(ask('{ blocks: 1000, bavail: 0, bsize: 4096 }'), 'failing');
  assert.equal(ask('{ blocks: 0, bavail: 0, bsize: 0 }'), 'ok');
  assert.equal(ask("(() => { throw new Error('ENOSYS'); })()"), 'ok');
});

test('after an unexpected error nothing more is answered while the hub closes', () => {
  const code = `
    import http from 'node:http';
    import { stopOnSignal } from './server/shutdown.js';
    const server = http.createServer((_q, r) => r.end('x')).listen(0, '127.0.0.1', () => {
      const address = 'http://127.0.0.1:' + server.address().port;
      const ask = () => fetch(address).then(() => 'answered', () => 'refused');
      stopOnSignal({ servers: () => [server], live: new Set(), finish: [async () => console.log('while closing:', await ask())] });
      ask().then((before) => { console.log('before:', before); setTimeout(() => { throw new Error('made-up'); }); });
    });`;
  const { stdout, status } = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, env: cleanEnv({}), encoding: 'utf8', timeout: 20_000 });
  assert.match(stdout, /before: answered[^]*while closing: refused/);
  assert.equal(status, 1);
});

test('stopping: requests finish, live views end, and everything is in one file', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const view = await owner.listen(t, id);

  // A request that is still being sent when the hub is asked to stop.
  const body = JSON.stringify({ name: 'Sent while stopping', tier: 1 });
  const slow = new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: hub.port, method: 'POST', path: '/api/projects', agent: false, headers: { Host: new URL(hub.origin).host, Cookie: owner.cookie, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Origin: hub.origin, 'X-EG-Request': 'fetch', 'X-EG-CSRF': owner.csrf } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    }).on('error', reject);
    req.write(body.slice(0, 10));
    setTimeout(() => req.end(body.slice(10)), 700);
  });
  // A browser that keeps its connection open for the next request.
  const agent = new http.Agent({ keepAlive: true });
  atEnd(t, () => agent.destroy());
  await new Promise((resolve) => http.get({ host: '127.0.0.1', port: hub.port, path: '/', agent, headers: { Host: new URL(hub.origin).host, Connection: 'keep-alive' } }, (res) => res.resume().on('end', resolve)));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await hub.stopCleanly(), 0);
  assert.equal(await slow, 200);
  assert.equal(view.closed, true);
  assert.match(hub.log, /Stopping \(SIGTERM\)[^]*Stopped/);
  // Had it waited for the open connection or the live view, it would have cut them off in the end. A time says less: a disk can stand still.
  assert.doesNotMatch(hub.log, /cut off|Error/, 'and it does not wait for nothing');
  assert.deepEqual(fs.readdirSync(hub.dataDir).sort(), ['enriched-gravity.db', 'last-used', 'master.key', 'restore.lock']); // the lock is empty
  await hub.boot();
  assert.equal((await owner.call('GET', '/api/projects')).data.projects.length, 2);
});

test('stopping does not wait for ever, and a backup it interrupts leaves no copy of the data', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  await hub.stop();
  const db = new DatabaseSync(path.join(hub.dataDir, 'enriched-gravity.db'));
  db.exec(`CREATE TABLE big AS WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60000) SELECT randomblob(1000) AS x FROM n`);
  db.close();
  await hub.boot();
  await owner.stepUp();
  assert.equal((await owner.call('POST', '/api/backups', { passphrase: PASSWORD, password: PASSWORD })).status, 202);
  const partial = () => fs.readdirSync(hub.dataDir, { recursive: true }).filter((f) => f.includes('.partial'));
  for (let i = 0; i < 200 && !partial().length; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(partial().length, 'it is running');
  await owner.call('POST', '/api/restore/upload', { at: 0, data: 'AAAA' });
  // Somebody who never finishes a request.
  neverEnding(hub, owner);
  await new Promise((r) => setTimeout(r, 50));
  // Asked again after a moment, it does not wait for that request.
  const code = hub.stopCleanly();
  await new Promise((r) => setTimeout(r, 100));
  hub.proc.send({ signal: 'SIGINT' });
  assert.equal(await code, 0, hub.log);
  // How long it takes depends on the copy, which first finishes what it is writing. But it never ran out of patience with the request.
  assert.doesNotMatch(hub.log, /did not finish in time/);
  assert.deepEqual(partial(), []);
});

test('a request that never ends is cut off, and the next start clears up after a hub that was killed', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  neverEnding(hub, owner);
  await new Promise((r) => setTimeout(r, 100));
  const began = Date.now();
  assert.equal(await hub.stopCleanly(), 0);
  assert.ok(Date.now() - began < 9000);
  assert.match(hub.log, /cut off/);

  const names = ['backup-hub-0123456789ab.partial', 'upload-hub-0123456789ab.partial', 'backup-0123456789ab.partial'];
  for (const n of names) fs.writeFileSync(path.join(hub.dataDir, n), 'x');
  await hub.boot();
  const left = () => names.filter((n) => fs.existsSync(path.join(hub.dataDir, n)));
  for (let i = 0; i < 100 && left().length > 1; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(left(), [names[2]], 'the command line may be using its own right now');
});

test('the hub goes on when nobody reads its log any more', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  hub.proc.stdout.destroy();
  hub.proc.stderr.destroy();
  const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
  db.exec('ALTER TABLE audit RENAME TO hidden_audit');
  db.close();
  for (let i = 0; i < 3; i++) assert.equal((await owner.call('POST', '/api/projects', { name: 'x', tier: 1 })).status, 500);
  assert.equal((await hub.request('GET', '/api/health')).status, 200);
});

test('the log holds no secrets, as sentences or as JSON', async (t) => {
  for (const EG_LOG of ['', 'json']) {
    const hub = await Hub.start(t, { EG_LOG });
    const setup = hub.setupToken();
    const owner = await hub.claim();
    const project = await owner.project();
    const node = await NodeClient.add(hub, owner, project.id);
    await node.sync({ values: {} });
    const { token } = await owner.token(['read']);
    // Make requests fail inside the hub, with secrets all around.
    const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
    db.exec('ALTER TABLE audit RENAME TO hidden_audit');
    db.close();
    const failed = await owner.call('POST', '/api/auth/password', { current: PASSWORD, next: 'another long passphrase 77' });
    await owner.call('POST', `/api/projects?code=${rid(10)}SECRETCODE`, { name: 'x', tier: 1 });
    await hub.tool(token, 'list_projects');
    assert.equal(failed.status, 500);
    const ref = /under (\S+)\./.exec(failed.data.message)[1];
    await hub.stopCleanly();

    assert.ok(hub.log.includes(ref), 'the number in the answer leads to the log');
    const master = fs.readFileSync(path.join(hub.dataDir, 'master.key'), 'utf8').trim();
    const secrets = [PASSWORD, 'another long passphrase', 'SECRETCODE', master, hub.secret, token, node.key, owner.jar.eg_s, owner.jar.eg_d, owner.csrf, ...hub.recovery];
    if (EG_LOG) secrets.push(setup);
    for (const s of secrets) assert.equal(hub.log.includes(s), false);
    if (!EG_LOG) assert.ok(hub.log.includes(setup), 'the setup token is shown in the terminal, where the owner needs it');
    if (EG_LOG) {
      const lines = hub.log.trim().split('\n').map((l) => JSON.parse(l));
      const events = lines.map((l) => l.event);
      for (const e of ['listening', 'setup', 'request_failed', 'stopping', 'stopped']) assert.ok(events.includes(e), e);
      const line = lines.find((l) => l.ref === ref);
      assert.deepEqual([line.level, line.method, line.route], ['error', 'POST', '/api/auth/password']);
      assert.ok(Date.parse(line.time) > 0);
      assert.match(line.error, /audit[^]*at /, 'with the place in the code');
    }
  }
});

test('secrets that reach the log by mistake are blanked, and nobody can fake a line', () => {
  const pick = (letters, n) => Array.from({ length: n }, () => letters[crypto.randomInt(letters.length)]).join('');
  const group = (letters, size, n) => Array.from({ length: n }, () => pick(letters, size)).join('-');
  const secrets = [
    `eg_${rid(32)}`, `egat_${rid(32)}`, `egrt_${rid(32)}`, rid(32), crypto.randomBytes(32).toString('hex'),
    group('ABCDEFGHJKMNPQRSTUVWXYZ23456789', 5, 4), group('abcdefghjkmnpqrstuvwxyz23456789', 4, 3), pick('ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', 32),
  ];
  const code = `
    const { log } = await import('./server/log.js');
    const secrets = JSON.parse(process.env.SECRETS);
    for (const s of secrets) { log.info('x', 'value ' + s, { field: s }); log.error('x', 'y', { error: new Error('bad ' + s) }); log.warn('x', s, { header: 'Bearer ' + s }); }
    for (const s of secrets.slice(0, 3)) log.info('x', JSON.stringify('a\\n' + s) + ' /cb?u=%3D' + s + ' token' + s);
    log.info('x', 'kept in /opt/shop-data-blue/x and /home/pi/big_automation_system_data/y');
    log.info('x', 'one\\n[enriched-gravity] faked\\r\\u001b[2J', { name: 'a\\n[enriched-gravity] faked' });
    log.error('x', 'y', { error: Object.assign(new Error('short'), { body: 'private words' }) });`;
  for (const EG_LOG of ['', 'json']) {
    const { stdout, stderr, status } = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, env: cleanEnv({ EG_LOG, SECRETS: JSON.stringify(secrets) }), encoding: 'utf8' });
    assert.equal(status, 0, stderr);
    const all = stdout + stderr;
    for (const s of secrets) assert.equal(all.includes(s), false, s);
    assert.equal(all.includes('private words'), false);
    assert.ok(all.includes('/opt/shop-data-blue/x and /home/pi/big_automation_system_data/y'), 'folders stay readable');
    assert.doesNotMatch(all, /^\[enriched-gravity\] faked/m);
    assert.doesNotMatch(all, /[\r\u001b]/);
    if (EG_LOG) for (const line of all.trim().split('\n')) JSON.parse(line);
  }
});

test('a port that is taken, and an error nobody handled, end the hub with a reason', async (t) => {
  const { hub } = await Hub.claimed(t);
  const dir = tempDir();
  atEnd(t, () => removeDir(dir));
  const start = (env, more = []) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...more, path.join(ROOT, 'server/index.js')], { env: cleanEnv({ EG_DATA_DIR: dir, EG_PORT: String(hub.port), ...env }), encoding: 'utf8', timeout: 20_000 });
  const taken = start({});
  assert.equal(taken.status, 1);
  assert.match(taken.stderr, /already in use/);
  assert.doesNotMatch(taken.stderr, /\bat .*:\d+:\d+/, 'without a page of code');
  const crash = start({ EG_PORT: String(await freePort()) }, ['--import', `data:text/javascript,setTimeout(() => { throw new Error('made-up') }, 1500)`]);
  assert.equal(crash.status, 1);
  assert.match(crash.stderr, /unexpected error[^]*made-up/);
  assert.equal(fs.existsSync(path.join(dir, 'enriched-gravity.db-wal')), false, 'the database was closed');
});
