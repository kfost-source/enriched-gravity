// SPDX-License-Identifier: AGPL-3.0-or-later
// Database upgrades. The database carries a number (SQLite's user_version); each entry in
// MIGRATIONS moves it up by one. On start, anything pending runs in a single transaction,
// after a checked copy of the old database has been saved. A database from a newer version
// of the app is refused, untouched.
//
// Adding an upgrade:
//   - Append an entry with the next number. Never edit, reorder or remove a released one:
//     somebody's database has already been through it.
//   - `up` gets the open database, inside the transaction. Use plain SQL or JavaScript, but no
//     BEGIN/COMMIT, and do not import store.js: it is still loading.
//   - Prefer adding tables and columns to changing or dropping them.
//   - Add a case to test/migrations.test.js.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export const MIGRATIONS = [
  {
    version: 1,
    name: 'tables of version 0.1.0',
    // IF NOT EXISTS: a 0.1.0 database has these tables already, but no number.
    up: (db) => db.exec(`
      CREATE TABLE IF NOT EXISTS docs (col TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (col, id));
      CREATE TABLE IF NOT EXISTS samples (project TEXT NOT NULL, channel TEXT NOT NULL, ts INTEGER NOT NULL, value REAL NOT NULL);
      CREATE INDEX IF NOT EXISTS samples_idx ON samples (project, channel, ts);
      CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL, ip TEXT NOT NULL);
    `),
  },
  {
    version: 2,
    name: 'plant tracking: batches and grow log',
    up: (db) => db.exec(`
      CREATE TABLE batches (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, plant TEXT NOT NULL, name TEXT NOT NULL,
        variety TEXT NOT NULL, place TEXT NOT NULL, plants INTEGER, notes TEXT NOT NULL,
        stages TEXT NOT NULL, stage TEXT NOT NULL, stage_started INTEGER NOT NULL,
        started INTEGER NOT NULL, finished INTEGER, created INTEGER NOT NULL
      );
      CREATE INDEX batches_idx ON batches (project);
      -- batch is NULL for something done to the whole system, such as a shared tank.
      CREATE TABLE grow_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, batch TEXT REFERENCES batches (id) ON DELETE CASCADE,
        ts INTEGER NOT NULL, kind TEXT NOT NULL, ph REAL, ec REAL, water_temp REAL, volume_l REAL,
        product TEXT NOT NULL, amount REAL, amount_unit TEXT, weight_g REAL, note TEXT NOT NULL
      );
      CREATE INDEX grow_log_idx ON grow_log (project, ts);
      CREATE INDEX grow_log_batch_idx ON grow_log (batch, ts);
      -- Projects live in docs, so a foreign key cannot reach them.
      CREATE TRIGGER project_deleted_plants AFTER DELETE ON docs WHEN OLD.col = 'projects' BEGIN
        DELETE FROM batches WHERE project = OLD.id;
        DELETE FROM grow_log WHERE project = OLD.id;
      END;
    `),
  },
  {
    version: 3,
    name: 'plant photos',
    up: (db) => db.exec(`
      CREATE TABLE photos (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, batch TEXT NOT NULL REFERENCES batches (id) ON DELETE CASCADE,
        ts INTEGER NOT NULL, note TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, bytes INTEGER NOT NULL
      );
      CREATE INDEX photos_batch_idx ON photos (batch, ts);
      CREATE INDEX photos_project_idx ON photos (project);
      -- Files to remove from data/photos. Filled however a photo goes: alone, with its batch or project.
      CREATE TABLE photo_trash (id TEXT PRIMARY KEY);
      CREATE TRIGGER photo_deleted AFTER DELETE ON photos BEGIN
        INSERT OR IGNORE INTO photo_trash (id) VALUES (OLD.id);
      END;
    `),
  },
  {
    version: 4,
    name: 'hourly history',
    // Filled by history.js in the background, so that a month of readings does not delay the start.
    up: (db) => db.exec(`
      CREATE TABLE hourly (
        project TEXT NOT NULL, channel TEXT NOT NULL, simulated INTEGER NOT NULL, hour INTEGER NOT NULL, n INTEGER NOT NULL, ms INTEGER NOT NULL,
        avg REAL NOT NULL, min REAL NOT NULL, max REAL NOT NULL, PRIMARY KEY (project, channel, simulated, hour)
      ) WITHOUT ROWID;
      CREATE TRIGGER project_deleted_history AFTER DELETE ON docs WHEN OLD.col = 'projects' BEGIN
        DELETE FROM hourly WHERE project = OLD.id;
      END;
    `),
  },
  {
    version: 5,
    name: 'schedules, rules and limits',
    up: (db) => db.exec(`
      -- automation-restore.js of older versions reads this table when somebody goes back or restores. Never rename
      -- the table, or its columns project, doc, state, enabled, stop and revision: an emergency stop would be lost.
      -- enabled and previewed hold a fingerprint of the settings they were given for.
      CREATE TABLE automation (
        project TEXT PRIMARY KEY, doc TEXT NOT NULL, state TEXT NOT NULL, enabled TEXT, off_reason TEXT, stop INTEGER NOT NULL,
        previewed TEXT, set_print TEXT NOT NULL, revision INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE automation_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, ts INTEGER NOT NULL,
        output TEXT NOT NULL, value REAL NOT NULL, cause TEXT NOT NULL, reason TEXT NOT NULL
      );
      CREATE INDEX automation_log_idx ON automation_log (project, id);
      CREATE TRIGGER project_deleted_automation AFTER DELETE ON docs WHEN OLD.col = 'projects' BEGIN
        DELETE FROM automation WHERE project = OLD.id;
        DELETE FROM automation_log WHERE project = OLD.id;
      END;
    `),
  },
  {
    version: 6,
    name: 'alerts',
    // value: the worst reading, or for silent and offline the time something was last heard. detail: why a limit stepped in.
    up: (db) => db.exec(`
      CREATE TABLE alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, kind TEXT NOT NULL, subject TEXT NOT NULL, simulated INTEGER NOT NULL,
        label TEXT NOT NULL, value REAL, bound REAL, unit TEXT NOT NULL,
        opened INTEGER NOT NULL, cleared INTEGER, reason TEXT, acked INTEGER, snoozed INTEGER, detail TEXT
      );
      CREATE UNIQUE INDEX alerts_open_idx ON alerts (project, kind, subject) WHERE cleared IS NULL;
      CREATE INDEX alerts_project_idx ON alerts (project, id);
      CREATE TRIGGER project_deleted_alerts AFTER DELETE ON docs WHEN OLD.col = 'projects' BEGIN
        DELETE FROM alerts WHERE project = OLD.id;
      END;
    `),
  },
  {
    version: 7,
    name: 'pH and nutrient dosing',
    up: (db) => db.exec(`
      -- previewed holds a fingerprint of the plan and limits it was made for.
      CREATE TABLE dosing (
        project TEXT PRIMARY KEY, plan TEXT NOT NULL, state TEXT NOT NULL, enabled INTEGER, off_reason TEXT, previewed TEXT
      ) WITHOUT ROWID;
      CREATE TABLE dosing_log (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, ts INTEGER NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX dosing_log_idx ON dosing_log (project, id);
      CREATE TABLE calibrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, probe TEXT NOT NULL, ts INTEGER NOT NULL, note TEXT NOT NULL, before REAL, after REAL
      );
      CREATE INDEX calibrations_idx ON calibrations (project, probe, id);
      CREATE TRIGGER project_deleted_dosing AFTER DELETE ON docs WHEN OLD.col = 'projects' BEGIN
        DELETE FROM dosing WHERE project = OLD.id;
        DELETE FROM dosing_log WHERE project = OLD.id;
        DELETE FROM calibrations WHERE project = OLD.id;
      END;
    `),
  },
  {
    version: 8,
    name: 'earlier states of a design',
    // channels, scene, guide: the parts that the change replaced, as they were before it. bytes: how long these were when it was saved.
    // fresh: what the keys that it gave out stand for. gone: changes right before it are no longer kept.
    up: (db) => db.exec(`
      CREATE TABLE design_changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, ts INTEGER NOT NULL, actor TEXT NOT NULL, how TEXT NOT NULL, what TEXT NOT NULL,
        channels TEXT, scene TEXT, guide TEXT, bytes INTEGER NOT NULL, fresh TEXT NOT NULL, gone INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX design_changes_idx ON design_changes (project, id);
      CREATE TRIGGER project_deleted_design_changes AFTER DELETE ON docs WHEN OLD.col = 'projects' BEGIN
        DELETE FROM design_changes WHERE project = OLD.id;
      END;
    `),
  },
];

