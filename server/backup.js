// SPDX-License-Identifier: AGPL-3.0-or-later
// Backup and restore of a data folder. Nothing here imports config.js or store.js: the command
// line uses it without a hub, and config.js uses finishRestore() before the database is opened.
//
// A restore has two steps. prepareRestore() unpacks and checks the backup in a folder of its own,
// beside the current data. finishRestore() then swaps the two by renaming, with no hub running.
// The data that was there is moved to a before-restore-... folder, whole, and never deleted.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { BackupError, readBackupFile, writeBackupFile } from './backup-file.js';
import { MIGRATIONS } from './migrations.js';

export { BackupError };

const DB = 'enriched-gravity.db';
const PHOTO = /^photos\/ph_[A-Za-z0-9_-]{1,60}(\.thumb)?\.jpg$/;
/** Everything that belongs to the data. Something new in the data folder has to be added here. */
const LIVE = [DB, `${DB}-wal`, `${DB}-shm`, `${DB}-journal`, 'master.key', 'photos', 'setup-token.txt'];
const READY = 'restore-ready';
const KEEP_FREE = 100 * 1024 * 1024; // a full disk would stop the hub

export const backupName = (id) => `enriched-gravity-${id}.egbackup`;
export const newId = () => new Date().toISOString().replace(/[-:]|\.\d+/g, ''); // 20261223T010203Z

const remove = (p) => fs.rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
const tryRemove = (p) => {
  try {
    remove(p);
  } catch {
    /* in use: removeLeftovers() gets it later */
  }
};
/** Rename. On Windows a virus scanner may hold a file for a moment, so try for up to two seconds. */
function rename(from, to) {
  for (let tries = 20; ; tries--) {
    try {
      return fs.renameSync(from, to);
    } catch (e) {
      if (!tries || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}
const scratch = (dataDir, what) => path.join(dataDir, `${what}-${crypto.randomBytes(6).toString('hex')}.partial`);

/** Work that a stop or a power cut interrupted. A day old, because another program may be at work. */
export function removeLeftovers(dataDir) {
  for (const dir of [dataDir, path.join(dataDir, 'backups')]) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!/^(backup|restore|upload)-[0-9a-f]{12}\.partial$|\.egbackup\.partial$/.test(name)) continue;
      const age = Date.now() - (fs.statSync(path.join(dir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0);
      if (Math.abs(age) > 86_400_000) tryRemove(path.join(dir, name));
    }
  }
}

function needRoom(dir, bytes) {
  const disk = fs.statfsSync(dir);
  if (disk.bavail * disk.bsize - bytes < KEEP_FREE) throw new BackupError(`There is not enough free disk space in ${dir}. This needs about ${Math.ceil((bytes + KEEP_FREE) / 1e6)} MB.`);
}

/** Keep finished work through a power cut. Folders cannot be opened for this on Windows. */
function syncDir(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    /* not possible here */
  }
}

/** Check that a database is whole and that this key opens it. Returns the owner's name. */
function checkDatabase(db, key) {
  const { quick_check: found } = db.prepare('PRAGMA quick_check(1)').get();
  if (found !== 'ok') throw new BackupError(`The database is damaged (${found}).`);
  const row = db.prepare("SELECT data FROM docs WHERE col = 'meta' AND id = 'owner'").get();
  if (!row) throw new BackupError('There is no owner account in this data yet, so there is nothing to back up.');
  const owner = JSON.parse(row.data);
  try {
    // The same as unseal() in security.js, which only knows the key of the running hub.
    const raw = Buffer.from(owner.totp, 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12), { authTagLength: 16 });
    d.setAAD(Buffer.from('totp'));
    d.setAuthTag(raw.subarray(12, 28));
    d.update(raw.subarray(28));
    d.final();
  } catch {
    throw new BackupError('The master key does not belong to this database.');
  }
  return owner.username;
}

/* ---------- backup ---------- */

/**
 * Save everything in `dataDir` to the new file `out`. The hub may be running.
 * @param masterKey 32 bytes, when it is not in the data folder (EG_MASTER_KEY)
 * @returns {{ bytes: number, photos: number, missing: number }}
 */
