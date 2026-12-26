// SPDX-License-Identifier: AGPL-3.0-or-later
// Backup and restore of a data folder. Nothing here imports config.js or store.js: the command
// line uses it without a hub, and config.js uses finishRestore() before the database is opened.
//
// A restore has three steps. prepareRestore() unpacks and checks the backup in a folder of its own,
// beside the current data. confirmRestore() marks it as wanted: until then no start of the hub
// touches it. finishRestore() swaps the two by renaming, with no hub running. The data that was
// there is moved to a before-restore-... folder, whole, and never deleted.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { BackupError, readBackupFile, writeBackupFile } from './backup-file.js';
import { carryAutomation, pauseAutomation } from './automation-restore.js';
import { carryDosing, markUsedUp, pauseDosing } from './dosing-restore.js';
import { forgetLastUsed, syncDir } from './older-copy.js';
import { log } from './log.js';
import { MIGRATIONS } from './migrations.js';
import { carryAll, everyWord } from './word.js';

export { BackupError };

const DB = 'enriched-gravity.db';
const PHOTO = /^photos\/ph_[A-Za-z0-9_-]{1,60}(\.thumb)?\.jpg$/;
/** Everything that belongs to the data. Something new in the data folder has to be added here. */
const LIVE = ['photos', DB, `${DB}-wal`, `${DB}-shm`, `${DB}-journal`, 'master.key', 'setup-token.txt'];
const READY = 'restore-ready';
const KEEP_FREE = 100 * 1024 * 1024; // a full disk would stop the hub

export const backupName = (id) => `enriched-gravity-${id}.egbackup`;
export const newId = (time = Date.now()) => new Date(time).toISOString().replace(/[-:]|\.\d+/g, ''); // 20261223T010203Z
export const idTime = (id) => Date.parse(id.replace(/(....)(..)(..)T(..)(..)(..)Z/, '$1-$2-$3T$4:$5:$6Z'));

