// SPDX-License-Identifier: AGPL-3.0-or-later
// Somebody puts an older copy of the database in place by hand. Then nothing may switch until the owner has looked.
// And no ordinary start, crash, restore or full disk may be taken for that.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { confirmRestore, createBackup, prepareRestore } from '../server/backup.js';
import { patiently } from '../server/older-copy.js';
import { Hub, SECOND } from './support/hub.js';

const NAMES = ['', '-wal', '-shm'].map((x) => `enriched-gravity.db${x}`);
const OLDER = /older copy, not the one that was used last/;
const program = { id: 'p', name: 'Refill the tank', on: true, output: 'refill', value: 1, type: 'schedule', days: [1, 2, 3, 4, 5, 6, 7], from: '00:00', to: '00:00' };

/** A project with a schedule that is on, and one that only measures. */
async function setUp(t) {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project(), base = `/api/projects/${id}`;
  const get = async () => (await owner.call('GET', `${base}/automation`)).data;
  const { base: print, doc } = await get();
  assert.equal((await owner.call('PUT', `${base}/automation`, { base: print, doc: { ...doc, programs: [program] } })).status, 200);
  await owner.call('POST', `${base}/automation/preview`);
  await owner.stepUp();
  assert.equal((await owner.call('POST', `${base}/automation/on`)).status, 200);
  const file = (name) => path.join(hub.dataDir, name);
  const put = (db) => {
    for (const n of NAMES) fs.rmSync(file(n), { force: true });
    fs.copyFileSync(db, file(NAMES[0]));
  };
  /** As the hub does before an upgrade: whole, in one file. */
  const copy = (to) => {
    const db = new DatabaseSync(file(NAMES[0]), { timeout: 5000 });
    db.prepare('VACUUM INTO ?').run(file(to));
    db.close();
  };
  const same = async (what) => {
    assert.doesNotMatch(hub.log, OLDER, what);
    const a = await get();
    assert.deepEqual([a.enabled, a.stop], [true, false], what);
  };
  return { hub, owner, base, get, file, put, copy, same };
}

