// SPDX-License-Identifier: AGPL-3.0-or-later
// Backups: a restore brings everything back, from the app and from the command line, a damaged or
// foreign file is refused, and the data that was there is never lost, whatever goes wrong.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hub, NodeClient, PASSWORD, ROOT, cleanEnv, tempDir, removeDir } from './support/hub.js';
import { createV010 } from './fixtures/v0.1.0.js';
import { readBackupFile, writeBackupFile } from '../server/backup-file.js';
import { cancelRestore, createBackup, finishRestore, prepareRestore, readyRestore } from '../server/backup.js';

const PASS = 'purple tractor seventeen lamps';
const N = 1024; // quick to compute; the hub uses a slow one
const DB = 'enriched-gravity.db';
const folder = (t) => {
  const dir = tempDir();
  t.after(() => removeDir(dir));
  return dir;
};
const list = (dir) => fs.readdirSync(dir).sort();
/** Every file in a folder with its content. */
const snapshot = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true }).sort().filter((f) => fs.statSync(path.join(dir, f)).isFile()).map((f) => [f.replaceAll('\\', '/'), crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex')]));
const query = (dir, sql) => {
  const db = new DatabaseSync(path.join(dir, DB));
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
};
const exec = (dir, sql) => {
  const db = new DatabaseSync(path.join(dir, DB));
  db.exec(sql);
  db.close();
};
const backupOf = async (dataDir, out, more) => {
  await createBackup({ dataDir, out, passphrase: PASS, app: 'test', N, ...more });
  return out;
};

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
    await prepareRestore({ dataDir: dir, file, passphrase: PASS });
    return dir;
  };
  const owner = (dir) => query(dir, "SELECT data FROM docs WHERE id = 'owner'")[0].data;
  const rename = fs.renameSync;
  let interrupted = 0;
  for (let stopAt = 1; ; stopAt++) {
    const dir = await setUp();
    const current = { owner: owner(dir), key: fs.readFileSync(path.join(dir, 'master.key'), 'utf8') };
    let calls = 0;
    const m = t.mock.method(fs, 'renameSync', (...a) => {
      if (++calls === stopAt) throw new Error('power cut');
      return rename(...a);
    });
    let done = false;
    try {
      finishRestore(dir);
      done = true;
    } catch (e) {
      assert.equal(e.message, 'power cut');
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
  assert.ok(interrupted >= 8, `${interrupted} places`);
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
  await prepareRestore({ dataDir: dir, file, passphrase: PASS });
  assert.deepEqual(fs.readFileSync(path.join(finishRestore(dir), DB)), junk);
  assert.equal(query(dir, "SELECT id FROM docs WHERE id = 'owner'").length, 1);
});

test('a prepared restore can be cancelled, and waits while a hub is running', async (t) => {
  const from = folder(t);
  createV010(from);
  const file = await backupOf(from, path.join(from, 'b.egbackup'));
  fs.rmSync(path.join(from, 'b.egbackup.partial'), { force: true });
  const { hub } = await Hub.claimed(t);
  await prepareRestore({ dataDir: hub.dataDir, file, passphrase: PASS });
  assert.throws(() => finishRestore(hub.dataDir), /still running/);
  assert.ok(readyRestore(hub.dataDir), 'still waiting');
  assert.equal(list(hub.dataDir).some((f) => /^(before-)?restore-(in|out|\d)/.test(f)), false);
  cancelRestore(hub.dataDir);
  await hub.restart();
  assert.equal((await hub.request('GET', '/api/state')).status, 200);
  assert.equal(list(hub.dataDir).some((f) => f.includes('restore')), false);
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

  assert.equal((await owner.call('POST', '/api/backups', { passphrase: 'short' })).status, 400);
  assert.equal((await owner.call('POST', '/api/backups', { passphrase: PASS })).status, 202);
  const { backups: [backup], job: { error } } = await job(owner);
  assert.equal(error, undefined);
  const file = await new Promise((resolve, reject) => {
    // Bytes, not text: the usual helper reads answers as UTF-8.
    fetch(`${hub.origin}/api/backups/${backup.id}/file`, { headers: { Cookie: owner.cookie } }).then(async (r) => resolve([r, Buffer.from(await r.arrayBuffer())]), reject);
  });
  assert.equal(file[0].headers.get('content-disposition'), `attachment; filename="${backup.name}"`);
  assert.equal(file[1].length, backup.bytes);
  for (const secret of ['Rack', 'grower', 'First basil', fs.readFileSync(path.join(hub.dataDir, 'master.key'), 'utf8').trim(), PASS]) assert.equal(file[1].includes(secret), false);

  // Everything goes, including the backup on the hub itself.
  assert.equal((await owner.call('DELETE', url)).status, 200);
  await owner.project({ name: 'Made afterwards' });
  assert.equal((await owner.call('DELETE', `/api/backups/${backup.id}`)).status, 200);
  assert.deepEqual((await owner.call('GET', '/api/backups')).data.backups, []);

  const send = (at, data) => owner.call('POST', '/api/restore/upload', { at, data: data.toString('base64') });
  assert.equal((await owner.call('POST', '/api/restore', { passphrase: PASS })).data.error, 'no_upload');
  const half = Math.floor(file[1].length / 2);
  assert.equal((await send(0, file[1].subarray(0, half))).data.size, half);
  assert.equal((await send(half + 1, file[1].subarray(half + 1))).status, 409, 'a gap');
  assert.equal((await send(half, file[1].subarray(half))).data.size, file[1].length);

  await owner.call('POST', '/api/restore', { passphrase: 'not the passphrase' });
  const wrong = await job(owner);
  assert.match(wrong.job.error, /passphrase is not right/);
  assert.equal(wrong.ready, null);
  assert.equal((await owner.call('POST', '/api/restore', { passphrase: PASS })).status, 202, 'without sending the file again');
  const { ready } = await job(owner);
  assert.deepEqual([ready.username, ready.photos], ['grower', 1]);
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

test('from the app: a prepared restore can be cancelled, and only a real backup is taken', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  await owner.call('POST', '/api/backups', { passphrase: PASS });
  const { backups: [{ id }] } = await job(owner);
  assert.equal((await owner.call('POST', '/api/restore', { passphrase: PASS, backup: id })).status, 202);
  assert.ok((await job(owner)).ready);
  assert.equal((await owner.call('DELETE', '/api/restore')).status, 200);
  assert.equal((await owner.call('GET', '/api/backups')).data.ready, null);
  for (const bad of ['../../master', `${id}/../x`, 'x', '__proto__']) assert.equal((await owner.call('POST', '/api/restore', { passphrase: PASS, backup: bad })).status, 404, bad);
  await hub.restart();
  assert.equal(list(hub.dataDir).some((f) => f.includes('restore')), false);
});

const cli = (args, env) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'tools/backup.js'), ...args], { env: cleanEnv({ EG_BACKUP_PASSPHRASE: PASS, EG_SCRYPT_N: String(N), ...env }), cwd: env.EG_DATA_DIR, encoding: 'utf8', timeout: 60_000 });

