// SPDX-License-Identifier: AGPL-3.0-or-later
// An "off" of the owner, also one from an emergency stop, holds until it is confirmed: over a restart of the
// hub, without a time limit, and whatever an agent sends. Only a newer press of the owner takes it back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { cleanEnv, Hub, NodeClient, MINUTE, ROOT, SECOND, endWith } from './support/hub.js';
import { keepStops } from '../server/automation-restore.js';
import { forgetLastUsed } from '../server/older-copy.js';
import { confirmRestore, createBackup, prepareRestore } from '../server/backup.js';
import { openDatabase } from '../tools/lib/database.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const told = (commands) => commands.map((c) => [c.channel, c.value]);

async function setUp(t, { running = 1 } = {}) {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const base = `/api/projects/${id}`;
  await owner.stepUp();
  await owner.call('PATCH', base, { sim: false, aiControl: true });
  const { token } = await owner.token(['read', 'control']);
  const node = await NodeClient.add(hub, owner, id);
  const post = (what, body = {}) => owner.call('POST', `${base}/${what}`, body);
  const command = (value, more) => post('commands', { channel: 'refill', value, source: 'live hardware', ...more });
  const byAgent = async (value) => (await hub.tool(token, 'send_command', { project_id: id, channel: 'refill', value, source: 'live hardware' })).text;
  /** One sync of a controller that reports its pump, and confirms `acks`. What it is told about the pump. */
  const sync = async (refill, acks = [], more = {}) => (await node.sync({ values: refill === undefined ? {} : { refill }, acks, ...more })).data.commands.filter((c) => c.channel === 'refill');
  const release = async () => {
    await owner.stepUp();
    assert.equal((await post('stop/release')).data.stop, false);
  };
  if (running) {
    await command(1);
    const [on] = await sync(0);
    await sync(1, [on.id]);
  }
  return { hub, owner, id, base, node, post, command, byAgent, sync, release };
}
const WAITS = /owner_command_waiting/;

test('after a restart of the hub, an agent still cannot undo an "off" that is not confirmed', async (t) => {
  const { hub, command, byAgent, sync } = await setUp(t);
  await command(0);
  assert.match(await byAgent(1), WAITS);
  for (let i = 0; i < 2; i++) {
    await hub.restart();
    assert.match(await byAgent(1), WAITS, 'before the hub has looked');
    await wait(1200);
    assert.match(await byAgent(1), WAITS);
  }
  const [off] = await sync(1);
  assert.equal(off.value, 0);
  assert.match(await byAgent(1), WAITS, 'told, but not confirmed');
  await sync(0, [off.id]);
  assert.match(await byAgent(1), /"status":"pending"/, 'confirmed');
  assert.deepEqual(told(await sync(0)), [['refill', 1]]);
});

test('nor after minutes without a confirmation, nor by switching it off first', async (t) => {
  const { hub, command, byAgent, sync } = await setUp(t);
  await command(0);
  await sync(1);
  for (let i = 0; i < 3; i++) {
    await hub.advance(4 * MINUTE);
    await wait(1200);
    await byAgent(0);
    assert.match(await byAgent(1), WAITS);
    assert.deepEqual(told(await sync(1)), [['refill', 0]]);
  }
});

test('the owner is never locked out: a newer press counts at once, also after a restart', async (t) => {
  const { hub, command, sync, byAgent } = await setUp(t);
  for (const restart of [false, true]) {
    await command(0);
    await sync(1);
    if (restart) await hub.restart();
    await wait(1200);
    assert.equal((await command(1)).status, 200);
    const [on] = await sync(1);
    assert.equal(on.value, 1);
    await sync(1, [on.id]);
    await wait(1200);
    await hub.advance(11 * SECOND);
    await wait(1200);
    assert.deepEqual(await sync(1), [], 'and the earlier "off" does not come back');
    if (!restart) continue;
    assert.match(await byAgent(1), /"status":"pending"/, 'nor does its mark');
  }
});

test('what an emergency stop switched off is told until it is confirmed, also after the release', async (t) => {
  for (const restart of [false, true]) {
    const { hub, post, sync, release, byAgent, command } = await setUp(t);
    await post('stop');
    await release();
    assert.match(await byAgent(1), WAITS);
    if (restart) await hub.restart();
    let last;
    for (let i = 0; i < 5; i++) {
      await wait(1200);
      [last] = await sync(1);
      assert.equal(last?.value, 0, `after ${i * 2} minutes, restart: ${restart}`);
      assert.match(await byAgent(1), WAITS);
      await hub.advance(2 * MINUTE);
    }
    await wait(1200);
    [last] = await sync(1);
    await sync(0, [last.id]);
    await wait(1200);
    await hub.advance(11 * SECOND);
    await wait(1200);
    assert.deepEqual(await sync(0), [], 'confirmed, so that is it');
    assert.equal((await command(1)).status, 200);
    assert.deepEqual(told(await sync(0)), [['refill', 1]]);
    await sync(1);
    await wait(1200);
    assert.deepEqual(await sync(1), []);
  }
});