export async function createBackup({ dataDir, out, passphrase, masterKey, app, N }) {
  const source = path.join(dataDir, DB);
  if (!fs.existsSync(source)) throw new BackupError(`There is no database in ${dataDir}.`);
  if (fs.existsSync(out)) throw new BackupError(`${out} already exists.`);
  const keyFile = path.join(dataDir, 'master.key');
  if (!masterKey && !fs.existsSync(keyFile)) throw new BackupError(`There is no master.key in ${dataDir}. If the hub gets its key from EG_MASTER_KEY, set that here too.`);
  const key = masterKey || Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex');

  const work = scratch(dataDir, 'backup');
  const partial = `${out}.partial`;
  let ours = false;
  try {
    fs.mkdirSync(work, { mode: 0o700 });
    needRoom(work, fs.statSync(source).size);
    const copy = path.join(work, DB);
    fs.writeFileSync(copy, '', { mode: 0o600 }); // private from its first byte
    const live = new DatabaseSync(source);
    try {
      live.exec('PRAGMA busy_timeout = 10000');
      live.prepare('VACUUM INTO ?').run(copy); // one moment in time, including what is still in the WAL file
    } finally {
      live.close();
    }
    let ids = [];
    const db = new DatabaseSync(copy, { readOnly: true });
    try {
      checkDatabase(db, key);
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'photos'").get()) ids = db.prepare('SELECT id FROM photos ORDER BY id').all().map((r) => r.id);
    } finally {
      db.close();
    }
    const entries = [{ name: DB, file: copy }, { name: 'master.key', data: Buffer.from(`${key.toString('hex')}\n`) }];
    let missing = 0;
    let bytes = fs.statSync(copy).size;
    for (const id of ids) {
      const files = [`photos/${id}.jpg`, `photos/${id}.thumb.jpg`].map((name) => ({ name, file: path.join(dataDir, name) }));
      const sizes = files.map(({ file }) => fs.statSync(file, { throwIfNoEntry: false })?.size);
      if (sizes[0] === undefined) missing++; // lost before, or deleted since the copy was made
      files.forEach((f, i) => sizes[i] !== undefined && entries.push(f));
      bytes += (sizes[0] ?? 0) + (sizes[1] ?? 0);
    }
    needRoom(path.dirname(partial), bytes);
    fs.rmSync(partial, { force: true });
    ours = true;
    await writeBackupFile(partial, passphrase, entries, { created: Date.now(), app, N });

    // Read it back from start to end: a backup that cannot be opened is found today, not when it is needed.
    let seen = 0;
    await readBackupFile(partial, passphrase, async ({ stream }) => {
      for await (const _ of stream);
      seen++;
    });
    if (seen !== entries.length) throw new BackupError('The backup did not pass its check. Try again.');
    rename(partial, out);
    syncDir(path.dirname(out));
    return { bytes: fs.statSync(out).size, photos: ids.length - missing, missing };
  } catch (e) {
    if (ours) tryRemove(partial);
    if (e.code === 'ENOENT' && String(e.path).includes('photos')) throw new BackupError('A photo was deleted while the backup was being made. Try again.');
    throw e;
  } finally {
    tryRemove(work);
  }
}

/* ---------- restore, step 1: unpack and check beside the current data ---------- */

/**
 * Unpack a backup into `dataDir`/restore-ready. The current data is not touched.
 * @param masterKey the key from EG_MASTER_KEY, when the hub gets it from there
 * @returns {{ created: number, app: string, username: string, photos: number }}
 */
export async function prepareRestore({ dataDir, file, passphrase, masterKey }) {
  const work = scratch(dataDir, 'restore');
  try {
    fs.mkdirSync(path.join(work, 'photos'), { recursive: true, mode: 0o700 });
    let photos = 0;
    const { created, app } = await readBackupFile(file, passphrase, async ({ name, size, stream }) => {
      if (name !== DB && name !== 'master.key' && !PHOTO.test(name)) throw new BackupError(`This backup holds something this version does not know (${name.slice(0, 80)}). Update the app first.`);
      needRoom(work, size);
      await pipeline(stream, fs.createWriteStream(path.join(work, name), { flags: 'wx', mode: 0o600, flush: true }));
      if (PHOTO.test(name) && !name.endsWith('.thumb.jpg')) photos++;
    });
    if (!fs.existsSync(path.join(work, DB)) || !fs.existsSync(path.join(work, 'master.key'))) throw new BackupError('This backup is incomplete.');
    const key = Buffer.from(fs.readFileSync(path.join(work, 'master.key'), 'utf8').trim(), 'hex');
    if (key.length !== 32) throw new BackupError('This backup is incomplete.');
    checkFixedKey(key, masterKey);

    const db = new DatabaseSync(path.join(work, DB));
    let username;
    try {
      const { user_version: version } = db.prepare('PRAGMA user_version').get();
      if (version > MIGRATIONS.length) throw new BackupError('This backup was made by a newer version of Enriched Gravity. Update the app first.');
      username = checkDatabase(db, key);
      // Sign-ins and agent connections that were ended after the backup must not come back to life.
      db.exec("PRAGMA synchronous = FULL; BEGIN; DELETE FROM docs WHERE col IN ('sessions', 'tokens')");
      db.prepare("INSERT INTO audit (ts, actor, action, detail, ip) VALUES (?, 'system', 'backup_restored', ?, '')").run(Date.now(), `backup of ${new Date(created).toISOString()}`);
      db.exec('COMMIT');
    } finally {
      db.close();
    }
    fs.writeFileSync(path.join(work, 'info.json'), JSON.stringify({ created, app, username, photos }), { mode: 0o600 });
    syncDir(path.join(work, 'photos'));
    syncDir(work);
    cancelRestore(dataDir);
    rename(work, path.join(dataDir, READY));
    syncDir(dataDir);
    return { created, app, username, photos };
  } catch (e) {
    tryRemove(work);
    throw e;
  }
}