test('from the command line: back up a running hub, and restore it on another computer', async (t) => {
  const s = await inUse(t);
  const { hub } = s;
  const usb = folder(t);
  const weak = cli(['backup', usb], { EG_DATA_DIR: hub.dataDir, EG_BACKUP_PASSPHRASE: 'short' });
  assert.deepEqual([weak.status, list(usb).length], [1, 0]);
  const made = cli(['backup', usb], { EG_DATA_DIR: hub.dataDir });
  assert.equal(made.status, 0, made.stderr);
  assert.match(made.stdout, /1 photo\)/);
  const file = path.join(usb, list(usb)[0]);

  const running = cli(['restore', file], { EG_DATA_DIR: hub.dataDir });
  assert.equal(running.status, 1);
  assert.match(running.stderr, /still running/);
  assert.equal((await hub.request('GET', '/api/state')).status, 200, 'and it was not disturbed');
  assert.equal(readyRestore(hub.dataDir), null);

  await hub.stop();
  const other = hub.dataDir;
  hub.dataDir = path.join(folder(t), 'data'); // the new computer: no data folder yet
  fs.mkdirSync(hub.dataDir);
  const restored = cli(['restore', file], { EG_DATA_DIR: hub.dataDir });
  assert.equal(restored.status, 0, restored.stderr);
  if (process.platform !== 'win32') for (const f of ['master.key', DB]) assert.equal(fs.statSync(path.join(hub.dataDir, f)).mode & 0o777, 0o600);
  t.after(() => removeDir(other));
  await hub.boot();
  await assertRestored(s);
});

test('a hub whose master key comes from EG_MASTER_KEY can be backed up and restored', async (t) => {
  const EG_MASTER_KEY = crypto.randomBytes(32).toString('hex');
  const { hub, owner } = await Hub.claimed(t, { EG_MASTER_KEY });
  await owner.call('POST', '/api/backups', { passphrase: PASS });
  const { backups: [{ id, name }], job: { error } } = await job(owner);
  assert.equal(error, undefined);
  await owner.call('POST', '/api/restore', { passphrase: PASS, backup: id });
  assert.ok((await job(owner)).ready);
  await hub.restart();
  assert.equal((await owner.signIn(await hub.code())).status, 200);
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
  const known = [DB, `${DB}-shm`, `${DB}-wal`, 'backups', 'master.key', 'photos'];
  assert.deepEqual(list(hub.dataDir).filter((f) => !known.includes(f)), []);
});
