// SPDX-License-Identifier: AGPL-3.0-or-later
// After older data comes back: automation is off, an emergency stop stays on, running times are not
// refreshed, and real outputs that run are still put to rest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Hub, NodeClient, SECOND } from './support/hub.js';
import { confirmRestore, createBackup, prepareRestore, undoRestore } from '../server/backup.js';
import { openDatabase } from '../tools/lib/database.js';

const passphrase = 'purple tractor seventeen lamps';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const LIVE = 'live hardware';

async function setUp(t, { sim = true } = {}) {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const base = `/api/projects/${id}`, file = path.join(hub.dataDir, 'backups', 'test.egbackup');
  if (!sim) await owner.call('PATCH', base, { sim: false });
  const get = async () => (await owner.call('GET', `${base}/automation`)).data;
  const put = async (patch) => {
    const a = await get();
    return owner.call('PUT', `${base}/automation`, { base: a.base, doc: { ...a.doc, ...patch } });
  };
  const post = (what, body = {}) => owner.call('POST', `${base}/${what}`, body);
  const backup = async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.rmSync(file, { force: true });
    await createBackup({ dataDir: hub.dataDir, out: file, passphrase, app: 'test', N: 1024 });
  };
  const signIn = async () => {
    assert.equal((await owner.signIn(await hub.code())).data.status, 'ok');
    await owner.refresh();
  };
  const restore = async (whileStopped) => {
    await wait(1200); // what the hub saves once a second
    await confirmRestore(hub.dataDir, await prepareRestore({ dataDir: hub.dataDir, file, passphrase }));
    await hub.restart(whileStopped);
    assert.match(hub.log, /a backup was restored/);
    assert.doesNotMatch(hub.log, /could not be taken over/);
    await signIn();
  };
  return { hub, owner, base, get, put, post, backup, restore, signIn };
}
const inDatabase = (hub, fn) => {
  const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
  try {
    return fn(db);
  } finally {
    db.close();
  }
};
const program = { id: 'p', name: 'Refill the tank', on: true, output: 'refill', value: 1, type: 'schedule', days: [1, 2, 3, 4, 5, 6, 7], from: '00:00', to: '00:00' };

test('a restored backup brings the settings back, switched off, and so does undoing it', async (t) => {
  const { hub, owner, get, put, post, backup, restore, signIn } = await setUp(t);
  await put({ programs: [program], limits: { refill: { maxOnSec: 600 } } });
  await post('automation/preview');
  await owner.stepUp();
  assert.equal((await post('automation/on')).data.enabled, true);
  assert.equal((await post('automation/manual', { channel: 'refill', value: 1, minutes: 60, source: 'simulation' })).status, 200);
  await backup();
  await put({ programs: [] });
  await restore();
  const a = await get();
  assert.deepEqual([a.enabled, a.stop, a.offReason], [false, false, 'Older data was restored.']);
  assert.deepEqual([a.doc.programs.length, a.doc.limits.refill.maxOnSec], [1, 600]);
  await wait(1500);
  assert.equal((await get()).outputs.refill.running ?? false, false, 'the old timer switches nothing on');

  await post('automation/preview');
  await owner.stepUp();
  assert.equal((await post('automation/on')).data.enabled, true);
  const name = fs.readdirSync(hub.dataDir).find((f) => f.startsWith('before-restore-'));
  await hub.restart(() => undoRestore(hub.dataDir, name));
  await signIn();
  assert.deepEqual([(await get()).enabled, (await get()).doc.programs.length], [false, 0]);
});

test('an emergency stop stays on, whether it is in the backup, in the current data or in both', async (t) => {
  const { owner, get, post, backup, restore } = await setUp(t);
  await backup(); // no automation settings at all yet
  await post('stop');
  await restore();
  assert.equal((await get()).stop, true, 'today');
  await backup();
  await owner.stepUp();
  assert.equal((await post('stop/release')).status, 200);
  await restore();
  assert.equal((await get()).stop, true, 'in the backup');
});

test('an emergency stop survives a backup from before there was automation, and unreadable settings', async (t) => {
  const { hub, get, post, backup, restore } = await setUp(t);
  await hub.restart(async () => {
    inDatabase(hub, (db) => db.exec('DROP TRIGGER project_deleted_design_changes; DROP TABLE design_changes; DROP TRIGGER project_deleted_dosing; DROP TABLE dosing; DROP TABLE dosing_log; DROP TABLE calibrations; DROP TRIGGER project_deleted_alerts; DROP TABLE alerts; DROP TRIGGER project_deleted_automation; DROP TABLE automation; DROP TABLE automation_log; PRAGMA user_version = 4'));
    await backup();
  });
  await post('stop');
  await restore();
  assert.equal((await get()).stop, true);

  await post('stop');
  await backup();
  inDatabase(hub, (db) => db.exec("UPDATE automation SET state = '{'"));
  await restore();
  assert.equal((await get()).stop, true);
});

test('a restore does not refresh a daily limit, and never sends a controller an older set of limits', async (t) => {
  const { hub, owner, base, put, post, get, backup, restore } = await setUp(t, { sim: false });
  await owner.stepUp();
  const node = await NodeClient.add(hub, owner, base.split('/').at(-1));
  await node.sync({ values: { refill: 0 } });
  await put({ timeZone: hub.noonZone(), limits: { refill: { maxDailySec: 30 } } });
  await backup();
  assert.equal((await post('commands', { channel: 'refill', value: 1, source: LIVE })).status, 200);
  let on = 0;
  const sync = async (limits) => {
    const { data } = await node.sync({ values: { refill: on }, limits });
    for (const c of data.commands) on = c.value;
    return data;
  };
  for (let i = 0; i < 12; i++) {
    await sync();
    await hub.advance(5 * SECOND);
    await wait(150);
  }
  assert.equal((await post('commands', { channel: 'refill', value: 1, source: LIVE })).status, 409);
  await put({ limits: { refill: { maxDailySec: 20 } } });
  const had = JSON.parse((await sync(0)).limits.set).revision;
  await restore();
  assert.equal((await get()).doc.limits.refill.maxDailySec, 30, 'the limit of the backup');
  assert.equal((await post('commands', { channel: 'refill', value: 1, source: LIVE })).status, 409, 'and what was used up today');
  const { set } = (await sync(had)).limits;
  assert.ok(set && JSON.parse(set).revision > had);
});

