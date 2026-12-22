// SPDX-License-Identifier: AGPL-3.0-or-later
// Persistence: one SQLite file (Node's built-in driver). Small documents are
// cached in memory and written through; telemetry samples and the audit log are
// plain tables. Every statement is parameterised.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { cfg } from './config.js';

const file = path.join(cfg.dataDir, 'enriched-gravity.db');
export const db = new DatabaseSync(file);
try {
  fs.chmodSync(file, 0o600);
} catch {
  /* best effort */
}

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  CREATE TABLE IF NOT EXISTS docs (col TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (col, id));
  CREATE TABLE IF NOT EXISTS samples (project TEXT NOT NULL, channel TEXT NOT NULL, ts INTEGER NOT NULL, value REAL NOT NULL);
  CREATE INDEX IF NOT EXISTS samples_idx ON samples (project, channel, ts);
  CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL, ip TEXT NOT NULL);
`);

const putStmt = db.prepare('INSERT INTO docs (col, id, data) VALUES (?, ?, ?) ON CONFLICT (col, id) DO UPDATE SET data = excluded.data');
const delStmt = db.prepare('DELETE FROM docs WHERE col = ? AND id = ?');
const loadStmt = db.prepare('SELECT id, data FROM docs WHERE col = ?');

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
  put(id, doc) {
    this.map.set(id, doc);
    putStmt.run(this.name, id, JSON.stringify(doc));
    return doc;
  }
  del(id) {
    this.map.delete(id);
    delStmt.run(this.name, id);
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
};

const auditStmt = db.prepare('INSERT INTO audit (ts, actor, action, detail, ip) VALUES (?, ?, ?, ?, ?)');
export function audit(actor, action, detail = '', ip = '') {
  auditStmt.run(Date.now(), String(actor).slice(0, 80), String(action).slice(0, 80), String(detail).slice(0, 400), String(ip).slice(0, 64));
}
export const auditTail = (n = 200) => db.prepare('SELECT ts, actor, action, detail, ip FROM audit ORDER BY id DESC LIMIT ?').all(n);

// Keep the audit trail bounded (roughly the last 20k events).
setInterval(() => {
  db.exec('DELETE FROM audit WHERE id < (SELECT MAX(id) FROM audit) - 20000');
}, 3_600_000).unref();