test('after a release, the next press of the owner takes the place of the stop', async (t) => {
  const { hub, post, sync, release, command } = await setUp(t);
  await post('stop');
  await sync(1);
  await release();
  assert.equal((await command(1)).status, 200);
  assert.deepEqual(told(await sync(1)), [['refill', 1]]);
  await hub.advance(11 * SECOND);
  await wait(1200);
  assert.deepEqual(await sync(1), []);
});

test('an output that was off all the time is free again soon after the release, and nothing is left over', async (t) => {
  const { hub, post, sync, release, byAgent } = await setUp(t, { running: 0 });
  await sync(0);
  await post('stop');
  await release();
  await wait(1200);
  const [off] = await sync(0);
  assert.equal(off?.value, 0, 'told once');
  await sync(0, [off.id]);
  await wait(1200);
  await hub.advance(11 * SECOND);
  await wait(1200);
  assert.deepEqual(await sync(1), [], 'switched on at the device since: that is not for the hub to undo');
  assert.match(await byAgent(1), /"status":"pending"/);
});

test('a stop also holds for real hardware if it was pressed and released in Simulation', async (t) => {
  const { owner, base, post, sync, release, byAgent } = await setUp(t);
  await owner.call('PATCH', base, { sim: true });
  await post('stop');
  await release();
  await owner.call('PATCH', base, { sim: false });
  assert.match(await byAgent(1), WAITS);
  await wait(1200);
  const [off] = await sync(1);
  assert.equal(off?.value, 0);
  await sync(0, [off.id]);
  await wait(1200);
  assert.match(await byAgent(1), /"status":"pending"/);
});

test('the release counts every output as not yet confirmed, also after settings were lost or an older version saved the stop', async (t) => {
  for (const lost of [true, false]) {
    const { hub, owner, post, command, sync, release, byAgent } = await setUp(t);
    await command(0);
    await post('stop');
    await hub.restart(() => {
      const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
      db.prepare(lost ? "UPDATE automation SET doc = '{', state = '{'" : `UPDATE automation SET state = json_remove(state, '$.outs', '$.real')`).run();
      if (!lost) db.prepare(`UPDATE automation SET state = json_set(state, '$.outs', json('{}'), '$.real', json('{}'))`).run();
      db.close();
    });
    await owner.refresh();
    if (lost) {
      await owner.stepUp();
      assert.equal((await post('automation/reset')).status, 200);
    }
    await release();
    assert.match(await byAgent(1), WAITS, `lost: ${lost}`);
    assert.deepEqual(told(await sync(1)), [['refill', 0]]);
  }
});

test('an output that a controller has reported before is told until it is confirmed', async (t) => {
  const { hub, command, sync, byAgent } = await setUp(t, { running: 0 });
  await sync(0);
  await wait(100); // so that this is clearly a report from before
  await command(0);
  for (let i = 0; i < 65; i++) await sync(undefined);
  await wait(1200);
  await hub.advance(6 * MINUTE);
  await wait(2200);
  assert.match(await byAgent(1), WAITS);
  assert.deepEqual(told(await sync(undefined)), [['refill', 0]]);
});

test('nor is it given up when it was told to run, never confirmed that and went silent about it', async (t) => {
  const { hub, command, sync, byAgent } = await setUp(t, { running: 0 });
  await sync(0);
  await command(1);
  assert.deepEqual(told(await sync(undefined)), [['refill', 1]]);
  await command(0);
  for (let i = 0; i < 65; i++) await sync(undefined);
  await wait(1200);
  await hub.advance(6 * MINUTE);
  await wait(2200);
  assert.match(await byAgent(1), WAITS);
  assert.deepEqual(told(await sync(undefined)), [['refill', 0]]);
});

test('a controller that never connected does not keep an agent waiting', async (t) => {
  const { hub, owner, id, post, sync, release, byAgent } = await setUp(t, { running: 0 });
  await owner.stepUp();
  await NodeClient.add(hub, owner, id, 'B');
  await post('stop');
  await release();
  for (let i = 0; i < 60; i++) await sync(undefined);
  await wait(1200);
  await hub.advance(6 * MINUTE);
  await wait(2200);
  assert.match(await byAgent(1), /"status":"pending"/);
});

