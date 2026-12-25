// SPDX-License-Identifier: AGPL-3.0-or-later
// Backups: a restore brings everything back, from the app and from the command line, a damaged or
// foreign file is refused, and the data that was there is never lost, whatever goes wrong.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Hub, NodeClient, PASSWORD, ROOT, cleanEnv, freePort, tempDir, removeDir, MINUTE, atEnd, endWith } from './support/hub.js';
import { createV010 } from './fixtures/v0.1.0.js';
import { COST, readBackupFile, readHeader, writeBackupFile } from '../server/backup-file.js';
import { cancelRestore, confirmRestore, createBackup, finishRestore, prepareRestore, readyRestore, removalsEnded, removeLeftovers, restoreNow, undoRestore, withoutRestore } from '../server/backup.js';

const PASS = 'purple tractor seventeen lamps';
const N = 1024; // quick to compute; the hub uses a slow one
const DB = 'enriched-gravity.db';
const folder = (t) => {
  const dir = tempDir();
  atEnd(t, () => removeDir(dir));
  return dir;
};
const LOCK = 'restore.lock'; // empty, and stays once it is there
const list = (dir) => fs.readdirSync(dir).filter((f) => f !== LOCK).sort();
/** Every file in a folder with its content, except the empty lock. */
const snapshot = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true }).sort().filter((f) => f !== LOCK && fs.statSync(path.join(dir, f)).isFile()).map((f) => [f.replaceAll('\\', '/'), crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex')]));
const query = (dir, sql) => {
  const db = new DatabaseSync(path.join(dir, DB));
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
};
const exec = (dir, sql) => {
  const db = new DatabaseSync(path.join(dir, DB), { defensive: false }); // newer Node refuses to damage one
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
};
const backupOf = async (dataDir, out, more) => {
  await createBackup({ dataDir, out, passphrase: PASS, app: 'test', N, ...more });
  return out;
};

/** What the app does once the owner has asked for a restore. */
const restoreAtNextStart = async (args) => confirmRestore(args.dataDir, await prepareRestore(args));

/* ---------- the file ---------- */

test('a backup file gives back exactly what went in, whatever the sizes', async (t) => {
  const dir = folder(t);
  for (const size of [0, 1, 65535, 65536, 65537, 300_000]) {
    const data = crypto.randomBytes(size);
    const out = path.join(dir, `${size}.egbackup`);
    fs.writeFileSync(path.join(dir, 'in'), data);
    await writeBackupFile(out, PASS, [{ name: 'a', file: path.join(dir, 'in') }, { name: 'b', data }], { created: 5, app: 'x', N });
    const got = {};
    const info = await readBackupFile(out, PASS, async ({ name, stream }) => (got[name] = Buffer.concat(await Array.fromAsync(stream))));
    assert.deepEqual(got, { a: data, b: data });
    assert.deepEqual(info, { created: 5, app: 'x' });
  }
});

test('a changed, cut, extended or reordered backup file is refused, and so is a wrong passphrase', async (t) => {
  const dir = folder(t);
  const good = path.join(dir, 'good'), bad = path.join(dir, 'bad');
  await writeBackupFile(good, PASS, [{ name: 'a', data: crypto.randomBytes(200_000) }], { created: 5, app: 'x', N });
  const bytes = fs.readFileSync(good);
  const read = (file, pass = PASS) => readBackupFile(file, pass, async ({ stream }) => { for await (const _ of stream); });
  await read(good);
  await assert.rejects(read(good, `${PASS}.`), /passphrase is not right/);

  const start = 14 + bytes.readUInt32BE(10), chunk = 65536 + 16;
  const flip = (at) => Buffer.concat([bytes.subarray(0, at), Buffer.from([bytes[at] ^ 1]), bytes.subarray(at + 1)]);
  const versions = {
    'the date in the readable part': Buffer.from(bytes.toString('latin1').replace('"created":5', '"created":6'), 'latin1'),
    'the first byte': flip(0),
    'the first chunk': flip(start),
    'a later chunk': flip(start + chunk + 5),
    'the last byte': flip(bytes.length - 1),
    'cut inside a chunk': bytes.subarray(0, -9),
    'cut between two chunks': bytes.subarray(0, start + 2 * chunk),
    'only the readable part': bytes.subarray(0, start),
    empty: Buffer.alloc(0),
    'asks for very much memory': Buffer.from(bytes.toString('latin1').replace('"N":1024', '"N":1048576').replace(/^(EGBACKUP1\n\0\0\0)(.)/s, (_, a, n) => a + String.fromCharCode(n.charCodeAt(0) + 3)), 'latin1'),
    extended: Buffer.concat([bytes, Buffer.from('more')]),
    'two chunks swapped': Buffer.concat([bytes.subarray(0, start), bytes.subarray(start + chunk, start + 2 * chunk), bytes.subarray(start, start + chunk), bytes.subarray(start + 2 * chunk)]),
  };
  for (const [what, version] of Object.entries(versions)) {
    assert.notDeepEqual(version, bytes, what);
    fs.writeFileSync(bad, version);
    await assert.rejects(read(bad), (e) => e.constructor.name === 'BackupError', what);
  }
});

/* ---------- the data folder ---------- */

test('a restore that is interrupted anywhere is finished by the next start, with both copies whole', async (t) => {
  const from = folder(t);
  createV010(from);
  const file = await backupOf(from, path.join(from, 'b.egbackup'));
  const setUp = async () => {
    const dir = folder(t);
    createV010(dir);
    fs.mkdirSync(path.join(dir, 'photos'));
    fs.writeFileSync(path.join(dir, 'photos/ph_now.jpg'), 'taken since');
    fs.writeFileSync(path.join(dir, 'setup-token.txt'), 'x');
    await restoreAtNextStart({ dataDir: dir, file, passphrase: PASS });
    return dir;
  };
  const owner = (dir) => query(dir, "SELECT data FROM docs WHERE id = 'owner'")[0].data;
  const rename = fs.renameSync;
  let interrupted = 0;
  for (let stopAt = 2; ; stopAt++) { // (at the first one nothing has moved: that is tested below)
    const dir = await setUp();
    const current = { owner: owner(dir), key: fs.readFileSync(path.join(dir, 'master.key'), 'utf8') };
    let calls = 0;
    const m = t.mock.method(fs, 'renameSync', (...a) => {
      if (++calls >= stopAt) throw new Error('power cut');
      return rename(...a);
    });
    let done = false;
    try {
      finishRestore(dir);
      done = true;
    } catch (e) {
      assert.match(e.message, /power cut/);
      interrupted++;
    }
    m.mock.restore();
    if (!done) finishRestore(dir);
    const [before] = list(dir).filter((f) => f.startsWith('before-restore-'));
    assert.deepEqual(list(dir), [before, DB, 'master.key', 'photos'].sort(), `stopped at step ${stopAt}`);
    assert.equal(owner(dir), owner(from));
    assert.equal(fs.readFileSync(path.join(dir, 'master.key'), 'utf8'), fs.readFileSync(path.join(from, 'master.key'), 'utf8'));
    assert.deepEqual(list(path.join(dir, 'photos')), []);
    assert.equal(owner(path.join(dir, before)), current.owner);
    assert.equal(fs.readFileSync(path.join(dir, before, 'master.key'), 'utf8'), current.key);
    assert.equal(fs.readFileSync(path.join(dir, before, 'photos/ph_now.jpg'), 'utf8'), 'taken since');
    assert.equal(finishRestore(dir), null, 'only once');
    if (done) break;
  }
  assert.ok(interrupted >= 7, `${interrupted} places`);
});

test('data that cannot be moved stops the restore, not the hub', async (t) => {
  const from = folder(t), dir = folder(t);
  createV010(from);
  createV010(dir);
  fs.mkdirSync(path.join(dir, 'photos'));
  const file = await backupOf(from, path.join(from, 'b.egbackup'));
  exec(dir, 'PRAGMA journal_mode = DELETE'); // one file, so that it can be compared
  const before = snapshot(dir);
  const rename = fs.renameSync;
  for (const stuck of ['photos', 'master.key', 'restore-ready']) {
    await restoreAtNextStart({ dataDir: dir, file, passphrase: PASS });
    const m = t.mock.method(fs, 'renameSync', (a, b) => {
      if (a === path.join(dir, stuck)) throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
      return rename(a, b);
    });
    assert.throws(() => finishRestore(dir), (e) => e.constructor.name === 'RestoreDropped' && /nothing was changed.*cross-device/.test(e.message));
    m.mock.restore();
    assert.equal(finishRestore(dir), null, 'and it is not tried again');
    await removeLeftovers(dir);
    assert.deepEqual(snapshot(dir), before);
  }
});

test('what is left of a finished restore is not taken for an unfinished one', async (t) => {
  const from = folder(t), dir = folder(t);
  createV010(from);
  createV010(dir);
  const file = await backupOf(from, path.join(from, 'b.egbackup'));
  fs.mkdirSync(path.join(dir, 'restore-in-20260101T000000Z'));
  fs.writeFileSync(path.join(dir, 'restore-in-20260101T000000Z/info.json'), '{}');
  assert.equal(finishRestore(dir), null);
  await restoreAtNextStart({ dataDir: dir, file, passphrase: PASS });
  assert.ok(finishRestore(dir));
  assert.equal(readyRestore(dir), null);
  await removeLeftovers(dir);
  assert.equal(list(dir).some((f) => f.startsWith('restore-')), false);
});

test('undoing a restore brings the data from before back, and can itself be undone', async (t) => {
  const from = folder(t), dir = folder(t);
  createV010(from);
  createV010(dir);
  const owner = () => query(dir, "SELECT data FROM docs WHERE id = 'owner'")[0].data;
  const mine = owner();
  await restoreAtNextStart({ dataDir: dir, file: await backupOf(from, path.join(from, 'b.egbackup')), passphrase: PASS });
  const kept = path.basename(finishRestore(dir));
  const restored = owner();
  assert.notEqual(restored, mine);
  // A hub that was cut off leaves its last changes in files next to the database.
  for (const end of ['-wal', '-shm']) fs.writeFileSync(path.join(dir, `${DB}${end}`), '');
  exec(path.join(dir, kept), "INSERT INTO docs VALUES ('tokens', 't', '{}')");
  await restoreAtNextStart({ dataDir: dir, file: path.join(from, 'b.egbackup'), passphrase: PASS });
  assert.throws(() => undoRestore(dir, kept, crypto.randomBytes(32)), /does not belong/);
  assert.ok(readyRestore(dir), 'an undo that is refused leaves the waiting restore alone');
  const second = path.basename(undoRestore(dir, kept));
  assert.deepEqual(query(dir, "SELECT id FROM docs WHERE col IN ('tokens', 'sessions')"), [], 'old access does not come back');
  assert.equal(finishRestore(dir), null, 'a restore that was waiting does not reverse the undo');
  await removeLeftovers(dir);
  assert.equal(owner(), mine);
  assert.deepEqual(list(dir), [second, DB, 'master.key'].sort());
  undoRestore(dir, second);
  assert.equal(owner(), restored);
  for (const bad of ['../x', 'photos', 'before-restore-x', kept]) assert.throws(() => undoRestore(dir, bad), /There is no data/);
});

test('a restore does not lock the owner out, nor let a revoked device back in', async (t) => {
  const dir = folder(t);
  createV010(dir);
  const add = (id, status, token) => exec(dir, `INSERT OR REPLACE INTO docs VALUES ('devices', '${id}', '${JSON.stringify({ id, status, tokenHash: token })}')`);
  for (const id of ['used', 'revoked', 'forgotten']) add(id, 'trusted', 'then');
  const file = await backupOf(dir, path.join(dir, 'b.egbackup'));
  add('used', 'trusted', 'now');
  add('revoked', 'revoked', 'now');
  add('new', 'trusted', 'now');
  add('mine', 'trusted', 'now');
  exec(dir, "DELETE FROM docs WHERE id = 'forgotten'");
  await restoreAtNextStart({ dataDir: dir, file, passphrase: PASS, device: 'mine' });
  finishRestore(dir);
  const after = Object.fromEntries(query(dir, "SELECT id, data FROM docs WHERE col = 'devices'").map(({ id, data }) => [id, JSON.parse(data)]));
  const state = (id) => after[id] && `${after[id].status} ${after[id].tokenHash}`;
  assert.deepEqual(['used', 'revoked', 'forgotten', 'new', 'mine'].map(state), ['trusted now', 'revoked now', 'trusted then', undefined, 'trusted now']);
});

test('a restore keeps what on/off sensors said since the backup, and doubts what nobody knows', async (t) => {
  const dir = folder(t);
  createV010(dir);
  const put = (col, id, data) => exec(dir, `INSERT OR REPLACE INTO docs VALUES ('${col}', '${id}', '${JSON.stringify({ id, projectId: 'p', name: id, ...data })}')`);
  const field = (value, n) => ({ hash: 'h', fields: [{ name: 'leak', type: 'boolean', channel: 'leak', value, n, t: n }] });
  put('links', 'speaks', field(0, 1));
  put('links', 'removed', field(0, 1));
  put('nodes', 'box', { words: { leak: { value: 0, n: 1 } } });
  const file = await backupOf(dir, path.join(dir, 'b.egbackup'));
  put('links', 'speaks', field(1, 2));
  put('nodes', 'box', { words: { leak: { value: 1, n: 2 }, door: { value: 1, n: 1 } } });
  exec(dir, "DELETE FROM docs WHERE id = 'removed'");
  await restoreAtNextStart({ dataDir: dir, file, passphrase: PASS });
  finishRestore(dir);
  const after = Object.fromEntries(query(dir, "SELECT id, data FROM docs WHERE col IN ('links', 'nodes')").map(({ id, data }) => [id, JSON.parse(data)]));
  const { value, n, t: time, unsure } = after.speaks.fields[0];
  assert.deepEqual([value, n, time, unsure], [1, 2, 2, undefined]);
  assert.equal(after.removed.fields[0].unsure, true);
  assert.deepEqual(after.box.words, { leak: { value: 1, n: 2 }, door: { value: 1, n: 1 } });
});

test('an address for readings that was removed or renewed does not work again, whichever data is put in place', async (t) => {
  const dir = folder(t);
  createV010(dir);
  const put = (col, id, data) => exec(dir, `INSERT OR REPLACE INTO docs VALUES ('${col}', '${id}', '${JSON.stringify({ id, ...data })}')`);
  const link = (id, hash, projectId = 'p') => put('links', id, { projectId, name: id, hash, fields: [] });
  const saved = (id) => JSON.parse(query(dir, `SELECT data FROM docs WHERE col = 'meta' AND id = '${id}'`)[0]?.data ?? '{}');
  // As the hub does it, see links.js.
  const end = (hash, next = null) => put('meta', 'ended', { links: { ...saved('ended').links, [hash]: next } });
  const renew = (id, hash, next) => { end(hash, next); link(id, next); };
  const remove = (id, hash) => { end(hash); exec(dir, `DELETE FROM docs WHERE col = 'links' AND id = '${id}'`); };
  put('projects', 'p', { name: 'Workshop' });
  put('projects', 'elsewhere', { name: 'Shed' });
  for (const id of ['same', 'renewed', 'removed']) link(id, `${id} 1`);
  link('other', 'other 1', 'elsewhere');
  const file = await backupOf(dir, path.join(dir, 'b.egbackup'));
  renew('renewed', 'renewed 1', 'renewed 2');
  renew('renewed', 'renewed 2', 'renewed 3');
  link('new', 'new 1');
  remove('removed', 'removed 1');
  exec(dir, "DELETE FROM docs WHERE id IN ('other', 'elsewhere')");
  const today = JSON.stringify(query(dir, "SELECT * FROM docs WHERE col = 'links' ORDER BY id"));
  const hashes = () => Object.fromEntries(query(dir, "SELECT id, data FROM docs WHERE col = 'links' ORDER BY id").map(({ id, data }) => [id, JSON.parse(data).hash]));
  const again = async () => { await restoreAtNextStart({ dataDir: dir, file, passphrase: PASS }); return path.basename(finishRestore(dir)); };
  const kept = await again();
  assert.deepEqual(hashes(), { other: 'other 1', removed: undefined, renewed: 'renewed 3', same: 'same 1' }, 'one that went with its project comes back with it');
  await again();
  assert.deepEqual(hashes(), { other: 'other 1', removed: undefined, renewed: 'renewed 3', same: 'same 1' }, 'nor the next time');
  undoRestore(dir, kept);
  assert.equal(JSON.stringify(query(dir, "SELECT * FROM docs WHERE col = 'links' ORDER BY id")), today, 'an undo brings back those that are newer than the backup');

  // One that is ended after the data was put in place stays ended. It does not matter which way.
  const later = await again();
  remove('same', 'same 1');
  const back = path.basename(undoRestore(dir, later));
  assert.deepEqual(hashes(), { new: 'new 1', renewed: 'renewed 3', same: undefined });
  remove('renewed', 'renewed 3');
  undoRestore(dir, back);
  assert.deepEqual(hashes(), { other: 'other 1', removed: undefined, renewed: undefined });

  // On another computer, all of them work.
  const fresh = folder(t);
  createV010(fresh);
  await restoreAtNextStart({ dataDir: fresh, file, passphrase: PASS });
  finishRestore(fresh);
  assert.deepEqual(query(fresh, "SELECT data FROM docs WHERE col = 'links' ORDER BY id").map((r) => JSON.parse(r.data).hash), ['other 1', 'removed 1', 'renewed 1', 'same 1']);
});

test('a full disk, a damaged database and lost photos are noticed', async (t) => {
  const from = folder(t), dir = folder(t);
  createV010(from);
  const out = path.join(from, 'b.egbackup');
  const full = t.mock.method(fs, 'statfsSync', () => ({ bavail: 10, bsize: 1024 }));
  await assert.rejects(backupOf(from, out), /not enough free disk space/);
  full.mock.restore();
  const file = await backupOf(from, out);
  const again = t.mock.method(fs, 'statfsSync', () => ({ bavail: 10, bsize: 1024 }));
  await assert.rejects(prepareRestore({ dataDir: dir, file, passphrase: PASS }), /not enough free disk space/);
  again.mock.restore();
  assert.deepEqual(list(dir), []);

  // An index that does not match its table: SQLite opens it, only a check finds it.
  exec(from, `CREATE TABLE x (a); CREATE INDEX xi ON x (a); INSERT INTO x VALUES (1), (2); PRAGMA writable_schema = ON; UPDATE sqlite_schema SET rootpage = (SELECT rootpage FROM sqlite_schema WHERE name = 'samples_idx') WHERE name = 'xi'`);
  const bad = path.join(from, 'bad.egbackup');
  await writeBackupFile(bad, PASS, [{ name: DB, file: path.join(from, DB) }, { name: 'master.key', file: path.join(from, 'master.key') }], { created: 5, app: 'x', N });
  await assert.rejects(prepareRestore({ dataDir: dir, file: bad, passphrase: PASS }), /damaged/);

  const lost = folder(t);
  createV010(lost);
  exec(lost, "CREATE TABLE photos (id TEXT); INSERT INTO photos VALUES ('ph_there'), ('ph_lost')");
  fs.mkdirSync(path.join(lost, 'photos'));
  fs.writeFileSync(path.join(lost, 'photos/ph_there.jpg'), 'x');
  const { photos, missing } = await createBackup({ dataDir: lost, out: path.join(lost, 'b.egbackup'), passphrase: PASS, app: 'x', N });
  assert.deepEqual([photos, missing], [1, 1]);
});

test('a backup that does not fit is refused before anything changes', async (t) => {
  const from = folder(t), dir = folder(t);
  createV010(from);
  createV010(dir);
  const file = await backupOf(from, path.join(from, 'b.egbackup'));
  const key = fs.readFileSync(path.join(from, 'master.key'));
  const own = async (entries) => {
    const out = path.join(from, `${crypto.randomUUID()}.egbackup`);
    await writeBackupFile(out, PASS, entries, { created: 5, app: 'x', N });
    return out;
  };
  const db = { name: DB, file: path.join(from, DB) }, master = { name: 'master.key', data: key };
  const before = snapshot(dir);
  const refused = async (args, reason, what) => {
    await assert.rejects(prepareRestore({ dataDir: dir, passphrase: PASS, ...args }), reason, what);
    assert.deepEqual(snapshot(dir), before, 'nothing changed and nothing left behind');
    assert.equal(readyRestore(dir), null);
  };
  await refused({ file, passphrase: 'another passphrase 123' }, /passphrase is not right/);
  await refused({ file, masterKey: crypto.randomBytes(32) }, /EG_MASTER_KEY/);
  await refused({ file: await own([db]) }, /incomplete/);
  await refused({ file: await own([master]) }, /incomplete/);
  await refused({ file: await own([db, { name: 'master.key', data: Buffer.from(crypto.randomBytes(32).toString('hex')) }]) }, /does not belong/);
  await refused({ file: await own([{ name: DB, data: crypto.randomBytes(5000) }, master]) }, /not a database/);
  for (const name of ['../evil', 'photos/../../evil.jpg', '/evil', 'C:\\evil', 'photos/ph_a.jpg:stream', 'server/index.js', '']) await refused({ file: await own([db, master, { name, data: key }]) }, /does not know/, name);
  await refused({ file: await own([db, db, master]) }, /EEXIST/);
  for (const table of ['photos', 'photo_trash']) {
    exec(from, `CREATE TABLE ${table} (id TEXT); INSERT INTO ${table} VALUES ('../../victim')`);
    await refused({ file: await own([db, master]) }, /name the app never gives/, table);
    exec(from, `UPDATE ${table} SET id = 'ph_a.thumb'`);
    await refused({ file: await own([db, master]) }, /name the app never gives/, table);
    exec(from, `DROP TABLE ${table}`);
  }
  exec(from, 'PRAGMA user_version = 9999');
  await refused({ file: await backupOf(from, path.join(from, 'newer.egbackup')) }, /newer version/);
});

test('a damaged database can be replaced from a backup, and is kept as it was', async (t) => {
  const from = folder(t), dir = folder(t);
  createV010(from);
  const file = await backupOf(from, path.join(from, 'b.egbackup'));
  const junk = crypto.randomBytes(9000);
  fs.writeFileSync(path.join(dir, DB), junk);
  await assert.rejects(backupOf(dir, path.join(dir, 'x')), /master\.key/);
  fs.writeFileSync(path.join(dir, 'master.key'), fs.readFileSync(path.join(from, 'master.key')));
  await assert.rejects(backupOf(dir, path.join(dir, 'x')), /not a database/);
  assert.deepEqual(list(dir), [DB, 'master.key'], 'a failed backup leaves nothing behind');
  await restoreAtNextStart({ dataDir: dir, file, passphrase: PASS });
  const kept = finishRestore(dir);
  assert.deepEqual(fs.readFileSync(path.join(kept, DB)), junk);
  assert.equal(query(dir, "SELECT id FROM docs WHERE id = 'owner'").length, 1);
});

test('a prepared restore can be cancelled, and waits while a hub is running', async (t) => {
  const from = folder(t);
  createV010(from);
  const file = await backupOf(from, path.join(from, 'b.egbackup'));
  fs.rmSync(path.join(from, 'b.egbackup.partial'), { force: true });
  const { hub } = await Hub.claimed(t);
  await restoreAtNextStart({ dataDir: hub.dataDir, file, passphrase: PASS });
  assert.throws(() => finishRestore(hub.dataDir), /still running/);
  assert.ok(readyRestore(hub.dataDir), 'still waiting');
  assert.equal(list(hub.dataDir).some((f) => /^(before-)?restore-(in|out|\d)/.test(f)), false);
  await cancelRestore(hub.dataDir);
  await hub.restart();
  assert.equal((await hub.request('GET', '/api/state')).status, 200);
  assert.equal(list(hub.dataDir).some((f) => f.includes('restore')), false);
});

test('a cancelled restore is deleted at the next start of the hub if this one did not get that far', async (t) => {
  const from = folder(t), dir = folder(t);
  createV010(from);
  createV010(dir);
  const before = snapshot(dir);
  await restoreAtNextStart({ dataDir: dir, file: await backupOf(from, path.join(from, 'b.egbackup')), passphrase: PASS });
  const awake = setInterval(() => {}, 1000); // nothing else keeps this process going while the deletion is held up
  atEnd(t, () => clearInterval(awake));
  const rm = fs.promises.rm;
  let release;
  const held = new Promise((r) => { release = r; });
  t.mock.method(fs.promises, 'rm', async (p, o) => { if (!p.endsWith('.json')) await held; else await rm(p, o); }); // the hub is cut off before the folder is gone
  await cancelRestore(dir);
  let ended = false;
  const end = removalsEnded(60_000).then(() => (ended = true));
  await removalsEnded(20);
  assert.equal(ended, false, 'a stop waits for what is still being deleted');
  release();
  await end;
  t.mock.restoreAll();
  assert.equal(readyRestore(dir), null);
  assert.equal(list(dir).filter((f) => /^restore-hub-.*partial$/.test(f)).length, 1);
  await removeLeftovers(dir, { hubStarted: true });
  assert.deepEqual(snapshot(dir), before);
});

test('cleaning up never removes a restore that is wanted or being put in place', async (t) => {
  const dir = folder(t), wanted = ['restore-ready', 'restore-out-20260101T000000Z', 'restore-in-20260102T000000Z', 'before-restore-20260103T000000Z'];
  createV010(dir);
  for (const name of wanted) {
    fs.mkdirSync(path.join(dir, name));
    for (const f of ['info.json', DB, 'master.key']) fs.writeFileSync(path.join(dir, name, f), '{}');
  }
  const before = snapshot(dir);
  await removeLeftovers(dir, { hubStarted: true });
  assert.deepEqual(snapshot(dir), before);

  // What is left of a cancelled one is about to be deleted when the next one takes its place.
  const info = path.join(dir, 'restore-ready/info.json');
  for (const cleanUp of [() => removeLeftovers(dir, { hubStarted: true }), () => cancelRestore(dir)]) {
    for (const inUse of [false, true]) {
      fs.rmSync(info, { force: true });
      const rename = fs.renameSync;
      let first = true;
      t.mock.method(fs, 'renameSync', (a, b) => {
        if (first) fs.writeFileSync(info, '{}');
        if (first && inUse) { first = false; throw Object.assign(new Error('in use'), { code: 'EPERM' }); }
        first = false;
        rename(a, b);
      });
      await cleanUp();
      t.mock.restoreAll();
      assert.equal(first, false);
      assert.deepEqual(snapshot(dir), before);
    }
  }
  // One that cannot be read just now, as when a virus scanner holds it, may be wanted.
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (p, ...more) => { if (p === info) throw Object.assign(new Error('in use'), { code: 'EBUSY' }); return read(p, ...more); });
  await removeLeftovers(dir, { hubStarted: true });
  t.mock.restoreAll();
  assert.deepEqual(snapshot(dir), before);
  // Nor is anything ever deleted under the name that the next one gets.
  const rm = fs.promises.rm, deleted = [];
  t.mock.method(fs.promises, 'rm', (p, o) => { deleted.push(path.basename(p)); return rm(p, o); });
  await cancelRestore(dir);
  await cancelRestore(dir);
  await removeLeftovers(dir, { hubStarted: true });
  t.mock.restoreAll();
  assert.equal(list(dir).includes('restore-ready'), false);
  assert.deepEqual(deleted.filter((f) => !/^info\.json$|^restore-hub-[0-9a-f]{12}\.partial$/.test(f)), []);
});

/* ---------- a whole hub ---------- */

// A made-up JPEG: the right parts in the right order.
const part = (marker, ...body) => [0xff, marker, 0, body.length + 2, ...body];
const JPEG = Buffer.from([
  0xff, 0xd8, ...part(0xdb, ...Array(65).fill(1)), ...part(0xc0, 8, 0, 8, 0, 8, 1, 1, 0x11, 0), ...part(0xc4, 0, 1, ...Array(16).fill(0)),
  ...part(0xda, 1, 1, 0, 0, 63, 0), 0x12, 0xff, 0x00, 0x34, 0xff, 0xd9,
]).toString('base64');

/** A hub in use: a project on live hardware, readings, a plant with a photo, and an agent. */
async function inUse(t, env) {
  const { hub, owner } = await Hub.claimed(t, env);
  const project = await owner.project({ name: 'Rack' });
  const url = `/api/projects/${project.id}`;
  await owner.call('PATCH', url, { sim: false });
  const { channelDefs: channels } = (await owner.call('GET', url)).data.project;
  const sensor = channels.find((c) => c.kind === 'sensor' && c.type !== 'boolean');
  const node = await NodeClient.add(hub, owner, project.id);
  assert.equal((await node.sync({ values: { [sensor.key]: 6.25 } })).status, 200);
  const { batch } = (await owner.call('POST', `${url}/batches`, { plant: 'basil', name: 'First basil' })).data;
  const { photo } = (await owner.call('POST', `${url}/batches/${batch.id}/photos`, { image: JPEG, thumb: JPEG, note: 'day one' })).data;
  const { token } = await owner.token(['read']);
  return { hub, owner, project, url, sensor, node, batch, photo, token };
}
async function job(owner) {
  for (let i = 0; i < 400; i++) {
    const { data } = await owner.call('GET', '/api/backups');
    if (!data.job?.running) return data;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('the job did not end');
}
/** The hub is as it was when the backup was made. */
async function assertRestored({ hub, owner, url, sensor, node, batch, photo, token }) {
  assert.equal((await owner.call('GET', url)).status, 401, 'old sign-ins have ended');
  const signedIn = await owner.signIn(await hub.code());
  assert.deepEqual([signedIn.status, signedIn.data.status], [200, 'ok'], 'password, authenticator and trusted device are back');
  await owner.refresh();
  assert.deepEqual((await owner.call('GET', '/api/projects')).data.projects.map((p) => p.name), ['Rack']);
  assert.ok((await owner.call('GET', `${url}/history?channel=${sensor.key}&minutes=60`)).text.includes('6.25'), 'readings are back');
  assert.equal((await owner.call('GET', `${url}/batches/${batch.id}`)).data.photos[0].note, 'day one');
  const picture = await owner.call('GET', `${url}/photos/${photo.id}`);
  assert.deepEqual([picture.status, picture.headers['content-type']], [200, 'image/jpeg'], 'the photo is back');
  assert.equal((await owner.call('GET', `${url}/photos/${photo.id}/thumb`)).status, 200);
  assert.equal((await node.sync({ values: {} })).status, 200, 'the controller works without setting it up again');
  assert.equal((await hub.mcp(token, 'tools/list')).status, 401, 'agents have to be connected again');
  assert.ok((await owner.call('GET', '/api/security')).data.audit.some((a) => a.action === 'backup_restored'));
}

test('from the app: back up, change everything, restore the downloaded file, and all of it is back', async (t) => {
  const s = await inUse(t);
  const { hub, owner, url, photo } = s;
  const original = fs.readFileSync(path.join(hub.dataDir, `photos/${photo.id}.jpg`));

  assert.equal((await owner.call('POST', '/api/backups', { passphrase: 'short', password: PASSWORD })).status, 400);
  for (const password of [undefined, 'not the password', { toString: 1 }]) assert.equal((await owner.call('POST', '/api/backups', { passphrase: PASS, password })).data.error, 'bad_password', 'a fresh code alone is not enough');
  assert.equal((await owner.call('POST', '/api/backups', { passphrase: PASS, password: PASSWORD })).status, 202);
  const { backups: [backup], job: { error } } = await job(owner);
  assert.equal(error, undefined);
  const link = `/api/backups/${backup.id}/file`, allow = (password) => owner.call('POST', `/api/backups/${backup.id}/download`, { password });
  assert.equal((await owner.call('GET', link)).data.error, 'password_required');
  assert.equal((await allow('not the password')).status, 400);
  assert.equal((await owner.call('GET', link)).status, 403);
  assert.equal((await allow(PASSWORD)).status, 200);
  const file = await new Promise((resolve, reject) => {
    // Bytes, not text: the usual helper reads answers as UTF-8.
    fetch(`${hub.origin}/api/backups/${backup.id}/file`, { headers: { Cookie: owner.cookie } }).then(async (r) => resolve([r, Buffer.from(await r.arrayBuffer())]), reject);
  });
  assert.equal(file[0].headers.get('content-disposition'), `attachment; filename="${backup.name}"`);
  assert.equal(file[1].length, backup.bytes);
  for (const secret of ['Rack', 'operator', 'First basil', fs.readFileSync(path.join(hub.dataDir, 'master.key'), 'utf8').trim(), PASS]) assert.equal(file[1].includes(secret), false);

  // The owner signs in again, which gives the browser a new cookie.
  assert.equal((await owner.signIn(await hub.code())).data.status, 'ok');
  await owner.refresh();
  assert.equal((await owner.call('GET', link)).status, 403, 'the password counts for one sign-in');
  assert.equal((await allow(PASSWORD)).status, 200);
  fs.copyFileSync(path.join(hub.dataDir, 'backups', backup.name), path.join(hub.dataDir, 'backups/enriched-gravity-20200101T000000Z.egbackup'));
  assert.equal((await owner.call('GET', '/api/backups/20200101T000000Z/file')).data.error, 'password_required', 'for one backup');
  fs.rmSync(path.join(hub.dataDir, 'backups/enriched-gravity-20200101T000000Z.egbackup'));
  await hub.advance(6 * MINUTE);
  assert.equal((await owner.call('GET', link)).data.error, 'password_required', 'and for a few minutes');

  // Everything goes, including the backup on the hub itself.
  assert.equal((await owner.call('DELETE', url)).status, 200);
  await owner.project({ name: 'Made afterwards' });
  assert.equal((await owner.call('DELETE', `/api/backups/${backup.id}`)).status, 200);
  assert.deepEqual((await owner.call('GET', '/api/backups')).data.backups, []);

  const send = (at, data) => owner.call('POST', '/api/restore/upload', { at, data: data.toString('base64') });
  assert.equal((await owner.call('POST', '/api/restore', { passphrase: PASS, password: PASSWORD })).data.error, 'no_upload');
  const half = Math.floor(file[1].length / 2);
  assert.equal((await send(0, file[1].subarray(0, half))).data.size, half);
  assert.equal((await send(half + 1, file[1].subarray(half + 1))).status, 409, 'a gap');
  assert.equal((await send(half, file[1].subarray(half))).data.size, file[1].length);

  await owner.call('POST', '/api/restore', { passphrase: 'not the passphrase', password: PASSWORD });
  const wrong = await job(owner);
  assert.match(wrong.job.error, /passphrase is not right/);
  assert.equal(wrong.ready, null);
  assert.equal((await owner.call('POST', '/api/restore', { passphrase: PASS, password: PASSWORD })).status, 202, 'without sending the file again');
  const { ready } = await job(owner);
  assert.deepEqual([ready.username, ready.photos], ['operator', 1]);
  assert.equal((await owner.call('GET', '/api/projects')).data.projects[0].name, 'Made afterwards', 'nothing changes before the restart');

  await hub.restart();
  assert.match(hub.log, /a backup was restored/);
  await assertRestored(s);
  assert.deepEqual(fs.readFileSync(path.join(hub.dataDir, `photos/${photo.id}.jpg`)), original);
  const before = list(hub.dataDir).find((f) => f.startsWith('before-restore-'));
  assert.match(query(path.join(hub.dataDir, before), "SELECT data FROM docs WHERE col = 'projects'")[0].data, /Made afterwards/, 'the newer data is kept');
  assert.equal(hub.log.includes(PASS), false);
  await hub.stop();
  assert.equal(Object.keys(snapshot(hub.dataDir)).some((f) => fs.readFileSync(path.join(hub.dataDir, f)).includes(PASS)), false, 'the passphrase is written down nowhere');
});

test('from the app: a prepared restore can be cancelled, and is forgotten after an hour', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  await owner.call('POST', '/api/backups', { passphrase: PASS, password: PASSWORD });
  const { backups: [{ id }] } = await job(owner);
  assert.equal((await owner.call('POST', '/api/restore', { passphrase: PASS, backup: id })).data.error, 'bad_password');
  assert.equal((await owner.call('POST', '/api/restore', { passphrase: PASS, password: PASSWORD, backup: id })).status, 202);
  assert.ok((await job(owner)).ready);
  assert.equal((await owner.call('DELETE', '/api/restore')).status, 200);
  assert.equal((await owner.call('GET', '/api/backups')).data.ready, null);
  for (const bad of ['../../master', `${id}/../x`, 'x', '__proto__']) assert.equal((await owner.call('POST', '/api/restore', { passphrase: PASS, password: PASSWORD, backup: bad })).status, 404, bad);
  await owner.call('POST', '/api/restore', { passphrase: PASS, password: PASSWORD, backup: id });
  assert.ok((await job(owner)).ready);
  await hub.advance(61 * MINUTE);
  for (let i = 0; i < 100 && readyRestore(hub.dataDir); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(readyRestore(hub.dataDir), null);
  await owner.stepUp();
  const tries = await Promise.all(Array.from({ length: 12 }, () => owner.call('POST', '/api/restore', { passphrase: 'a guess at the passphrase', password: PASSWORD })));
  assert.ok(tries.some((r) => r.status === 429), 'guessing is slowed down');
  await job(owner);
  await hub.restart();
  const left = () => list(hub.dataDir).filter((f) => f.includes('restore'));
  for (let i = 0; i < 100 && left().length; i++) await new Promise((r) => setTimeout(r, 100)); // the clean-up runs beside the first requests
  assert.deepEqual(left(), []);
});

test('from the app: while a restore is being cancelled no other one begins, and a stop of the hub waits for it', async (t) => {
  // Deleting takes 1.5 seconds, as with many photos or a virus scanner.
  const slow = "import fs from 'node:fs'; const rm = fs.promises.rm; fs.promises.rm = (p, o) => (/info\\.json$|restore-hub/.test(p) ? new Promise((r) => setTimeout(r, 1500)).then(() => rm(p, o)) : rm(p, o));";
  const { hub, owner } = await Hub.claimed(t, { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(slow)}` });
  await owner.call('POST', '/api/backups', { passphrase: PASS, password: PASSWORD });
  const { backups: [{ id }] } = await job(owner);
  const prepare = () => owner.call('POST', '/api/restore', { passphrase: PASS, password: PASSWORD, backup: id });
  assert.equal((await prepare()).status, 202);
  assert.ok((await job(owner)).ready);
  const cancelled = owner.call('DELETE', '/api/restore');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await prepare()).data.error, 'busy');
  assert.equal((await cancelled).status, 200);
  assert.equal(await hub.stopCleanly(), 0);
  assert.deepEqual(list(hub.dataDir).filter((f) => f.includes('restore')), []);
});

const cli = (args, env) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'tools/backup.js'), ...args], { env: cleanEnv({ EG_BACKUP_PASSPHRASE: PASS, EG_SCRYPT_N: String(N), ...env }), cwd: env.EG_DATA_DIR, encoding: 'utf8', timeout: 60_000 });

test('from the command line: back up a running hub, and restore it on another computer', async (t) => {
  const computer = folder(t); // before the hub, so that it is deleted after the hub has stopped
  const s = await inUse(t);
  const { hub } = s;
  const usb = folder(t);
  const weak = cli(['backup', usb], { EG_DATA_DIR: hub.dataDir, EG_BACKUP_PASSPHRASE: 'short' });
  assert.deepEqual([weak.status, list(usb).length], [1, 0]);
  const made = cli(['backup', usb], { EG_DATA_DIR: hub.dataDir });
  assert.equal(made.status, 0, made.stderr);
  assert.match(made.stdout, /1 photo\)/);
  const file = path.join(usb, list(usb)[0]);
  assert.equal((await readHeader(file)).N, COST, 'a backup can be attacked anywhere, so it never gets the quick setting of these tests');

  const running = cli(['restore', file], { EG_DATA_DIR: hub.dataDir });
  assert.equal(running.status, 1);
  assert.match(running.stderr, /still running/);
  assert.equal((await hub.request('GET', '/api/state')).status, 200, 'and it was not disturbed');
  assert.equal(readyRestore(hub.dataDir), null);

  await hub.stop();
  const other = hub.dataDir;
  hub.dataDir = path.join(computer, 'data'); // the new computer: no data folder yet
  fs.mkdirSync(hub.dataDir);
  const restored = cli(['restore', file], { EG_DATA_DIR: hub.dataDir });
  assert.equal(restored.status, 0, restored.stderr);
  if (process.platform !== 'win32') for (const f of ['master.key', DB]) assert.equal(fs.statSync(path.join(hub.dataDir, f)).mode & 0o777, 0o600);
  atEnd(t, () => removeDir(other));
  await hub.boot();
  await assertRestored(s);
  assert.equal(cli(['restore', '--undo'], { EG_DATA_DIR: hub.dataDir }).status, 1, 'there was nothing before');

  // Restore over data in use, then undo: exactly what a person does who picked the wrong backup.
  await s.owner.project({ name: 'Since then' });
  await hub.stop();
  assert.equal(cli(['restore', file], { EG_DATA_DIR: hub.dataDir }).status, 0);
  await hub.boot();
  await s.owner.signIn(await hub.code());
  await s.owner.refresh();
  for (let i = 0; i < 8; i++) await s.owner.project({ name: `Later ${i}` });
  await hub.stop();
  const undone = cli(['restore', '--undo'], { EG_DATA_DIR: hub.dataDir });
  assert.equal(undone.status, 0, undone.stderr);
  await hub.boot();
  await s.owner.signIn(await hub.code());
  assert.deepEqual((await s.owner.call('GET', '/api/projects')).data.projects.map((p) => p.name).sort(), ['Rack', 'Since then']);
});

test('the command line only says "Restored" when it is true, also when a hub starts at the same moment', async (t) => {
  const from = folder(t), dir = folder(t), out = path.join(folder(t), 'other.txt');
  createV010(from);
  createV010(dir);
  const file = await backupOf(from, path.join(from, 'b.egbackup'));
  exec(dir, "UPDATE docs SET data = json_set(data, '$.mark', 'current') WHERE id = 'owner'");
  const mark = (where) => JSON.parse(query(where, "SELECT data FROM docs WHERE id = 'owner'")[0].data).mark;
  // As soon as the backup is ready to be put in place, something else happens.
  const meanwhile = (code) => ({ NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(`import fs from 'node:fs'; import { spawn } from 'node:child_process';
    const { renameSync } = fs; fs.renameSync = (a, b) => { renameSync(a, b); if (b.endsWith('restore-ready')) { fs.renameSync = renameSync; delete process.env.NODE_OPTIONS; ${code} } };`)}` });

  const ready = JSON.stringify(path.join(dir, 'restore-ready'));
  const gone = cli(['restore', file], { EG_DATA_DIR: dir, ...meanwhile(`fs.rmSync(${ready}, { recursive: true, maxRetries: 20, retryDelay: 100 });`) });
  assert.equal(gone.status, 1);
  assert.match(gone.stderr, /was not restored.*Another program removed it/);
  assert.doesNotMatch(gone.stdout, /Restored|Start the hub/);
  assert.equal(mark(dir), 'current');
  assert.deepEqual(list(dir).filter((f) => f.includes('restore')), []);

  // What a hub does first when it starts. It has to wait, and finds nothing left to do.
  const hub = `import fs from 'node:fs'; import { finishRestore } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'server/backup.js')).href)}; let r; try { r = finishRestore(${JSON.stringify(dir)}); } catch (e) { r = e.message; } fs.writeFileSync(${JSON.stringify(out)}, String(r));`;
  const args = JSON.stringify(['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', hub]);
  const done = cli(['restore', file], { EG_DATA_DIR: dir, ...meanwhile(`spawn(process.execPath, ${args}, { stdio: 'ignore', detached: true, windowsHide: true }).unref(); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);`) });
  assert.equal(done.status, 0, done.stderr);
  for (let i = 0; i < 200 && !(fs.existsSync(out) && fs.readFileSync(out, 'utf8')); i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(fs.readFileSync(out, 'utf8'), 'null');
  const kept = list(dir).filter((f) => f.startsWith('before-restore-'));
  assert.equal(kept.length, 1);
  assert.match(done.stdout, /Restored into/);
  assert.ok(done.stdout.includes(kept[0]), 'it says where the data from before is');
  assert.deepEqual([mark(dir), mark(path.join(dir, kept[0]))], [undefined, 'current']);
});

test('restoring from the command line takes the place of a restore that is waiting, but not of an interrupted one', async (t) => {
  const [a, b, dir] = [folder(t), folder(t), folder(t)];
  for (const d of [a, b, dir]) createV010(d);
  const name = (d, value) => exec(d, `UPDATE docs SET data = json_set(data, '$.mark', '${value}') WHERE id = 'owner'`);
  const mark = () => JSON.parse(query(dir, "SELECT data FROM docs WHERE id = 'owner'")[0].data).mark;
  name(a, 'a');
  name(b, 'b');
  await restoreAtNextStart({ dataDir: dir, file: await backupOf(a, path.join(a, 'a.egbackup')), passphrase: PASS });
  const file = await backupOf(b, path.join(b, 'b.egbackup'));
  assert.equal(cli(['restore', file], { EG_DATA_DIR: dir }).status, 0);
  assert.equal(mark(), 'b');
  assert.equal(finishRestore(dir), null, 'the one that was waiting does not come later');
  await removeLeftovers(dir, { hubStarted: true });
  assert.deepEqual(list(dir).filter((f) => f.startsWith('restore')), []);

  // Whoever cleans up at that moment leaves everything alone, also what looks cancelled.
  const lockFile = path.join(dir, LOCK), lock = new DatabaseSync(lockFile);
  lock.exec('BEGIN EXCLUSIVE');
  fs.mkdirSync(path.join(dir, 'restore-ready'));
  await removeLeftovers(dir, { hubStarted: true });
  assert.ok(fs.existsSync(path.join(dir, 'restore-ready')));
  const next = new DatabaseSync(lockFile);
  assert.throws(() => next.exec('BEGIN EXCLUSIVE'), /locked/, 'who comes next still has to wait');
  next.close();
  lock.close();
  await removeLeftovers(dir, { hubStarted: true });
  assert.deepEqual(list(dir).filter((f) => f.startsWith('restore')), []);
  assert.equal(fs.statSync(lockFile).size, 0, 'it is still there, because somebody may be waiting for it');

  // What it says is also true when it cannot restore, and one that was waiting is gone.
  await restoreAtNextStart({ dataDir: dir, file, passphrase: PASS });
  let prepared = await prepareRestore({ dataDir: dir, file, passphrase: PASS });
  t.mock.method(fs, 'renameSync', ((real) => (from, to) => {
    if (path.basename(from) === DB) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
    return real(from, to);
  })(fs.renameSync));
  assert.throws(() => restoreNow(dir, prepared), /nothing else was changed.*EXDEV\. The restore that was waiting before is cancelled\./);
  t.mock.restoreAll();
  assert.equal(readyRestore(dir), null);
  await restoreAtNextStart({ dataDir: dir, file, passphrase: PASS });
  prepared = await prepareRestore({ dataDir: dir, file, passphrase: PASS });
  t.mock.method(fs, 'rmSync', () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); });
  assert.throws(() => restoreNow(dir, prepared), (e) => /was not restored.*still waiting/.test(e.message) && !/cancelled/.test(e.message));
  t.mock.restoreAll();
  assert.ok(readyRestore(dir));
  await cancelRestore(dir);
  fs.writeFileSync(lockFile, 'not a lock '.repeat(100));
  assert.throws(() => restoreNow(dir, prepared), /restore\.lock cannot be locked.*delete that file/);
  fs.rmSync(lockFile);

  const other = path.join(dir, 'restore-out-20260101T000000Z');
  fs.mkdirSync(other);
  assert.throws(() => restoreNow(dir, prepared), /was not restored.*interrupted/);
  assert.ok(fs.existsSync(path.join(prepared.folder, DB)) && fs.existsSync(other));
});

