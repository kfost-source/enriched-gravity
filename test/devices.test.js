// SPDX-License-Identifier: AGPL-3.0-or-later
// The device interface (hardware/DEVICES.md), with pretend hardware only: its Python tests, and
// approved drivers talking to a real hub through the signed link.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Hub, ROOT, cleanEnv, removeDir, tempDir, atEnd, endWith } from './support/hub.js';

const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))']).status === 0);
const skip = python ? false : 'Python 3.8 or newer is not available';
const program = path.join(ROOT, 'hardware', 'devices.py');

test('device drivers keep the rules and fail safe (simulated)', { skip }, (t) => {
  const run = spawnSync(python, [path.join(import.meta.dirname, 'devices_test.py')], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr || String(run.error));
  t.diagnostic(run.stderr.match(/Ran \d+ tests/)?.[0]);
});

test('MQTT: the connection, and finding devices (simulated)', { skip }, (t) => {
  const run = spawnSync(python, [path.join(import.meta.dirname, 'mqtt_test.py')], { encoding: 'utf8', timeout: 300_000 });
  assert.equal(run.status, 0, run.stderr || String(run.error));
  t.diagnostic(run.stderr.match(/Ran \d+ tests/)?.[0]);
});

for (const part of ['Readings', 'Trust', 'Switching']) {
  test(`Home Assistant: ${part.toLowerCase()} (simulated)`, { skip }, (t) => {
    const run = spawnSync(python, [path.join(import.meta.dirname, 'homeassistant_test.py'), part], { encoding: 'utf8', timeout: 120_000 });
    assert.equal(run.status, 0, run.stderr || String(run.error));
    t.diagnostic(run.stderr.match(/Ran \d+ tests/)?.[0]);
  });
}

test('the program at home takes sensors from other sources too (simulated)', { skip }, (t) => {
  const run = spawnSync(python, [path.join(import.meta.dirname, 'sources_test.py')], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr || String(run.error));
  t.diagnostic(run.stderr.match(/Ran \d+ tests/)?.[0]);
});

test('ESPHome devices, asked directly (simulated)', { skip }, (t) => {
  const run = spawnSync(python, [path.join(import.meta.dirname, 'esphome_test.py')], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr || String(run.error));
  t.diagnostic(run.stderr.match(/Ran \d+ tests/)?.[0]);
});

test('Sensors wired to a Raspberry Pi (simulated)', { skip }, (t) => {
  const run = spawnSync(python, [path.join(import.meta.dirname, 'wired_test.py')], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr || String(run.error));
  t.diagnostic(run.stderr.match(/Ran \d+ tests/)?.[0]);
});

test('Devices that answer in JSON (simulated)', { skip }, (t) => {
  const run = spawnSync(python, [path.join(import.meta.dirname, 'json_test.py')], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr || String(run.error));
  t.diagnostic(run.stderr.match(/Ran \d+ tests/)?.[0]);
});

test('Modbus: solar inverters, batteries and meters (simulated)', { skip }, (t) => {
  const run = spawnSync(python, [path.join(import.meta.dirname, 'modbus_test.py')], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr || String(run.error));
  t.diagnostic(run.stderr.match(/Ran \d+ tests/)?.[0]);
});

test('devices found over MQTT report to the hub and obey it (pretend MQTT server)', { skip }, async (t) => {
  const { port, said } = await pretendHome(t);
  const log = await obeys(t, (config) => [program, 'run', config, '--interval', '0.5'], /connected to 127/, true, findAll(port));
  assert.doesNotMatch(log, /sensor fault/);
  assert.match(said(), /refill\/set OFF[^]*refill\/set ON[^]*refill\/set OFF/);
});

test('Wi-Fi devices without a server: asking, finding and switching them (simulated)', { skip }, (t) => {
  const run = spawnSync(python, [path.join(import.meta.dirname, 'wifi_test.py')], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr || String(run.error));
  t.diagnostic(run.stderr.match(/Ran \d+ tests/)?.[0]);
});