test('hardware that runs is put to rest when the restored project uses Simulation', async (t) => {
  const { hub, owner, base, post, backup, restore } = await setUp(t);
  await owner.stepUp();
  const node = await NodeClient.add(hub, owner, base.split('/').at(-1));
  await backup();
  await owner.call('PATCH', base, { sim: false });
  await node.sync({ values: { refill: 0 } });
  await post('commands', { channel: 'refill', value: 1, source: LIVE });
  assert.equal((await node.sync({ values: { refill: 0 } })).data.commands[0].value, 1);
  await node.sync({ values: { refill: 1 } });
  await restore();
  const [c, ...more] = (await node.sync({ values: {} })).data.commands;
  assert.deepEqual([c?.channel, c?.value, more.length], ['refill', 0, 0]);
  assert.deepEqual((await node.sync({ values: { refill: 0 } })).data.commands, []);
});

test('a design still keeps "off" after a backup from before the first controller', async (t) => {
  const { hub, owner, base, backup, restore } = await setUp(t);
  const design = async (channels) => (await owner.call('PUT', `${base}/design`, { channels })).data.error ?? 'saved';
  const fan = (min) => ({ key: 'fan', label: 'Fan', kind: 'actuator', type: 'number', min, max: 100 }), motor = (min) => ({ ...fan(min), key: 'motor' });
  assert.equal(await design([motor(20)]), 'saved');
  await owner.call('PUT', `${base}/design`, { channels: [motor(20)] });
  await owner.stepUp();
  await owner.call('PUT', `${base}/automation`, { base: (await owner.call('GET', `${base}/automation`)).data.base, doc: { ...(await owner.call('GET', `${base}/automation`)).data.doc, limits: { motor: { safe: 20 } } } });
  await backup();
  const node = await NodeClient.add(hub, owner, base.split('/').pop());
  await node.sync({ values: {} });
  assert.equal(await design([motor(20), fan(20)]), 'saved');
  await restore();
  assert.equal(await design([motor(20), fan(30)]), 'off_would_move', 'the fan is younger than the backup');
  assert.equal(await design([motor(20), fan(10)]), 'saved');
  assert.equal((await owner.call('GET', `${base}/automation`)).data.outputs.fan.safe, 20);
});

test('that a controller was connected is known after a restore, also without any automation settings', async (t) => {
  const { hub, owner, base, backup, restore } = await setUp(t);
  const design = async (min) => (await owner.call('PUT', `${base}/design`, { channels: [{ key: 'motor', label: 'Motor', kind: 'actuator', type: 'number', min, max: 100 }] })).data.error ?? 'saved';
  assert.equal(await design(0), 'saved');
  await backup();
  await owner.stepUp();
  await (await NodeClient.add(hub, owner, base.split('/').pop())).sync({ values: {} });
  await restore();
  assert.equal(await design(10), 'off_would_move');
});

test('what the hub wrote down in the backup is still not the owner\'s after a restore', async (t) => {
  const { hub, owner, base, get, put, backup, restore } = await setUp(t);
  const id = base.split('/').pop(), motor = (more) => ({ key: 'motor', label: 'Motor', kind: 'actuator', type: 'number', min: 0, max: 100, ...more });
  const design = (channel) => owner.call('PUT', `${base}/design`, { channels: [channel] });
  await design(motor({ min: 20 }));
  await owner.stepUp();
  await (await NodeClient.add(hub, owner, id)).sync({ values: {} });
  await design(motor());
  await backup();
  assert.equal((await put({ limits: { motor: { safe: 40 } } })).status, 200);
  await restore();
  assert.equal((await get()).outputs.motor.safe, 20);
  const { token } = await owner.token(['read', 'design']);
  assert.equal((await hub.tool(token, 'set_channels', { project_id: id, channels: [motor({ max: 90 })] })).isError, false);
});

test('a running output goes to the safe value of the restored design in Live', async (t) => {
  const { hub, owner, base, post, backup, restore } = await setUp(t, { sim: false });
  await owner.stepUp();
  const node = await NodeClient.add(hub, owner, base.split('/').at(-1));
  const design = async (min) => {
    const { channelDefs } = (await owner.call('GET', base)).data.project;
    assert.equal((await owner.call('PUT', `${base}/design`, { channels: channelDefs.map((c) => ({ ...c, sim: undefined, ...(c.key === 'valve_open' && { min, initial: min }) })) })).status, 200);
  };
  await design(20);
  await backup();
  await design(0);
  await node.sync({ values: { valve_open: 0 } });
  await post('commands', { channel: 'valve_open', value: 50, source: LIVE });
  await node.sync({ values: { valve_open: 0 } });
  await node.sync({ values: { valve_open: 50 } });
  await restore();
  let got = [];
  for (let i = 0; i < 40 && !got.length; i++) {
    await wait(100);
    got = (await node.sync({ values: { valve_open: 50 } })).data.commands;
  }
  assert.deepEqual(got.map((c) => [c.channel, c.value]), [['valve_open', 20]]);
});
