// SPDX-License-Identifier: AGPL-3.0-or-later
// Database upgrades: a 0.1.0 owner keeps projects, history and sign-in; a failed upgrade
// changes nothing; a database from the future is refused.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BUSY_EXIT, migrate, MIGRATIONS, UpgradeError } from '../server/migrations.js';
import { createV010, PASSWORD, totp } from './fixtures/v0.1.0.js';

const root = path.resolve(import.meta.dirname, '..');
const LATEST = MIGRATIONS.length;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-upgrade-'));
const running = new Set();
let folders = 0;
const folder = () => {
  const dir = path.join(temp, String(++folders));
  fs.mkdirSync(dir);
  return dir;
};
const dbFile = (dir) => path.join(dir, 'enriched-gravity.db');
const backupsIn = (dir) => (fs.existsSync(path.join(dir, 'backups')) ? fs.readdirSync(path.join(dir, 'backups')) : []);
const version = (db) => db.prepare('PRAGMA user_version').get().user_version;
function withDb(file, fn, opts = {}) {
  const db = new DatabaseSync(file, opts);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

async function stop(child) {
  running.delete(child);
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = once(child, 'exit');
  child.kill();
  await gone;
}
after(async () => {
  for (const child of running) await stop(child);
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer().on('error', reject).listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});
/** Start the real app on a data folder. Resolves once it answers, or once it has exited. */
async function startApp(dataDir) {
  const port = await freePort();
  const origin = `http://localhost:${port}`;
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'server/index.js')], {
    env: { ...process.env, EG_PORT: String(port), EG_DATA_DIR: dataDir, EG_SCRYPT_N: '16384', EG_ORIGIN: '', EG_MASTER_KEY: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  running.add(child);
  const app = { child, origin, output: '' };
  const closed = once(child, 'close'); // exited, and all of its output has arrived
  child.stdout.on('data', (d) => (app.output += d));
  child.stderr.on('data', (d) => (app.output += d));
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) {
      await closed;
      return app;
    }
    if (/listening on/.test(app.output)) return app;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`the app did not start: ${app.output}`);
}

