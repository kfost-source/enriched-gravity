// SPDX-License-Identifier: AGPL-3.0-or-later
// hardware/board.py: from a board with nothing but MicroPython to a live reading and an output that obeys. The board is
// a pretend one (test/support/pretend_board.py), the hub is real. test/micropython/board.js runs this again with the
// real MicroPython in the pretend board.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Hub, cleanEnv, removeDir, tempDir } from './support/hub.js';

const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))']).status === 0);
const skip = !python && 'needs Python 3.8+';
const micropython = process.env.MICROPYTHON_NO_THREADS || process.env.MICROPYTHON; // checks.yml says why without threads
const env = (more) => cleanEnv({ PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1', ...(micropython && { MICROPYTHON: micropython }), ...more });

test('setting up a small board: refusals, a pulled cable, files of the owner (pretend board)', { skip, timeout: 600_000 }, (t) => {
  const run = spawnSync(python, [path.join(import.meta.dirname, 'setup_test.py')], { encoding: 'utf8', timeout: 590_000, env: env() });
  assert.equal(run.status, 0, run.stderr || String(run.error));
  t.diagnostic(run.stderr.match(/Ran \d+ tests/)?.[0]);
});

test('from an empty board to a live reading, with one command (pretend board)', { skip, timeout: 240_000 }, async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const { code } = (await owner.call('POST', `/api/projects/${id}/pairing`)).data;
  const dir = tempDir(), folder = path.join(dir, 'board');
  const program = spawn(python, [path.join(import.meta.dirname, 'support', 'pretend_board.py'), folder, hub.origin, code, '--name', 'Shed board'], { windowsHide: true, env: env() });
  let said = '', seen = 0;
  for (const s of [program.stdout, program.stderr]) s.on('data', (c) => (said += String(c).replaceAll('\r', '')));
  t.after(async () => {
    if (program.exitCode === null) { program.stdin.end(); await once(program, 'exit'); }
    removeDir(dir);
  });
  const until = async (what, check) => {
    for (let i = 0; i < 600; i++) {
      const got = await check();
      if (got) return got;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail(`not seen: ${what}\n${said}`);
  };
  /** Wait for a question, and answer it. */
  const answer = async (question, text) => {
    await until(question, () => (said.slice(seen).match(question) || /ENDED/.test(said)));
    assert.match(said.slice(seen), question, said);
    seen = said.length;
    program.stdin.write(`${text}\n`);
  };
  await answer(/Which one is the board\?.*Number: $/, '2');
  await answer(/1 {2}Shed\n[^]*Which one\?.*: $/, '1');
  await answer(/Password of Shed: $/, 'wrong password');
  await answer(/The password is wrong\.[^]*Which one\?.*: $/, 'Shed');
  await answer(/Password of Shed: $/, 'right password');
  await answer(/SDA and SCL.*: $/, '4 5');
  await answer(/I2C address 68[^]*1 {2}Air temperature and humidity[^]*Number.*: $/, '1');
  await answer(/thermometers: the pin.*: $/, '15');
  await answer(/Found: 28-0123456789ab[^]*Relay or transistor[^]*Number.*: $/, '3');
  await answer(/GPIO number: $/, '15');
  await answer(/already used[^]*GPIO number: $/, '17');
  await answer(/low\? yes or no \[no\]: $/, '');
  await answer(/safe state is on.*\[no\]: $/, '');
  await answer(/Is one of these connected\?.*: $/, '');
  // The project has water_temp, and nothing for the air.
  const { data } = await owner.call('GET', `/api/projects/${id}`);
  const place = (kind) => data.project.channelDefs.filter((c) => c.kind === kind && (c.type === 'boolean') === (kind === 'actuator')).map((c) => c.key);
  await answer(/sht31: Air temperature \(°C\)[^]*Which sensor.*: $/, '');
  await answer(/sht31: Relative humidity \(%\)[^]*Which sensor.*: $/, '');
  await answer(/ds18b20: Water temperature \(°C\)[^]*Which sensor.*: $/, String(place('sensor').indexOf('water_temp') + 1));
  await answer(/relay: Switched on[^]*Which output.*: $/, String(place('actuator').indexOf('refill') + 1));
  await answer(/longest it may stay on.*: $/, '60');
  await answer(/Air temperature\n +Relative humidity\nPress Enter when they are added.*: $/, '');
  const link = await until('the list', async () => (await owner.call('GET', `/api/projects/${id}/links`)).data.links.find((l) => l.fields.length));
  await until('its answer', () => /Not there yet: Air temperature, Relative humidity/.test(said));
  assert.equal((await owner.call('POST', `/api/links/${link.id}/fields`, { add: link.fields.map((f) => ({ name: f.name })) })).status, 200);
  await answer(/Not there yet[^]*Press Enter.*: $/, '');
  await answer(/CONTROLS {2}Switched on[^]*longest run: 60 s[^]*Type yes to approve exactly this: $/, 'yes');
  await until('its end', () => /ENDED/.test(said));
  assert.match(said, /air_temperature +21\.\d+ °C\n[^]*Done: the board reports to your hub[^]*ENDED 0 \[\]/);
  assert.match(said, /anyone who has it can read them/);

  // What the board keeps, and what nobody else gets to see.
  const kept = fs.readFileSync(path.join(folder, 'node.env'), 'utf8'), key = kept.match(/EG_NODE_KEY=(.*)/)[1];
  assert.match(kept, /WIFI_SSID="Shed"\nWIFI_PASSWORD="right password"/);
  for (const secret of ['right password', key]) assert.ok(!said.includes(secret), 'a secret was printed');

  // The board works by itself now.
  const values = async () => (await owner.call('GET', `/api/projects/${id}`)).data.project.values;
  await until('the readings', async () => { const v = await values(); return v.water_temp?.v === 19.5 && Math.abs(v.air_temperature?.v - 21.5) < 0.1 && v.refill?.v === 0; });
  // A board that starts cannot know how long the output ran before, so it begins with the break of 60 s.
  let runs = false;
  for (const end = Date.now() + 100_000; !runs && Date.now() < end;) {
    const sent = await owner.call('POST', `/api/projects/${id}/commands`, { channel: 'refill', value: true, source: 'live hardware' });
    assert.equal(sent.status, 200, JSON.stringify(sent.data));
    await new Promise((r) => setTimeout(r, 6000));
    runs = (await values()).refill?.v === 1;
  }
  assert.ok(runs, 'the output obeys');
  const pins = fs.readFileSync(`${folder}.log`, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l[0] === 'pin' && l[1] === 17).map((l) => l[2]);
  assert.equal(pins.at(-1), 1);
  assert.ok(pins.slice(0, -1).every((level) => !level), 'it was off until the owner switched it on');
  // The hub does not wait for hours before it says that a new sensor is missing.
  const quiet = (await owner.call('GET', `/api/projects/${id}`)).data.project.quiet;
  assert.deepEqual(Object.values(quiet).filter((ms) => ms > 120_000), [], JSON.stringify(quiet));
});
