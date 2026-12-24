// SPDX-License-Identifier: AGPL-3.0-or-later
// The hub's limits on small boards: test/board_limits_test.py, with random cases decided by the hub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { Hub, NodeClient, cleanEnv, removeDir, tempDir } from './support/hub.js';
import { randomCases } from './support/random-limits.js';

const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))']).status === 0);

test('small boards keep the limits and the emergency stop of the hub (simulated)', { skip: python ? false : 'Python 3.8 or newer is not available' }, (t) => {
  const dir = tempDir();
  t.after(() => removeDir(dir));
  const file = path.join(dir, 'cases.json');
  fs.writeFileSync(file, JSON.stringify(randomCases(300)));
  const run = spawnSync(python, [path.join(import.meta.dirname, 'board_limits_test.py'), file], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr || String(run.error));
  assert.match(run.stderr, /^OK$/m, run.stderr);
  t.diagnostic(run.stderr.match(/Ran \d+ tests/)?.[0]);
});

test('a small board gets them from a real hub and keeps them without it (ordinary Python, pretend parts)', { skip: python ? false : 'Python 3.8 or newer is not available', timeout: 90_000 }, async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const { node, key } = (await owner.call('POST', `/api/projects/${id}/nodes`, { name: 'Pretend board' })).data;
  const url = `/api/projects/${id}/automation`;
  const { doc, base } = (await owner.call('GET', url)).data;
  assert.equal((await owner.call('PUT', url, { base, doc: { ...doc, limits: { refill: { maxOnSec: 3, restSec: 3 } } } })).status, 200);
  const dir = tempDir(), boards = [];
  t.after(async () => {
    for (const b of boards) await b.cut(); // first: a running board writes into the folder
    removeDir(dir);
  });
  const env = cleanEnv({ EG_URL: hub.origin, EG_NODE_ID: node.id, EG_NODE_KEY: key, LIMITS_FILE: path.join(dir, 'limits'), FAIL_SAFE_AFTER: '1000', PYTHONUNBUFFERED: '1' });

  const start = () => {
    const run = spawn(python, [path.join(import.meta.dirname, 'support', 'board_run.py')], { env, windowsHide: true }), gone = once(run, 'exit');
    const board = {
      log: '',
      cut: () => (run.kill('SIGKILL'), gone),
      until: async (what) => {
        for (let i = 0; i < 300 && !what.test(board.log); i++) await new Promise((r) => setTimeout(r, 50));
        assert.match(board.log, what);
        board.log = board.log.slice(board.log.match(what).index + 1);
      },
    };
    for (const s of [run.stdout, run.stderr]) s.on('data', (c) => (board.log += c));
    boards.push(board);
    return board;
  };
  const press = () => owner.call('POST', `/api/projects/${id}/commands`, { channel: 'refill', value: true, source: 'live hardware' });

  let board = start();
  await board.until(/limits are in force \(for 1 of 1/);
  await owner.call('POST', `/api/projects/${id}/stop`, {});
  await board.until(/emergency stop/);
  await board.cut();
  board = start(); // the power came back
  await board.until(/refill is off/);
  assert.equal((await owner.call('POST', `/api/projects/${id}/stop/release`, {})).status, 200);
  await board.until(/limits are in force/);
  await new Promise((r) => setTimeout(r, 3_500)); // the break after the start
  assert.equal((await press()).status, 200);
  await board.until(/refill is on/);
  const on = performance.now();
  await hub.stop();
  await board.until(/refill is off/);
  const ran = performance.now() - on;
  // Later by up to one watchdog time (8 s): the board has one thread, which also waits for the lost hub.
  assert.ok(ran > 1_500 && ran < 12_000, `${ran} ms`);
});

test('the owner sees why a controller cannot keep the limits, and 15 outputs fit a small board', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const base = `/api/projects/${id}`;
  await owner.call('PATCH', base, { sim: false });
  const numbers = [...Array(15).keys()];
  const channels = numbers.flatMap((i) => [
    { key: `pump_number_${i}`, label: `Pump ${i}`, kind: 'actuator', type: 'boolean' },
    { key: `tank_level_${i}`, label: `Tank ${i}`, kind: 'sensor', type: 'number', unit: '%', min: 0, max: 100 },
  ]);
  assert.equal((await owner.call('PUT', `${base}/design`, { channels })).status, 200);
  const limits = Object.fromEntries(numbers.map((i) => [`pump_number_${i}`, { maxOnSec: 60, minOffSec: 60, maxDailySec: 3600, interlocks: [{ sensor: `tank_level_${i}`, block: 'below', at: 10, clear: 20 }] }]));
  const a = (await owner.call('GET', `${base}/automation`)).data;
  await owner.stepUp();
  assert.equal((await owner.call('PUT', `${base}/automation`, { base: a.base, doc: { ...a.doc, limits } })).status, 200);
  const node = await NodeClient.add(hub, owner, id, 'Small board');
  // The longest answer that matters most: the stop, together with an "off" for every output that runs.
  const { revision } = JSON.parse((await node.sync({ values: {}, limits: 0 })).data.limits.set);
  const values = Object.fromEntries(numbers.flatMap((i) => [[`pump_number_${i}`, 1], [`tank_level_${i}`, 50]]));
  await node.sync({ values, limits: revision });
  await owner.call('POST', `${base}/stop`, {});
  const { data, text, headers } = await node.sync({ values, limits: revision });
  assert.equal(JSON.parse(data.limits.set).stop, true);
  assert.equal(data.commands.length, 15);
  const size = text.length + Object.entries(headers).join('\r\n').length + 100;
  const [, kib] = fs.readFileSync(path.join(import.meta.dirname, '..', 'hardware', 'micropython', 'eg_board.py'), 'utf8').match(/^SMALL_REPLY = (\d+) \* 1024/m);
  assert.ok(size > 8_000 && size < (kib - 1) * 1024, `${size} bytes`);

  const shown = async () => (await owner.call('GET', base)).data.project.nodeList[0].refusedLimits;
  assert.equal(await shown(), null);
  for (const [said, seen] of [['too_large', 'too_large'], ['not_understood', 'not_understood'], ['<b>x</b>', null], [['too_large'], null], ['too_large', 'too_large']]) {
    assert.equal((await node.sync({ values: {}, refusedLimits: said })).status, 200);
    assert.equal(await shown(), seen);
  }
  await node.sync({ values: {}, limits: 0 });
  assert.equal(await shown(), null, 'gone once the controller no longer says so');
});
