// SPDX-License-Identifier: AGPL-3.0-or-later
// `git pull` refuses to replace a file the owner has changed. An `npm install` as the guide used
// to give it writes to package.json, which almost every version changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

test('no instruction makes an owner change a file that the next update replaces', () => {
  let found = 0;
  for (const file of ['README.md', 'server/ai.js']) {
    for (const [command] of fs.readFileSync(path.join(root, file), 'utf8').matchAll(/npm install [^`\r\n]*/g)) {
      found++;
      assert.match(command, /--no-save/, `${file}: ${command}`);
    }
  }
  assert.ok(found >= 2, 'the instructions are still found');
});

test('the changelog has an entry for this version', () => {
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.match(version, /^1\.\d+\.\d+(-beta\.\d+)?$/);
  assert.ok(fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8').replaceAll('\r', '').includes(`\n## ${version}\n`));
});
