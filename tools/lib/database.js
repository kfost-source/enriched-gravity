// SPDX-License-Identifier: AGPL-3.0-or-later
// For the tests and tools that look into the database of a hub while it runs.
import { DatabaseSync } from 'node:sqlite';

/** Opens a database that a hub may be writing to, and waits up to `wait` ms for it instead of failing at once with
 *  "database is locked". The option `timeout` of DatabaseSync does the same, but Node before 22.16 ignores it. */
export function openDatabase(file, { wait = 5000, ...options } = {}) {
  const db = new DatabaseSync(file, options);
  db.exec(`PRAGMA busy_timeout = ${wait}`);
  return db;
}
