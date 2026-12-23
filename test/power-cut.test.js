// SPDX-License-Identifier: AGPL-3.0-or-later
// What the hub has confirmed is on the disk, so a power cut does not take it back. No test can cut the power, and
// ending the process loses nothing. So this checks that SQLite waits for the disk with each of these changes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TANK } from '../tools/lib/designs.js';
import { Browser, Hub, MINUTE, NodeClient, PASSWORD, tempDir, removeDir } from './support/hub.js';

async function setUp(t) {
  const dir = tempDir(), file = path.join(dir, 'commits');
  fs.writeFileSync(file, '');
  const { hub, owner } = await Hub.claimed(t, { TEST_COMMITS: file });
  t.after(() => removeDir(dir)); // after the hub has stopped, because it writes into this folder until then
  const { id } = await owner.project();
  const read = () => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  /** What `act` changed, one entry for each commit: { waits, text }. */
  const during = async (act) => {
    const before = read().length;
    const r = await act();
    assert.ok(!r?.status || r.status === 200, `${r?.status} ${r?.text}`);
    return read().slice(before).map(({ waits, changes }) => ({ waits, text: changes.map((c) => `${c.sql} ${JSON.stringify(c.values)}`).join('\n') }));
  };
  /** `act` was confirmed only after a change like this was on the disk. */
  const holds = async (what, pattern, act) => {
    const list = await during(act), found = list.filter((c) => pattern.test(c.text));
    assert.ok(found.length, `${what}: not saved before the answer: ${JSON.stringify(list.map((c) => c.text.slice(0, 300)))}`);
    assert.ok(found.every((c) => c.waits), `${what}: does not wait for the disk`);
  };
  return { hub, owner, id, base: `/api/projects/${id}`, read, during, holds };
}
const PROGRAM = { id: 'fill', name: 'Fill', on: true, output: 'refill', value: 1, type: 'schedule', days: [1, 2, 3, 4, 5, 6, 7], from: '00:00', to: '00:00' };
const isDispensable = ({ sql, values }) => /^INSERT INTO samples /.test(sql) || (/^INSERT INTO audit /.test(sql) && /^mcp:/.test(values[2])) || /INTO alerts |^UPDATE alerts SET (value|detail|cleared)/.test(sql) || /INTO hourly /.test(sql) || (/^INSERT INTO docs /.test(sql) && (values[0] === 'nodes' || values[0] === 'sessions' || values[0] === 'devices'));

test('what is confirmed about outputs waits for the disk', async (t) => {
  const { hub, owner, id, base, read, holds } = await setUp(t);
  const post = (what, body = {}) => owner.call('POST', `${base}/${what}`, body);
  await owner.stepUp();
  const { doc, base: print } = (await owner.call('GET', `${base}/automation`)).data;
  await holds('limits', /automation.*maxOnSec/s, () => owner.call('PUT', `${base}/automation`, { base: print, doc: { ...doc, limits: { refill: { maxOnSec: 600 } }, programs: [PROGRAM] } }));
  await post('automation/preview');
  await holds('automation on', /automation_on/, () => post('automation/on'));
  await holds('automation off', /automation_off/, () => post('automation/off'));
  // An output that starts, and its running time.
  await holds('a start', /UPDATE automation SET state.*running\W+true/s, async () => {
    await post('commands', { channel: 'refill', value: 1, source: 'simulation' });
    await hub.live(2);
  });
  await holds('running time', /UPDATE automation SET state/, () => hub.live(11));
  await holds('the emergency stop', /INTO automation /, () => post('stop'));
  await owner.stepUp();
  await holds('its release', /emergency_stop_released/, () => post('stop/release'));

  await holds('live hardware', /INTO docs.*sim/s, () => owner.call('PATCH', base, { sim: false }));
  let node;
  await holds('a new controller', /node_created/, async () => { node = await NodeClient.add(hub, owner, id); });
  // The next number of the limits, which a controller gets, whoever asks for it first.
  await hub.live(2); // the number for the change to live hardware is saved by now, so the design needs one of its own
  const channels = [...structuredClone(TANK.channels), { ...structuredClone(TANK.channels.find((c) => c.key === 'refill')), key: 'spare', label: 'Spare pump' }];
  await holds('a design that changes the limits', /INTO automation /, async () => {
    assert.equal((await owner.call('PUT', `${base}/design`, { ...TANK, channels })).status, 200);
    await hub.live(2);
  });
  await post('commands', { channel: 'refill', value: 1, source: 'live hardware' });
  await node.sync({ values: { refill: 1 } });
  await holds('an "off" that is not confirmed', /INTO automation .*owed\W+true/s, () => post('commands', { channel: 'refill', value: 0, source: 'live hardware' }));
  await holds('running times at the end', /closed\W+true/, () => hub.stopCleanly().then(() => null));

  for (const c of read()) if (!c.waits) assert.ok(c.changes.every(isDispensable), `may be lost: ${JSON.stringify(c.changes).slice(0, 400)}`);
});

