// SPDX-License-Identifier: AGPL-3.0-or-later
// The whole way of an owner with a hub somewhere else: download the program, start it with a code, answer its
// questions, pick a sensor in the app and see its reading. The devices, the MQTT server and Home Assistant are pretend ones.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Hub, cleanEnv, removeDir, tempDir } from './support/hub.js';

const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))']).status === 0);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const options = { skip: !python && 'needs Python 3.8+', timeout: 90_000 };

test('from the download to a live reading (pretend MQTT server)', options, (t) => reaches(t, {
  pretend: 'mqtt_home.py', answers: (port) => `127.0.0.1:${port}\n\nyes\n`, name: 'zigbee2mqtt/water#temperature', switched: /refill\/set/,
}));

test('a sensor that Home Assistant knows goes the same way (pretend Home Assistant)', options, (t) => reaches(t, {
  pretend: 'homeassistant_home.py', name: 'homeassistant:sensor.water', switched: /switched/,
  before: (kept, port) => { // its token is typed on a terminal, which a test doesn't have
    fs.mkdirSync(kept, { mode: 0o700 });
    fs.writeFileSync(path.join(kept, 'homeassistant-token.txt'), 'a-secret.token_1\n', { mode: 0o600 });
    fs.writeFileSync(path.join(kept, 'home.json'), JSON.stringify({ mqtt: null, share: true, homeassistant: { url: `http://127.0.0.1:${port}`, token_file: 'homeassistant-token.txt' } }));
  },
}));

async function reaches(t, { pretend, before, answers = () => '', name, switched }) {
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

  const home = start([path.join(import.meta.dirname, 'support', pretend)]);
  const port = parseInt(await until('the pretend home', () => home.said.includes('\n') && home.said), 10);

  const zip = path.join(dir, 'hardware.zip');
  fs.writeFileSync(zip, Buffer.from(await (await fetch(`${hub.origin}/api/hardware.zip`, { headers: { Cookie: owner.cookie } })).arrayBuffer()));
  assert.equal(spawnSync(python, ['-m', 'zipfile', '-e', zip, dir]).status, 0);
  const { code } = (await owner.call('POST', `/api/projects/${id}/pairing`)).data;
  before?.(path.join(dir, 'kept'), port);
  const program = start([path.join('enriched-gravity', 'hardware', 'home.py'), hub.origin, code, '--name', 'Cellar', '--folder', path.join(dir, 'kept'), '--interval', '0.5'], { cwd: dir });
  program.stdin.end(answers(port));

  const link = await until('the list', async () => (await owner.call('GET', `/api/projects/${id}/links`)).data.links.find((l) => l.fields.length));
  assert.deepEqual(link.fields.map((f) => [f.name, f.suggest.label, f.unit]), [[name, 'Water temp', '°C']], 'the switch is not offered');
  assert.equal(link.fields[0].value ?? null, null, 'no reading before the owner picks it');
  assert.equal((await owner.call('POST', `/api/links/${link.id}/fields`, { add: [{ name: link.fields[0].name }] })).status, 200);
  await until('the reading', async () => Object.values((await owner.call('GET', `/api/projects/${id}`)).data.project.values).some((v) => v.v === 19.5));
  assert.doesNotMatch(program.said, /sync failed|Traceback/);
  assert.doesNotMatch(program.said, /a-secret/, 'the token is not printed');
  assert.doesNotMatch(home.said, switched, 'nothing was switched');
}
