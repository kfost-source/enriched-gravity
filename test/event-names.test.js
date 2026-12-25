// SPDX-License-Identifier: AGPL-3.0-or-later
// The Security page has words for every event that the hub writes into its log.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './support/hub.js';

test('every event the hub writes has a wording', () => {
  const dir = path.join(ROOT, 'server'), page = fs.readFileSync(path.join(ROOT, 'public/js/views/security.js'), 'utf8');
  const named = new Set([.../const EVENTS = \{([\s\S]*?)\n\};/.exec(page)[1].matchAll(/(\w+): '[^']+'/g)].map((m) => m[1]));
  const written = new Set(), unclear = [];
  for (const file of fs.readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.js'))) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    // audit(who, 'event', …), where the event can also be one of two.
    for (const [, event] of text.matchAll(/\baudit\((?:'[^']*'|`[^`]*`|[\w.]+), ([^,]+),/g)) {
      const names = [...event.matchAll(/'(\w+)'/g)].map((m) => m[1]);
      for (const n of names) written.add(n);
      if (!names.length && !event.startsWith('`mcp:')) unclear.push(`${file.replaceAll('\\', '/')}: ${event}`);
    }
    // Events that reach audit() through something else.
    for (const [, n] of text.matchAll(/\b(?:auditRegistration\(|endAccess\(db, |events\.push\(\[)'(\w+)'/g)) written.add(n);
    if (file === 'backup-api.js') for (const [, kind] of text.matchAll(/\bstart\('(\w+)'/g)) written.add(`${kind}_failed`);
  }
  assert.deepEqual(unclear.sort(), ['backup-api.js: `${kind}_failed`', 'oauth.js: action', 'projects.js: action', 'store.js: action'], 'a new way to write an event: teach it to this test');
  assert.ok(written.size > 50, `${written.size} found`);
  assert.deepEqual([...written].filter((n) => !named.has(n)).sort(), []);
});