const KEEP_BACKUPS = 3;
const BACKUP_NAME = /^before-upgrade-\d{8}T\d{9}Z-v\d+\.db$/;

/** A problem the owner has to act on. The message is written for them. */
export class UpgradeError extends Error {}
/** The hub ends with this number when another program holds the database or its lock. Then this version is not at fault. */
export const BUSY_EXIT = 75;

const versionOf = (db) => db.prepare('PRAGMA user_version').get().user_version;
const isBusy = (e) => (e.errcode & 0xff) === 5; // SQLITE_BUSY: another program holds the database
/** Clean-up must never hide the reason it is needed, nor stop an app whose data is fine. */
const tryRemove = (file) => {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    /* in use or protected */
  }
};

/**
 * Bring an open database up to date.
 * @returns {{from: number, to: number, backup: string|null}}
 */
export function migrate(db, { backupDir, migrations = MIGRATIONS } = {}) {
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) throw new Error(`Database upgrades must be numbered 1, 2, 3...: found ${m.version} in place ${i + 1}`);
  });
  const to = migrations.length;
  try {
    const from = versionOf(db);
    refuseNewer(from, to);
    if (from === to) return { from, to, backup: null };
    // SQLite ignores this setting inside a transaction. Off, because dropping a table to rebuild
    // it would delete the rows that point at it; the result is checked before it is kept.
    const foreignKeys = db.prepare('PRAGMA foreign_keys').get().foreign_keys;
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      return aloneWith(db, () => upgrade(db, backupDir, migrations));
    } finally {
      db.exec(`PRAGMA foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}`);
    }
  } catch (e) {
    if (!isBusy(e)) throw e;
    throw new UpgradeError(
      'Another program is using this database, most likely a copy of the app that is still running.\n' +
        'Nothing was changed. Stop it, then start this version again.',
      { cause: e },
    );
  }
}