test('Wi-Fi devices report to the hub and obey it, also with a password (pretend devices)', { skip }, async (t) => {
  const { said } = await pretendHome(t, 'wifi_home.py');
  const [water, refill] = said().split('\n')[0].trim().split(' ');
  const setUp = (config, env) => {
    fs.writeFileSync(path.join(path.dirname(config), 'wifi-passwords.json'), JSON.stringify({ a8032ab12345: ['admin', 'a-secret'] }), { mode: 0o600 });
    const found = spawnSync(python, [program, 'find', 'wifi', '--out', config], { input: `${water} ${refill}\n1 8\nnone\n`, encoding: 'utf8', env, timeout: 30_000 });
    assert.equal(found.status, 0, found.stderr + found.stdout);
    assert.doesNotMatch(found.stdout + fs.readFileSync(config, 'utf8'), /a-secret/);
  };
  const log = await obeys(t, (config) => [program, 'run', config, '--interval', '0.5'], /./, true, setUp);
  assert.doesNotMatch(log, /sensor fault|a-secret/);
  assert.match(said(), /SET false -[^]*SET true 120[^]*SET false -/);
});

test('the program at home reports to the hub and obeys it (pretend MQTT server)', { skip }, async (t) => {
  const { port, said } = await pretendHome(t);
  const setUp = (config, env) => {
    findAll(port)(config, env);
    const folder = path.dirname(config);
    fs.writeFileSync(path.join(folder, 'node.env'), `EG_URL=${env.EG_URL}\nEG_NODE_ID=${env.EG_NODE_ID}\nEG_NODE_KEY=${env.EG_NODE_KEY}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(folder, 'home.json'), JSON.stringify({ mqtt: { host: '127.0.0.1', port }, share: true }));
  };
  await obeys(t, (config) => [path.join(path.dirname(program), 'home.py'), '--folder', path.dirname(config), '--interval', '0.5'], /Running/, true, setUp);
  assert.match(said(), /refill\/set OFF[^]*refill\/set ON[^]*refill\/set OFF/);
});

test('MicroPython client: signed link, limits and safe state (ordinary Python, pretend board)', { skip }, (t) => {
  const run = spawnSync(python, [path.join(import.meta.dirname, 'board_test.py')], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr || String(run.error));
  t.diagnostic(run.stderr.match(/Ran \d+ tests/)?.[0]);
});

test('approved drivers report to the hub and obey it (simulated)', { skip }, (t) => obeys(t, (config) => [program, 'run', config, '--fake', '--interval', '0.5'], /FAKE devices/, true));

test('the MicroPython client talks to a real hub (ordinary Python, pretend parts)', { skip }, (t) =>
  obeys(t, () => [path.join(import.meta.dirname, 'support', 'board_run.py')], /signed link/));

async function pretendHome(t, file = 'mqtt_home.py') {
  const home = spawn(python, [path.join(import.meta.dirname, 'support', file)], { windowsHide: true });
  endWith(t, home);
  let said = '';
  home.stdout.on('data', (c) => (said += c));
  for (let i = 0; i < 200 && !said.includes('\n'); i++) await new Promise((r) => setTimeout(r, 50));
  return { port: parseInt(said, 10), said: () => said };
}

const findAll = (port) => (config, env) => {
  const found = spawnSync(python, [program, 'find', `127.0.0.1:${port}`, '--seconds', '1', '--out', config], { input: 'all\nnone\n', encoding: 'utf8', env, timeout: 30_000 });
  assert.equal(found.status, 0, found.stderr);
  assert.match(found.stdout, /Water temp \(°C\)[^]*SWITCH {2}Refill/);
};

async function obeys(t, command, words, keepsLimits = false, find = null) {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const { node, key } = (await owner.call('POST', `/api/projects/${id}/nodes`, { name: 'Pretend board' })).data;
  const dir = tempDir();
  atEnd(t, () => removeDir(dir));
  const config = path.join(dir, 'devices.json');
  if (!find) fs.writeFileSync(config, JSON.stringify({
    interface: 1,
    devices: [
      { id: 'water', driver: 'ds18b20', settings: { serial: '28-0123456789ab' }, channels: { temperature: 'water_temp' } },
      { id: 'refill', driver: 'relay', settings: { pin: 17 }, channels: { on: 'refill' }, limits: { on: { maxOnSec: null } } },
    ],
  }));
  const env = cleanEnv({ EG_URL: hub.origin, EG_NODE_ID: node.id, EG_NODE_KEY: key, PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' });
  find?.(config, env);
  const approve = spawnSync(python, [program, 'approve', config], { input: 'yes\n', encoding: 'utf8', env });
  assert.equal(approve.status, 0, approve.stderr);

  const run = endWith(t, spawn(python, command(config), { env, cwd: dir, windowsHide: true }));
  let log = '';
  for (const s of [run.stdout, run.stderr]) s.on('data', (c) => (log += c));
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
  return log;
}
