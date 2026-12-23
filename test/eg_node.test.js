// SPDX-License-Identifier: AGPL-3.0-or-later
// Runs the Python tests of the hardware client (simulated hardware only) as part of npm test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

test('hardware client: safe on faults, refusals, outages and stops (simulated)', (t) => {
  const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))']).status === 0);
  if (!python) return t.skip('Python 3.8 or newer is not available');
  const run = spawnSync(python, [path.join(import.meta.dirname, 'eg_node_test.py')], { encoding: 'utf8', timeout: 240_000 });
  assert.equal(run.status, 0, run.stderr || String(run.error));
  assert.match(run.stderr, /^OK/m, 'the tests ran to their end');
  t.diagnostic(run.stderr.match(/Ran \d+ tests/)?.[0]);
});
