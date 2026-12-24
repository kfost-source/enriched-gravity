// SPDX-License-Identifier: AGPL-3.0-or-later
// The download with the programs for the computer at the equipment: exactly the files of this version.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { HARDWARE_FILES } from '../server/hardware-list.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-files-'));
process.env.EG_DATA_DIR = path.join(dir, 'data');
const { zip } = await import('../server/hardware-files.js');
const root = path.resolve(import.meta.dirname, '..');
test.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

test('the download has every file of hardware/ that belongs to the app, and no other', (t) => {
  let tracked;
  try {
    tracked = execFileSync('git', ['ls-files', 'hardware'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean).map((f) => f.slice('hardware/'.length));
  } catch {
    /* not a git folder */
  }
  if (!tracked?.length) return t.skip('needs git');
  assert.deepEqual([...HARDWARE_FILES].sort(), tracked.sort(), 'add the file to server/hardware-list.js, or remove it there');
});

test('other programs can open the zip', (t) => {
  const python = ['python3', 'python'].find((p) => { try { return execFileSync(p, ['--version'], { stdio: 'pipe' }); } catch { return false; } });
  if (!python) return t.skip('needs Python');
  const file = path.join(dir, 'x.zip'), big = 'line\n'.repeat(5000);
  fs.writeFileSync(file, zip([['a/one.txt', Buffer.from('één')], ['a/b/two.txt', Buffer.from(big)], ['a/empty', Buffer.alloc(0)]]));
  const out = JSON.parse(execFileSync(python, ['-c', 'import json,sys,zipfile\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint(json.dumps({n: z.read(n).decode("utf-8") for n in z.namelist()}))', file], { encoding: 'utf8' }));
  assert.deepEqual(out, { 'a/one.txt': 'één', 'a/b/two.txt': big, 'a/empty': '' });
});
