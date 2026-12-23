// SPDX-License-Identifier: AGPL-3.0-or-later
// Loaded into a test hub before the server. Writes down every change that reaches the database, in the order it
// happens: whether SQLite waits for the disk with it, how long it took, and what was changed.
// A test cannot cut the power, and ending the hub's process loses nothing, so this is the closest it gets.
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const file = process.env.TEST_COMMITS;
const { prepare, exec } = DatabaseSync.prototype;
const open = new WeakMap(); // connection -> the changes of its transaction so far
const isWrite = /^\s*(INSERT|UPDATE|DELETE|REPLACE)/i;

function committed(db, changes, ms) {
  const { synchronous } = prepare.call(db, 'PRAGMA synchronous').get();
  fs.appendFileSync(file, `${JSON.stringify({ waits: synchronous >= 2, ms, changes })}\n`);
}

DatabaseSync.prototype.prepare = function (sql) {
  const db = this, st = prepare.call(db, sql);
  if (!isWrite.test(sql)) return st;
  const run = st.run.bind(st);
  st.run = (...values) => {
    const t = performance.now(), out = run(...values), change = { sql, values };
    if (open.has(db)) open.get(db).push(change);
    else committed(db, [change], performance.now() - t);
    return out;
  };
  return st;
};
DatabaseSync.prototype.exec = function (sql) {
  const t = performance.now();
  exec.call(this, sql);
  if (/^\s*BEGIN/i.test(sql)) open.set(this, []);
  if (/\b(COMMIT|ROLLBACK)\b/i.test(sql)) {
    const changes = open.get(this) || [];
    open.delete(this);
    if (/\bCOMMIT\b/i.test(sql) && changes.length) committed(this, changes, performance.now() - t);
  }
};