function checkFixedKey(key, fixed) {
  if (fixed && !crypto.timingSafeEqual(key, fixed)) {
    throw new BackupError('This hub gets its master key from EG_MASTER_KEY, and the backup has another one. Remove EG_MASTER_KEY from the settings to use the key in the backup, then try again.');
  }
}

/** The restore that is waiting for the hub to start again, if there is one. */
export function readyRestore(dataDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, READY, 'info.json'), 'utf8'));
  } catch {
    return null;
  }
}
export function cancelRestore(dataDir) {
  const ready = path.join(dataDir, READY);
  if (!fs.existsSync(ready)) return;
  const old = scratch(dataDir, 'restore');
  rename(ready, old); // at once, so half a folder can never be taken for a whole one
  tryRemove(old);
}

/* ---------- restore, step 2: swap, with no hub running ---------- */

/**
 * Put a prepared restore in place. Does nothing when there is none. A power cut at any point is
 * safe: the name of the folder says how far it got, and the next start goes on from there.
 *   restore-ready        nothing has moved
 *   restore-out-<id>     the current data is moving to before-restore-<id>
 *   restore-in-<id>      it has all moved; the backup is moving in
 * @param onlyInterrupted leave one that has not begun to move
 * @returns {string|null} the folder that now holds the data from before
 */
export function finishRestore(dataDir, masterKey, { onlyInterrupted = false } = {}) {
  const find = (rx) => fs.readdirSync(dataDir).find((n) => rx.test(n));
  let step = find(/^restore-(out|in)-\d{8}T\d{6}Z$/);
  const move = (name, from, to) => {
    if (fs.existsSync(path.join(from, name))) rename(path.join(from, name), path.join(to, name));
  };
  if (!step) {
    if (onlyInterrupted || !readyRestore(dataDir)) return null;
    checkFixedKey(Buffer.from(fs.readFileSync(path.join(dataDir, READY, 'master.key'), 'utf8').trim(), 'hex'), masterKey);
    mustBeStopped(dataDir);
    step = `restore-out-${newId()}`;
    if (fs.existsSync(path.join(dataDir, step.replace('restore-out', 'before-restore')))) throw new BackupError('Two restores in the same second. Try again.');
    rename(path.join(dataDir, READY), path.join(dataDir, step));
  }
  const id = step.split('-').pop();
  const keep = path.join(dataDir, `before-restore-${id}`);
  if (step.startsWith('restore-out')) {
    fs.mkdirSync(keep, { recursive: true, mode: 0o700 });
    for (const name of LIVE) move(name, dataDir, keep);
    syncDir(keep);
    rename(path.join(dataDir, step), path.join(dataDir, `restore-in-${id}`));
    syncDir(dataDir);
  }
  const from = path.join(dataDir, `restore-in-${id}`);
  for (const name of [DB, 'master.key', 'photos']) move(name, from, dataDir);
  syncDir(dataDir);
  tryRemove(from);
  return keep;
}

/** Refuse while another program has the database open. It would go on writing to the old one. */
export function mustBeStopped(dataDir) {
  const file = path.join(dataDir, DB);
  if (!fs.existsSync(file)) return;
  let db;
  try {
    db = new DatabaseSync(file);
    // Leaving WAL mode only works for the last one to have the file open.
    db.exec('PRAGMA busy_timeout = 3000; PRAGMA journal_mode = DELETE; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
  } catch (e) {
    if ((e.errcode & 0xff) === 5) throw new BackupError('The hub is still running, or another program has its database open. Stop it first. Nothing was changed.');
    /* damaged: that may be why somebody restores a backup, so it is moved aside as it is */
  } finally {
    db?.close();
  }
}