const remove = (p, maxRetries = 10) => fs.rmSync(p, { recursive: true, force: true, maxRetries, retryDelay: 100 });
const tryRemove = (p, maxRetries) => {
  try {
    remove(p, maxRetries);
  } catch {
    /* in use: removeLeftovers() gets it later */
  }
};
/** On Windows a virus scanner may hold a file for a moment, so try for up to two seconds. */
export const rename = (from, to) => patiently(() => fs.renameSync(from, to));
function patiently(fn, tries = 20) {
  for (; ; tries--) {
    try {
      return fn();
    } catch (e) {
      if (!tries || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}
const scratch = (dataDir, what, tag = crypto.randomBytes(6).toString('hex')) => path.join(dataDir, `${what}-${tag}.partial`);

/**
 * Work that a stop or a power cut interrupted. Only when it is a day old, because another program
 * may be at work. What this hub began (its tag starts with "hub-") cannot still be running when the
 * hub has just started.
 */
export async function removeLeftovers(dataDir, { hubStarted = false } = {}) {
  for (const dir of [dataDir, path.join(dataDir, 'backups')]) {
    for (const name of await fs.promises.readdir(dir).catch(() => [])) {
      if (!/^(backup|restore|upload)-(hub-)?[0-9a-f]{12}\.partial$|\.egbackup\.partial$/.test(name)) continue;
      const stat = await fs.promises.stat(path.join(dir, name)).catch(() => null);
      if (stat && ((hubStarted && /^[a-z]+-hub-/.test(name)) || Math.abs(Date.now() - stat.mtimeMs) > 86_400_000)) await removeLater(path.join(dir, name));
    }
  }
  await removeCancelled(dataDir); // it was in use
  for (const name of await fs.promises.readdir(dataDir)) if (name.startsWith('restore-in-') && isEmptied(path.join(dataDir, name))) await removeLater(path.join(dataDir, name));
}
/** Delete without holding up the hub. */
const removing = new Set();
const removeLater = (p) => {
  const done = fs.promises.rm(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {}).finally(() => removing.delete(done));
  removing.add(done);
  return done;
};
/** Wait until what was thrown away is gone, but no longer than this. */
export const removalsEnded = (ms) => Promise.race([Promise.all(removing), new Promise((r) => setTimeout(r, ms).unref())]);

/** Is there a restore in this folder that nobody cancelled? One that cannot be read just now may be. */
function wanted(folder) {
  try {
    return !!JSON.parse(fs.readFileSync(path.join(folder, 'info.json'), 'utf8'));
  } catch (e) {
    return e.code !== 'ENOENT' && !(e instanceof SyntaxError);
  }
}
/**
 * Delete a cancelled restore. It gets another name first: nothing is ever deleted under the name
 * restore-ready, because the next one may be put there at any time. If that happens at the very last
 * moment, it goes back. One that is in use stays until the next clean-up.
 */
async function removeCancelled(dataDir) {
  const ready = path.join(dataDir, READY), old = scratch(dataDir, 'restore', `hub-${crypto.randomBytes(6).toString('hex')}`);
  for (let tries = 10; fs.existsSync(ready) && !wanted(ready); tries--) {
    let moved;
    try {
      moved = alone(dataDir, () => { // so that it never meets one that is just being put in place
        if (wanted(ready)) return false;
        fs.renameSync(ready, old);
        if (!wanted(old)) return true;
        try {
          rename(old, ready);
        } catch (error) {
          log.error('restore_lost', 'A backup that was ready to be restored could not be kept. Choose it again. Nothing else was changed.', { error });
        }
        return false;
      }, 0);
    } catch (e) {
      if (!tries || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) return; // such as: another program is restoring
      await new Promise((r) => setTimeout(r, 100));
      continue;
    }
    return moved ? removeLater(old) : undefined;
  }
}

function needRoom(dir, bytes) {
  const disk = fs.statfsSync(dir);
  if (disk.bavail * disk.bsize - bytes < KEEP_FREE) throw new BackupError(`There is not enough free disk space in ${dir}. This needs about ${Math.ceil((bytes + KEEP_FREE) / 1e6)} MB.`);
}

/** Check that a database is whole and that this key opens it. Returns the owner's name. */
function checkDatabase(db, key, { mayBeNew = false } = {}) {
  const { quick_check: found } = db.prepare('PRAGMA quick_check(1)').get();
  if (found !== 'ok') throw new BackupError(`The database is damaged (${found}).`);
  const row = db.prepare("SELECT data FROM docs WHERE col = 'meta' AND id = 'owner'").get();
  if (!row && mayBeNew) return null;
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

/** Photos are found by their id. One that is a path could reach files outside the data folder. */
function checkPhotoNames(db) {
  for (const table of ['photos', 'photo_trash']) {
    if (!db.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(table)) continue; // from before there were photos
    for (const { id } of db.prepare(`SELECT id FROM ${table}`).iterate()) if (!/^ph_[A-Za-z0-9_-]{1,60}$/.test(id)) throw new BackupError('This backup holds a photo with a name the app never gives.');
  }
}

/** Sign-ins and agent connections that were ended since must not come back to life with old data. */
function endAccess(db, action, detail) {
  db.exec("PRAGMA synchronous = FULL; BEGIN; DELETE FROM docs WHERE col IN ('sessions', 'tokens')");
  pauseAutomation(db);
  pauseDosing(db);
  // Older settings must not send messages again, nor a copy on a second computer. The owner switches them on.
  db.exec("UPDATE docs SET data = json_set(data, '$.enabled', json('false'), '$.why', 'restored') WHERE col = 'notify' AND json_extract(data, '$.enabled')");
  db.prepare("INSERT INTO audit (ts, actor, action, detail, ip) VALUES (?, 'system', ?, ?, '')").run(Date.now(), action, detail);
  db.exec('COMMIT');
}

/* ---------- backup ---------- */

/**
 * Save everything in `dataDir` to the new file `out`. The hub may be running.
 * @param tag names the temporary folder, for somebody who may have to clean up after this
 * @param masterKey 32 bytes, when it is not in the data folder (EG_MASTER_KEY)
 * @returns {{ bytes: number, photos: number, missing: number }}
 */
export async function createBackup({ dataDir, out, passphrase, masterKey, app, N, tag }) {
  const source = path.join(dataDir, DB);
  if (!fs.existsSync(source)) throw new BackupError(`There is no database in ${dataDir}.`);
  if (fs.existsSync(out)) throw new BackupError(`${out} already exists.`);
  const keyFile = path.join(dataDir, 'master.key');
  if (!masterKey && !fs.existsSync(keyFile)) throw new BackupError(`There is no master.key in ${dataDir}. If the hub gets its key from EG_MASTER_KEY, set that here too.`);
  const key = masterKey || Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex');

  const work = scratch(dataDir, 'backup', tag);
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
 * Unpack a backup beside the current data, which is not touched. Pass the result to confirmRestore()
 * or dropPrepared().
 * @param masterKey the key from EG_MASTER_KEY, when the hub gets it from there
 * @param device id of the trusted device the owner is using, which stays trusted
 * @returns {{ folder: string, created: number, app: string, username: string, photos: number }}
 */
export async function prepareRestore({ dataDir, file, passphrase, masterKey, device, tag }) {
  const work = scratch(dataDir, 'restore', tag);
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
    checkFixedKey(keyId(key), masterKey);
    if (masterKey) fs.rmSync(path.join(work, 'master.key')); // that owner keeps it off this disk

    const db = new DatabaseSync(path.join(work, DB));
    let username;
    try {
      const { user_version: version } = db.prepare('PRAGMA user_version').get();
      if (version > MIGRATIONS.length) throw new BackupError('This backup was made by a newer version of Enriched Gravity. Update the app first.');
      username = checkDatabase(db, key);
      checkPhotoNames(db);
      endAccess(db, 'backup_restored', `backup of ${new Date(created).toISOString()}`);
    } finally {
      db.close();
    }
    fs.writeFileSync(path.join(work, 'info.json'), JSON.stringify({ created, app, username, photos, device, key: keyId(key) }), { mode: 0o600, flush: true });
    syncDir(path.join(work, 'photos'));
    syncDir(work);
    return { folder: work, created, app, username, photos };
  } catch (e) {
    tryRemove(work);
    throw e;
  }
}

export const dropPrepared = ({ folder }) => removeLater(folder);

/** Have the next finishRestore(), by this program or by a start of the hub, put it in place. */
export async function confirmRestore(dataDir, { folder }) {
  await cancelRestore(dataDir);
  const ready = path.join(dataDir, READY);
  if (fs.existsSync(ready)) {
    await removeLater(folder);
    throw new BackupError(`${ready} is in use by another program. Close it and try again.`);
  }
  rename(folder, ready);
  syncDir(dataDir);
}

const keyId = (key) => crypto.createHash('sha256').update(key).digest('hex');
function checkFixedKey(id, fixed) {
  if (fixed && keyId(fixed) !== id) {
    throw new BackupError('This hub gets its master key from EG_MASTER_KEY, and the backup belongs to another key. To use the backup and its key: stop the hub, write the old key down (the current data needs it), take EG_MASTER_KEY out of the settings, and use "npm run restore".');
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
/** Is there anything under its name, even if it cannot be read just now? */
export const mayBeReady = (dataDir) => fs.existsSync(path.join(dataDir, READY));
/** Without info.json it is not a restore any more, even if the rest is in use and stays for now. */
export async function cancelRestore(dataDir) {
  await fs.promises.rm(path.join(dataDir, READY, 'info.json'), { force: true, maxRetries: 10, retryDelay: 100 });
  const gone = removeCancelled(dataDir);
  await Promise.race([gone, new Promise((r) => setTimeout(r, 1000).unref())]); // many photos take longer: that goes on by itself
}

/* ---------- restore, step 2: swap, with no hub running ---------- */

/** The restore was given up and the data is as it was. */
export class RestoreDropped extends BackupError {}

/**
 * Put a confirmed restore in place. Does nothing when there is none. A power cut at any point is
 * safe: the name of the folder says how far it got, and the next start goes on from there.
 *   restore-ready        nothing has moved
 *   restore-out-<id>     the current data is moving to before-restore-<id>
 *   restore-in-<id>      it has all moved; the backup is moving in
 * @param onlyInterrupted leave one that has not begun to move
 * @returns {string|null} the folder that now holds the data from before
 */
export function finishRestore(dataDir, masterKey, { onlyInterrupted = false } = {}) {
  const pending = () => {
    const ready = !onlyInterrupted && readyRestore(dataDir); // looked at first: it gets the other name next, and one of the two has to be seen
    return interrupted(dataDir) || (ready && READY);
  };
  if (!pending()) return null;
  return alone(dataDir, () => {
    const step = pending(); // again: another start may just have finished it
    if (!step) return null;
    if (step !== READY) return swap(dataDir, step);
    const info = readyRestore(dataDir);
    try {
      checkFixedKey(info.key, masterKey);
      if (!masterKey && !fs.existsSync(path.join(dataDir, READY, 'master.key'))) throw new BackupError('It needs EG_MASTER_KEY, which is not set any more.');
    } catch (e) {
      fs.rmSync(path.join(dataDir, READY, 'info.json'), { force: true });
      throw new RestoreDropped(`The restore was dropped and nothing was changed. ${e.message}`);
    }
    return swap(dataDir, READY);
  });
}

/**
 * Put a prepared backup in place now, with no hub running. Nobody else can take it, replace it or
 * remove it unnoticed in between, so when this returns, exactly this backup is in place.
 * @returns {string} the folder that now holds the data from before
 */
export function restoreNow(dataDir, { folder }) {
  return alone(dataDir, () => {
    if (interrupted(dataDir)) throw new BackupError('The backup was not restored, because another restore was interrupted meanwhile. Start the hub once to finish that one, then stop it and try again.');
    mustBeStopped(dataDir);
    // Under this name, so that a hub that is started just now sees it and waits for the lock.
    const ready = path.join(dataDir, READY), info = path.join(ready, 'info.json');
    const drop = () => patiently(() => fs.rmSync(info, { force: true }), 10); // not long: a hub that starts waits 10 s for the lock
    const waiting = wanted(ready);
    const not = (why, cause) => new BackupError(`The backup was not restored, and the current data was not moved. ${why}`, { cause });
    try {
      drop(); // one that was waiting: this one takes its place, and the next start of the hub deletes it
    } catch (e) {
      throw not(`${ready} is in use (${e.message}).${waiting ? ' It holds a restore that is still waiting: the next start of the hub puts that one in place.' : ''}`, e);
    }
    try {
      try {
        if (fs.existsSync(ready)) rename(ready, scratch(dataDir, 'restore', `hub-${crypto.randomBytes(6).toString('hex')}`));
        rename(folder, ready);
      } catch (e) {
        throw not(`It could not be put in place: ${e.message}`, e);
      }
      syncDir(dataDir);
      if (!wanted(ready)) throw not('Another program removed it at the last moment.');
      return swap(dataDir, READY);
    } catch (e) {
      const error = alsoCancelled(interrupted(dataDir) || e instanceof BackupError ? e : not(e.message, e), waiting);
      try {
        drop(); // never left waiting: a start much later would put old data in place
      } catch (held) {
        throw new BackupError(`${sentence(error.message)} This backup is still waiting, and the next start of the hub would restore it. To prevent that, delete ${ready} first. (${held.message})`, { cause: e });
      }
      throw error;
    }
  });
}
const sentence = (text) => (/[.!?)]$/.test(text) ? text : `${text}.`); // what the system says has no full stop
/** What went wrong, and what was changed all the same. */
const alsoCancelled = (e, waiting) => (!waiting ? e : new BackupError(`${sentence(e.message.replace(/(nothing) (was changed)/i, '$1 else $2'))} The restore that was waiting before is cancelled.`, { cause: e }));

/**
 * For the hub at its start: do something while no restore can come in between. A restore that comes
 * later finds the hub running. One that came before, since the hub read its key, is noticed here.
 * @param {Buffer|null} key  the key the hub is using, if it came from the data folder
 */
export function withoutRestore(dataDir, key, fn) {
  let begun = false;
  const run = () => {
    begun = true;
    const file = path.join(dataDir, 'master.key');
    if (interrupted(dataDir) || (key && !(fs.existsSync(file) && Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex').equals(key)))) {
      throw new BackupError('Other data was put in place while the hub was starting, most likely by a restore. The hub has not opened it. Start the hub again.');
    }
    return fn();
  };
  try {
    return alone(dataDir, run);
  } catch (e) {
    if (begun || !e.cause) throw e; // without a cause: another program has the lock
    log.warn('restore_lock', `The hub starts all the same, but without the lock against a restore at the same moment: ${e.cause.message}`);
    return run();
  }
}

/** Go back to the data a restore moved aside. The current data is moved aside in its place. */
export function undoRestore(dataDir, name, masterKey) {
  if (!/^before-restore-\d{8}T\d{6}Z$/.test(name) || !fs.existsSync(path.join(dataDir, name, DB))) throw new BackupError(`There is no data from before a restore in ${path.join(dataDir, name)}.`);
  return alone(dataDir, () => {
    if (interrupted(dataDir)) throw new BackupError('Another restore was interrupted. Start the hub once to finish it, then stop it and try again.');
    mustBeStopped(dataDir);
    const keyFile = path.join(dataDir, name, 'master.key');
    if (!masterKey && !fs.existsSync(keyFile)) throw new BackupError('That data needs the key the hub had in EG_MASTER_KEY then. Set it again, for the hub too. Nothing was changed.');
    const db = new DatabaseSync(path.join(dataDir, name, DB));
    try {
      checkDatabase(db, masterKey || Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex'), { mayBeNew: true });
      endAccess(db, 'restore_undone', name);
    } finally {
      db.close();
    }
    const waiting = wanted(path.join(dataDir, READY));
    fs.rmSync(path.join(dataDir, READY, 'info.json'), { force: true }); // or the next start would undo this
    syncDir(path.join(dataDir, READY));
    try {
      return swap(dataDir, name);
    } catch (e) {
      throw alsoCancelled(e, waiting);
    }
  });
}
export const keptData = (dataDir) => fs.readdirSync(dataDir).filter((n) => /^before-restore-\d{8}T\d{6}Z$/.test(n)).sort();

const isEmptied = (folder) => !LIVE.some((name) => fs.existsSync(path.join(folder, name)));
const interrupted = (dataDir) => fs.readdirSync(dataDir).find((n) => /^restore-(out|in)-\d{8}T\d{6}Z$/.test(n) && !(n.startsWith('restore-in') && isEmptied(path.join(dataDir, n))));

/**
 * One program at a time. The lock is SQLite's, so it ends with the program, however that ends. Its file
 * is empty and always stays: a program that waits for a deleted one would not see who locks the next.
 */
function alone(dataDir, fn, waitMs = 10_000) {
  const file = path.join(dataDir, 'restore.lock');
  let lock;
  try {
    try {
      lock = new DatabaseSync(file);
      fs.accessSync(file, fs.constants.W_OK); // two programs that can only read it would not notice each other
      lock.exec(`PRAGMA busy_timeout = ${waitMs}; PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE`);
    } catch (e) {
      if (isBusy(e)) throw Object.assign(new BackupError('The hub is just starting, or another program is finishing a restore. Try again in a moment.'), { isLocked: true });
      throw new BackupError(`${file} cannot be locked: ${e.message}. Nothing was changed. Stop everything that uses this data, delete that file (it holds nothing), and try again.`, { cause: e });
    }
    if (process.getuid?.() === 0) { // made with "sudo": the hub has to be able to lock it, too
      try {
        const { uid, gid } = fs.statSync(dataDir), now = fs.lstatSync(file);
        if (now.uid !== uid || now.gid !== gid) fs.lchownSync(file, uid, gid);
      } catch {
        /* some containers and network disks do not allow it, not even to root */
      }
    }
    return fn();
  } finally {
    lock?.close();
  }
}

/** @param step the folder whose content becomes the data */
function swap(dataDir, step) {
  const move = (name, from, to) => {
    if (!fs.existsSync(path.join(from, name))) return;
    if (fs.existsSync(path.join(to, name))) throw new BackupError(`${path.join(to, name)} is in the way.`);
    rename(path.join(from, name), path.join(to, name));
  };
  const origin = step;
  if (!interrupted(dataDir)) {
    mustBeStopped(dataDir);
    carryDevices(path.join(dataDir, DB), path.join(dataDir, origin, DB), origin === READY ? readyRestore(dataDir).device : null);
    carryLinks(path.join(dataDir, DB), path.join(dataDir, origin, DB));
    carryStops(path.join(dataDir, DB), path.join(dataDir, origin, DB));
    // Always later than the ones before, also when the clock was set back: undo takes the last one.
    const last = idTime(keptData(dataDir).at(-1)?.split('-').pop() ?? '') || 0;
    step = `restore-out-${newId(Math.max(Date.now(), last + 1000))}`;
    try {
      rename(path.join(dataDir, origin), path.join(dataDir, step));
    } catch (e) {
      if (origin === READY) fs.rmSync(path.join(dataDir, READY, 'info.json'), { force: true });
      throw new RestoreDropped(`The restore was dropped and nothing was changed, because ${path.join(dataDir, origin)} is in use: ${e.message}`, { cause: e });
    }
  }
  const id = step.split('-').pop();
  const keep = path.join(dataDir, `before-restore-${id}`);
  const from = path.join(dataDir, `restore-in-${id}`);
  if (step.startsWith('restore-out')) {
    try {
      fs.mkdirSync(keep, { recursive: true, mode: 0o700 });
      for (const name of LIVE) move(name, dataDir, keep);
      syncDir(keep);
      rename(path.join(dataDir, step), from);
    } catch (e) {
      // Such as a photos folder on a disk of its own, which cannot be renamed. Trying again would not
      // help, so put everything back and let the hub start.
      try {
        for (const name of LIVE) move(name, keep, dataDir);
        fs.rmdirSync(keep);
        // (After a power cut the start of it is not known. An undo then stays under a harmless name.)
        const back = path.join(dataDir, origin.startsWith('before-') ? origin : fs.existsSync(path.join(dataDir, step, 'info.json')) ? READY : `before-${step.slice(0, 7)}-${id}`);
        fs.rmSync(path.join(dataDir, step, 'info.json'), { force: true });
        rename(path.join(dataDir, step), back);
      } catch {
        throw new BackupError(`Moving the data was interrupted (${e.message}). It is partly in ${dataDir} and partly in ${keep}. Nothing is lost: start the hub again to go on.`, { cause: e });
      }
      throw new RestoreDropped(`The restore was dropped and nothing was changed, because the current data could not be moved: ${e.message}`, { cause: e });
    }
    syncDir(dataDir);
  }
  try {
    forgetLastUsed(dataDir); // before the database comes, or the hub would take it for a copy that nobody has checked
    for (const name of LIVE) move(name, from, dataDir);
  } catch (e) {
    throw new BackupError(`Moving the restored data was interrupted (${e.message}). The rest of it is in ${from}, and the data from before is whole in ${keep}. Start the hub again to go on.`, { cause: e });
  }
  syncDir(dataDir);
  tryRemove(from, 3); // others wait for the lock
  return keep;
}

const isBusy = (e) => (e.errcode & 0xff) === 5;

/**
 * A device gets a new cookie at each sign-in, so older data would not know the owner's browsers any
 * more and nobody could approve them. Take over the current state of each device that is in both,
 * which also keeps a revoked one out, and of the one the owner is using.
 */
function carryDevices(current, next, inUse) {
  if (!fs.existsSync(current)) return;
  let from, to;
  try {
    from = new DatabaseSync(current, { readOnly: true });
    to = new DatabaseSync(next);
    const all = from.prepare("SELECT id, data FROM docs WHERE col = 'devices'").all();
    const known = to.prepare("SELECT 1 FROM docs WHERE col = 'devices' AND id = ?");
    const put = to.prepare("INSERT OR REPLACE INTO docs (col, id, data) VALUES ('devices', ?, ?)");
    to.exec('PRAGMA synchronous = FULL; BEGIN');
    for (const d of all) if (d.id === inUse || known.get(d.id)) put.run(d.id, d.data);
    to.exec('COMMIT');
  } catch (e) {
    log.warn('devices_not_kept', `The trusted devices could not be taken over (${e.message}). If your browser has to be approved, sign in with a recovery code from the time of the backup. A device you revoked since then is trusted again: open Security and revoke it once more.`);
  } finally {
    from?.close();
    to?.close();
  }
}

/**
 * What equipment last said about on/off sensors: a leak that began after the backup may never be reported a second time. So the data that is
 * put in place gets the words of today. Without today's data, or for a source that is not in it, nobody knows, and the sensor warns until its source speaks.
 */
export function carryWords(current, file) {
  let today, to;
  if (fs.existsSync(current)) {
    let from;
    try {
      from = new DatabaseSync(current, { readOnly: true });
      today = everyWord(from);
    } catch (e) { // a damaged database is a reason to restore a backup. What it had is unknown then, not what the backup says
      log.warn('words_not_read', `What on/off sensors said since the backup could not be read (${e.message}). They may warn until they report again.`);
    } finally {
      from?.close();
    }
  }
  try {
    to = new DatabaseSync(file);
    to.exec('PRAGMA synchronous = FULL; BEGIN');
    carryAll(to, today);
    to.exec('COMMIT');
  } catch (e) {
    log.warn('words_not_kept', `What on/off sensors said since the backup could not be taken over (${e.message}). Look at leak sensors and doors yourself.`);
  } finally {
    to?.close();
  }
}

/**
 * Whoever has the secret address of a link can send readings to it. One that the owner renewed or removed must not work again,
 * whichever backup or older data is put in place. So the hub keeps a list of the addresses that ended (as hashes, see links.js),
 * and the data that is put in place gets it: a link keeps the address it has today, or comes back with the last one that took the
 * place of its own, or without any until the owner makes a new one. One that went with its project works again with the project.
 */
function carryLinks(current, file) {
  carryWords(current, file);
  if (!fs.existsSync(current)) return;
  let from, to;
  try {
    from = new DatabaseSync(current, { readOnly: true });
    to = new DatabaseSync(file);
    const all = (db, col) => new Map(db.prepare('SELECT id, data FROM docs WHERE col = ?').all(col).map((r) => [r.id, JSON.parse(r.data)]));
    const listOf = (db) => all(db, 'meta').get('ended')?.links ?? {}, then = listOf(to), ended = { ...then, ...listOf(from) };
    for (const hash of Object.keys(then)) if (then[hash] === null) ended[hash] = null;
    const latest = (hash, left = 1000) => (!Object.hasOwn(ended, hash) ? hash : ended[hash] && left ? latest(ended[hash], left - 1) : undefined);
    const today = all(from, 'links'), put = to.prepare("UPDATE docs SET data = ? WHERE col = 'links' AND id = ?");
    to.exec('PRAGMA synchronous = FULL; BEGIN');
    for (const [id, link] of all(to, 'links')) {
      const hash = latest(today.get(id)?.hash ?? link.hash);
      if (hash !== link.hash) put.run(JSON.stringify({ ...link, hash }), id);
    }
    if (Object.keys(ended).length) to.prepare("INSERT OR REPLACE INTO docs (col, id, data) VALUES ('meta', 'ended', ?)").run(JSON.stringify({ id: 'ended', links: ended }));
    to.exec('COMMIT');
  } catch (e) {
    log.warn('links_not_kept', `The addresses for readings could not be compared (${e.message}). One that you removed or renewed since the backup works again: open Hardware in each project, and make a new address where that matters.`);
  } finally {
    from?.close();
    to?.close();
  }
}

/** An emergency stop that is on today stays on, and hardware that runs today is not forgotten. */
function carryStops(current, next) {
  let from, to;
  if (!fs.existsSync(current)) {
    try {
      to = new DatabaseSync(next);
      markUsedUp(to);
    } catch (e) {
      log.warn('restore_not_noted', `The dosing log does not say that a backup was restored (${e.message}).`);
    } finally {
      to?.close();
    }
    return;
  }
  try {
    from = new DatabaseSync(current, { readOnly: true });
    to = new DatabaseSync(next);
    to.exec('PRAGMA synchronous = FULL');
    carryAutomation(from, to, next);
  } catch (e) {
    log.error('stop_not_kept', `Whether an emergency stop was on could not be taken over (${e.message}). Automation is off. Check your hardware before you use it.`);
  }
  try {
    carryDosing(from, to, next);
  } catch (e) {
    log.error('doses_not_kept', `What was dosed today could not be taken over (${e.message}). Dosing is off, and the amounts for 24 hours count as used up.`);
    try {
      if (to) markUsedUp(to);
    } catch {
      /* the line in the log is all that is missing */
    }
  } finally {
    from?.close();
    to?.close();
  }
}

/**
 * Refuse while another program has the database open. It would go on writing to the old one.
 * @returns {boolean} false when the database is too damaged to tell
 */
export function mustBeStopped(dataDir) {
  const file = path.join(dataDir, DB);
  if (!fs.existsSync(file)) return true;
  let db;
  try {
    db = new DatabaseSync(file);
    // Leaving WAL mode only works for the last one to have the file open.
    db.exec('PRAGMA busy_timeout = 3000; PRAGMA journal_mode = DELETE; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
    return true;
  } catch (e) {
    if (isBusy(e)) throw Object.assign(new BackupError('The hub is still running, or another program has its database open. Stop it first. Nothing was changed.'), { isLocked: true });
    /* damaged: that may be why somebody restores a backup, so it is moved aside as it is */
    return false;
  } finally {
    db?.close();
  }
}
