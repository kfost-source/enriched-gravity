// SPDX-License-Identifier: AGPL-3.0-or-later
// Installing, updating and going back, with small pretend versions of the app in a temporary folder and
// a pretend operating system. Nothing is installed on this computer. The real thing is tried by
// test/real/service.js, on throwaway machines only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ServiceError, makeActions, makeInstaller, readSource } from '../tools/service.js';
import * as linux from '../tools/service/linux.js';
import * as windows from '../tools/service/windows.js';
import { readSettings } from '../tools/service/supervisor.js';
import { ROOT, cleanEnv, freePort, removeDir, tempDir } from './support/hub.js';

const DB = 'enriched-gravity.db';

// Like the hub: refuses a newer database, saves a copy before an upgrade, uses WAL mode.
const app = ({ schema, after = '' }) => `
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const data = process.env.EG_DATA_DIR;
const db = new DatabaseSync(path.join(data, '${DB}'));
const from = db.prepare('PRAGMA user_version').get().user_version;
if (from > ${schema}) { console.error('database is from a newer version'); process.exit(1); }
if (from < ${schema}) {
  if (from) {
    fs.mkdirSync(path.join(data, 'backups'), { recursive: true });
    db.prepare('VACUUM INTO ?').run(path.join(data, 'backups', 'before-upgrade-' + new Date().toISOString().replace(/[-:.]/g, '') + '-v' + from + '.db'));
  }
  db.exec('CREATE TABLE IF NOT EXISTS notes (text TEXT); PRAGMA user_version = ${schema}');
}
db.exec('PRAGMA journal_mode = WAL');
${after}
http.createServer((q, s) => s.end('ok')).listen(process.env.EG_PORT, '127.0.0.1');
`;