/**
 * Keep every other program out from before the copy until after the upgrade, so nothing can be
 * written that is in neither. Leaving WAL mode only succeeds when nobody else has the file open;
 * store.js turns it back on.
 */
function aloneWith(db, fn) {
  db.exec('PRAGMA journal_mode = DELETE; PRAGMA locking_mode = EXCLUSIVE');
  try {
    db.exec('BEGIN EXCLUSIVE; COMMIT'); // in this mode the lock outlasts the transaction
    return fn();
  } finally {
    db.exec('PRAGMA locking_mode = NORMAL');
    versionOf(db); // the lock is let go at the next read
  }
}

function upgrade(db, backupDir, migrations) {
  const to = migrations.length;
  // Read again: another start of the app may have upgraded it just before the lock was ours.
  const from = versionOf(db);
  refuseNewer(from, to);
  if (from === to) return { from, to, backup: null };
  // A brand-new database has nothing to lose, so nothing to copy.
  const isNew = !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
  const backup = isNew ? null : saveCopy(db, backupDir, from);

  let current = null;
  try {
    db.exec('BEGIN');
    for (current of migrations.slice(from)) current.up(db);
    current = null;
    const broken = db.prepare('PRAGMA foreign_key_check').all();
    if (broken.length) throw new Error(`${broken.length} rows point at something that no longer exists (first: table ${broken[0].table})`);
    db.exec(`PRAGMA user_version = ${to}`);
    db.exec('COMMIT');
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* SQLite already undid it */
    }
    // Nothing changed, so this copy is a duplicate. Keeping it would fill the disk if a
    // service manager restarts the app over and over.
    if (backup) tryRemove(backup);
    throw new UpgradeError(
      `The database upgrade${current ? ` "${current.name}"` : ''} did not work: ${e.message}\n` +
        'Nothing was changed. Your data is as it was, and the previous version of the app still opens it.',
      { cause: e },
    );
  }
  if (backup) removeOldCopies(backupDir, path.basename(backup));
  return { from, to, backup };
}

function refuseNewer(from, to) {
  if (from <= to) return;
  throw new UpgradeError(
    `This database was last used by a newer version of Enriched Gravity (database version ${from}; this version understands up to ${to}).\n` +
      'Nothing was changed. Update the app, or restore the copy in data/backups that was saved before the upgrade.',
  );
}

/** A consistent copy of the whole database, including writes still in the WAL file. */
function saveCopy(db, dir, from) {
  const stamp = new Date().toISOString().replace(/[-:.]/g, '');
  const file = path.join(dir, `before-upgrade-${stamp}-v${from}.db`);
  const partial = `${file}.partial`;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // A copy cut short by a crash is never a usable backup.
    for (const name of fs.readdirSync(dir)) if (name.endsWith('.db.partial')) tryRemove(path.join(dir, name));
    // Created empty first so that it is private from its first byte.
    fs.writeFileSync(partial, '', { mode: 0o600, flag: 'wx' });
    db.prepare('VACUUM INTO ?').run(partial);
    const copy = new DatabaseSync(partial, { readOnly: true });
    try {
      const check = copy.prepare('PRAGMA quick_check(1)').get().quick_check;
      if (check !== 'ok' || versionOf(copy) !== from) throw new Error(`the copy did not pass its check (${check})`);
    } finally {
      copy.close();
    }
    fs.renameSync(partial, file);
    return file;
  } catch (e) {
    tryRemove(partial);
    throw new UpgradeError(
      `The database needs an upgrade, but a safety copy could not be saved in ${dir}: ${e.message}\n` +
        'Nothing was changed. Check that the disk has room and that the app may write there, then start it again.',
      { cause: e },
    );
  }
}

function removeOldCopies(dir, latest) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  // The time comes first in the name, so sorting by name sorts by age. The copy just made is
  // kept whatever its name says: small computers often start with the wrong date.
  const others = names.filter((n) => BACKUP_NAME.test(n) && n !== latest).sort();
  for (const name of others.slice(0, Math.max(0, others.length - (KEEP_BACKUPS - 1)))) tryRemove(path.join(dir, name));
}
