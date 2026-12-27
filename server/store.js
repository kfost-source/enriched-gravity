// SPDX-License-Identifier: AGPL-3.0-or-later
// Persistence: one SQLite file (Node's built-in driver). Small documents are
// cached in memory and written through; telemetry samples and the audit log are
// plain tables. Every statement is parameterised. The tables are defined in migrations.js.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { withoutRestore } from './backup.js';
import { BackupError } from './backup-file.js';
import { cfg, masterKey, masterKeyIsFixed } from './config.js';
import { log } from './log.js';
import { BUSY_EXIT, migrate, UpgradeError } from './migrations.js';
import { markLastUsed, noticeOlderCopy, patiently } from './older-copy.js';

const file = path.join(cfg.dataDir, 'enriched-gravity.db');
export const db = open();

function open() {
  try {
    // From the key to the open database in one go: otherwise a restore could exchange both in between.
    return withoutRestore(cfg.dataDir, masterKeyIsFixed ? null : masterKey, () => {
      const db = new DatabaseSync(file);
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        /* best effort */
      }
      // Upgrades come first: a database from a newer version must be refused before anything writes to it.
      db.exec('PRAGMA busy_timeout = 5000');
      const { from, to, backup } = migrate(db, { backupDir: path.join(cfg.dataDir, 'backups') });
      if (backup) log.info('upgraded', `database upgraded from version ${from} to ${to}. The previous one is saved as ${backup}`);
      // FULL: whatever the hub has saved is on the disk before it goes on, so a power cut does not take it back. See dispensable().
      patiently(() => db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA fullfsync = ON;')); // fullfsync: only macOS knows it, and only waits with it
      db.prepare('SELECT count(*) FROM docs').get(); // from the first read on, a restore sees that the hub is running
      const { older, error, unknown } = noticeOlderCopy(db, cfg.dataDir);
      if (older) log.warn('older_copy', 'This database is an older copy, not the one that was used last. Nobody can tell what was stopped since, so the emergency stop is on in every project with outputs, and schedules, rules and dosing are off. Look at your hardware before you release it.');
      if (unknown) log.error('older_copy_unknown', `The hub could not check whether this database is an older copy that somebody put in place: ${error.message}\nIf you did that, press the emergency stop in every project now: later starts will not notice it either. The hub has to be able to read the file ${path.join(cfg.dataDir, 'last-used')}. If it cannot, stop the hub, delete it, and start the hub again.`, { error });
      else if (error) notMarked(error);
      return db;
    });
  } catch (e) {
    if (!(e instanceof UpgradeError || e instanceof BackupError)) throw e;
    log.error('cannot_start', e.message);
    process.exit(e.isLocked || (e.cause?.errcode & 0xff) === 5 ? BUSY_EXIT : 1); // 5: SQLITE_BUSY
  }
}

function notMarked(error) {
  log.warn('mark_not_saved', 'The hub could not write down which database it uses, so it may not notice an older copy that somebody puts in place.', { error });
}
/** From now on, a copy that was made before is an older one. Not inside a transaction. */
export function markDatabase() {
  try {
    markLastUsed(db, cfg.dataDir);
  } catch (error) {
    notMarked(error);
  }
}

const putStmt = db.prepare('INSERT INTO docs (col, id, data) VALUES (?, ?, ?) ON CONFLICT (col, id) DO UPDATE SET data = excluded.data');
const delStmt = db.prepare('DELETE FROM docs WHERE col = ? AND id = ?');
const loadStmt = db.prepare('SELECT id, data FROM docs WHERE col = ?');

let undo = null; // inside a transaction: how to put memory back
let after = new Set(); // and what to do once it is saved

/**
 * Run several changes (documents, audit entries, samples) all or none, on disk and in
 * memory. fn must be synchronous. Do anything that cannot be undone after it returns, or give it to onceSaved().
 */
export function transaction(fn) {
  if (undo) return fn(); // already part of a larger one
  undo = [];
  after = new Set();
  let out;
  try {
    db.exec('BEGIN IMMEDIATE');
    out = fn();
    db.exec('COMMIT');
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* it never began, or SQLite has already rolled back */
    }
    for (const restore of undo.reverse()) restore();
    throw e;
  } finally {
    undo = null;
  }
  for (const todo of after) {
    try {
      todo();
    } catch (error) {
      log.error('after_saving', 'Something that follows a saved change went wrong. The change itself is saved.', { error });
    }
  }
  return out;
}
/** Do this once the change is saved, and not at all if it is not. The same function runs once. Without a transaction: now. */
export function onceSaved(todo) {
  if (undo) after.add(todo);
  else todo();
}

let relaxed = false;
/**
 * Save something that a power cut may take back, such as a reading: it reaches the disk with the next change that
 * must hold. For what is written often and confirmed to nobody. fn must be synchronous.
 */
