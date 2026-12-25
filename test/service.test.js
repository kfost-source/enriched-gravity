// SPDX-License-Identifier: AGPL-3.0-or-later
// Installing, updating and going back, with small pretend versions of the app in a temporary folder and
// a pretend operating system. Nothing is installed on this computer. The real thing is tried by
// test/real/service.js, on throwaway machines only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { MIGRATIONS } from '../server/migrations.js';
import { ServiceError, askToDelete, makeActions, makeInstaller, readSource } from '../tools/service.js';
import * as linux from '../tools/service/linux.js';
import * as windows from '../tools/service/windows.js';
import { readSettings } from '../tools/service/supervisor.js';
import { ROOT, cleanEnv, freePort, removeDir, tempDir } from './support/hub.js';

const DB = 'enriched-gravity.db';
const SHARED = ['automation-format.js', 'automation-restore.js', 'dosing.js', 'dosing-restore.js', 'limits.js', 'migrations.js', 'older-copy.js', 'text.js', 'word.js'];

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
  fs.mkdirSync(at('server')); // where supervisor.js finds what it shares with the hub
  for (const f of SHARED) fs.copyFileSync(path.join(ROOT, 'server', f), at('server', f));
  fs.writeFileSync(at('package.json'), '{"type":"module"}');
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
  // Or the n-th change to a file fails, once.
  fs.writeFileSync(at('fail.js'), `
    import fs from 'node:fs';
    let left = Number(process.env.FAIL_AT);
    for (const name of ['renameSync', 'copyFileSync', 'rmSync', 'mkdirSync', 'writeFileSync', 'fsyncSync']) {
      const real = fs[name];
      fs[name] = (...a) => {
        if (--left === 0) { fs.writeSync(1, 'fails once: ' + name); throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); }
        return real(...a);
      };
    }`);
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
  const runUntil = async (wanted, { crashAt, failAt } = {}) => {
    const proc = spawn(process.execPath, [...(crashAt || failAt ? ['--import', pathToFileURL(at(crashAt ? 'crash.js' : 'fail.js')).href] : []), at('app/service/supervisor.js'), '--app', at('app'), '--data', at('data'), '--settings', at('hub.env')], {
      env: cleanEnv({ EG_SERVICE_STEADY_MS: '300', EG_SERVICE_PATIENCE_MS: '15000', EG_SERVICE_SECOND_MS: '50', CRASH_AT: String(crashAt || ''), FAIL_AT: String(failAt || '') }), stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let log = '', poll;
    const seen = new Promise((resolve) => {
      for (const s of [proc.stdout, proc.stderr]) s.on('data', (d) => (log += d) && wanted.test?.(log) && resolve());
      if (!wanted.test) poll = setInterval(() => wanted() && resolve(), 50);
    });
    const gone = once(proc, 'exit');
    // This only ends a test that went wrong. A busy computer may need long for an outcome, and that is no mistake.
    await Promise.race([seen, gone, new Promise((resolve) => setTimeout(resolve, 90_000).unref())]);
    if (proc.connected) proc.disconnect();
    // It has to end by itself. A test that waits for ever would not say what went wrong.
    const stuck = setTimeout(() => {
      log += '\n[test] it does not end';
      proc.kill('SIGKILL');
    }, 20_000);
    await gone;
    clearTimeout(stuck);
    clearInterval(poll);
    assert.doesNotMatch(log, /it does not end$/, `${crashAt ? `power cut ${crashAt}` : failAt ? `failure ${failAt}` : 'no failure'}, service.json: ${JSON.stringify(report())}`);
    if (crashAt) return !log.includes('POWER CUT');
    if (failAt) return log;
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
    fs.writeSync(1, 'wal bytes: ' + fs.statSync(path.join(data, '${DB}-wal')).size + '\\n'); // on Windows, console.log would still be writing at the end
    process.kill(process.pid, 'SIGKILL');` });
  s.state({ current: 'one', change: { id: 'c2', from: 'one', to: 'bad' } });
  const log = await s.runUntil(/database from before is back/);
  assert.ok(Number(/wal bytes: (\d+)/.exec(log)[1]) > 100_000, 'there was a -wal file to get wrong');
  assert.equal(s.report().done.result, 'failed');
  assert.deepEqual(s.notes(), { schema: 1, notes: ['from before'] });
  const aside = fs.readdirSync(s.at('data')).find((n) => n.startsWith('database-set-aside-'));
  assert.ok(fs.existsSync(s.at('data', aside, `${DB}-wal`)), 'set aside together with its database');
});

test('a version that stops once while it starts, as after a restore at that moment, is started again and stays', async (t) => {
  const s = await setUp(t);
  await install(s);
  s.add('two', { schema: 1, after: "if (!fs.existsSync(path.join(data, 'once'))) { fs.writeFileSync(path.join(data, 'once'), ''); process.exit(1); }" });
  s.state({ current: 'one', change: { id: 'c2', from: 'one', to: 'two' } });
  const log = await s.runUntil(/version two works/);
  assert.equal(log.split('trying version two').length - 1, 2);
  assert.equal(s.report().done.result, 'ok');
});

test('another program that holds the database is no reason to undo an update', async (t) => {
  const s = await setUp(t);
  await install(s);
  // As server/store.js ends when it has waited long enough.
  s.add('two', { schema: 2 });
  const index = s.at('app/versions/two/server/index.js');
  fs.writeFileSync(index, `import fs from 'node:fs';\nif (fs.existsSync(${JSON.stringify(s.at('held'))})) process.exit(75);\nawait import('./real.js');`);
  fs.writeFileSync(s.at('app/versions/two/server/real.js'), app({ schema: 2 }));
  fs.writeFileSync(s.at('held'), '');
  s.state({ current: 'one', change: { id: 'c2', from: 'one', to: 'two' } });
  const log = await s.runUntil(/(trying version two[^]*){6}/);
  assert.match(log, /Another program is using the database/);
  assert.doesNotMatch(log, /does not work|is back/);
  assert.deepEqual([s.report().done.id, s.report().waits.slice(0, 15)], ['c1', 'Another program'], 'no verdict yet');
  fs.rmSync(s.at('held'));
  await s.runUntil(/version two works/);
  assert.deepEqual([s.report().done.result, s.report().waits, s.notes()], ['ok', undefined, { schema: 2, notes: ['from before'] }]);
});

test('while an update waits for another program, the owner is told and can give it up', async (t) => {
  for (const verdict of [null, 'ok', 'failed']) {
    const c = await computer(t), one = c.release('1.0.0', { schema: 1 }), two = c.release('2.0.0', { schema: 2 });
    await c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
    const { service, current } = c.state(), index = path.join(two, 'server/index.js'), held = c.at('held');
    fs.writeFileSync(path.join(two, 'server/real.js'), fs.readFileSync(index));
    fs.writeFileSync(index, `import fs from 'node:fs';\nif (fs.existsSync(${JSON.stringify(held)})) process.exit(75);\nawait import('./real.js');`);
    fs.writeFileSync(held, '');
    await assert.rejects(c.using(two, { patience: 15_000 }).update(), /no verdict yet[^]*Another program[^]*"back"/);
    assert.equal(c.said.filter((x) => /^Another program.*Ctrl\+C/.test(x)).length, 1, 'said at once');
    c.using(two).status();
    assert.ok(c.said.some((x) => /^Waiting: +Another program/.test(x)));
    await assert.rejects(c.using(two).update(), /"back" to give it up/);
    if (verdict) { // the verdict came just before the hub was stopped for giving up
      c.broken.stopped = () => {
        fs.rmSync(held);
        const file = path.join(c.layout.data, 'service.json'), { trial, waits, ...rest } = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.ok(trial && waits);
        fs.writeFileSync(file, JSON.stringify({ ...rest, done: { id: trial.id, result: verdict, copy: null } }));
      };
      await assert.rejects(c.using(two).back(), verdict === 'ok' ? /works\. Use "back" again/ : /did not work\. Version 1/);
      const { current: runs, change, service: by } = c.state();
      if (verdict === 'ok') assert.deepEqual([runs, by.version, /^2\./.test(runs)], [by.version, runs, true]);
      else assert.deepEqual([runs, change, by], [current, undefined, service]);
    } else {
      await c.using(two).back();
      assert.deepEqual([c.state().current, c.state().change, c.state().service], [current, undefined, service]);
      assert.equal(c.db((d) => d.prepare('PRAGMA user_version').get().user_version), 1);
    }
    assert.ok(await c.answers());
  }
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

test('a service that is asked to end while it is only starting does end', async (t) => {
  const s = await setUp(t);
  await install(s);
  for (let i = 0; i < 5; i++) await s.runUntil(() => true); // fails if it runs on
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
  let proc = null, registered = null;
  const layout = { app: at('app'), data: at('own/data'), settings: at('own/hub.env'), log: null };
  const sys = {
    layout, logHint: 'the log', isProtected: () => !broken.needsNode, settingsMode: 0o600, folders: [layout.app, at('own')], entry: 'a service "test"', byHand: ['stop the test'],
    problemWith: (dir) => (dir === broken.rights ? 'others may write to it' : null),
    correction: (dir) => [`correct ${path.basename(dir)}`],
    problemAbove: () => broken.above || null,
    isAdmin: () => broken.isAdmin !== false,
    isRegistered: () => broken.entry || (registered && 'ours'),
    close: (act, dir) => act.dry || broken.close?.(dir),
    prepare: (act) => act.mkdir(layout.data, 0o700),
    register: (act, options) => {
      if (broken.register-- > 0) throw new Error('no rights');
      if (!act.dry) registered = options;
    },
    unregister: (act) => act.dry || (registered = null),
    start: async (act, { hasStarted, wait }) => {
      if (act.dry) return true;
      if (broken.start === registered.supervisor) return false;
      if (broken.ignoresSecondStart && proc) return wait(hasStarted, 3000);
      if (broken.lateRestart) await new Promise((r) => setTimeout(r, broken.lateRestart));
      proc?.kill();
      await proc?.over;
      const mine = (proc = spawn(process.execPath, [registered.supervisor, '--app', layout.app, '--data', layout.data, '--settings', layout.settings], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }));
      mine.over = once(mine, 'exit').then(() => (proc = proc === mine ? null : proc));
      if (broken.cutOff-- > 0) throw new Error('cut off');
      return wait(hasStarted, 20_000);
    },
    stop: async (act, { hasStopped, wait, stay }) => {
      if (act.dry || !proc) return;
      if (hasStopped()) proc.kill();
      assert.ok(await wait(() => hasStopped() || !proc, 20_000), 'it answers, or has just ended by itself');
      broken.stopped?.();
      if (stay) await proc?.over; // otherwise it stays idle, as on Linux, until it is started again
    },
    removeData: (act, { settings }) => {
      if (!settings) return;
      for (const target of [layout.data, layout.settings]) act.remove(target);
    },
  };
  t.after(async () => {
    if (proc?.connected) proc.disconnect();
    await proc?.over;
    removeDir(dir);
  });
  const broken = {};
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
    for (const f of ['backup.js', 'backup-file.js', 'log.js', ...SHARED]) fs.copyFileSync(path.join(ROOT, 'server', f), path.join(from, 'server', f));
    return from;
  };
  const using = (source, { dry = false, patience = 30_000 } = {}) => makeInstaller({ sys, act: makeActions({ dry, say: (x) => said.push(x) }), say: (x) => said.push(x), source, patience });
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
  return { at, said, commands, layout, release, using, state, db, answers, settingsFile: at('settings.env'), isRegistered: () => Boolean(registered), registered: () => registered, broken, boot: () => sys.start({}, { hasStarted: () => true, wait: (fn) => fn() }), kill: async () => {
    proc?.kill();
    await proc?.over;
  }, port };
}
const count = (d) => d.prepare('SELECT count(*) AS n FROM notes').get().n;

test('the installed program has rights of its own, whatever those of its source are', { skip: process.platform === 'win32' && 'Windows takes them from the folder' }, async (t) => {
  const c = await computer(t);
  const from = c.release('1.0.0', { schema: 1 });
  const change = (dir, file, folder) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const at = path.join(dir, e.name);
      if (e.isDirectory()) change(at, file, folder);
      fs.chmodSync(at, e.isDirectory() ? folder : file);
    }
  };
  const rights = (dir) => fs.readdirSync(dir, { withFileTypes: true, recursive: true }).map((e) => {
    const { mode } = fs.statSync(path.join(e.parentPath, e.name));
    return `${e.isDirectory() ? 'folder' : 'file'} ${(mode & 0o777).toString(8)}`;
  });
  c.broken.needsNode = true; // so that the node program is copied, too
  for (const [file, folder, umask] of [[0o666, 0o777, 0], [0o600, 0o700, 0o077]]) {
    change(from, file, folder);
    const before = process.umask(umask);
    try {
      await c.using(from).install({ isNew: true, settingsFile: c.settingsFile });
    } finally {
      process.umask(before);
    }
    assert.deepEqual([...new Set(rights(c.at('app/versions')))].sort(), ['file 644', 'folder 755']);
    assert.deepEqual([...new Set(rights(c.at('app/node')))].sort(), ['file 755', 'folder 755']);
    for (const dir of ['app', 'app/versions', 'app/node']) assert.equal(fs.statSync(c.at(dir)).mode & 0o777, 0o755, dir);
    assert.equal(fs.statSync(c.layout.settings).mode & 0o777, 0o600);
    assert.equal(fs.statSync(c.layout.data).mode & 0o777, 0o700);
    await c.using(from).remove({ deleteData: true });
  }
});

test('install, update, go back, stop, start and remove', async (t) => {
  const c = await computer(t);
  const one = c.release('1.0.0', { schema: 1 }), two = c.release('1.0.0-beta.1', { schema: 2 });
  await c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
  assert.ok(await c.answers());
  assert.match(c.state().current, /^1\.0\.0-[0-9a-f]{10}$/);
  assert.ok(!fs.existsSync(c.at('app/versions', c.state().current, 'server/secret.env')), 'nothing that may hold a secret is copied');
  c.db((d) => d.prepare("INSERT INTO notes VALUES ('mine')").run());
  await assert.rejects(c.using(one).install({ isNew: true }), /already installed/);

  await c.using(two).update();
  assert.match(c.state().current, /^1\.0\.0-beta\.1-[0-9a-f]{10}$/);
  assert.match(c.state().previous.version, /^1\.0\.0-[0-9a-f]{10}$/);
  assert.equal(c.db(count), 1, 'the data is still there');
  c.db((d) => d.prepare("INSERT INTO notes VALUES ('newer')").run());
  await c.using(two).update();
  assert.match(c.said.at(-1), /already installed/);

  await c.using(two).back();
  assert.match(c.state().current, /^1\.0\.0-[0-9a-f]{10}$/);
  assert.equal(c.state().previous, null);
  assert.equal(c.db(count), 1);
  await assert.rejects(c.using(two).back(), /no earlier version/);

  await c.using(one).start();
  assert.match(c.said.at(-1), /already runs at/);
  await c.using(one).stop();
  assert.equal(await c.answers(), false);
  await c.using(one).start();
  assert.match(c.said.at(-1), /is running at/);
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
  for (const command of ['restart', 'start', 'stop', 'update', 'back']) await assert.rejects(c.using(c.at('releases/1.0.0'))[command](), (e) => e instanceof ServiceError && /nothing to run/.test(e.message));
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

/** Every file and link below a folder, with its content. */
const contents = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => [path.join(e.parentPath, e.name), e.isFile() ? fs.readFileSync(path.join(e.parentPath, e.name), 'utf8') : 'link']).sort();

test('a folder that the installer did not make is never taken over, written to or deleted', async (t) => {
  const c = await computer(t), one = c.release('1.0.0', { schema: 1 });
  const refused = async (command, options = {}, reason = /did not make|not made by|has not installed/) => {
    const before = contents(c.at('.'));
    for (const dry of [true, false]) await assert.rejects(c.using(one, { dry })[command]({ isNew: true, settingsFile: c.settingsFile, ...options }), (e) => e instanceof ServiceError && reason.test(e.message));
    assert.deepEqual(contents(c.at('.')), before, command);
    assert.equal(c.isRegistered(), false);
  };
  const all = async () => {
    await refused('install');
    for (const command of ['update', 'back', 'start', 'stop', 'restart', 'remove']) await refused(command, {}, /did not make|not installed/);
    await refused('remove', { deleteData: true });
  };
  await refused('remove', { deleteData: true }); // nothing there at all

  // Somebody's own copy of the app, with data, also with a state.json of something else, or a damaged one.
  fs.cpSync(one, c.layout.app, { recursive: true });
  fs.writeFileSync(c.at('app/data/mine.db'), 'mine');
  await all();
  for (const text of ['{"current":null}', '{"removed":true}', '{', '[]', 'null', '']) {
    fs.writeFileSync(c.at('app/state.json'), text);
    await all();
  }
  // A link to a folder with an installation of ours, and a link that leads nowhere.
  fs.renameSync(c.layout.app, c.at('elsewhere'));
  fs.symlinkSync(c.at('nowhere'), c.layout.app, 'junction');
  await refused('install');
  fs.unlinkSync(c.layout.app);
  // The other folder.
  fs.mkdirSync(c.at('own'));
  fs.writeFileSync(c.at('own/notes.txt'), 'mine');
  await refused('install');
  await refused('remove', { deleteData: true });
  fs.renameSync(c.at('own'), c.at('own-before'));
  await c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
  assert.ok(await c.answers());
});

test('rights that let others change the program stop everything, also after the folder is made', async (t) => {
  const c = await computer(t), one = c.release('1.0.0', { schema: 1 });
  c.broken.above = '/opt does not belong to root';
  await assert.rejects(c.using(one).install({ isNew: true, settingsFile: c.settingsFile }), /\/opt does not/);
  assert.deepEqual([fs.existsSync(c.layout.app), fs.existsSync(c.at('own'))], [false, false], 'nothing is left behind');
  c.broken.above = null;
  await c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
  c.broken.rights = c.layout.app;
  for (const command of ['update', 'back', 'stop', 'restart', 'remove']) await assert.rejects(c.using(one)[command]({ deleteData: true }), /others may write/);
  assert.ok(await c.answers());
});

test('removing deletes only what the installer made, after a question that names every folder', async (t) => {
  const c = await computer(t), one = c.release('1.0.0', { schema: 1 });
  await c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
  fs.writeFileSync(c.at('app/mine.txt'), 'mine');
  fs.mkdirSync(c.at('valuable'));
  fs.writeFileSync(c.at('valuable/mine.txt'), 'mine');
  fs.symlinkSync(c.at('valuable'), c.at('app/node'), 'junction');
  let asked;
  const no = async (folders) => {
    asked = folders;
    throw new ServiceError('Stopped.');
  };
  await assert.rejects(c.using(one).remove({ deleteData: true, confirm: no }), /Stopped/);
  assert.deepEqual(asked, [c.layout.app, c.at('own'), 'a service "test"']);
  assert.ok(await c.answers(), 'nothing happened');
  await c.using(one).remove({});
  assert.deepEqual(fs.readdirSync(c.layout.app).sort(), ['mine.txt', 'state.json']);
  fs.writeFileSync(c.at('own/notes.txt'), 'mine');
  await c.using(one).remove({ deleteData: true, confirm: async () => {} });
  assert.deepEqual([fs.readdirSync(c.layout.app), fs.readdirSync(c.at('own')), fs.readFileSync(c.at('valuable/mine.txt'), 'utf8')], [['mine.txt'], ['notes.txt'], 'mine']);
  assert.ok(c.said.some((x) => /app stays.*mine\.txt/.test(x)));
  assert.match(c.said.at(-1), /still there.*app, .*own/);
});

test('who may change a folder, on this system and as Windows writes it down', { skip: process.getuid?.() === 0 && 'everything here belongs to root' }, (t) => {
  const { problemWith } = process.platform === 'win32' ? windows : linux;
  const dir = tempDir();
  t.after(() => removeDir(dir));
  fs.mkdirSync(path.join(dir, 'mine'));
  fs.symlinkSync(path.join(dir, 'mine'), path.join(dir, 'link'), 'junction');
  assert.match(problemWith(path.join(dir, 'mine')), /belong/);
  assert.match(problemWith(path.join(dir, 'link')), /link/);
  assert.equal(problemWith(process.platform === 'win32' ? process.env.ProgramFiles : '/usr'), null);

  const TI = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464', usual = `(A;ID;FA;;;${TI})(A;OICIIOID;GA;;;SY)(A;OICIID;FA;;;BA)(A;OICIIOID;GXGR;;;BU)(A;ID;0x1200a9;;;BU)(A;OICIIOID;GA;;;CO)(A;ID;0x1200a9;;;AC)`;
  assert.equal(windows.problemIn(`O:BAD:AI${usual}\r\n`), null);
  assert.equal(windows.problemIn('O:SYD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;0x1200a9;;;LS)'), null);
  assert.match(windows.problemIn(`O:S-1-5-21-1-2-3-1001D:AI${usual}`), /belong/);
  assert.deepEqual(windows.correctionOf('C:\\x y', `O:BAD:AI${usual}(A;OICI;FA;;;S-1-5-21-1-2-3-1001)(A;;FA;;;BU)(A;;FA;;;BU)`), ['icacls "C:\\x y" /remove:g *S-1-5-21-1-2-3-1001', 'icacls "C:\\x y" /remove:g *S-1-5-32-545']);
  for (const text of [`O:S-1-5-21-1-2-3-1001D:AI${usual}(A;;FA;;;BU)`, `O:BAD:AI${usual}(A;OICIID;FA;;;BU)`, '', 'O:BAD:P', `O:BAD:AI${usual}(A;;FA;;;QQ)`, `O:BAD:AI${usual}`]) assert.deepEqual(windows.correctionOf('C:\\x', text), []);
  for (const entry of ['(A;OICI;FA;;;S-1-5-21-1-2-3-1001)', '(A;OICI;0x1301bf;;;AU)', '(A;CI;DCLCRP;;;BU)', '(A;;WD;;;WD)', '(A;OICIIO;GW;;;BU)', '(A;;FA;;;CO)', '(A;;ZZ;;;BU)', '(XA;;FR;;;BU)']) assert.match(windows.problemIn(`O:BAD:AI${usual}${entry}`), /may change it/, entry);
  for (const text of ['', 'O:BA', 'O:BAD:NO_ACCESS_CONTROL', 'O:BAD:P']) assert.ok(windows.problemIn(text), text);
});

test('a node program with a strange name is copied', { skip: process.platform === 'win32' && 'paths of Linux' }, () => {
  for (const name of ['/usr/my node/node', '/usr/$HOME/node', '/usr/50%/node']) assert.equal(linux.isProtected(name), false);
});

test('deleting data needs --yes where nobody can be asked, and the word "delete" otherwise', async () => {
  const ask = async (answer, isTTY = true) => {
    const input = Object.assign(new PassThrough(), { isTTY }), output = new PassThrough();
    if (answer !== null) input.end(answer);
    await askToDelete({ input, output })(['/a/folder']);
    return output.read().toString();
  };
  await assert.rejects(ask(null, false), /needs --yes/);
  await assert.rejects(ask(''), /Stopped/);
  await assert.rejects(ask('yes\n'), /Stopped/);
  assert.match(await ask('delete\n'), /\/a\/folder/);
  await askToDelete({ yes: true, input: { isTTY: false } })([]);
});

test('a service of this name that is there already is not touched', async (t) => {
  const c = await computer(t), one = c.release('1.0.0', { schema: 1 });
  c.broken.entry = 'foreign';
  await assert.rejects(c.using(one).install({ isNew: true, settingsFile: c.settingsFile }), /a service "test" that this installer did not make/);
  assert.equal(fs.existsSync(c.layout.app), false);
  c.broken.entry = null;
  await c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
  c.broken.entry = 'foreign'; // somebody replaced it
  await assert.rejects(c.using(one).restart(), /did not make/);
  await c.kill();
  await c.using(one).remove({ deleteData: true });
  assert.ok(c.isRegistered() && c.said.some((x) => /It stays as it is/.test(x)));

  const dir = tempDir();
  t.after(() => removeDir(dir));
  const [first, second] = ['a', 'b'].map((n) => path.join(dir, n));
  for (const d of [first, second]) fs.mkdirSync(d);
  assert.equal(linux.isRegistered([first, second]), null);
  fs.writeFileSync(path.join(second, 'enriched-gravity.service'), '[Service]\nExecStart=/mine\n');
  assert.equal(linux.isRegistered([first, second]), 'foreign');
  fs.writeFileSync(path.join(first, 'enriched-gravity.service'), linux.definition({ node: '/n', supervisor: '/s', port: 1 }));
  assert.equal(linux.isRegistered([first, second]), 'ours');
});

test('somebody who puts a folder or files in the place of ours while it installs gains nothing', async (t) => {
  const c = await computer(t), one = c.release('1.0.0', { schema: 1 });
  const install = () => c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
  const plant = () => {
    fs.mkdirSync(c.at('own/data'), { recursive: true });
    fs.writeFileSync(c.at('own/hub.env'), 'EG_HOST=0.0.0.0\n');
  };
  c.broken.close = (dir) => dir === c.at('own') && plant(); // between making the folder and closing it
  await assert.rejects(install(), /Somebody else has put something into/);
  c.broken.close = null;
  await assert.rejects(install(), /not the folder that this installer made/);
  fs.rmSync(c.at('own'), { recursive: true });
  c.broken.close = (dir) => dir === c.layout.app && plant(); // as soon as the program folder can be seen
  await install(); // goes on after the first try, so the program folder is not made again
  assert.equal(fs.readFileSync(c.layout.settings, 'utf8'), fs.readFileSync(c.settingsFile, 'utf8'));

  // At leisure, after a removal: with a folder, or with a link.
  await c.using(one).remove({});
  fs.renameSync(c.at('own'), c.at('own-before'));
  plant();
  for (const run of [install, () => c.using(one).install({})]) await assert.rejects(run(), /not the folder that this installer made/);
  await c.using(one).remove({ deleteData: true });
  assert.equal(fs.readFileSync(c.at('own/hub.env'), 'utf8'), 'EG_HOST=0.0.0.0\n');
  assert.match(c.said.at(-1), /still there.*own/);
  assert.equal(fs.existsSync(c.layout.app), false);
});

test('a folder that is there already is never used or closed, only replaced if it is empty', async (t) => {
  const c = await computer(t), one = c.release('1.0.0', { schema: 1 });
  const install = () => c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
  // Windows gives a folder made again the birth time of the one before, and Linux may give it the same number.
  const which = () => { const s = fs.statSync(c.at('own'), { bigint: true }); return `${s.ino} ${s.birthtimeNs}`; };
  let made;
  const closed = [];
  const between = (fn) => (c.broken.close = (dir) => (closed.push(dir), dir === c.layout.app && fn()));
  fs.mkdirSync(c.at('valuable'));
  between(() => fs.symlinkSync(c.at('valuable'), c.at('own'), 'junction'));
  await assert.rejects(install(), /own is a link or a file/);
  assert.deepEqual(closed, [c.layout.app], 'the rights of what the link leads to are not touched');
  fs.unlinkSync(c.at('own'));
  fs.rmSync(c.layout.app, { recursive: true });
  between(() => {
    fs.mkdirSync(c.at('own'));
    made = which();
  });
  await install();
  assert.notEqual(which(), made, 'a new folder');
  assert.deepEqual(closed.slice(1), [c.layout.app, c.at('own')]);
});

test('changed rights on the folder with the settings: every command says how to correct them, and stop works', async (t) => {
  const c = await computer(t), one = c.release('1.0.0', { schema: 1 }), two = c.release('2.0.0', { schema: 1 });
  await c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
  c.broken.rights = c.at('own');
  const before = fs.readFileSync(c.at('app/state.json'), 'utf8');
  for (const command of ['update', 'back', 'start', 'restart', 'remove']) for (const deleteData of [true, false]) await assert.rejects(c.using(two)[command]({ deleteData }), /others may write[^]*correct own/, command);
  assert.equal(fs.readFileSync(c.at('app/state.json'), 'utf8'), before, 'nothing was changed');
  assert.ok(await c.answers());
  await c.using(one).stop();
  assert.equal(await c.answers(), false);
  c.broken.rights = null;
  await c.using(one).start();
  await c.using(one).remove({ deleteData: true });
  assert.deepEqual([fs.existsSync(c.at('own')), fs.existsSync(c.layout.app)], [false, false]);
});

test('an update whose own supervisor does not run is undone, also if the one before is still there', async (t) => {
  const c = await computer(t), one = c.release('1.0.0', { schema: 1 }), two = c.release('2.0.0', { schema: 1 });
  await c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
  fs.writeFileSync(path.join(two, 'tools/service/supervisor.js'), 'process.exit(1);\n');
  c.broken.lateRestart = 1500; // time enough for the old one to see the new state
  await assert.rejects(c.using(two).update(), /did not start[^]*1\.0\.0\S* runs again/);
  assert.ok(await c.answers());

  // The installer was cut off right after it wrote the change. "restart" gives it up.
  const { service, current, id, madeBy } = c.state(), broken = fs.readdirSync(c.at('app/versions')).find((n) => n.startsWith('2.'));
  assert.ok(broken);
  fs.writeFileSync(c.at('app/state.json'), JSON.stringify({ current, previous: null, id, madeBy, change: { id: 'cut', from: current, to: broken, before: service }, service: { ...service, version: broken } }));
  await assert.rejects(c.using(one).restart(), /did not start[^]*1\.0\.0\S* runs again/);
  assert.ok(await c.answers());
  assert.deepEqual([c.state().change, c.state().service], [undefined, service]);
});

/** A new, empty folder of this name. After a program was stopped, Windows may hold it for a moment. */
async function emptied(dir) {
  for (let tries = 0; ; tries++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return fs.mkdirSync(dir);
    } catch (e) {
      if (tries >= 50) throw e;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

test('the three moments at which only an unfinished settings folder is left', async (t) => {
  for (const left of [[], ['installer-id.txt.new']]) {
    for (const next of ['install', 'remove']) {
      const c = await computer(t), one = c.release('1.0.0', { schema: 1 });
      await c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
      const { id, madeBy } = c.state();
      await c.kill();
      await emptied(c.at('own'));
      for (const n of left) fs.writeFileSync(c.at('own', n), id);
      if (next === 'install') {
        fs.writeFileSync(c.at('app/state.json'), JSON.stringify({ current: null, previous: null, id, madeBy }));
        await c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
        assert.ok(await c.answers());
      }
      await c.using(one).remove({ deleteData: true });
      assert.deepEqual([fs.existsSync(c.at('own')), fs.existsSync(c.layout.app)], [false, false]);
    }
  }
});

test('a lock that cannot be written says why, and an old one does not count', async (t) => {
  const c = await computer(t), one = c.release('1.0.0', { schema: 1 });
  await c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
  fs.writeFileSync(c.at('app/installer.lock'), '99999999 old');
  await c.using(one).stop();
  assert.deepEqual(fs.readdirSync(c.layout.app).filter((n) => /lock/.test(n)), []);
  const { writeFileSync } = fs;
  t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
    if (/installer\.lock$/.test(file)) throw Object.assign(new Error('no space left'), { code: 'ENOSPC' });
    return writeFileSync(file, ...rest);
  });
  await assert.rejects(c.using(one).start(), /no space left/);
});

test('a settings folder that is exchanged while the question is open is not followed', async (t) => {
  const c = await computer(t), one = c.release('1.0.0', { schema: 1 });
  fs.mkdirSync(c.at('valuable/data'), { recursive: true });
  fs.writeFileSync(c.at('valuable/data/mine.txt'), 'mine');
  for (const wasOurs of [false, true]) {
    await c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
    await c.using(one).remove({});
    if (!wasOurs) {
      await emptied(c.at('own'));
    }
    await c.using(one).remove({ deleteData: true, confirm: async () => {
      fs.rmSync(c.at('own'), { recursive: true });
      fs.symlinkSync(c.at('valuable'), c.at('own'), 'junction');
    } });
    assert.equal(fs.readFileSync(c.at('valuable/data/mine.txt'), 'utf8'), 'mine');
    assert.match(c.said.at(-1), /still there.*own/);
    fs.unlinkSync(c.at('own'));
  }
});

test('a second first installation at the same moment leaves the lock of the first one alone', async (t) => {
  const c = await computer(t), one = c.release('1.0.0', { schema: 1 });
  const install = () => c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
  const first = install();
  await eventually(() => fs.existsSync(c.at('app/installer.lock')));
  await assert.rejects(install(), /already running|another installer/);
  assert.ok(fs.existsSync(c.at('app/installer.lock')));
  await first;
  // With nothing in it but the lock of a program that runs.
  await c.using(one).remove({ deleteData: true });
  fs.mkdirSync(c.layout.app);
  fs.writeFileSync(c.at('app/installer.lock'), `${process.pid} other`);
  await assert.rejects(install(), /already running/);
  assert.equal(fs.readFileSync(c.at('app/installer.lock'), 'utf8'), `${process.pid} other`);
});

test('a dry run by somebody who may not look into the settings folder', async (t) => {
  const c = await computer(t), one = c.release('1.0.0', { schema: 1 });
  await c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
  c.broken.isAdmin = false;
  const { readdirSync } = fs;
  t.mock.method(fs, 'readdirSync', (dir, ...rest) => {
    if (dir === c.at('own')) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    return readdirSync(dir, ...rest);
  });
  for (const deleteData of [false, true]) await c.using(one, { dry: true }).remove({ deleteData });
});

test('a removal always ends the service, also after an installation that was cut off', async (t) => {
  for (const deleteData of [false, true]) {
    const c = await computer(t), one = c.release('1.0.0', { schema: 1 });
    await c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
    const { id, madeBy } = c.state();
    // The first installation failed, and the installer was cut off before it could take the service away.
    fs.writeFileSync(c.at('app/state.json'), JSON.stringify({ current: null, previous: null, id, madeBy }));
    await c.using(one).remove({ deleteData });
    assert.deepEqual([c.isRegistered(), await c.answers()], [false, false]);
  }
});

test('start works on a hub that runs, also if the system ignores a second start', async (t) => {
  const c = await computer(t), one = c.release('1.0.0', { schema: 1 });
  await c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
  c.broken.ignoresSecondStart = true;
  const write = (change) => fs.writeFileSync(c.at('app/state.json'), JSON.stringify({ ...c.state(), ...change }));
  write({ stop: { id: 'old', until: Date.now() - 1000 } }); // from an installer that was cut off
  c.using(one).status();
  assert.doesNotMatch(c.said.at(-3), /switched off/);
  await c.using(one).start();
  assert.match(c.said.at(-1), /already runs/);
  write({ run: 'not known to what runs' });
  await c.using(one).start();
  assert.match(c.said.at(-1), /is running/);
});

test('only one installer at a time, also during the first installation', async (t) => {
  const c = await computer(t), one = c.release('1.0.0', { schema: 1 });
  const first = c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
  await eventually(() => fs.existsSync(c.at('app/versions')));
  for (const [name, options] of [['install', { isNew: true }], ['remove', { deleteData: true }]]) await assert.rejects(c.using(one)[name](options), /already running/);
  await first;
  assert.ok(await c.answers());
  assert.ok(!fs.existsSync(c.at('app/installer.lock')));
});

test('a damaged state.json is named, with what a person can do', async (t) => {
  const c = await computer(t), one = c.release('1.0.0', { schema: 1 });
  await c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
  const whole = c.state(), { service, ...noService } = whole;
  for (const text of ['', '{', JSON.stringify(noService), JSON.stringify({ ...whole, current: 5 }), JSON.stringify({ ...whole, id: undefined })]) {
    fs.writeFileSync(c.at('app/state.json'), text);
    for (const command of ['install', 'update', 'back', 'start', 'stop', 'restart', 'remove']) await assert.rejects(c.using(one)[command]({ deleteData: true }), (e) => e instanceof ServiceError && /is damaged.*stop the test/s.test(e.message), `${command}: ${text}`);
  }
  fs.writeFileSync(c.at('app/state.json'), JSON.stringify(whole));
  await c.using(one).restart();
});

test('an installer that was cut off at the very beginning or end can be used again', async (t) => {
  const c = await computer(t), one = c.release('1.0.0', { schema: 1 });
  fs.mkdirSync(c.layout.app);
  fs.writeFileSync(c.at('app/state.json.new'), '');
  await assert.rejects(c.using(one).remove({}), /not installed/);
  await c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
  assert.ok(await c.answers());
});

test('a dry run without administrator rights shows what it can', { skip: process.platform === 'win32' && 'it needs the rights of Linux' }, async (t) => {
  const c = await computer(t), one = c.release('1.0.0', { schema: 1 });
  await c.using(one).install({ isNew: true, settingsFile: c.settingsFile });
  fs.chmodSync(c.layout.settings, 0);
  fs.chmodSync(c.layout.data, 0);
  try {
    if (process.getuid() !== 0) await c.using(c.release('1.1.0', { schema: 1 }), { dry: true }).update();
  } finally {
    fs.chmodSync(c.layout.data, 0o700);
    fs.chmodSync(c.layout.settings, 0o600);
  }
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

const seconds = (n) => new Promise((r) => setTimeout(r, n * 1000));
async function eventually(fn) {
  for (let i = 0; i < 150; i++) {
    if (await fn()) return;
    await seconds(0.1);
  }
  assert.fail('it did not happen');
}

test('an installer that is cut off or cannot go on leaves a hub that runs', async (t) => {
  for (const how of ['register', 'start', 'cutOff']) {
    await t.test(how, async (t) => {
      const c = await computer(t);
      await c.using(c.release('1.0.0', { schema: 1 })).install({ isNew: true, settingsFile: c.settingsFile });
      c.db((d) => d.prepare("INSERT INTO notes VALUES ('mine')").run());
      const before = c.state(), old = c.registered();
      const two = c.release('1.1.0', { schema: 2 });
      c.broken[how] = how === 'start' ? path.join(c.layout.app, 'versions', readSource(two).version, 'tools/service/supervisor.js') : 1; // once
      await assert.rejects(c.using(two).update(), /1\.0\.0-\w+ runs again/);
      await eventually(c.answers);
      assert.equal(c.state().current, before.current);
      if (how === 'start') assert.deepEqual(c.registered(), old, 'also what runs it');
      assert.equal(c.db(count), 1);
    });
  }
  await t.test('killed between stopping and starting', async (t) => {
    const c = await computer(t);
    await c.using(c.release('1.0.0', { schema: 1 })).install({ isNew: true, settingsFile: c.settingsFile });
    // What an update leaves behind at that moment: a change, and a request to stop that runs out.
    const state = c.state(), two = readSource(c.release('1.1.0', { schema: 2 }));
    fs.cpSync(c.at('releases/1.1.0'), c.at('app/versions', two.version), { recursive: true });
    fs.writeFileSync(c.at('app/state.json'), JSON.stringify({ ...state, change: { id: 'x', from: state.current, to: two.version }, stop: { id: 's', until: Date.now() + 3000 } }));
    await eventually(async () => !(await c.answers()));
    await eventually(c.answers);
    await eventually(() => JSON.parse(fs.readFileSync(path.join(c.layout.data, 'service.json'), 'utf8')).done?.id === 'x');
    c.using(two).status();
    assert.ok(c.said.some((x) => x.includes(two.version)));
  });
});

test('a change that was given up undecided is undone before the next one', async (t) => {
  const s = await setUp(t);
  await install(s);
  s.add('hangs', { schema: 2, after: "setInterval(() => {}, 1000); await new Promise(() => {});" });
  s.state({ current: 'one', change: { id: 'c2', from: 'one', to: 'hangs' } });
  await s.runUntil(() => fs.existsSync(s.at('data/backups')) && fs.readdirSync(s.at('data/backups')).some((f) => f.endsWith('.db')) && s.report().trial);
  s.add('bad', { schema: 3, after: 'process.exit(1);' });
  s.state({ current: 'one', change: { id: 'c3', from: 'one', to: 'bad' } });
  await s.runUntil(() => s.report().done?.id === 'c3');
  assert.deepEqual([s.report().done.result, s.notes()], ['failed', { schema: 1, notes: ['from before'] }]);
});

// Only Windows keeps a file that is open from being moved.
if (process.platform === 'win32') test('a database that another program holds open: going back is given up completely, or finished later', async (t) => {
  const s = await setUp(t);
  await install(s);
  s.add('two', { schema: 2 });
  s.state({ current: 'one', change: { id: 'c2', from: 'one', to: 'two' } });
  await s.runUntil(/version two works/);
  s.write('newer');
  const holder = spawn(process.execPath, ['-e', `const { DatabaseSync } = require('node:sqlite'); new DatabaseSync(${JSON.stringify(s.at('data', DB))}).exec('SELECT 1 FROM notes'); console.log('open'); setInterval(() => {}, 1000)`], { stdio: ['ignore', 'pipe', 'ignore'] });
  const gone = once(holder, 'exit');
  try {
    await once(holder.stdout, 'data');
    s.state({ current: 'two', change: { id: 'c3', from: 'two', to: 'one', restore: 'c2' } });
    await s.runUntil(() => s.report().done?.id === 'c3');
  } finally {
    holder.kill(); // also if that failed: otherwise it holds the folder for ever
    await gone;
  }
  assert.deepEqual([s.report().done.result, s.report().swap], ['failed', undefined]);
  await s.runUntil(/./).catch(() => {}); // an ordinary restart later on
  assert.deepEqual(s.notes(), { schema: 2, notes: ['from before', 'newer'] });
});

test('a full disk or a busy file while going back: the newer data stays, or the way back is finished', async (t) => {
  const s = await setUp(t);
  await install(s);
  s.add('two', { schema: 2 });
  s.state({ current: 'one', change: { id: 'c2', from: 'one', to: 'two' } });
  await s.runUntil(/version two works/);
  s.write('newer');
  fs.cpSync(s.at('data'), s.at('saved'), { recursive: true });
  for (let n = 1, done = false; !done; n++) {
    assert.ok(n < 80);
    fs.rmSync(s.at('data'), { recursive: true });
    fs.cpSync(s.at('saved'), s.at('data'), { recursive: true });
    s.state({ current: 'two', change: { id: 'c3', from: 'two', to: 'one', restore: 'c2' } });
    // The n-th change to a file or folder fails, once.
    const r = await s.runUntil(() => s.report().done?.id === 'c3', { failAt: n });
    done = !/fails once/.test(r);
    await s.runUntil(() => s.report().done?.id === 'c3');
    const { result } = s.report().done;
    assert.equal(s.report().swap, undefined);
    assert.deepEqual(s.notes().notes, result === 'ok' ? ['from before'] : ['from before', 'newer'], `at ${n}: ${result}`);
  }
});

test('going back ends the sign-ins and connections from before, and keeps the browsers trusted now', async (t) => {
  const s = await setUp(t);
  const docs = "CREATE TABLE IF NOT EXISTS docs (col TEXT, id TEXT, data TEXT)";
  s.add('one', { schema: 1, after: `db.exec("${docs}");` });
  s.state({ current: null, change: { id: 'c1', from: null, to: 'one' } });
  await s.runUntil(/version one works/);
  const sql = (q) => {
    const d = new DatabaseSync(s.at('data', DB));
    try {
      return q.startsWith('SELECT') ? d.prepare(q).all().map((r) => Object.values(r).join()) : d.exec(q);
    } finally {
      d.close();
    }
  };
  sql("INSERT INTO docs VALUES ('sessions','s','old'), ('tokens','t','old'), ('devices','lost','trusted'), ('projects','p','kept')");
  s.add('two', { schema: 2 });
  s.state({ current: 'one', change: { id: 'c2', from: 'one', to: 'two' } });
  await s.runUntil(/version two works/);
  sql("UPDATE docs SET data = 'revoked' WHERE id = 'lost'; INSERT INTO docs VALUES ('devices','new','trusted')");
  s.state({ current: 'two', change: { id: 'c3', from: 'two', to: 'one', restore: 'c2' } });
  await s.runUntil(/version one works/);
  assert.deepEqual(sql('SELECT col, id, data FROM docs ORDER BY col, id'), ['devices,lost,revoked', 'devices,new,trusted', 'projects,p,kept']);
});

test('going back keeps an emergency stop, and leaves schedules and rules off', async (t) => {
  const s = await setUp(t);
  const table = MIGRATIONS.find((m) => m.name === 'schedules, rules and limits');
  const sql = (fn) => {
    const d = new DatabaseSync(s.at('data', DB));
    try {
      return fn(d);
    } finally {
      d.close();
    }
  };
  s.add('one', { schema: 1, after: 'db.exec("CREATE TABLE IF NOT EXISTS docs (col TEXT, id TEXT, data TEXT)");' });
  s.state({ current: null, change: { id: 'c1', from: null, to: 'one' } });
  await s.runUntil(/version one works/);
  sql((d) => {
    table.up(d);
    for (const id of ['p', 'q']) {
      d.prepare("INSERT INTO docs VALUES ('projects', ?, ?)").run(id, JSON.stringify({ id, sim: { enabled: true }, channels: [] }));
      d.prepare("INSERT INTO automation VALUES (?, ?, ?, 'on', NULL, 0, 'seen', '', 3)").run(id, '{"version":1,"timeZone":"UTC","sensors":{},"limits":{},"programs":[]}', '{"outs":{},"parked":{},"real":{},"manual":{},"rules":{},"sensors":{},"locks":{}}');
    }
  });
  s.add('two', { schema: 2 });
  s.state({ current: 'one', change: { id: 'c2', from: 'one', to: 'two' } });
  await s.runUntil(/version two works/);
  sql((d) => d.exec("UPDATE automation SET stop = 1, enabled = NULL, revision = 9 WHERE project = 'p'"));
  s.state({ current: 'two', change: { id: 'c3', from: 'two', to: 'one', restore: 'c2' } });
  await s.runUntil(/version one works/);
  assert.equal(s.notes().schema, 1);
  assert.deepEqual(sql((d) => d.prepare('SELECT project, stop, enabled, revision FROM automation ORDER BY project').all()).map((r) => ({ ...r })), [
    { project: 'p', stop: 1, enabled: null, revision: 9 }, { project: 'q', stop: 0, enabled: null, revision: 3 },
  ]);
});

const TABLE = MIGRATIONS.find((m) => m.name === 'schedules, rules and limits');
const STATE = '{"outs":{},"parked":{},"real":{},"manual":{},"rules":{},"sensors":{},"locks":{},"held":{}}';
/** Version one runs with schedules on. While the next version is tried, `during` happens, and then it fails. */
async function failedUpdate(t, during, { crashAt, unreadable } = {}) {
  const s = await setUp(t);
  s.add('one', { schema: 1, after: 'db.exec("CREATE TABLE IF NOT EXISTS docs (col TEXT, id TEXT, data TEXT)");' });
  s.state({ current: null, change: { id: 'c1', from: null, to: 'one' } });
  await s.runUntil(/version one works/);
  const sql = (fn) => {
    const d = new DatabaseSync(s.at('data', DB));
    try {
      return fn(d);
    } finally {
      d.close();
    }
  };
  sql((d) => {
    TABLE.up(d);
    const pump = { key: 'pump', kind: 'actuator', type: 'boolean', min: 0, max: 1 };
    for (const [id, channels] of [['p', [pump]], ['q', [pump]], ['fresh', [pump]], ['watch', []]]) {
      d.prepare("INSERT INTO docs VALUES ('projects', ?, ?)").run(id, JSON.stringify({ id, sim: { enabled: true }, channels }));
      if (id !== 'fresh') d.prepare("INSERT INTO automation VALUES (?, ?, ?, 'on', NULL, 0, 'seen', 'print', 3)").run(id, '{"version":1,"timeZone":"UTC","sensors":{},"limits":{},"programs":[]}', STATE);
    }
  });
  s.add('bad', { schema: 2, after: `${during}\nprocess.kill(process.pid, 'SIGKILL');` });
  s.state({ current: 'one', change: { id: 'c2', from: 'one', to: 'bad' } });
  const finished = await s.runUntil(/database from before is back/, { crashAt });
  if (crashAt && !finished) await s.runUntil(() => s.report().done?.id === 'c2');
  const rows = unreadable ? null : Object.fromEntries(sql((d) => d.prepare('SELECT project, stop, enabled, off_reason, set_print, revision FROM automation').all()).map(({ project, ...r }) => [project, r]));
  return { s, rows, finished, log: finished };
}
const press = (id) => `db.prepare("INSERT OR REPLACE INTO automation VALUES (?, '{}', '${STATE.replaceAll('"', '\\"')}', NULL, 'pressed', 1, NULL, 'x', 9)").run('${id}');`;

test('an emergency stop pressed while an update is tried stays on when the update is undone', async (t) => {
  const { s, rows } = await failedUpdate(t, `${press('p')} ${press('fresh')} db.exec("UPDATE automation SET enabled = NULL WHERE project = 'watch'");`);
  assert.equal(s.notes().schema, 1);
  assert.deepEqual([rows.p.stop, rows.p.enabled, rows.p.revision], [1, null, 9]);
  assert.equal(rows.fresh.stop, 1, 'also where nothing was saved about automation before');
  assert.deepEqual([rows.watch.stop, rows.watch.enabled], [0, null], 'what was switched off stays off');
  assert.deepEqual({ ...rows.q }, { stop: 0, enabled: 'on', off_reason: null, set_print: 'print', revision: 3 }, 'the rest goes on as before');
  assert.equal(s.report().news, undefined);
  assert.doesNotMatch(s.report().done.reason.join(), /emergency/);
});

test('without a stop, an update that is undone changes nothing', async (t) => {
  const { rows } = await failedUpdate(t, '');
  assert.deepEqual(Object.values(rows).map((r) => [r.stop, r.enabled, r.revision]), [[0, 'on', 3], [0, 'on', 3], [0, 'on', 3]]);
});

test('if the tried database cannot be read, every project with outputs is stopped, and the owner is told', async (t) => {
  const broken = {
    damaged: "db.close(); fs.writeFileSync(path.join(data, 'enriched-gravity.db'), 'x'.repeat(9000));",
    empty: "db.close(); fs.writeFileSync(path.join(data, 'enriched-gravity.db'), '');",
    missing: "db.close(); fs.rmSync(path.join(data, 'enriched-gravity.db'));",
    'another form': 'db.exec("ALTER TABLE automation RENAME COLUMN stop TO halted");',
    'without its table': 'db.exec("DROP TABLE automation");',
  };
  for (const [name, during] of Object.entries(broken)) {
    const { s, rows, log } = await failedUpdate(t, during);
    assert.deepEqual([rows.p.stop, rows.q.stop, rows.fresh.stop, rows.watch.stop], [1, 1, 1, 0], name);
    assert.equal(rows.p.enabled, null);
    assert.match(log, /is on now/, name);
    assert.match(s.report().done.reason.join('\n'), /is on now/, name);
    assert.match(s.report().notice, /is on now/, name);
  }
  // Only the rows of some projects are gone.
  const { s, rows } = await failedUpdate(t, `db.exec("DELETE FROM automation WHERE project = 'p'");`);
  assert.deepEqual([rows.p.stop, rows.q.stop, rows.q.enabled], [1, 0, 'on']);
  assert.match(s.report().notice, /is on now/);
  // The hub counts settings that it cannot read as stopped, and does not save a press then.
  const other = await failedUpdate(t, `db.exec("UPDATE automation SET doc = '{}' WHERE project = 'q'");`);
  assert.deepEqual([other.rows.p.stop, other.rows.p.enabled, other.rows.q.stop, other.rows.q.enabled], [0, 'on', 1, null]);
  assert.match(other.s.report().notice, /is on now/);
});

test('a damaged page in the database from before does not keep the hub from starting', async (t) => {
  // The version that is tried damages the copy, which is what the hub goes back to.
  const { log, s, rows } = await failedUpdate(t, `${press('q')}
    const copy = path.join(data, 'backups', fs.readdirSync(path.join(data, 'backups'))[0]);
    const c = new DatabaseSync(copy), { rootpage } = c.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'automation'").get(), size = c.prepare('PRAGMA page_size').get().page_size;
    c.close();
    const fd = fs.openSync(copy, 'r+');
    fs.writeSync(fd, Buffer.alloc(size, 0xaa), 0, size, (rootpage - 1) * size);
    fs.closeSync(fd);`, { unreadable: true });
  assert.equal(rows, null);
  assert.match(log, /stop may be lost/);
  assert.match(s.report().done.reason.join(), /stop may be lost/);
  assert.equal(s.report().swap, undefined);
});

test('going back to a version that does not work leaves schedules on, and keeps a stop', async (t) => {
  for (const stop of [0, 1]) {
    const s = await setUp(t);
    const sql = (fn) => {
      const d = new DatabaseSync(s.at('data', DB));
      try {
        return fn(d);
      } finally {
        d.close();
      }
    };
    s.add('one', { schema: 1, after: 'db.exec("CREATE TABLE IF NOT EXISTS docs (col TEXT, id TEXT, data TEXT)");' });
    s.state({ current: null, change: { id: 'c1', from: null, to: 'one' } });
    await s.runUntil(/version one works/);
    sql((d) => {
      TABLE.up(d);
      d.prepare("INSERT INTO docs VALUES ('projects', 'p', ?)").run(JSON.stringify({ id: 'p', sim: { enabled: true }, channels: [{ kind: 'actuator', key: 'pump' }] }));
      d.prepare("INSERT INTO automation VALUES ('p', '{\"version\":1,\"timeZone\":\"UTC\",\"sensors\":{},\"limits\":{},\"programs\":[]}', ?, 'on', NULL, 0, 'seen', 'print', 3)").run(STATE);
    });
    s.add('two', { schema: 2 });
    s.state({ current: 'one', change: { id: 'c2', from: 'one', to: 'two' } });
    await s.runUntil(/version two works/);
    s.add('one', { schema: 1, after: `${stop ? "db.exec('UPDATE automation SET stop = 1');" : ''} process.exit(1);` });
    s.state({ current: 'two', change: { id: 'c3', from: 'two', to: 'one', restore: 'c2' } });
    await s.runUntil(/database from before is back/);
    await s.runUntil(() => s.report().done?.id === 'c3');
    assert.equal(s.report().done.result, 'failed');
    assert.deepEqual({ ...sql((d) => d.prepare('SELECT stop, enabled FROM automation').get()) }, stop ? { stop: 1, enabled: null } : { stop: 0, enabled: 'on' });
  }
});

test('a database from before that is damaged at its beginning does not keep the service busy for good', async (t) => {
  const { log, s } = await failedUpdate(t, `const copy = path.join(data, 'backups', fs.readdirSync(path.join(data, 'backups'))[0]);
    const fd = fs.openSync(copy, 'r+');
    fs.writeSync(fd, Buffer.alloc(100, 0xaa), 0, 100, 0);
    fs.closeSync(fd);`, { unreadable: true });
  assert.match(log, /stop may be lost/);
  assert.equal(s.report().swap, undefined);
});

/** Version two runs, and `during` happens to its data. Then the owner goes back. */
async function goBack(t, during, { old = true, more = () => {} } = {}) {
  const s = await setUp(t);
  const sql = (fn) => {
    const d = new DatabaseSync(s.at('data', DB));
    try {
      return fn(d);
    } finally {
      d.close();
    }
  };
  s.add('one', { schema: 1, after: 'db.exec("CREATE TABLE IF NOT EXISTS docs (col TEXT, id TEXT, data TEXT)");' });
  s.state({ current: null, change: { id: 'c1', from: null, to: 'one' } });
  await s.runUntil(/version one works/);
  const fill = (d) => {
    TABLE.up(d);
    d.prepare("INSERT INTO automation VALUES ('p', '{\"version\":1,\"timeZone\":\"UTC\",\"sensors\":{},\"limits\":{},\"programs\":[]}', ?, 'on', NULL, 0, 'seen', 'print', 3)").run(STATE);
  };
  sql((d) => {
    d.prepare("INSERT INTO docs VALUES ('projects', 'p', ?)").run(JSON.stringify({ id: 'p', sim: { enabled: true }, channels: [{ key: 'pump', kind: 'actuator', type: 'boolean', min: 0, max: 1, label: 'Pump', unit: '' }] }));
    if (old) fill(d);
    more(d);
  });
  s.add('two', { schema: 2 });
  s.state({ current: 'one', change: { id: 'c2', from: 'one', to: 'two' } });
  await s.runUntil(/version two works/);
  sql((d) => {
    if (!old) fill(d);
    during(d, s);
  });
  s.state({ current: 'two', change: { id: 'c3', from: 'two', to: 'one', restore: 'c2' } });
  const log = await s.runUntil(/version one works/);
  await s.runUntil(() => s.report().done?.id === 'c3');
  const stops = old && Object.fromEntries(sql((d) => d.prepare('SELECT project, stop FROM automation').all()).map((x) => [x.project, x.stop]));
  return { log, done: s.report().done, stops, row: old ? sql((d) => d.prepare('SELECT stop, enabled FROM automation').get()) : null };
}

test('going back works with damaged automation settings, and then everything with outputs is stopped', async (t) => {
  const damage = (d, s) => {
    // The page with the rows of the table, overwritten.
    const { rootpage } = d.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'automation'").get(), { page_size: size } = d.prepare('PRAGMA page_size').get();
    d.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    d.close();
    const fd = fs.openSync(s.at('data', DB), 'r+');
    fs.writeSync(fd, Buffer.alloc(size, 0xaa), 0, size, (rootpage - 1) * size);
    fs.closeSync(fd);
    d.close = () => {};
  };
  let r = await goBack(t, damage);
  assert.deepEqual([r.done.result, r.row.stop, r.row.enabled], ['ok', 1, null]);
  assert.match(r.log, /is on now/);
  assert.match(r.done.reason.join(), /is on now/);
  // Settings that the hub cannot use count as stopped in the hub, so also here.
  r = await goBack(t, (d) => d.exec("UPDATE automation SET doc = '{}'"));
  assert.equal(r.row.stop, 1);
  for (const lost of ['DROP TABLE automation', 'DELETE FROM automation']) {
    r = await goBack(t, (d) => d.exec(`UPDATE automation SET stop = 1; ${lost}`));
    assert.equal(r.row.stop, 1, lost);
    assert.match(r.done.reason.join(), /is on now/, lost);
  }
  r = await goBack(t, () => {});
  assert.deepEqual([r.row.stop, r.row.enabled, r.done.reason], [0, null, undefined]);
  // Both at once: the settings of one project are gone, and those of another cannot be read. A third is as it should be.
  const others = (d) => {
    for (const id of ['q', 'r']) {
      d.prepare("INSERT INTO docs SELECT col, ?, replace(data, '\"id\":\"p\"', ?) FROM docs WHERE col = 'projects' AND id = 'p'").run(id, `"id":"${id}"`);
      d.prepare("INSERT INTO automation SELECT ?, doc, state, enabled, off_reason, stop, previewed, set_print, revision FROM automation WHERE project = 'p'").run(id);
    }
  };
  for (const damage of ["doc = '{}'", "state = 'x'"]) {
    r = await goBack(t, (d) => d.exec(`DELETE FROM automation WHERE project = 'p'; UPDATE automation SET ${damage} WHERE project = 'q'`), { more: others });
    assert.deepEqual(r.stops, { p: 1, q: 1, r: 0 }, damage);
    assert.match(r.done.reason.join(), /is on now/);
  }
  // A stop that can be read counts, whatever else is wrong, also where the design from before has no outputs.
  const sensorsOnly = (d) => {
    others(d);
    d.exec("UPDATE docs SET data = json_set(data, '$.channels', json('[]')) WHERE id = 'q'");
  };
  r = await goBack(t, (d) => d.exec("DELETE FROM automation WHERE project = 'p'; UPDATE automation SET doc = '{}', stop = 1 WHERE project = 'q'"), { more: sensorsOnly });
  assert.deepEqual(r.stops, { p: 1, q: 1, r: 0 });
  // One design is damaged. The others are not stopped for that, and going back works.
  const large = (d) => {
    others(d);
    d.prepare("UPDATE docs SET data = json_set(data, '$.notes', ?) WHERE id = 'q'").run('note '.repeat(12_000));
  };
  r = await goBack(t, (d, s) => {
    d.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    d.close();
    d.close = () => {};
    const file = fs.readFileSync(s.at('data', DB)), size = file.readUInt16BE(16), page = Math.floor((file.lastIndexOf('note note note') - 1) / size);
    file.fill(0xff, page * size, page * size + 4); // where the text goes on
    file.fill(0xff, (page - 1) * size, (page - 1) * size + 4);
    fs.writeFileSync(s.at('data', DB), file);
    const db = new DatabaseSync(s.at('data', DB));
    assert.throws(() => db.prepare("SELECT data FROM docs WHERE id = 'q'").get(), /malformed/);
    db.close();
  }, { more: large });
  assert.deepEqual([r.done.result, r.stops], ['ok', { p: 0, q: 1, r: 0 }]);
});

test('what the owner is told is true after a failed way back, and nothing from before is forgotten', async (t) => {
  const s = await setUp(t);
  const sql = (q) => {
    const d = new DatabaseSync(s.at('data', DB));
    try {
      return q.startsWith('SELECT') ? { ...d.prepare(q).get() } : d.exec(q);
    } finally {
      d.close();
    }
  };
  s.add('one', { schema: 1, after: 'db.exec("CREATE TABLE IF NOT EXISTS docs (col TEXT, id TEXT, data TEXT)");' });
  s.state({ current: null, change: { id: 'c1', from: null, to: 'one' } });
  await s.runUntil(/version one works/);
  s.add('two', { schema: 2 });
  s.state({ current: 'one', change: { id: 'c2', from: 'one', to: 'two' } });
  await s.runUntil(/version two works/);
  const d = new DatabaseSync(s.at('data', DB));
  TABLE.up(d);
  d.prepare("INSERT INTO docs VALUES ('projects', 'p', '{\"id\":\"p\",\"channels\":[]}')").run();
  d.prepare("INSERT INTO automation VALUES ('p', '{}', ?, NULL, NULL, 1, NULL, '', 3)").run(STATE);
  d.close();
  // The version before has no emergency stop, and does not start either. So the newer database comes back.
  s.add('one', { schema: 1, after: 'process.exit(1);' });
  const told = (news) => fs.writeFileSync(s.at('data/service.json'), JSON.stringify({ ...s.report(), news }));
  told('Something from before.');
  s.state({ current: 'two', change: { id: 'c3', from: 'two', to: 'one', restore: 'c2' } });
  await s.runUntil(() => s.report().done?.id === 'c3');
  assert.equal(sql('SELECT stop FROM automation').stop, 1);
  assert.doesNotMatch(s.report().done.reason.join(), /nothing holds it/);
  assert.equal(s.report().notice, 'Something from before.');
  // The exchange itself fails: everything stays.
  told('Something from before.');
  fs.writeFileSync(s.at('data/backups', s.report().copies.c2.file), 'damaged'.repeat(1000));
  s.state({ current: 'two', change: { id: 'c4', from: 'two', to: 'one', restore: 'c2' } });
  await s.runUntil(() => s.report().done?.id === 'c4');
  assert.equal(s.report().done.result, 'failed');
  assert.match(s.report().done.reason.join(), /Something from before/);
});

test('a version without an emergency stop cannot keep one, and the owner is told', async (t) => {
  let r = await goBack(t, (d) => d.exec('UPDATE automation SET stop = 1'), { old: false });
  assert.match(r.done.reason.join(), /nothing holds it any more/);
  r = await goBack(t, () => {}, { old: false });
  assert.equal(r.done.reason, undefined);
});

test('a power cut while an update is undone does not lose what the owner has to know', async (t) => {
  for (let n = 1; ; n++) {
    const { s, rows, finished } = await failedUpdate(t, "db.close(); fs.writeFileSync(path.join(data, 'enriched-gravity.db'), '');", { crashAt: n });
    assert.equal(rows.p.stop, 1, `moment ${n}`);
    assert.match(s.report().done.reason.join(), /is on now/, `moment ${n}`);
    if (finished) return assert.ok(n > 5, `${n} moments`);
  }
});

test('a power cut while an update is undone does not lose the stop either', async (t) => {
  for (let n = 1; ; n++) {
    const { s, rows, finished } = await failedUpdate(t, press('p'), { crashAt: n });
    assert.deepEqual([s.report().done.result, s.report().swap, rows.p.stop, rows.q.enabled], ['failed', undefined, 1, 'on'], `moment ${n}`);
    if (finished) return assert.ok(n > 5, `${n} moments`);
  }
});

test('taking data along that was cut off starts over, and links are refused', async (t) => {
  const c = await computer(t);
  const one = c.release('1.0.0', { schema: 1 }), old = path.join(one, 'data');
  const db = new DatabaseSync(path.join(old, DB));
  db.exec('CREATE TABLE notes (text TEXT); PRAGMA user_version = 1');
  db.close();
  fs.mkdirSync(path.join(old, 'photos'));
  fs.writeFileSync(path.join(old, 'photos/1.jpg'), 'x');
  fs.mkdirSync(c.at('elsewhere'));
  fs.symlinkSync(c.at('elsewhere'), path.join(old, 'more'), 'junction');
  await assert.rejects(c.using(one).install({ data: old, settingsFile: c.settingsFile }), /is a link/);
  assert.equal(fs.existsSync(c.layout.app), false);
  fs.rmSync(path.join(old, 'more'));

  fs.mkdirSync(c.layout.app, { recursive: true });
  fs.writeFileSync(c.at('app/state.json'), '{"current":null,"madeBy":"Enriched Gravity installer","id":"x"}');
  fs.mkdirSync(c.layout.data, { recursive: true });
  fs.writeFileSync(c.at('own/installer-id.txt'), 'x\n');
  for (const f of ['copy-unfinished', DB]) fs.writeFileSync(path.join(c.layout.data, f), '');
  await assert.rejects(c.using(one).install({ isNew: true }), /cut off/);
  await c.using(one).install({ data: old, settingsFile: c.settingsFile });
  assert.ok(fs.existsSync(path.join(c.layout.data, 'photos/1.jpg')) && !fs.existsSync(path.join(c.layout.data, 'copy-unfinished')));
});

test('an update waits for a backup that is being restored, and for another installer', async (t) => {
  const c = await computer(t);
  await c.using(c.release('1.0.0', { schema: 1 })).install({ isNew: true, settingsFile: c.settingsFile });
  const two = c.using(c.release('1.1.0', { schema: 1 }));
  fs.mkdirSync(path.join(c.layout.data, 'restore-ready'));
  await assert.rejects(two.update(), /backup is waiting/);
  fs.rmdirSync(path.join(c.layout.data, 'restore-ready'));
  fs.writeFileSync(c.at('app/installer.lock'), String(process.pid));
  await assert.rejects(two.update(), /already running/);
  fs.writeFileSync(c.at('app/installer.lock'), '999999999');
  await two.update();
  assert.match(c.state().current, /^1\.1\.0/);
});

test('what would be registered with the operating system', () => {
  const unit = linux.definition({ node: '/usr/bin/node', supervisor: '/opt/enriched-gravity/versions/1/tools/service/supervisor.js', port: 8787 });
  assert.match(unit, /^ExecStart="\/usr\/bin\/node" .*"\/opt\/.*supervisor\.js" --app \/opt\/enriched-gravity --data \/var\/lib\/enriched-gravity --settings \$\{CREDENTIALS_DIRECTORY\}\/hub\.env$/m);
  for (const line of ['DynamicUser=yes', 'NoNewPrivileges=yes', 'ProtectSystem=strict', 'CapabilityBoundingSet=']) assert.ok(unit.split('\n').includes(line), line);
  assert.match(linux.definition({ node: '/usr/bin/node', supervisor: '/s.js', port: 443 }), /^CapabilityBoundingSet=CAP_NET_BIND_SERVICE$/m);
  const task = windows.definition({ node: 'C:\\R&D\\node.exe', supervisor: 'C:\\s.js' });
  assert.match(task, /<Command>C:\\R&amp;D\\node\.exe<\/Command>/);
  assert.match(task, /<UserId>S-1-5-19<\/UserId><RunLevel>LeastPrivilege</);
  assert.equal(windows.isProtected('C:\\Users\\x\\node.exe'), false);
  const { files } = readSource(ROOT);
  assert.ok(files.includes(path.join('server', 'index.js')) && files.includes(path.join('tools', 'backup.js')));
  assert.ok(!files.some((f) => /^(data|test|\.git)/.test(f)));
});