test('an older copy that is put in place by hand: outputs are stopped, schedules are off, until the owner says so', async (t) => {
  const { hub, owner, base, get, put, copy, file } = await setUp(t);
  copy('before.db');
  await hub.restart(() => {});
  assert.equal((await owner.call('POST', `${base}/stop`)).status, 200);
  await hub.restart(() => put(file('before.db')));
  assert.match(hub.log, OLDER);
  const a = await get();
  assert.deepEqual([a.enabled, a.stop], [false, true]);
  assert.match(a.offReason, /older copy/);
  const alerts = async (kind) => {
    for (let i = 0; ; i++) {
      const open = (await owner.call('GET', '/api/alerts')).data.open.filter((x) => x.kind === kind);
      if (open.length || i === 100) return open;
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  assert.match((await alerts('stop'))[0].detail, /older copy.*hub stopped every output.*Look at your hardware/, 'the owner hears why');
  await hub.restart(() => {});
  assert.doesNotMatch(hub.log, OLDER, 'it is said once');
  assert.equal((await get()).stop, true, 'and holds');
  await owner.stepUp();
  assert.equal((await owner.call('POST', `${base}/stop/release`)).status, 200);
  assert.match((await alerts('off'))[0].detail, /older copy.*switch them on again/, 'and that schedules are still off');
  await hub.restart(() => {});
  assert.deepEqual([(await get()).stop, (await get()).enabled], [false, false]);
  // A press of the stop is no answer to that.
  const waits = async () => (await owner.call('GET', '/api/alerts')).data.open.filter((x) => x.kind === 'off').length;
  assert.equal((await owner.call('POST', `${base}/stop`)).status, 200);
  assert.match((await get()).offReason, /pressed.*hub had switched off/);
  await owner.stepUp();
  assert.equal((await owner.call('POST', `${base}/stop/release`)).status, 200);
  await new Promise((r) => setTimeout(r, 2500));
  assert.equal(await waits(), 1);
  // The owner leaves them off. After another older copy and its release, that is still so.
  assert.equal((await owner.call('POST', `${base}/automation/off`)).status, 200);
  assert.equal((await owner.call('POST', `${base}/stop`)).status, 200);
  const pressed = (await alerts('stop'))[0];
  assert.equal(pressed.detail, null);
  assert.equal((await owner.call('POST', `/api/alerts/${pressed.id}/acknowledge`)).status, 200);
  copy('off.db');
  await hub.restart(() => {});
  await hub.restart(() => put(file('off.db')));
  const again = (await alerts('stop'))[0];
  assert.match(again.detail, /older copy/);
  assert.equal(again.acked, null, 'the owner has not seen this one');
  await owner.stepUp();
  assert.equal((await owner.call('POST', `${base}/stop/release`)).status, 200);
  await new Promise((r) => setTimeout(r, 2500));
  assert.deepEqual((await owner.call('GET', '/api/alerts')).data.open.map((x) => x.kind).filter((k) => ['stop', 'off'].includes(k)), []);
});

test('the same older copy a second time: that stop is another one, although the copy says that the owner has seen it', async (t) => {
  const { hub, owner, base, put, copy, file } = await setUp(t);
  const stopOf = async (not) => {
    for (let i = 0; i < 100; i++) {
      const a = (await owner.call('GET', '/api/alerts')).data.open.find((x) => x.kind === 'stop' && x.id !== not);
      if (a) return a;
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  };
  const press = () => {
    const db = new DatabaseSync(file(NAMES[0]), { readOnly: true, timeout: 5000 });
    const { state } = db.prepare('SELECT state FROM automation').get();
    db.close();
    return JSON.parse(state).press;
  };
  copy('before.db');
  await hub.restart(() => {});
  await owner.call('POST', `${base}/stop`);
  await hub.restart(() => put(file('before.db')));
  const first = await stopOf();
  assert.equal((await owner.call('POST', `/api/alerts/${first.id}/acknowledge`)).status, 200);
  copy('stopped.db');
  await owner.stepUp();
  assert.equal((await owner.call('POST', `${base}/stop/release`)).status, 200);
  await hub.restart(() => {}); // on Windows a test ends the hub at once, and only a start writes a newer mark then
  await hub.restart(() => put(file('stopped.db')));
  assert.match(hub.log, OLDER);
  const second = await stopOf(first.id);
  assert.deepEqual([second?.acked, second?.detail], [null, first.detail]);
  // It stays the same stop when the project goes to Simulation.
  await owner.stepUp();
  await owner.call('POST', `${base}/stop/release`);
  assert.equal((await owner.call('PATCH', base, { sim: false })).status, 200);
  await owner.call('POST', `${base}/stop`);
  const before = press();
  assert.ok(before > 0);
  assert.equal((await owner.call('PATCH', base, { sim: true })).status, 200);
  assert.equal(press(), before);
});

test('a copy from the same run is noticed too, and one from before there were marks', async (t) => {
  const { hub, get, put, copy, file } = await setUp(t);
  copy('now.db');
  assert.equal(await hub.stopCleanly(), 0);
  put(file('now.db'));
  await hub.boot();
  assert.match(hub.log, OLDER);
  const db = new DatabaseSync(file('now.db'));
  db.exec("DELETE FROM docs WHERE id = 'lastUsed'");
  db.close();
  await hub.restart(() => put(file('now.db')));
  assert.match(hub.log, OLDER);
  assert.equal((await get()).stop, true);
});

test('an earlier version went on with the older copy for a while: the update after that stops nothing', async (t) => {
  const { hub, put, copy, file, same } = await setUp(t);
  copy('now.db');
  const db = new DatabaseSync(file('now.db'));
  db.exec("DELETE FROM docs WHERE id = 'lastUsed'"); // it knows no marks, but saves the time
  const clock = JSON.parse(db.prepare("SELECT data FROM docs WHERE id = 'clock'").get().data);
  await hub.restart(() => {
    // A proper stop writes a mark with the time, so only now is it known what is later.
    const last = Number(fs.readFileSync(file('last-used'), 'utf8').split(' ')[1]);
    db.prepare("UPDATE docs SET data = ? WHERE id = 'clock'").run(JSON.stringify({ ...clock, seen: last + 1 }));
    db.close();
    put(file('now.db'));
  });
  await same('the update');
});

test('starts, power cuts and files that cannot be written are no reason to stop anything', async (t) => {
  const { hub, file, same } = await setUp(t);
  const mark = () => fs.readFileSync(file('last-used'), 'utf8');
  for (let i = 0; i < 3; i++) {
    await hub.restart(() => {});
    await same('a restart');
    await hub.cutOff();
    await same('a power cut');
  }
  const early = mark();
  await hub.cutOff();
  await hub.stop('SIGKILL');
  fs.writeFileSync(file('last-used'), early); // the power went after the database had the new mark, and before the file had it
  await hub.boot();
  await same('a power cut between the two');

  fs.mkdirSync(file('last-used.new'));
  const stays = mark();
  for (let i = 0; i < 3; i++) {
    await hub.cutOff();
    assert.match(hub.log, /could not write down which database/);
    await same('the file cannot be written');
  }
  assert.equal(mark(), stays);
  fs.rmdirSync(file('last-used.new'));
  await hub.cutOff();
  await same('it can be written again');

  for (const text of [null, '', 'not a mark']) {
    await hub.stop('SIGKILL');
    if (text === null) fs.rmSync(file('last-used'));
    else fs.writeFileSync(file('last-used'), text);
    await hub.boot();
    await same(`the file is ${text}`);
  }
});

test('a database that another program holds at the start is still checked, and a mark that cannot be read is said clearly', async (t) => {
  const { hub, get, put, copy, file } = await setUp(t);
  copy('now.db');
  await hub.restart(() => {});
  for (const mode of ['DELETE', 'WAL']) {
    await hub.stop();
    put(file('now.db'));
    const other = new DatabaseSync(file(NAMES[0]));
    other.exec(`PRAGMA journal_mode = ${mode}; BEGIN IMMEDIATE`);
    const boot = hub.boot();
    await new Promise((r) => setTimeout(r, 7000)); // longer than SQLite waits
    other.exec('ROLLBACK');
    other.close();
    await boot;
    assert.match(hub.log, OLDER, mode);
    assert.equal((await get()).stop, true, mode);
  }

  await hub.stop();
  fs.rmSync(file('last-used'));
  fs.mkdirSync(file('last-used'));
  await hub.boot();
  assert.match(hub.log, /could not check whether this database is an older copy.*\n?.*press the emergency stop/);
  assert.doesNotMatch(hub.log, /could not write down which/);
  await hub.stop();
  fs.rmdirSync(file('last-used'));
  await hub.boot();
  assert.doesNotMatch(hub.log, /could not/);
});

test('a database that stays busy is not used unchecked', () => {
  const busy = Object.assign(new Error('database is locked'), { errcode: 5 });
  let asked = 0;
  assert.throws(() => patiently(() => {
    asked++;
    throw busy;
  }, 300), /Another program is using this database/);
  assert.ok(asked > 1);
  assert.throws(() => patiently(() => {
    throw new Error('something else');
  }), /something else/);
});

const isRoot = process.getuid?.() === 0;
// GitHub's machines let a job use sudo. On anyone's own computer, a test does not.
const mayBecomeRoot = !isRoot && !!process.env.CI && process.platform === 'linux';
test('the mark belongs to the owner of the folder, also after a start with sudo', { skip: !isRoot && !mayBecomeRoot && 'only root can give files away' }, async (t) => {
  if (mayBecomeRoot) {
    const r = spawnSync('sudo', ['-n', process.execPath, '--disable-warning=ExperimentalWarning', '--test', '--test-reporter=tap', '--test-name-pattern=^the mark belongs', fileURLToPath(import.meta.url)], { encoding: 'utf8', timeout: 120_000 });
    assert.equal(r.status, 0, `${r.error || ''}${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /^ok \d+ - the mark belongs[^#\n]*$/m, 'it really ran');
    return;
  }
  const { hub, file } = await setUp(t);
  await hub.restart(() => fs.chownSync(hub.dataDir, 1234, 1234));
  assert.deepEqual([fs.statSync(file('last-used')).uid, fs.statSync(file('last-used')).gid], [1234, 1234]);
});

test('what a start that failed left behind is replaced, and a link is not followed', { skip: process.platform === 'win32' && 'links need rights there' }, async (t) => {
  const { hub, file } = await setUp(t);
  await hub.restart(() => {
    fs.writeFileSync(file('elsewhere'), 'untouched');
    fs.symlinkSync(file('elsewhere'), file('last-used.new'));
  });
  assert.doesNotMatch(hub.log, OLDER);
  assert.match(fs.readFileSync(file('last-used'), 'utf8'), /^[0-9a-f]{32} \d+\n$/);
  assert.equal(fs.lstatSync(file('last-used')).isFile(), true);
  assert.equal(fs.readFileSync(file('elsewhere'), 'utf8'), 'untouched');
});

test('a restored backup is no older copy by hand, and neither is a new beginning', async (t) => {
  const { hub, owner, get, file } = await setUp(t);
  const out = file('test.egbackup'), passphrase = 'purple tractor seventeen lamps';
  await createBackup({ dataDir: hub.dataDir, out, passphrase, app: 'test', N: 1024 });
  await hub.restart(() => {});
  hub.offset += 120 * SECOND; // for a new code
  await confirmRestore(hub.dataDir, await prepareRestore({ dataDir: hub.dataDir, file: out, passphrase }));
  await hub.restart(() => {});
  assert.match(hub.log, /a backup was restored/);
  assert.doesNotMatch(hub.log, OLDER);
  assert.equal((await owner.signIn(await hub.code())).data.status, 'ok');
  await owner.refresh();
  assert.deepEqual([(await get()).stop, (await get()).enabled], [false, false], 'schedules wait, and nothing is stopped');
  await hub.restart(() => NAMES.forEach((n) => fs.rmSync(file(n), { force: true })));
  assert.doesNotMatch(hub.log, OLDER);
});

test('a copy from before an emergency stop is noticed, also when the hub was cut off right after the stop', async (t) => {
  const { hub, owner, base, get, put, copy, file } = await setUp(t);
  copy('now.db');
  const mark = () => fs.readFileSync(file('last-used'), 'utf8'), before = mark();
  await owner.call('POST', `${base}/stop`);
  for (let i = 0; i < 100 && mark() === before; i++) await new Promise((r) => setTimeout(r, 20));
  await hub.stop('SIGKILL');
  put(file('now.db'));
  await hub.boot();
  assert.match(hub.log, OLDER);
  assert.equal((await get()).stop, true);
});

test('a date that was wrong once hides no older copy', async (t) => {
  const { hub, put, copy, file } = await setUp(t);
  const ahead = (name) => {
    const db = new DatabaseSync(file(name)), clock = JSON.parse(db.prepare("SELECT data FROM docs WHERE id = 'clock'").get().data);
    db.prepare("UPDATE docs SET data = ? WHERE id = 'clock'").run(JSON.stringify({ ...clock, seen: clock.seen + 30 * 86_400_000 }));
    db.close();
  };
  await hub.stop('SIGKILL');
  ahead(NAMES[0]);
  copy('now.db');
  const db = new DatabaseSync(file('now.db'));
  db.exec("DELETE FROM docs WHERE id = 'lastUsed'");
  db.close();
  await hub.boot();
  await hub.restart(() => put(file('now.db')));
  assert.match(hub.log, OLDER);
});

test('a full disk does not keep the hub from starting', async (t) => {
  const { hub, same, file } = await setUp(t);
  await hub.stop('SIGKILL');
  const db = new DatabaseSync(file(NAMES[0]));
  // Stands for a full disk, for this one row: nothing can be written.
  db.exec("CREATE TRIGGER full_disk BEFORE UPDATE ON docs WHEN NEW.id = 'lastUsed' BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END");
  db.close();
  await hub.boot();
  assert.match(hub.log, /could not write down which database/);
  await same('a full disk');
});
