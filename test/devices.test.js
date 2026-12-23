// SPDX-License-Identifier: AGPL-3.0-or-later
// The device interface (hardware/DEVICES.md), with pretend hardware only: its Python tests, and
// approved drivers talking to a real hub through the signed link.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { Hub, ROOT, cleanEnv, removeDir, tempDir } from './support/hub.js';

const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))']).status === 0);
const skip = python ? false : 'Python 3.8 or newer is not available';
const program = path.join(ROOT, 'hardware', 'devices.py');

test('device drivers keep the rules and fail safe (simulated)', { skip }, (t) => {
  const run = spawnSync(python, [path.join(import.meta.dirname, 'devices_test.py')], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr || String(run.error));
  t.diagnostic(run.stderr.match(/Ran \d+ tests/)?.[0]);
});

test('MicroPython client: signed link, limits and safe state (ordinary Python, pretend board)', { skip }, (t) => {
  const run = spawnSync(python, [path.join(import.meta.dirname, 'board_test.py')], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr || String(run.error));
  t.diagnostic(run.stderr.match(/Ran \d+ tests/)?.[0]);
});

test('approved drivers report to the hub and obey it (simulated)', { skip }, (t) => obeys(t, (config) => [program, 'run', config, '--fake', '--interval', '0.5'], /FAKE devices/, true));

test('the MicroPython client talks to a real hub (ordinary Python, pretend parts)', { skip }, (t) =>
  obeys(t, () => [path.join(import.meta.dirname, 'support', 'board_run.py')], /signed link/));

async function obeys(t, command, words, keepsLimits = false) {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const { node, key } = (await owner.call('POST', `/api/projects/${id}/nodes`, { name: 'Pretend board' })).data;
  const dir = tempDir();
  let end = () => {};
  t.after(async () => {
    await end(); // first: it runs in that folder
    removeDir(dir);
  });
  const config = path.join(dir, 'devices.json');
  fs.writeFileSync(config, JSON.stringify({
    interface: 1,
    devices: [
      { id: 'water', driver: 'ds18b20', settings: { serial: '28-0123456789ab' }, channels: { temperature: 'water_temp' } },
      { id: 'refill', driver: 'relay', settings: { pin: 17 }, channels: { on: 'refill' }, limits: { on: { maxOnSec: null } } },
    ],
  }));
  const env = cleanEnv({ EG_URL: hub.origin, EG_NODE_ID: node.id, EG_NODE_KEY: key, PYTHONDONTWRITEBYTECODE: '1' });
  const approve = spawnSync(python, [program, 'approve', config], { input: 'yes\n', encoding: 'utf8', env });
  assert.equal(approve.status, 0, approve.stderr);

  const run = spawn(python, command(config), { env, cwd: dir, windowsHide: true });
  let log = '';
  for (const s of [run.stdout, run.stderr]) s.on('data', (c) => (log += c));
  const gone = once(run, 'exit');
  end = async () => {
    run.kill();
    await gone;
  };
  const values = async () => (await owner.call('GET', `/api/projects/${id}`)).data.project.values;
  const until = async (check) => {
    for (let i = 0; i < 200; i++) {
      if (await check(await values())) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail(`not seen: ${JSON.stringify(await values())}\n${log}`);
  };
  await until((v) => v.water_temp?.v === 19.5 && v.refill?.v === 0);
  // A controller refuses a press that may be older than its safe state at the start. One slow request is
  // enough for that right after the start, so press again after a while, as a person would.
  let looks = 0;
  await until(async (v) => {
    if (v.refill?.v === 1) return true;
    if (looks++ % 40) return false;
    const sent = await owner.call('POST', `/api/projects/${id}/commands`, { channel: 'refill', value: true, source: 'live hardware' });
    assert.equal(sent.status, 200, JSON.stringify(sent.data));
    return false;
  });
  // The hub says so if a controller does not keep its limits. An emergency stop reaches both kinds.
  const stop = (await owner.call('POST', `/api/projects/${id}/stop`)).data;
  assert.equal(stop.stop, true);
  await until((v) => v.refill?.v === 0);
  const unprotected = async () => (await owner.call('GET', `/api/projects/${id}/automation`)).data.unprotected;
  for (let i = 0; keepsLimits && i < 100 && (await unprotected()).length; i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(await unprotected(), keepsLimits ? [] : ['Pretend board']);
  assert.match(log, words);
}