test('a hub does not run on data that a restore put in place while it was starting', async (t) => {
  // As soon as the hub has read its key, a restore puts other data there. It has another key.
  const other = folder(t);
  createV010(other);
  fs.writeFileSync(path.join(other, 'master.key'), `${'cd'.repeat(32)}\n`);
  const port = String(await freePort());
  const boot = (dir, env = {}) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', `data:text/javascript,${encodeURIComponent(`import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
    const { readFileSync } = fs, dir = ${JSON.stringify(dir)}, from = ${JSON.stringify(other)};
    fs.readFileSync = (file, ...more) => { const out = readFileSync(file, ...more); if (String(file).endsWith('master.key')) { fs.readFileSync = readFileSync; for (const f of ['enriched-gravity.db', 'enriched-gravity.db-wal', 'enriched-gravity.db-shm', 'master.key']) { fs.rmSync(dir + '/' + f, { force: true }); if (fs.existsSync(from + '/' + f)) fs.copyFileSync(from + '/' + f, dir + '/' + f); } } return out; };
    syncBuiltinESMExports();`)}`, path.join(ROOT, 'server/index.js')], { env: cleanEnv({ EG_DATA_DIR: dir, EG_PORT: port, ...env }), encoding: 'utf8', timeout: 30_000 });

  const { hub } = await Hub.claimed(t);
  await hub.stop();
  fs.rmSync(path.join(hub.dataDir, 'last-used')); // a restore removes it, too
  const run = boot(hub.dataDir);
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout + run.stderr, /Other data was put in place while the hub was starting/);
  assert.doesNotMatch(run.stdout + run.stderr, /listening/);
  assert.deepEqual(snapshot(hub.dataDir), snapshot(other), 'it did not write anything');
  await hub.boot(); // starting it once more is all it takes
  assert.equal((await hub.request('GET', '/api/state')).status, 200);
  // The same key, written by hand in another way.
  await hub.restart(() => fs.writeFileSync(path.join(hub.dataDir, 'master.key'), `${'CD'.repeat(32)} my key\r\n`));
  await hub.stop();

  // Interrupted in the middle: the hub must not begin an empty database there.
  const half = folder(t);
  assert.equal(withoutRestore(half, null, () => 'done'), 'done');
  fs.writeFileSync(path.join(half, LOCK), 'not a lock '.repeat(100)); // no reason not to start
  assert.equal(withoutRestore(half, null, () => 'done'), 'done');
  fs.rmSync(path.join(half, LOCK));
  fs.mkdirSync(path.join(half, 'restore-out-20260101T000000Z'));
  assert.throws(() => withoutRestore(half, null, () => assert.fail('not reached')), /Other data was put in place/);
});

