// SPDX-License-Identifier: AGPL-3.0-or-later
// The whole way of an owner with a hub somewhere else: download the program, start it with a code, answer its
// questions, pick a sensor in the app and see its reading. The MQTT server and its devices are pretend ones.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Hub, cleanEnv, removeDir, tempDir } from './support/hub.js';

const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))']).status === 0);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('from the download to a live reading (pretend MQTT server and solar inverter)', { skip: !python && 'needs Python 3.8+', timeout: 90_000 }, async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const dir = tempDir(), stop = [];
  t.after(async () => {
    for (const p of stop) if (p.exitCode === null && p.signalCode === null) { p.kill(); await once(p, 'exit'); }
    removeDir(dir);
  });
  const start = (args, options) => {
    const p = spawn(python, args, { windowsHide: true, env: cleanEnv({ PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' }), ...options });
    p.said = '';
    for (const s of [p.stdout, p.stderr]) s.on('data', (c) => (p.said += c));
    stop.unshift(p);
    return p;
  };
  const until = async (what, check) => {
    for (let i = 0; i < 400; i++) {
      const got = await check();
      if (got) return got;
      await wait(100);
    }
    assert.fail(`not seen: ${what}\n${stop.map((p) => p.said).join('\n---\n')}`);
  };

  const home = start([path.join(import.meta.dirname, 'support', 'mqtt_home.py')]);
  const roof = start([path.join(import.meta.dirname, 'support', 'modbus_home.py')]);
  const port = parseInt(await until('the MQTT server', () => home.said.includes('\n') && home.said), 10);
  const roofPort = parseInt(await until('the inverter', () => roof.said.includes('\n') && roof.said), 10);

  const zip = path.join(dir, 'hardware.zip');
  fs.writeFileSync(zip, Buffer.from(await (await fetch(`${hub.origin}/api/hardware.zip`, { headers: { Cookie: owner.cookie } })).arrayBuffer()));
  assert.equal(spawnSync(python, ['-m', 'zipfile', '-e', zip, dir]).status, 0);
  const { code } = (await owner.call('POST', `/api/projects/${id}/pairing`)).data;
  const program = start([path.join('enriched-gravity', 'hardware', 'home.py'), hub.origin, code, '--name', 'Cellar', '--folder', path.join(dir, 'kept'), '--interval', '0.5'], { cwd: dir });
  // Each answer waits for its question: a "yes" in the wrong place would look around in the network of whoever runs this.
  for (const [question, answer] of [['Address of your MQTT server', `127.0.0.1:${port}`], ['or the address of a device)', `127.0.0.1:${roofPort}`],
    ['Address of another device', ''], ['Address of your Home Assistant', ''], ['to your hub? (yes or no)', 'yes']]) {
    await until(question, () => program.said.includes(question));
    program.stdin.write(`${answer}\n`);
  }
  program.stdin.end();

  const link = await until('the list', async () => (await owner.call('GET', `/api/projects/${id}/links`)).data.links.find((l) => l.fields.length > 1));
  const [water, ...sun] = link.fields.map((f) => [f.name, f.suggest.label, f.unit]);
  assert.deepEqual(water, ['zigbee2mqtt/water#temperature', 'Water temp', '°C']);
  assert.ok(sun.length === 15 && sun.every(([name]) => name.startsWith('modbus:sunny_roof_5/')), `the switch is not offered: ${JSON.stringify(sun)}`);
  assert.deepEqual(sun[0], ['modbus:sunny_roof_5/1.ac.power', 'Sunny Roof 5 Inverter power', 'W']);
  assert.ok(link.fields.every((f) => (f.value ?? null) === null), 'no reading before the owner picks it');
  assert.equal((await owner.call('POST', `/api/links/${link.id}/fields`, { add: [{ name: water[0] }, { name: sun[0][0] }] })).status, 200);
  for (const reading of [19.5, 432.1]) await until(`the reading ${reading}`, async () => Object.values((await owner.call('GET', `/api/projects/${id}`)).data.project.values).some((v) => v.v === reading));
  assert.doesNotMatch(program.said, /sync failed|Traceback/);
  assert.doesNotMatch(roof.said, /WRITE/, 'an inverter is only read');
  assert.doesNotMatch(home.said, /refill\/set/, 'nothing was switched');
});
