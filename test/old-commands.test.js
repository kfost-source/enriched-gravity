// SPDX-License-Identifier: AGPL-3.0-or-later
// The real hub and the real controller programs, with a simulated air pump that is safe when it runs. A command that
// was given before a safe state must not stop it again, however often the hub repeats it.
// Only the controller knows that this pump is safe when it runs. For the hub, 0 is an "off", which it repeats until it is confirmed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { Hub, NodeClient } from './support/hub.js';

const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))']).status === 0);
const CLIENTS = {
  'eg_node.py': ['node_run.py', /limits are in force/, /ignored command for refill: it is from before|ignored command for refill: outputs were just put/],
  'eg_board.py': ['board_run.py', /limits are in force/, /refused command for refill: it was (given before the output was made safe|sent before)/],
};

for (const [name, [file, ready, refused]] of Object.entries(CLIENTS)) {
  test(`${name}: an old "off" does not stop an air pump that a fault switched on, a new one does (simulated)`, { skip: python ? false : 'Python 3.8 or newer is not available', timeout: 60_000 }, async (t) => {
    const { hub, owner } = await Hub.claimed(t);
    const { id } = await owner.project();
    const base = `/api/projects/${id}`;
    await owner.call('PATCH', base, { sim: false });
    const a = (await owner.call('GET', `${base}/automation`)).data;
    await owner.stepUp();
    assert.equal((await owner.call('PUT', `${base}/automation`, { base: a.base, doc: { ...a.doc, limits: { refill: { maxOnSec: 600, restSec: 1 } } } })).status, 200);
    const node = await NodeClient.add(hub, owner, id);
    const run = spawn(python, [path.join(import.meta.dirname, 'support', file)], {
      env: { ...process.env, EG_URL: hub.origin, EG_NODE_ID: node.id, EG_NODE_KEY: node.key, LIMITS_FILE: path.join(hub.dataDir, 'kept.limits'), SAFE_ON: '1', PYTHONUNBUFFERED: '1' }, windowsHide: true,
    });
    t.after(() => run.kill());
    let log = '';
    for (const s of [run.stdout, run.stderr]) s.on('data', (d) => (log += d));
    /** Waits for it, and forgets everything up to there. */
    const until = async (what) => {
      for (let i = 0; i < 300 && !what.test(log); i++) await new Promise((r) => setTimeout(r, 50));
      assert.match(log, what);
      const { 0: found, index } = log.match(what);
      log = log.slice(index + found.length);
    };
    const press = async () => assert.equal((await owner.call('POST', `${base}/commands`, { channel: 'refill', value: 0, source: 'live hardware' })).status, 200);

    await until(ready);
    await new Promise((r) => setTimeout(r, 2_500)); // the break after the start
    log = '';
    await press();
    await until(/refill is off/); // the pretend sensor breaks once now, before the hub hears that this was done
    await until(/refill is on/);
    await until(refused);
    await new Promise((r) => setTimeout(r, 3_000)); // the hub goes on repeating it
    assert.doesNotMatch(log, /refill is off/);
    await press();
    await until(/refill is off/);
    await new Promise((r) => setTimeout(r, 1_500));
    assert.doesNotMatch(log, /refill is on/, 'and it stays off');
  });
}