function browser(origin, cookies = {}) {
  const jar = { ...cookies };
  const b = {
    csrf: null,
    async call(method, url, body) {
      const headers = { Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ') };
      if (method !== 'GET') Object.assign(headers, { 'Content-Type': 'application/json', Origin: origin, 'X-EG-Request': 'fetch', 'X-EG-CSRF': b.csrf || '' });
      const res = await fetch(origin + url, { method, headers, body: body && JSON.stringify(body) });
      for (const c of res.headers.getSetCookie()) {
        const [k, v] = c.split(';')[0].split('=');
        jar[k] = v;
      }
      return { status: res.status, data: await res.json() };
    },
  };
  return b;
}

test('updating from 0.1.0 keeps projects, history, sign-in and node keys', async () => {
  const dir = folder();
  const old = createV010(dir);
  const app = await startApp(dir);
  assert.match(app.output, /database upgraded from version 0 to \d+/);

  // The browser that was signed in before the update still is.
  const laptop = browser(app.origin, old.cookies);
  const state = (await laptop.call('GET', '/api/state')).data;
  assert.equal(state.authenticated, true);
  assert.equal(state.username, old.username);
  laptop.csrf = state.csrf;

  // The project, its settings and its history are all there.
  const { projects } = (await laptop.call('GET', '/api/projects')).data;
  assert.deepEqual(projects.map((p) => p.name), [old.project.name]);
  const { project } = (await laptop.call('GET', `/api/projects/${old.project.id}`)).data;
  assert.equal(project.brief, old.project.brief);
  assert.deepEqual(project.settings, old.project.settings);
  assert.deepEqual(project.channelDefs, old.project.channels);
  assert.deepEqual(project.scene, old.project.scene);
  assert.deepEqual(project.guide, old.project.guide);
  const { points } = (await laptop.call('GET', `/api/projects/${old.project.id}/history?channel=tank_level&minutes=1440`)).data;
  assert.deepEqual(points, old.points);
  assert.ok((await laptop.call('GET', '/api/security')).data.audit.some((a) => a.action === 'setup_complete'));

  // Signing in again works with the same password and the same authenticator entry.
  const known = browser(app.origin, { eg_d: old.cookies.eg_d });
  const login = await known.call('POST', '/api/auth/login', { username: old.username, password: PASSWORD, code: totp(old.totpSecret) });
  assert.deepEqual([login.status, login.data.status, login.data.recoveryLeft], [200, 'ok', 2]);

  // A controller set up before the update is still accepted.
  const body = JSON.stringify({ values: { tank_level: 41 } });
  const ts = String(Date.now());
  const signature = crypto.createHmac('sha256', old.node.key).update(`v1:${old.node.id}:${ts}:nonce-0123:${crypto.createHash('sha256').update(body).digest('hex')}`).digest('hex');
  const sync = await fetch(`${app.origin}/api/node/v1/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-EG-Node': old.node.id, 'X-EG-Timestamp': ts, 'X-EG-Nonce': 'nonce-0123', 'X-EG-Signature': signature },
    body,
  });
  assert.deepEqual([sync.status, (await sync.json()).accepted], [200, 1]);
  await stop(app.child);

  // The copy saved first is the complete 0.1.0 database.
  const [name, ...others] = backupsIn(dir);
  assert.match(name, /^before-upgrade-.+-v0\.db$/);
  assert.equal(others.length, 0);
  const copy = path.join(dir, 'backups', name);
  if (process.platform !== 'win32') assert.equal(fs.statSync(copy).mode & 0o777, 0o600);
  withDb(copy, (db) => {
    assert.equal(version(db), 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM samples').get().n, old.points.length);
    assert.equal(JSON.parse(db.prepare("SELECT data FROM docs WHERE col = 'projects'").get().data).name, old.project.name);
  }, { readOnly: true });

  // The next start has nothing to do, and saves no further copy.
  const second = await startApp(dir);
  assert.doesNotMatch(second.output, /upgraded/);
  await stop(second.child);
  assert.equal(backupsIn(dir).length, 1);
});

test('a new installation starts at the latest version without a backup', async () => {
  const dir = folder();
  const app = await startApp(dir);
  // The setup token is printed just after the line that startApp waits for.
  for (let i = 0; i < 50 && !/Setup token/.test(app.output); i++) await new Promise((r) => setTimeout(r, 100));
  assert.match(app.output, /Setup token/);
  await stop(app.child);
  assert.deepEqual(backupsIn(dir), []);
  assert.equal(withDb(dbFile(dir), version), LATEST);
});

test('a database from a newer version is refused and left untouched', async () => {
  const dir = folder();
  createV010(dir);
  withDb(dbFile(dir), (db) => db.exec(`CREATE TABLE from_the_future (x); PRAGMA user_version = ${LATEST + 1}`));
  const before = fs.readFileSync(dbFile(dir));
  const app = await startApp(dir);
  await stop(app.child);
  assert.equal(app.child.exitCode, 1);
  assert.match(app.output, /newer version of Enriched Gravity/);
  assert.doesNotMatch(app.output, /\n\s+at /, 'an explanation, not a stack trace');
  assert.ok(fs.readFileSync(dbFile(dir)).equals(before), 'not one byte changed');
  assert.deepEqual(backupsIn(dir), []);
});

test('a restore that is not finished yet is no fault of this version', async () => {
  const ends = async (hasKey) => {
    const dir = folder(), lock = new DatabaseSync(path.join(dir, 'restore.lock'));
    if (hasKey) fs.writeFileSync(path.join(dir, 'master.key'), `${'ab'.repeat(32)}\n`, { mode: 0o600 });
    lock.exec('BEGIN EXCLUSIVE');
    try {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'server/index.js')], { env: { ...process.env, EG_DATA_DIR: dir, EG_MASTER_KEY: '' }, stdio: 'ignore' });
      running.add(child);
      return (await once(child, 'exit'))[0];
    } finally {
      lock.close();
    }
  };
  assert.deepEqual(await Promise.all([ends(false), ends(true)]), [BUSY_EXIT, BUSY_EXIT], 'while it makes its key, and while it opens the database');
});

test('nothing is upgraded while another copy of the app has the database open', async () => {
  const dir = folder();
  createV010(dir);
  const other = new DatabaseSync(dbFile(dir));
  other.prepare('SELECT COUNT(*) FROM docs').get();
  const app = await startApp(dir);
  assert.equal(app.child.exitCode, BUSY_EXIT, 'so that an installer knows that this version is not at fault');
  assert.match(app.output, /Another program is using this database/);
  other.exec("INSERT INTO docs VALUES ('meta', 'late', '{}')"); // the running copy carries on
  assert.equal(version(other), 0);
  other.close();
  assert.deepEqual(backupsIn(dir), []);
  const next = await startApp(dir);
  assert.match(next.output, /upgraded/);
  await stop(next.child);
});

test('while an upgrade runs, nobody else can read or write; afterwards they can', () => {
  const dir = folder();
  createV010(dir);
  const busy = () => assert.throws(() => withDb(dbFile(dir), (db) => db.exec("INSERT INTO docs VALUES ('meta', 'x', '{}')")), /locked/);
  withDb(dbFile(dir), (db) => {
    migrate(db, { backupDir: path.join(dir, 'backups'), migrations: [{ ...MIGRATIONS[0], up: (d) => { busy(); MIGRATIONS[0].up(d); } }] });
    withDb(dbFile(dir), (d) => d.exec("INSERT INTO docs VALUES ('meta', 'x', '{}')"));
  });
});

/* ---------- the mechanism, with made-up upgrades ---------- */

const two = { version: 2, name: 'add pots', up: (db) => db.exec('CREATE TABLE pots (id INTEGER PRIMARY KEY); CREATE TABLE plants (pot INTEGER NOT NULL REFERENCES pots (id) ON DELETE CASCADE); INSERT INTO pots VALUES (1); INSERT INTO plants VALUES (1)') };
const base = [MIGRATIONS[0], two];

test('an upgrade that fails half way changes nothing and leaves no copies behind', () => {
  const dir = folder();
  const old = createV010(dir);
  const backupDir = path.join(dir, 'backups');
  withDb(dbFile(dir), (db) => {
    const bad = { version: 3, name: 'broken', up: (d) => { d.exec('DELETE FROM samples; CREATE TABLE half (x)'); throw new Error('simulated fault'); } };
    for (let i = 0; i < 2; i++) assert.throws(() => migrate(db, { backupDir, migrations: [...base, bad] }), (e) => e instanceof UpgradeError && /"broken".*simulated fault/.test(e.message));
    assert.equal(version(db), 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM samples').get().n, old.points.length);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name IN ('half', 'pots')").get().n, 0, 'earlier steps of the same run are undone too');
    assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
    assert.deepEqual(backupsIn(dir), []);
    // A corrected version then goes through.
    assert.equal(migrate(db, { backupDir, migrations: base }).to, 2);
  });
});

test('rebuilding a table keeps the rows that point at it; dangling rows are refused', () => {
  const dir = folder();
  createV010(dir);
  const backupDir = path.join(dir, 'backups');
  withDb(dbFile(dir), (db) => {
    migrate(db, { backupDir, migrations: base });
    const dangling = { version: 3, name: 'lose the pots', up: (d) => d.exec('DELETE FROM pots') };
    assert.throws(() => migrate(db, { backupDir, migrations: [...base, dangling] }), /no longer exists/);
    const rebuild = { version: 3, name: 'rebuild pots', up: (d) => d.exec('CREATE TABLE pots_new (id INTEGER PRIMARY KEY, size REAL); INSERT INTO pots_new (id) SELECT id FROM pots; DROP TABLE pots; ALTER TABLE pots_new RENAME TO pots') };
    migrate(db, { backupDir, migrations: [...base, rebuild] });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM plants').get().n, 1);
  });
});

test('without a safety copy there is no upgrade', () => {
  const dir = folder();
  createV010(dir);
  const notAFolder = path.join(dir, 'backups');
  fs.writeFileSync(notAFolder, 'in the way');
  withDb(dbFile(dir), (db) => {
    assert.throws(() => migrate(db, { backupDir: notAFolder }), (e) => e instanceof UpgradeError && /safety copy could not be saved/.test(e.message));
    assert.equal(version(db), 0);
  });
});

test('only the last three copies are kept, and other files are left alone', () => {
  const dir = folder();
  createV010(dir);
  const backupDir = path.join(dir, 'backups');
  fs.mkdirSync(backupDir);
  fs.writeFileSync(path.join(backupDir, 'my-own-copy.db'), 'mine');
  fs.writeFileSync(path.join(backupDir, 'before-upgrade-20200101T000000000Z-v0.db.partial'), 'cut short');
  const list = [...MIGRATIONS];
  withDb(dbFile(dir), (db) => {
    for (let i = 0; i < 5; i++) {
      list.push({ version: list.length + 1, name: `step ${i}`, up: (d) => d.exec(`CREATE TABLE step_${i} (x)`) });
      migrate(db, { backupDir, migrations: list });
    }
  });
  const names = backupsIn(dir);
  assert.ok(names.includes('my-own-copy.db'));
  const from = names.filter((n) => n.startsWith('before-upgrade-')).map((n) => Number(/-v(\d+)\.db$/.exec(n)?.[1]));
  assert.deepEqual(from.sort((a, b) => a - b), [LATEST + 2, LATEST + 3, LATEST + 4], 'the newest three of five');

  // A computer that starts with the wrong date names its copy as if it were the oldest.
  for (const n of names.filter((x) => x.startsWith('before-upgrade-'))) fs.renameSync(path.join(backupDir, n), path.join(backupDir, n.replace(/-\d{4}/, '-2999')));
  list.push({ version: list.length + 1, name: 'one more', up: () => {} });
  const { backup } = withDb(dbFile(dir), (db) => migrate(db, { backupDir, migrations: list }));
  assert.ok(fs.existsSync(backup), 'the copy just made is never the one removed');
  assert.equal(backupsIn(dir).filter((n) => n.startsWith('before-upgrade-')).length, 3);
});

test('upgrades must be numbered without gaps', () => {
  const db = new DatabaseSync(':memory:');
  assert.throws(() => migrate(db, { migrations: [MIGRATIONS[0], { ...two, version: 3 }] }), /numbered/);
  db.close();
});

test('alerts: only one open per problem, and they go with their project', () => {
  const db = new DatabaseSync(':memory:');
  for (const m of MIGRATIONS) m.up(db);
  const add = (cleared) => db.prepare("INSERT INTO alerts (project, kind, subject, simulated, label, unit, opened, cleared) VALUES ('p', 'high', 'ph', 0, 'pH', '', 1, ?)").run(cleared);
  add(2);
  add(3);
  add(null);
  assert.throws(() => add(null), /UNIQUE/);
  db.exec("INSERT INTO docs VALUES ('projects', 'p', '{}'); DELETE FROM docs WHERE col = 'projects' AND id = 'p'");
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM alerts').get().n, 0);
  db.close();
});