export function dispensable(fn) {
  if (undo || relaxed) return fn(); // the setting cannot change inside a transaction, and the rest of it must hold
  db.exec('PRAGMA synchronous = NORMAL');
  relaxed = true;
  try {
    return fn();
  } finally {
    relaxed = false;
    db.exec('PRAGMA synchronous = FULL');
  }
}

class Collection {
  constructor(name) {
    this.name = name;
    this.map = new Map();
    for (const row of loadStmt.all(name)) this.map.set(row.id, JSON.parse(row.data));
  }
  get(id) {
    return this.map.get(id);
  }
  all() {
    return [...this.map.values()];
  }
  find(fn) {
    for (const v of this.map.values()) if (fn(v)) return v;
    return undefined;
  }
  // Saved first, then visible in memory: a failed save leaves the old document in force.
  put(id, doc) {
    putStmt.run(this.name, id, JSON.stringify(doc));
    const old = this.map.get(id);
    undo?.push(() => (old ? this.map.set(id, old) : this.map.delete(id)));
    this.map.set(id, doc);
    return doc;
  }
  /**
   * Change fields of a stored document, all or none. Use this instead of editing the
   * document and calling put(), which would keep the edit in memory if the save failed.
   */
  update(id, changes) {
    const doc = this.map.get(id);
    if (!doc) throw new Error(`No ${this.name} document "${id}"`);
    putStmt.run(this.name, id, JSON.stringify({ ...doc, ...changes }));
    const old = { ...doc };
    undo?.push(() => {
      for (const k of Object.keys(doc)) delete doc[k];
      Object.assign(doc, old);
    });
    return Object.assign(doc, changes);
  }
  del(id) {
    delStmt.run(this.name, id);
    const old = this.map.get(id);
    if (old) undo?.push(() => this.map.set(id, old));
    this.map.delete(id);
  }
}

export const col = {
  meta: new Collection('meta'),
  devices: new Collection('devices'),
  sessions: new Collection('sessions'),
  tokens: new Collection('tokens'),
  oauthClients: new Collection('oauthClients'),
  projects: new Collection('projects'),
  nodes: new Collection('nodes'),
  links: new Collection('links'),
  notify: new Collection('notify'),
};

const auditStmt = db.prepare('INSERT INTO audit (ts, actor, action, detail, ip) VALUES (?, ?, ?, ?, ?)');
export function audit(actor, action, detail = '', ip = '') {
  auditStmt.run(Date.now(), String(actor).slice(0, 80), String(action).slice(0, 80), String(detail).slice(0, 400), String(ip).slice(0, 64));
}

// Strangers (failed sign-ins) and agents can cause entries at will. Each group therefore has
// its own share of the log and of the recent list, so that it cannot push out the owner's.
const AUDIT_GROUPS = [
  ["actor IN ('owner', 'system')", 20_000],
  ["actor NOT IN ('owner', 'system', 'anonymous') AND action NOT LIKE 'mcp:%'", 20_000], // what agents did
  ["actor NOT IN ('owner', 'system', 'anonymous') AND action LIKE 'mcp:%'", 5_000], // what they only read
  ["actor = 'anonymous'", 5_000],
];
export function auditTail(n = 200) {
  const share = Math.floor(n / AUDIT_GROUPS.length);
  const newest = (where, limit) => db.prepare(`SELECT id, ts, actor, action, detail, ip FROM audit WHERE ${where} ORDER BY id DESC LIMIT ?`).all(limit);
  const picked = new Map(AUDIT_GROUPS.flatMap(([where]) => newest(where, share)).map((r) => [r.id, r]));
  for (const r of newest('1', n)) if (picked.size < n) picked.set(r.id, r); // fill up with whatever is most recent
  return [...picked.values()].sort((x, y) => y.id - x.id).map(({ id: _, ...r }) => r);
}
/** Everything in its order, newest first. @param who 'owner', 'ai' or 'strangers', or nothing for all */
const WHO = { owner: "actor IN ('owner', 'system')", ai: "actor NOT IN ('owner', 'system', 'anonymous')", strangers: "actor = 'anonymous'" };
export const isWho = (who) => Object.hasOwn(WHO, who);
export function auditPage({ before = Number.MAX_SAFE_INTEGER, who, limit = 100 } = {}) {
  const rows = db.prepare(`SELECT id, ts, actor, action, detail, ip FROM audit WHERE id < ? AND ${WHO[who] ?? '1'} ORDER BY id DESC LIMIT ?`).all(before, limit + 1);
  return { entries: rows.slice(0, limit), more: rows.length > limit };
}
export function pruneAudit() {
  for (const [where, keep] of AUDIT_GROUPS) {
    db.prepare(`DELETE FROM audit WHERE ${where} AND id <= (SELECT id FROM audit WHERE ${where} ORDER BY id DESC LIMIT 1 OFFSET ?)`).run(keep);
  }
}
setInterval(pruneAudit, 3_600_000).unref();