async function setUp(t) {
  const dir = tempDir();
  t.after(() => removeDir(dir));
  const at = (...p) => path.join(dir, ...p);
  for (const d of ['app/service', 'data']) fs.mkdirSync(at(d), { recursive: true });
  for (const f of ['supervisor.js', 'preload.js']) fs.copyFileSync(path.join(ROOT, 'tools/service', f), at('app/service', f));
  fs.writeFileSync(at('app/service/package.json'), '{"type":"module"}');
  fs.writeFileSync(at('hub.env'), `EG_PORT=${await freePort()}\n`);
  // A power cut just before the n-th time that a file gets its final name.
  fs.writeFileSync(at('crash.js'), `
    import fs from 'node:fs';
    const { renameSync } = fs;
    let left = Number(process.env.CRASH_AT);
    fs.renameSync = (...a) => {
      if (--left === 0) { fs.writeSync(1, 'POWER CUT'); process.kill(process.pid, 'SIGKILL'); }
      return renameSync(...a);
    };`);
  const add = (name, options) => {
    fs.mkdirSync(at('app/versions', name, 'server'), { recursive: true });
    fs.writeFileSync(at('app/versions', name, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(at('app/versions', name, 'server/index.js'), app(options));
  };
  const state = (s) => fs.writeFileSync(at('app/state.json'), JSON.stringify(s));
  const report = () => (fs.existsSync(at('data/service.json')) ? JSON.parse(fs.readFileSync(at('data/service.json'), 'utf8')) : {});
  const notes = () => {
    const db = new DatabaseSync(at('data', DB));
    try {
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      return { schema: db.prepare('PRAGMA user_version').get().user_version, notes: db.prepare('SELECT text FROM notes ORDER BY rowid').all().map((r) => r.text) };
    } finally {
      db.close();
    }
  };
  const write = (text) => {
    const db = new DatabaseSync(at('data', DB));
    db.prepare('INSERT INTO notes VALUES (?)').run(text);
    db.close();
  };
  /** Start the service, wait until its log says something or `wanted` returns true, and stop it again. */
  const runUntil = async (wanted, { crashAt } = {}) => {
    const proc = spawn(process.execPath, [...(crashAt ? ['--import', pathToFileURL(at('crash.js')).href] : []), at('app/service/supervisor.js'), '--data', at('data'), '--settings', at('hub.env')], {
      env: cleanEnv({ EG_SERVICE_STEADY_MS: '300', EG_SERVICE_PATIENCE_MS: '15000', EG_SERVICE_SECOND_MS: '50', CRASH_AT: String(crashAt || '') }), stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let log = '', poll;
    const seen = new Promise((resolve) => {
      for (const s of [proc.stdout, proc.stderr]) s.on('data', (d) => (log += d) && wanted.test?.(log) && resolve());
      if (!wanted.test) poll = setInterval(() => wanted() && resolve(), 50);
    });
    const gone = once(proc, 'exit');
    await Promise.race([seen, gone, new Promise((resolve) => setTimeout(resolve, 20_000).unref())]);
    if (proc.connected) proc.disconnect();
    await gone;
    clearInterval(poll);
    if (crashAt) return !log.includes('POWER CUT');
    if (wanted.test) assert.match(log, wanted);
    else assert.ok(wanted(), log);
    return log;
  };
  return { at, add, state, report, notes, write, runUntil };
}

const install = async (s) => {
  s.add('one', { schema: 1 });
  s.state({ current: null, change: { id: 'c1', from: null, to: 'one' } });
  await s.runUntil(/version one works/);
  s.write('from before');
};

test('a new version that works stays, and its database copy is remembered for going back', async (t) => {
  const s = await setUp(t);
  await install(s);
  s.add('two', { schema: 2 });
  s.state({ current: 'one', change: { id: 'c2', from: 'one', to: 'two' } });
  await s.runUntil(/version two works/);
  assert.equal(s.report().done.result, 'ok');
  assert.match(s.report().copies.c2.file, /^before-upgrade-.*-v1\.db$/);
  s.write('after the update');

  s.state({ current: 'two', change: { id: 'c3', from: 'two', to: 'one', restore: 'c2' } });
  await s.runUntil(/version one works/);
  assert.deepEqual(s.notes(), { schema: 1, notes: ['from before'] });
  const aside = fs.readdirSync(s.at('data')).find((n) => n.startsWith('database-set-aside-'));
  const db = new DatabaseSync(s.at('data', aside, DB));
  assert.equal(db.prepare('SELECT count(*) AS n FROM notes').get().n, 2, 'the newer data is kept');
  db.close();
});

test('a version that upgrades the database and then crashes is undone, with its unfinished -wal file out of the way', async (t) => {
  const s = await setUp(t);
  await install(s);
  // Killed at once, so that SQLite cannot tidy up: enriched-gravity.db-wal stays behind, full of changes.
  s.add('bad', { schema: 2, after: `
    for (let i = 0; i < 500; i++) db.prepare('INSERT INTO notes VALUES (?)').run('bad '.repeat(200) + i);
    console.log('wal bytes: ' + fs.statSync(path.join(data, '${DB}-wal')).size);
    process.kill(process.pid, 'SIGKILL');` });
  s.state({ current: 'one', change: { id: 'c2', from: 'one', to: 'bad' } });
  const log = await s.runUntil(/database from before is back/);
  assert.ok(Number(/wal bytes: (\d+)/.exec(log)[1]) > 100_000, 'there was a -wal file to get wrong');
  assert.equal(s.report().done.result, 'failed');
  assert.deepEqual(s.notes(), { schema: 1, notes: ['from before'] });
  const aside = fs.readdirSync(s.at('data')).find((n) => n.startsWith('database-set-aside-'));
  assert.ok(fs.existsSync(s.at('data', aside, `${DB}-wal`)), 'set aside together with its database');
});

test('a version that never answers is undone too, and the next start does not try it again', async (t) => {
  const s = await setUp(t);
  await install(s);
  s.add('silent', { schema: 1, after: "console.error('port in use'); process.exit(3);" });
  s.state({ current: 'one', change: { id: 'c2', from: 'one', to: 'silent' } });
  await s.runUntil(/version silent does not work: it stopped/);
  assert.match(s.report().done.reason.join('\n'), /port in use/);
  const start = Date.now();
  assert.doesNotMatch(await s.runUntil(() => Date.now() > start + 2000), /trying/);
  assert.deepEqual(s.notes(), { schema: 1, notes: ['from before'] });
});

test('a power cut at any moment of an update or of going back loses nothing', async (t) => {
  // For each moment: cut the power there, start again, and look at the end.
  const bad = { schema: 2, after: "db.prepare('INSERT INTO notes VALUES (?)').run('bad'); process.exit(3);" };
  await t.test('an update that fails', async (t) => {
    for (let n = 1; ; n++) {
      const s = await setUp(t);
      await install(s);
      s.add('bad', bad);
      s.state({ current: 'one', change: { id: 'c2', from: 'one', to: 'bad' } });
      const finished = await s.runUntil(/is back/, { crashAt: n });
      if (!finished) await s.runUntil(() => s.report().done?.id === 'c2');
      assert.deepEqual([s.report().done.result, s.report().swap, s.report().trial, s.notes()], ['failed', undefined, undefined, { schema: 1, notes: ['from before'] }], `moment ${n}`);
      if (finished) return assert.ok(n > 5, `${n} moments`);
    }
  });
  await t.test('going back', async (t) => {
    for (let n = 1; ; n++) {
      const s = await setUp(t);
      await install(s);
      s.add('two', { schema: 2 });
      s.state({ current: 'one', change: { id: 'c2', from: 'one', to: 'two' } });
      await s.runUntil(/version two works/);
      s.write('after');
      s.state({ current: 'two', change: { id: 'c3', from: 'two', to: 'one', restore: 'c2' } });
      const finished = await s.runUntil(/version one works/, { crashAt: n });
      if (!finished) await s.runUntil(() => s.report().done?.id === 'c3');
      assert.deepEqual([s.report().done, s.notes()], [{ id: 'c3', result: 'ok', copy: null }, { schema: 1, notes: ['from before'] }], `moment ${n}`);
      assert.equal(fs.readdirSync(s.at('data')).filter((f) => f.startsWith('database-set-aside-')).length, 1);
      if (finished) return assert.ok(n > 4, `${n} moments`);
    }
  });
});

test('going back is refused when the data has another key by now', async (t) => {
  const s = await setUp(t);
  fs.writeFileSync(s.at('data/master.key'), 'a'.repeat(64));
  await install(s);
  s.add('two', { schema: 2 });
  s.state({ current: 'one', change: { id: 'c2', from: 'one', to: 'two' } });
  await s.runUntil(/version two works/);
  fs.writeFileSync(s.at('data/master.key'), 'b'.repeat(64)); // a backup was restored
  s.state({ current: 'two', change: { id: 'c3', from: 'two', to: 'one', restore: 'c2' } });
  await s.runUntil(/belongs to other data/);
  assert.equal(s.report().done.result, 'failed');
  assert.equal(s.notes().schema, 2);
});

/* ---------- the installer, on a pretend system ---------- */

async function computer(t) {
  const dir = tempDir(), at = (...p) => path.join(dir, ...p), said = [], commands = [];
  const env = cleanEnv({ EG_SERVICE_STEADY_MS: '300', EG_SERVICE_PATIENCE_MS: '15000', EG_SERVICE_SECOND_MS: '100' });
  let proc = null, registered = false;
  const layout = { app: at('app'), data: at('own/data'), settings: at('own/hub.env'), log: null };
  const sys = {
    layout, logHint: 'the log', isProtected: () => true, settingsMode: 0o600,
    prepare: (act) => [layout.app, at('own'), layout.data].forEach((d) => act.mkdir(d, 0o700)),
    register: () => (registered = true), unregister: () => (registered = false),
    start: (act) => {
      if (act.dry) return;
      assert.ok(registered);
      const mine = (proc = spawn(process.execPath, [path.join(layout.app, 'service/supervisor.js'), '--data', layout.data, '--settings', layout.settings], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }));
      mine.over = once(mine, 'exit');
    },
    stop: async (act, { hasStopped, wait }) => {
      if (act.dry || !proc) return;
      assert.ok(await wait(hasStopped, 20_000), 'it answers');
      await proc.over;
      proc = null;
    },
    removeData: (act) => act.remove(at('own')),
  };
  t.after(async () => {
    if (proc?.connected) proc.disconnect();
    await proc?.over;
    removeDir(dir);
  });
  const port = await freePort();
  fs.writeFileSync(at('settings.env'), `EG_PORT=${port}\n`);
  /** A folder with a version of the app. */
  const release = (version, options) => {
    const from = at('releases', version);
    for (const d of ['server', 'public', 'tools/service', 'data']) fs.mkdirSync(path.join(from, d), { recursive: true });
    fs.writeFileSync(path.join(from, 'package.json'), JSON.stringify({ version, type: 'module', engines: { node: '>=22.13' } }));
    fs.writeFileSync(path.join(from, 'server/index.js'), app(options));
    fs.writeFileSync(path.join(from, 'server/secret.env'), 'EG_KEY=1');
    for (const f of ['supervisor.js', 'preload.js']) fs.copyFileSync(path.join(ROOT, 'tools/service', f), path.join(from, 'tools/service', f));
    for (const f of ['backup.js', 'backup-file.js', 'log.js', 'migrations.js']) fs.copyFileSync(path.join(ROOT, 'server', f), path.join(from, 'server', f));
    return from;
  };
  const using = (source, { dry = false } = {}) => makeInstaller({ sys, act: makeActions({ dry, say: (x) => said.push(x) }), say: (x) => said.push(x), source, patience: 30_000 });
  const state = () => JSON.parse(fs.readFileSync(at('app/state.json'), 'utf8'));
  const db = (fn) => {
    const d = new DatabaseSync(path.join(layout.data, DB));
    try {
      return fn(d);
    } finally {
      d.close();
    }
  };
  const answers = () => fetch(`http://127.0.0.1:${port}/`).then((r) => r.ok, () => false);
  return { at, said, commands, layout, release, using, state, db, answers, settingsFile: at('settings.env'), isRegistered: () => registered };
}
const count = (d) => d.prepare('SELECT count(*) AS n FROM notes').get().n;

test('install, update, go back, stop, start and remove', async (t) => {
  const c = await computer(t);
  const one = c.release('1.0.0', { schema: 1 }), two = c.release('1.1.0', { schema: 2 });
  await c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
  assert.ok(await c.answers());
  assert.match(c.state().current, /^1\.0\.0-[0-9a-f]{10}$/);
  assert.ok(!fs.existsSync(c.at('app/versions', c.state().current, 'server/secret.env')), 'nothing that may hold a secret is copied');
  c.db((d) => d.prepare("INSERT INTO notes VALUES ('mine')").run());
  await assert.rejects(c.using(one).install({ isNew: true }), /already installed/);

  await c.using(two).update();
  assert.match(c.state().current, /^1\.1\.0-/);
  assert.match(c.state().previous.version, /^1\.0\.0-/);
  assert.equal(c.db(count), 1, 'the data is still there');
  c.db((d) => d.prepare("INSERT INTO notes VALUES ('newer')").run());
  await c.using(two).update();
  assert.match(c.said.at(-1), /already installed/);

  await c.using(two).back();
  assert.match(c.state().current, /^1\.0\.0-/);
  assert.equal(c.state().previous, null);
  assert.equal(c.db(count), 1);
  await assert.rejects(c.using(two).back(), /no earlier version/);

  await c.using(one).stop();
  assert.equal(await c.answers(), false);
  await c.using(one).start();
  await c.using(one).restart();
  for (let i = 0; i < 100 && !(await c.answers()); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(await c.answers());

  await c.using(one).remove({});
  assert.equal(await c.answers(), false);
  assert.deepEqual([c.isRegistered(), fs.readdirSync(c.layout.app)], [false, ['state.json']]);
  assert.equal(c.db(count), 1, 'the data stays');
  assert.throws(() => c.using(one).status(), /not installed/);

  await c.using(one).install({}); // goes on with the data and settings from before
  assert.ok(await c.answers());
  assert.equal(c.db(count), 1);
  await c.using(one).remove({ deleteData: true });
  assert.deepEqual([fs.existsSync(c.layout.app), fs.existsSync(c.layout.data)], [false, false]);
});

test('an update that does not work leaves the version before running, with its data', async (t) => {
  const c = await computer(t);
  await c.using(c.release('1.0.0', { schema: 1 })).install({ isNew: true, settingsFile: c.settingsFile });
  c.db((d) => d.prepare("INSERT INTO notes VALUES ('mine')").run());
  const { current } = c.state();
  const bad = c.release('1.1.0', { schema: 2, after: "console.error('it is broken'); process.exit(1);" });
  await assert.rejects(c.using(bad).update(), (e) => e instanceof ServiceError && /it is broken/.test(e.message) && /runs again/.test(e.message));
  for (let i = 0; i < 100 && !(await c.answers()); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(await c.answers());
  assert.deepEqual([c.state().current, c.state().change], [current, undefined]);
  c.db((d) => assert.deepEqual([d.prepare('PRAGMA user_version').get().user_version, count(d)], [1, 1]));
});

test('an installation that does not work leaves nothing running, and can be repeated', async (t) => {
  const c = await computer(t);
  await assert.rejects(c.using(c.release('1.0.0', { schema: 1, after: 'process.exit(1);' })).install({ isNew: true, settingsFile: c.settingsFile }), /Nothing runs now/);
  assert.equal(c.isRegistered(), false);
  await c.using(c.release('1.0.1', { schema: 1 })).install({});
  assert.ok(await c.answers());
});

test('taking data along: a copy, never while a hub uses it, and never by accident', async (t) => {
  const c = await computer(t);
  const one = c.release('1.0.0', { schema: 1 }), old = path.join(one, 'data');
  const db = new DatabaseSync(path.join(old, DB));
  db.exec("PRAGMA journal_mode = WAL; CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('old'); PRAGMA user_version = 1");
  fs.writeFileSync(path.join(old, 'master.key'), 'c'.repeat(64));
  await assert.rejects(c.using(one).install({ settingsFile: c.settingsFile }), /--data data/);
  await assert.rejects(c.using(one).install({ data: old, settingsFile: c.settingsFile }), /still running/);
  assert.equal(fs.existsSync(c.layout.app), false, 'nothing was touched yet');
  db.close();
  await c.using(one).install({ data: old, settingsFile: c.settingsFile });
  assert.equal(c.db(count), 1);
  assert.equal(fs.readFileSync(path.join(c.layout.data, 'master.key'), 'utf8'), 'c'.repeat(64));
  assert.ok(fs.existsSync(path.join(old, DB)));
});

test('a dry run changes nothing', async (t) => {
  const c = await computer(t);
  const one = c.release('1.0.0', { schema: 1 });
  await c.using(one, { dry: true }).install({ isNew: true, settingsFile: c.settingsFile });
  assert.equal(fs.existsSync(c.layout.app) || fs.existsSync(c.at('own')), false);
  await c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
  const before = JSON.stringify([c.state(), fs.readdirSync(c.layout.app, { recursive: true }).sort()]);
  const two = c.using(c.release('1.1.0', { schema: 1 }), { dry: true });
  await two.update();
  await two.stop();
  await two.restart();
  await two.remove({ deleteData: true });
  assert.equal(JSON.stringify([c.state(), fs.readdirSync(c.layout.app, { recursive: true }).sort()]), before);
  assert.ok(await c.answers(), 'it still runs');
});

test('what the service writes is not trusted, and mistakes in the settings are named', async (t) => {
  const c = await computer(t);
  const one = c.release('1.0.0', { schema: 1 });
  await c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
  for (const text of ['null', '[]', '{', '7', '{"done":{"id":"x","result":"ok"},"copies":{"x":{"file":"../../../etc/passwd"}}}']) {
    fs.writeFileSync(path.join(c.layout.data, 'service.json'), text);
    c.using(one).status();
  }
  assert.deepEqual(readSettings('# x\n\n EG_PORT = 1 \nEG_ORIGIN="https://a.example"\n'), { EG_PORT: '1', EG_ORIGIN: 'https://a.example' });
  for (const [text, reason] of [['nonsense', /line 1/], ['EG_PORT=1\nPATH=/x', /line 2: PATH/], ['NODE_OPTIONS=--x', /NODE_OPTIONS/], ['EG_DATA_DIR=/x', /EG_DATA_DIR/]]) assert.throws(() => readSettings(text), reason);
});

test('what would be registered with the operating system', () => {
  const unit = linux.definition({ node: '/usr/bin/node', port: 8787 });
  assert.match(unit, /^ExecStart=\/usr\/bin\/node .*supervisor\.js --data \/var\/lib\/enriched-gravity --settings \$\{CREDENTIALS_DIRECTORY\}\/hub\.env$/m);
  for (const line of ['DynamicUser=yes', 'NoNewPrivileges=yes', 'ProtectSystem=strict', 'CapabilityBoundingSet=']) assert.ok(unit.split('\n').includes(line), line);
  assert.match(linux.definition({ node: '/usr/bin/node', port: 443 }), /^CapabilityBoundingSet=CAP_NET_BIND_SERVICE$/m);
  const task = windows.definition({ node: 'C:\\R&D\\node.exe' });
  assert.match(task, /<Command>C:\\R&amp;D\\node\.exe<\/Command>/);
  assert.match(task, /<UserId>S-1-5-19<\/UserId><RunLevel>LeastPrivilege</);
  assert.equal(windows.isProtected('C:\\Users\\x\\node.exe'), false);
  const { files } = readSource(ROOT);
  assert.ok(files.includes(path.join('server', 'index.js')) && files.includes(path.join('tools', 'backup.js')));
  assert.ok(!files.some((f) => /^(data|test|\.git)/.test(f)));
});