test('an output that nobody has does not keep the hub or an agent waiting for ever', async (t) => {
  const { hub, post, sync, release, byAgent } = await setUp(t, { running: 0 });
  await post('stop');
  await release();
  for (let i = 0; i < 60; i++) await sync(undefined);
  await wait(1200);
  await hub.advance(6 * MINUTE);
  await wait(2200);
  assert.deepEqual(await sync(undefined), []);
  assert.match(await byAgent(1), /"status":"pending"/);
});

test('with two controllers and no reports, one confirmation is not enough, also not after a restart', async (t) => {
  const { hub, owner, id, post, sync, release, byAgent } = await setUp(t, { running: 0 });
  await owner.stepUp();
  const b = await NodeClient.add(hub, owner, id, 'B');
  const other = async (acks = []) => (await b.sync({ values: {}, acks })).data.commands.filter((c) => c.channel === 'refill');
  await post('stop');
  await release();
  let [off] = await sync(undefined);
  await other();
  await sync(undefined, [off.id]);
  await hub.live(2); // an answer is saved within a second
  await hub.cutOff();
  await wait(1200);
  assert.match(await byAgent(1), WAITS);
  [off] = await other();
  assert.equal(off?.value, 0);
  assert.deepEqual(await sync(undefined), [], 'it is saved who has done it');
  assert.match(await byAgent(1), WAITS);
  await other([off.id]);
  assert.match(await byAgent(1), /"status":"pending"/);
});

test('it is still to be done after a visit to Simulation, but not after older data came back', async (t) => {
  const { hub, owner, base, command, sync, byAgent } = await setUp(t);
  await command(0);
  await sync(1);
  await owner.call('PATCH', base, { sim: true });
  await owner.call('PATCH', base, { sim: false });
  await hub.advance(6 * MINUTE);
  await wait(1200);
  assert.match(await byAgent(1), WAITS);
  assert.deepEqual(told(await sync(1)), [['refill', 0]]);

  const file = path.join(hub.dataDir, 'test.egbackup'), passphrase = 'purple tractor seventeen lamps';
  await createBackup({ dataDir: hub.dataDir, out: file, passphrase, app: 'test', N: 1024 });
  await command(0);
  const [off] = await sync(1);
  await sync(0, [off.id]);
  await sync(0);
  await wait(1200);
  await confirmRestore(hub.dataDir, await prepareRestore({ dataDir: hub.dataDir, file, passphrase }));
  await hub.restart();
  const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'), { readOnly: true });
  const state = JSON.parse(db.prepare('SELECT state FROM automation').get().state);
  db.close();
  assert.ok(!state.outs.refill?.owed, 'the "off" of back then');
});

test('a press from before an emergency stop, or from before its end, does not switch anything on later', async (t) => {
  const { hub, owner, base, post, command, release } = await setUp(t, { running: 0 });
  await hub.advance(MINUTE);
  await wait(1200);
  const clock = async () => (await owner.call('GET', base)).data.clock;
  await owner.stepUp(); // takes half a minute, after which a press would be too old anyway
  const before = await clock();
  await post('stop');
  const during = await clock();
  assert.equal((await post('stop/release')).data.stop, false);
  for (const pressed of [before, during]) assert.equal((await command(1, { pressed })).data.error, 'overtaken');
  await wait(20);
  assert.equal((await command(1, { pressed: await clock() })).status, 200);
  await release();
});

test('when its settings cannot be read, the hub leaves it to each controller what is safe', async (t) => {
  const { hub, owner, base, node, sync } = await setUp(t);
  const damage = (doc) => hub.restart(() => {
    const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
    db.prepare('UPDATE automation SET doc = ?').run(doc);
    db.close();
  });
  const { doc, base: seen } = (await owner.call('GET', `${base}/automation`)).data;
  await owner.stepUp();
  await sync(0); // off, or its safe value could not change
  assert.equal((await owner.call('PUT', `${base}/automation`, { base: seen, doc: { ...doc, limits: { refill: { safe: 1 } } } })).status, 200);
  await sync(1);
  await damage('{');
  await wait(1200);
  const off = async () => (await node.sync({ values: { refill: 1 }, limits: 5 })).data.commands.find((c) => c.channel === 'refill');
  assert.deepEqual([(await off()).value, (await off()).safe], [0, true]);
  await owner.refresh();
  assert.equal((await owner.call('GET', base)).data.project.safeUnknown, true, 'and the page can say so');
  await owner.call('PATCH', base, { sim: true });
  assert.equal((await off()).safe, true, 'also in Simulation');
  await damage(JSON.stringify(doc));
  await wait(1200);
  assert.equal((await off())?.safe, undefined);
  await owner.refresh();
  assert.equal((await owner.call('GET', base)).data.project.safeUnknown, false);
});

