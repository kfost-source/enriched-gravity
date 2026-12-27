// SPDX-License-Identifier: AGPL-3.0-or-later
// The whole way of an owner with a hub somewhere else: download the program, start it with a code, answer its
// questions, pick a sensor in the app and see its reading. The MQTT server and its devices are pretend ones.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { Hub, cleanEnv, removeDir, tempDir } from './support/hub.js';

const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))']).status === 0);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** A folder for test `t`, programs that end with it, and a way to wait for what they do. */
function place(t) {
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
  return { dir, start, until };
}

test('from the download to a live reading (pretend MQTT server, solar inverter and weather station)', { skip: !python && 'needs Python 3.8+', timeout: 90_000 }, async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const { dir, start, until } = place(t);
  const home = start([path.join(import.meta.dirname, 'support', 'mqtt_home.py'), 'quiet']);
  const roof = start([path.join(import.meta.dirname, 'support', 'modbus_home.py')]);
  const port = parseInt(await until('the MQTT server', () => home.said.includes('\n') && home.said), 10);
  const roofPort = parseInt(await until('the inverter', () => roof.said.includes('\n') && roof.said), 10);

  const station = http.createServer((req, res) => res.end(JSON.stringify(req.url === '/live?key=not-for-the-hub' ? { outside: { temp: '7.25 °C' }, key: 'not-for-the-hub' } : {})));
  station.listen(0, '127.0.0.1');
  await once(station, 'listening');
  t.after(() => station.closeAllConnections());
  t.after(() => station.close());

  const zip = path.join(dir, 'hardware.zip');
  fs.writeFileSync(zip, Buffer.from(await (await fetch(`${hub.origin}/api/hardware.zip`, { headers: { Cookie: owner.cookie } })).arrayBuffer()));
  assert.equal(spawnSync(python, ['-m', 'zipfile', '-e', zip, dir]).status, 0);
  const { code } = (await owner.call('POST', `/api/projects/${id}/pairing`)).data;
  const program = start([path.join('enriched-gravity', 'hardware', 'home.py'), hub.origin, code, '--name', 'Cellar', '--folder', path.join(dir, 'kept'), '--interval', '0.5'], { cwd: dir });
  // Each answer waits for its question: a "yes" in the wrong place would look around in the network of whoever runs this.
  for (const [question, answer] of [['Address of your MQTT server', `127.0.0.1:${port}`], ['Wi-Fi plugs, meters', 'no'], ['or the address of a device)', `127.0.0.1:${roofPort}`],
    ['Address of another device', ''], ['Address of your Home Assistant', ''], ['Address of an ESPHome device', ''],
    ['Such an address', `http://127.0.0.1:${station.address().port}/live?key=not-for-the-hub`], ['Which of these', '1'], ['What do you call this device', 'Weather'], ['Name of', 'Outside'],
    ['measure all of these itself', 'yes'], ['(empty if that is all): ', ''], ['to your hub? (yes or no)', 'yes']]) {
    await until(question, () => program.said.includes(question));
    program.stdin.write(`${answer}\n`);
  }
  program.stdin.end();

  const link = await until('the list', async () => (await owner.call('GET', `/api/projects/${id}/links`)).data.links.find((l) => l.fields.length >= 18));
  const names = (own) => link.fields.filter((f) => f.name.startsWith('modbus:') === own && !f.name.startsWith('json:')).map((f) => [f.name, f.suggest.label, f.unit]), sun = names(true);
  assert.deepEqual(names(false).sort(), [['zigbee2mqtt/cellar#temperature', 'Cellar temp', '°C'], ['zigbee2mqtt/water#temperature', 'Water temp', '°C']], 'the switch is not offered');
  assert.ok(sun.length === 15 && sun.every(([name]) => /^modbus:sunny_roof_5_[0-9a-f]{8}\//.test(name)), JSON.stringify(sun));
  assert.deepEqual([sun[0][0].split('/')[1], ...sun[0].slice(1)], ['1.ac.power', 'Sunny Roof 5 Inverter power', 'W']);
  const weather = link.fields.find((f) => f.name.startsWith('json:'));
  assert.match(weather.name, /^json:weather_[0-9a-f]{8}\/outside_[0-9a-f]{8}$/);
  assert.deepEqual([weather.suggest.label, weather.unit], ['Weather Outside', '°C']);
  for (const f of link.fields) assert.equal(f.value ?? null, null, 'no reading before the owner picks it');
  assert.equal((await owner.call('POST', `/api/links/${link.id}/fields`, { add: [...names(false), sun[0], [weather.name]].map(([name]) => ({ name })) })).status, 200);
  const values = async () => Object.values((await owner.call('GET', `/api/projects/${id}`)).data.project.values);
  for (const reading of [19.5, 432.1, 7.25]) {
    const it = await until(`the reading ${reading}`, async () => (await values()).find((v) => v.v === reading && v.t !== null));
    assert.ok(Math.abs(Date.now() - it.t) < 10_000, `it is from now: ${Date.now() - it.t} ms`);
  }
  const cellar = await until('the old message', async () => (await values()).find((v) => v.v === 8));
  assert.equal(cellar.t, null, 'nobody knows its age');
  // An output that this computer does not have: the owner reads why, in words that fit this program.
  const { revision } = (await owner.call('GET', `/api/projects/${id}`)).data.project;
  assert.equal((await owner.call('POST', `/api/projects/${id}/channels`, { revision, channel: { key: 'heater', label: 'Heater', kind: 'actuator', type: 'boolean' } })).status, 200);
  assert.equal((await owner.call('POST', `/api/projects/${id}/commands`, { channel: 'heater', value: true, source: 'live hardware' })).status, 200);
  await until('the refusal', () => /refused command for heater: .*/.test(program.said));
  assert.match(program.said, /refused command for heater: this computer has no output with this key\. A switch has to be approved there first/);
  assert.doesNotMatch(program.said, /sync failed|Traceback/);
  assert.doesNotMatch(program.said + JSON.stringify((await owner.call('GET', `/api/projects/${id}/links`)).data), /not-for-the-hub/, 'the key in the address stays there');
  assert.doesNotMatch(roof.said, /WRITE/, 'an inverter is only read');
  assert.doesNotMatch(home.said, /refill\/set/, 'nothing was switched');
});

test('a switch is chosen and approved where the program runs, and then offered in the app', { skip: !python && 'needs Python 3.8+', timeout: 90_000 }, async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = (await owner.call('POST', '/api/projects', { name: 'Workshop', tier: 1 })).data.project;
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const { node, key } = (await owner.call('POST', `/api/projects/${id}/nodes`, { name: 'Cellar' })).data;
  const { dir, start, until } = place(t);
  const home = start([path.join(import.meta.dirname, 'support', 'mqtt_home.py')]);
  const port = parseInt(await until('the MQTT server', () => home.said.includes('\n') && home.said), 10);
  fs.writeFileSync(path.join(dir, 'node.env'), `EG_URL=${hub.origin}\nEG_NODE_ID=${node.id}\nEG_NODE_KEY=${key}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'home.json'), JSON.stringify({ mqtt: { host: '127.0.0.1', port }, share: true }));
  const program = start([path.join(import.meta.dirname, '../hardware/home.py'), '--folder', dir, '--interval', '0.5', '--add', 'switches']);
  for (const [question, answer] of [['Wi-Fi plugs, meters', 'no'], ['Which ones?', 'all'], ['the longest it may stay on', 'none'], ['Type yes', 'yes']]) {
    await until(question, () => program.said.includes(question));
    program.stdin.write(`${answer}\n`);
  }
  const project = async () => (await owner.call('GET', `/api/projects/${id}`)).data.project;
  await until('the offer', async () => (await project()).nodeList[0].unused.length);
  const now = await project();
  assert.deepEqual(now.nodeList[0].unused, [{ key: 'refill', type: 'boolean', kind: 'actuator' }]);
  assert.deepEqual(now.channelDefs, [], 'the hub adds nothing by itself');
  const added = await owner.call('POST', `/api/projects/${id}/channels`, { revision: now.revision, channel: { key: 'refill', kind: 'actuator', type: 'boolean', label: 'Refill' } });
  assert.equal(added.status, 200, added.text);
  assert.deepEqual((await project()).nodeList[0].unused, []);
  await until('its state', async () => (await project()).values.refill);
  assert.equal((await owner.call('POST', `/api/projects/${id}/commands`, { channel: 'refill', value: true, source: 'live hardware' })).status, 200);
  await until('the plug', () => /refill\/set ON/.test(home.said));
});
