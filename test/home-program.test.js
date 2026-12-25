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

test('from the download to a live reading (pretend MQTT server)', { skip: !python && 'needs Python 3.8+', timeout: 90_000 }, async (t) => {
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

  const home = start([path.join(import.meta.dirname, 'support', 'mqtt_home.py'), 'quiet']);
  const port = parseInt(await until('the MQTT server', () => home.said.includes('\n') && home.said), 10);

  const zip = path.join(dir, 'hardware.zip');
  fs.writeFileSync(zip, Buffer.from(await (await fetch(`${hub.origin}/api/hardware.zip`, { headers: { Cookie: owner.cookie } })).arrayBuffer()));
  assert.equal(spawnSync(python, ['-m', 'zipfile', '-e', zip, dir]).status, 0);
  const { code } = (await owner.call('POST', `/api/projects/${id}/pairing`)).data;
  const program = start([path.join('enriched-gravity', 'hardware', 'home.py'), hub.origin, code, '--name', 'Cellar', '--folder', path.join(dir, 'kept'), '--interval', '0.5'], { cwd: dir });
  program.stdin.end(`127.0.0.1:${port}\nyes\n`);

  const link = await until('the list', async () => (await owner.call('GET', `/api/projects/${id}/links`)).data.links.find((l) => l.fields.length > 1));
  assert.deepEqual(link.fields.map((f) => [f.name, f.suggest.label, f.unit]).sort(), [['zigbee2mqtt/cellar#temperature', 'Cellar temp', '°C'], ['zigbee2mqtt/water#temperature', 'Water temp', '°C']], 'the switch is not offered');
  for (const f of link.fields) assert.equal(f.value ?? null, null, 'no reading before the owner picks it');
  assert.equal((await owner.call('POST', `/api/links/${link.id}/fields`, { add: link.fields.map((f) => ({ name: f.name })) })).status, 200);
  const values = async () => Object.values((await owner.call('GET', `/api/projects/${id}`)).data.project.values);
  const water = await until('the reading', async () => (await values()).find((v) => v.v === 19.5 && v.t !== null));
  assert.ok(Math.abs(Date.now() - water.t) < 10_000, `it is from now: ${Date.now() - water.t} ms`);
  const cellar = await until('the old message', async () => (await values()).find((v) => v.v === 8));
  assert.equal(cellar.t, null, 'nobody knows its age');
  assert.doesNotMatch(program.said, /sync failed|Traceback/);
  assert.doesNotMatch(home.said, /refill\/set/, 'nothing was switched');
});