test('an "off" pressed while a version was tried is repeated after that version is undone', async (t) => {
  const cases = ['not confirmed', 'then Simulation', 'confirmed', 'taken back', 'before, not confirmed', 'before, then confirmed', 'before, then taken back', '"on" is the safe value by then'];
  for (const how of cases) {
    const { hub, owner, base, command, byAgent, sync } = await setUp(t), early = how.startsWith('before');
    if (early) await command(0);
    const file = path.join(hub.dataDir, 'enriched-gravity.db'), before = path.join(hub.dataDir, 'before.db'), tried = path.join(hub.dataDir, 'tried.db');
    await wait(1200); // what the hub saves once a second
    const complete = () => {
      const db = openDatabase(file);
      db.exec('PRAGMA journal_mode = DELETE'); // no changes left in a file beside it
      db.close();
    };
    await hub.restart(() => {
      complete();
      fs.copyFileSync(file, before);
    });
    await owner.refresh();
    if (how.startsWith('"on"')) {
      const { doc, base: seen } = (await owner.call('GET', `${base}/automation`)).data;
      await owner.stepUp();
      await sync(0); // off, or its safe value could not change
      assert.equal((await owner.call('PUT', `${base}/automation`, { base: seen, doc: { ...doc, limits: { refill: { safe: 1 } } } })).status, 200);
      await command(1);
    } else {
      if (early) await wait(1200);
      else await command(0);
      const [off] = await sync(1);
      assert.equal(off.value, 0);
      if (how.endsWith('confirmed') && !how.includes('not')) await sync(0, [off.id]);
      if (how.endsWith('taken back')) await command(1);
    }
    if (how === 'then Simulation') await owner.call('PATCH', base, { sim: true });
    await wait(1200);
    // What the service does with the two databases. Twice, as after a power cut.
    await hub.restart(() => {
      complete();
      fs.renameSync(file, tried);
      const db = new DatabaseSync(before);
      const state = () => db.prepare('SELECT state FROM automation').get().state;
      assert.equal(keepStops(() => new DatabaseSync(tried, { readOnly: true }), db), null);
      const once = state();
      keepStops(() => new DatabaseSync(tried, { readOnly: true }), db);
      assert.equal(state(), once);
      db.close();
      forgetLastUsed(hub.dataDir);
      fs.renameSync(before, file);
    });
    await wait(1200);
    const holds = how.endsWith('not confirmed') || how === 'then Simulation';
    if (holds) {
      assert.match(await byAgent(1), WAITS, how);
      const [again] = await sync(1);
      assert.equal(again?.value, 0, how);
      await sync(0, [again.id]);
      assert.match(await byAgent(1), /"status":"pending"/, 'confirmed now');
    } else assert.deepEqual(told(await sync(1)), [], how);
  }
});

const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))']).status === 0);
test('an air pump keeps running when the settings of the hub are damaged (simulated)', { skip: python ? false : 'Python 3.8 or newer is not available', timeout: 120_000 }, async (t) => {
  for (const [program, sim] of [['node_run.py', false], ['node_run.py', true], ['board_run.py', false], ['board_run.py', true]]) {
    const { hub, owner, base, node } = await setUp(t, { running: 0 });
    const { doc, base: seen } = (await owner.call('GET', `${base}/automation`)).data;
    assert.equal((await owner.call('PUT', `${base}/automation`, { base: seen, doc: { ...doc, limits: { refill: { safe: 1 } } } })).status, 200);
    const run = spawn(python, [path.join(ROOT, 'test/support', program)], { env: cleanEnv({ EG_URL: hub.origin, EG_NODE_ID: node.id, EG_NODE_KEY: node.key, LIMITS_FILE: path.join(hub.dataDir, 'limits'), SAFE_ON: '1', FAIL_SAFE_AFTER: '100' }), windowsHide: true });
    endWith(t, run);
    let said = '';
    for (const s of [run.stdout, run.stderr]) s.on('data', (d) => (said += d));
    for (let i = 0; i < 200 && !/limits are in force/.test(said); i++) await wait(50);
    assert.match(said, /limits are in force/);
    if (sim) await owner.call('PATCH', base, { sim: true });
    await wait(1000);
    said = '';
    await hub.restart(() => {
      const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
      db.prepare("UPDATE automation SET doc = '{'").run();
      db.close();
    });
    await wait(4000);
    run.kill();
    await hub.stop();
    assert.doesNotMatch(said, /refill is off/, `${program}, ${sim ? 'Simulation' : 'Live'}:\n${said}`);
  }
});
