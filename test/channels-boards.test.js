// SPDX-License-Identifier: AGPL-3.0-or-later
// An output added by hand, with the real controller programs on pretend parts, and through a backup and a restore.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { cleanEnv, Hub, NodeClient, ROOT } from './support/hub.js';
import { confirmRestore, createBackup, prepareRestore } from '../server/backup.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))']).status === 0);

async function setUp(t, { sim }) {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = (await owner.call('POST', '/api/projects', { name: 'By hand', tier: 1 })).data.project;
  const base = `/api/projects/${id}`;
  if (!sim) await owner.call('PATCH', base, { sim: false });
  const project = async () => (await owner.call('GET', base)).data.project;
  const add = async (channel) => {
    const r = await owner.call('POST', `${base}/channels`, { revision: (await project()).revision, channel });
    assert.equal(r.status, 200, r.text);
  };
  return { hub, owner, base, id, project, add };
}
const refill = { key: 'refill', label: 'Refill', kind: 'actuator', type: 'boolean' };

// The pretend part of node_run.py is a pump that runs from the start, and the one of board_run.py is off.
for (const [program, start] of [['node_run.py', 1], ['board_run.py', 0]]) {
  test(`${program}: a new output stays as it is until the owner switches it (simulated)`, { skip: python ? false : 'Python 3.8 or newer is not available', timeout: 60_000 }, async (t) => {
    const { hub, owner, base, id, add, project } = await setUp(t, { sim: false });
    const node = await NodeClient.add(hub, owner, id);
    const run = spawn(python, [path.join(ROOT, 'test/support', program)], { env: cleanEnv({ EG_URL: hub.origin, EG_NODE_ID: node.id, EG_NODE_KEY: node.key, LIMITS_FILE: path.join(hub.dataDir, 'limits.json') }) });
    t.after(() => run.kill());
    let said = '';
    for (const s of [run.stdout, run.stderr]) s.on('data', (d) => (said += d));
    const until = async (rx) => { for (let i = 0; i < 300 && !rx.test(said); i++) await wait(50); assert.match(said, rx); };
    await until(/limits are in force/);
    await add(refill); // while the controller runs
    await wait(4000);
    assert.doesNotMatch(said, start ? /refill is off/ : /refill is on/);
    assert.equal((await project()).values.refill.v, start, 'the hub shows what the controller says');
    const set = async (value) => assert.equal((await owner.call('POST', `${base}/commands`, { channel: 'refill', value, source: 'live hardware' })).status, 200);
    for (const value of [1 - start, start]) {
      said = '';
      await set(value);
      await until(value ? /refill is on/ : /refill is off/);
    }
  });
}

test('a sensor and an output added by hand come back with a backup', async (t) => {
  const { hub, owner, base, project, add } = await setUp(t, { sim: true });
  await add({ key: 'tank_level', label: 'Tank level', kind: 'sensor', type: 'number', unit: '%', min: 0, max: 100, usual: 60, warnLow: 20 });
  await add(refill);
  await wait(1500); // a first reading
  const before = await project(), file = path.join(hub.dataDir, 'kept.egbackup'), passphrase = 'copper lantern river maple';
  await createBackup({ dataDir: hub.dataDir, out: file, passphrase, app: 'test', N: 1024 });
  await owner.call('PUT', `${base}/design`, { channels: [] });
  await confirmRestore(hub.dataDir, await prepareRestore({ dataDir: hub.dataDir, file, passphrase }));
  await hub.restart();
  assert.equal((await owner.signIn(await hub.code())).status, 200);
  await owner.refresh();
  const after = await project();
  assert.deepEqual(after.channelDefs, before.channelDefs);
  assert.equal(after.revision, before.revision);
  await wait(1500);
  const { values } = await project();
  assert.equal(values.refill.v, 0);
  assert.ok(Math.abs(values.tank_level.v - 60) < 10);
  const again = await owner.call('POST', `${base}/channels`, { revision: after.revision, channel: { ...refill, key: 'tank_level' } });
  assert.equal(again.data.error, 'key_used');
});