test('sign-in security waits for the disk', async (t) => {
  const { hub, owner, holds, read, during } = await setUp(t);
  const other = new Browser(hub);
  await holds('a used recovery code', /INTO docs.*recovery/s, () => other.signIn(hub.recovery[0]));
  await holds('a used authenticator code', /INTO docs.*totpLast/s, () => owner.stepUp());
  const { devices } = (await owner.call('GET', '/api/security')).data;
  await holds('a removed device', /device_revoked/, () => owner.call('POST', `/api/devices/${devices.find((d) => !d.current).id}/revoke`));
  await holds('new recovery codes', /recovery_codes_regenerated/, () => owner.call('POST', '/api/auth/recovery-codes'));
  await holds('a changed password', /password_changed/, () => owner.call('POST', '/api/auth/password', { current: PASSWORD, next: 'another long pass phrase 73' }));

  await owner.stepUp();
  const { id, token } = await owner.token(['read']);
  await hub.advance(2 * MINUTE);
  const reads = await during(() => hub.tool(token, 'list_projects').then(() => null));
  assert.ok(reads.some((c) => !c.waits && /mcp:list_projects/.test(c.text)), 'what an agent only read need not wait');
  await owner.stepUp();
  await holds('a withdrawn AI connection', /token_revoked/, () => owner.call('DELETE', `/api/ai/tokens/${id}`));
  await holds('a sign-out', /DELETE FROM docs/, () => owner.call('POST', '/api/auth/logout'));

  for (const c of read()) if (!c.waits) assert.ok(c.changes.every(isDispensable), `may be lost: ${JSON.stringify(c.changes).slice(0, 400)}`);
});

test('the emergency stop and "off" reach the outputs before anything is saved', async (t) => {
  const { hub, owner, base, during } = await setUp(t);
  const post = (what, body = {}) => owner.call('POST', `${base}/${what}`, body);
  for (const how of ['stop', 'off']) {
    await post('commands', { channel: 'refill', value: 1, source: 'simulation' });
    for (let i = 0; i < 13; i++) await hub.live(5); // with the press, the hub also notes that this sign-in was used
    const list = await during(() => (how === 'stop' ? post('stop') : post('commands', { channel: 'refill', value: 0, source: 'simulation' })));
    // In Simulation an output takes a command at once, and its new reading is the first thing written.
    const off = list.findIndex((c) => /INTO samples .*"refill",\d+,0\]/s.test(c.text)), saved = list.findIndex((c) => c.waits);
    assert.ok(off >= 0 && saved > off, `${how}: ${JSON.stringify(list)}`);
    assert.ok(list.some((c) => /"sessions"/.test(c.text)), 'the sign-in was noted');
    if (how === 'stop') {
      await owner.stepUp();
      assert.equal((await post('stop/release')).status, 200);
    }
  }
});

test('with several projects, every output is switched off before the first wait for the disk', async (t) => {
  const { hub, owner, during } = await setUp(t);
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push((await owner.project()).id);
  await owner.stepUp();
  for (const id of ids) {
    const url = `/api/projects/${id}/automation`, { doc, base } = (await owner.call('GET', url)).data;
    assert.equal((await owner.call('PUT', url, { base, doc: { ...doc, limits: { refill: { maxOnSec: 20 } } } })).status, 200);
  }
  for (const id of ids) await owner.call('POST', `/api/projects/${id}/commands`, { channel: 'refill', value: 1, source: 'simulation' });
  await hub.live(15);
  await hub.advance(10_000); // over in all of them at once
  const list = await during(() => hub.live(1)), isOff = (c) => /INTO samples .*"refill",\d+,0\]/s.test(c.text) && ids.some((id) => c.text.includes(id));
  assert.equal(list.filter(isOff).length, 4);
  const waits = list.map((c) => c.waits);
  assert.ok(list.findLastIndex(isOff) < waits.indexOf(true), 'all off first');
  assert.equal(waits.filter(Boolean).length, 1, 'and one wait for all of them');
});

test('a stop is saved although its line in the log cannot be, and a failure is on record once', async (t) => {
  const { hub, owner, base } = await setUp(t);
  const sql = (text) => {
    const db = new DatabaseSync(path.join(hub.dataDir, 'enriched-gravity.db'), { timeout: 5000 });
    db.exec(text);
    db.close();
  };
  const stop = async () => (await owner.call('POST', `${base}/stop`)).data;
  sql("CREATE TRIGGER no_log BEFORE INSERT ON automation_log BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
  assert.deepEqual([(await stop()).unsaved, hub.log.match(/could not save/g)?.length], [false, 1]);
  sql("DROP TRIGGER no_log; CREATE TRIGGER no_state BEFORE UPDATE ON automation BEGIN SELECT RAISE(ABORT, 'disk is full'); END; CREATE TRIGGER no_state_2 BEFORE INSERT ON automation BEGIN SELECT RAISE(ABORT, 'disk is full'); END");
  await hub.live(30);
  assert.ok(hub.log.match(/could not save/g).length <= 2, 'not once a second');
  assert.equal(await hub.stopCleanly(), 1);
  assert.match(hub.log, /could not be closed properly/);
});