test('a hub with a key of its own from outside starts as before', async (t) => {
  const hub = await Hub.start(t, { EG_MASTER_KEY: 'ab'.repeat(32) });
  await hub.restart();
  assert.equal(fs.existsSync(path.join(hub.dataDir, 'master.key')), false);
  fs.writeFileSync(path.join(hub.dataDir, 'master.key'), `${'cd'.repeat(32)}\n`); // an old one that was left there
  await hub.restart();
});

test('the command line changes nothing without a yes, whatever happens at the question', async (t) => {
  const from = folder(t);
  createV010(from);
  const file = await backupOf(from, path.join(from, 'b.egbackup'));
  const { hub } = await Hub.claimed(t);
  await hub.stop();
  const before = query(hub.dataDir, 'SELECT * FROM docs ORDER BY col, id');
  // The program believes it is in a terminal, and is asked for a yes.
  const start = () => {
    const p = endWith(t, spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', "process.stdin.isTTY = true; process.argv.splice(1, 0, 'x'); await import('./tools/backup.js')", 'restore', file], { cwd: ROOT, env: cleanEnv({ EG_BACKUP_PASSPHRASE: PASS, EG_DATA_DIR: hub.dataDir }) }));
    let text = '';
    const asked = new Promise((resolve) => {
      for (const s of [p.stdout, p.stderr]) s.on('data', (c) => /\[y\/N\]/.test(text += c) && resolve());
    });
    return { p, asked, ended: once(p, 'close').then(() => text) };
  };
  const no = start();
  await no.asked;
  no.p.stdin.end('n\n');
  assert.match(await no.ended, /Nothing was changed/);
  assert.deepEqual(query(hub.dataDir, 'SELECT * FROM docs ORDER BY col, id'), before);
  assert.deepEqual(list(hub.dataDir).filter((f) => !f.startsWith(DB)), ['last-used', 'master.key']);

  const late = start();
  await late.asked;
  await hub.boot(); // by a service manager, say
  assert.doesNotMatch(hub.log, /restored/);
  late.p.stdin.end('y\n');
  assert.match(await late.ended, /still running/);
  await hub.stop();

  const killed = start();
  await killed.asked;
  killed.p.kill('SIGKILL');
  await killed.ended;
  await hub.boot();
  assert.doesNotMatch(hub.log, /restored/);
  assert.equal(list(hub.dataDir).some((f) => /^before-restore|^restore-(ready|in-|out-)/.test(f)), false);
});

test('a hub whose master key comes from EG_MASTER_KEY can be backed up and restored', async (t) => {
  const EG_MASTER_KEY = crypto.randomBytes(32).toString('hex');
  const { hub, owner } = await Hub.claimed(t, { EG_MASTER_KEY });
  await owner.call('POST', '/api/backups', { passphrase: PASS, password: PASSWORD });
  const { backups: [{ id, name }], job: { error } } = await job(owner);
  assert.equal(error, undefined);
  await owner.call('POST', '/api/restore', { passphrase: PASS, password: PASSWORD, backup: id });
  assert.ok((await job(owner)).ready);
  await hub.restart();
  assert.equal((await owner.signIn(await hub.code())).status, 200);
  assert.equal(fs.existsSync(path.join(hub.dataDir, 'master.key')), false, 'that key stays off this disk');
  // Prepared, then started with another key, or with none: the restore is dropped, the data stays.
  await owner.refresh();
  await owner.call('POST', '/api/restore', { passphrase: PASS, password: PASSWORD, backup: id });
  assert.ok((await job(owner)).ready);
  await hub.stop();
  assert.throws(() => finishRestore(hub.dataDir, crypto.randomBytes(32)), /nothing was changed.*EG_MASTER_KEY/);
  assert.equal(readyRestore(hub.dataDir), null);
  hub.env = {};
  await assert.rejects(hub.boot(), /key of this data is missing/);
  // Elsewhere, without the setting, the key in the backup is used.
  await hub.stop();
  const file = path.join(folder(t), name);
  fs.copyFileSync(path.join(hub.dataDir, 'backups', name), file);
  const dir = folder(t);
  assert.match(cli(['restore', file], { EG_DATA_DIR: dir, EG_MASTER_KEY: 'ab'.repeat(32) }).stderr, /EG_MASTER_KEY/);
  assert.equal(cli(['restore', file], { EG_DATA_DIR: dir }).status, 0);
  assert.equal(fs.readFileSync(path.join(dir, 'master.key'), 'utf8').trim(), EG_MASTER_KEY);
});

test('a backup of an older version is upgraded when it is restored', async (t) => {
  const from = folder(t);
  createV010(from);
  const file = await backupOf(from, path.join(from, 'b.egbackup'));
  const hub = await Hub.start(t);
  await hub.restart(() => assert.equal(cli(['restore', file], { EG_DATA_DIR: hub.dataDir }).status, 0));
  assert.match(hub.log, /database upgraded from version 0/);
  assert.equal(fs.existsSync(path.join(hub.dataDir, 'setup-token.txt')), false, 'nobody else can claim it');
});

test('nothing in the data folder is unknown to the backup', async (t) => {
  const { hub } = await inUse(t);
  // When this fails: something new is kept in the data folder. Decide in server/backup.js whether a
  // backup has to hold it and a restore has to move it (LIVE, PHOTO and createBackup), then add it here.
  const known = [DB, `${DB}-shm`, `${DB}-wal`, 'backups', 'last-used', 'master.key', 'notified', 'photos'];
  assert.deepEqual(list(hub.dataDir).filter((f) => !known.includes(f)), []);
});
