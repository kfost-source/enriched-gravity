// SPDX-License-Identifier: AGPL-3.0-or-later
// Ways around the limits and the emergency stop that a review found. Each of them worked once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { Hub, NodeClient, MINUTE, HOUR, SECOND } from './support/hub.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const program = (extra) => ({ id: 'p', name: 'Refill the tank', on: true, output: 'refill', value: 1, type: 'schedule', days: [1, 2, 3, 4, 5, 6, 7], from: '00:00', to: '00:00', ...extra });

async function setUp(t, { sim = true } = {}) {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const base = `/api/projects/${id}`;
  if (!sim) await owner.call('PATCH', base, { sim: false });
  const get = async () => (await owner.call('GET', `${base}/automation`)).data;
  const put = async (patch) => {
    const a = await get();
    return owner.call('PUT', `${base}/automation`, { base: a.base, doc: { ...a.doc, ...patch } });
  };
  const post = (what, body = {}) => owner.call('POST', `${base}/${what}`, body);
  const command = (channel, value) => post('commands', { channel, value });
  const project = async () => (await owner.call('GET', base)).data.project;
  const value = async (key) => (await project()).values[key]?.v;
  /** Change channels: { key: patch, or null to remove it }. By the owner, or by an agent with a token. */
  const redesign = async (patch, token) => {
    const channels = (await project()).channelDefs.filter((c) => patch[c.key] !== null).map((c) => ({ ...c, ...patch[c.key], sim: undefined })); // the simulator models point at each other
    if (token) return hub.tool(token, 'set_channels', { project_id: id, channels });
    return owner.call('PUT', `${base}/design`, { channels });
  };
  const until = async (check, what) => {
    for (let i = 0; i < 160; i++) {
      if (await check()) return;
      await wait(50);
    }
    assert.fail(`did not happen: ${what}: ${JSON.stringify(await get())}`);
  };
  const on = async () => {
    assert.equal((await post('automation/preview')).status, 200);
    await owner.stepUp();
    assert.equal((await post('automation/on')).data.enabled, true);
  };
  const controller = async (values, name) => {
    await owner.stepUp();
    const node = await NodeClient.add(hub, owner, id, name);
    const hw = { ...values };
    /** One sync. `obey` carries the commands out; `report` says which outputs it reads back. */
    const sync = async ({ obey = true, report = Object.keys(hw), acks } = {}) => {
      const { commands } = (await node.sync({ values: Object.fromEntries(report.map((k) => [k, hw[k]])), acks })).data;
      if (obey) for (const c of commands) hw[c.channel] = c.value;
      return commands;
    };
    await sync();
    return { hw, sync };
  };
  return { hub, owner, id, base, get, put, post, command, project, value, redesign, until, on, controller };
}
const inDatabase = (hub, fn) => {
  const db = new DatabaseSync(path.join(hub.dataDir, 'enriched-gravity.db'), { timeout: 5000 });
  try {
    return fn(db);
  } finally {
    db.close();
  }
};
const FULL = "BEGIN SELECT RAISE(ABORT, 'disk is full'); END";

test('a new safe value needs a code, and cannot be set during an emergency stop', async (t) => {
  const { hub, owner, put, post } = await setUp(t);
  await hub.advance(HOUR);
  assert.equal((await put({ limits: { refill: { safe: 1 } } })).data.error, 'step_up_required');
  assert.equal((await put({ limits: { refill: { safe: 0 } } })).status, 200, 'the same as before is no change');
  await post('stop');
  await owner.stepUp();
  assert.equal((await put({ limits: { refill: { safe: 1 } } })).data.error, 'stopped');
});

test('a redesign is no way around limits, conditions or the emergency stop', async (t) => {
  const { owner, put, post, redesign, command, controller, get } = await setUp(t, { sim: false });
  const { hw, sync } = await controller({ valve_open: 0, refill: 0, tank_level: 50 });
  const { token } = await owner.token(['read', 'design']);
  const no = async (patch, why) => {
    const r = await redesign(patch, token);
    assert.equal(r.isError, true, JSON.stringify(patch));
    assert.match(r.text, why);
  };
  await no({ valve_open: { min: 60, initial: 60 } }, /live hardware/);
  await no({ refill: null }, /live hardware/);
  assert.equal((await redesign({ tank_level: { label: 'Water' } }, token)).isError, false, 'the rest is still open to it');

  // The owner may, but not while the output runs: the hub could not switch it off afterwards.
  await command('valve_open', 40);
  assert.equal((await redesign({ valve_open: null })).status, 200, 'it was never delivered, so nothing runs');
  assert.deepEqual(await sync(), []);
  await command('refill', 1);
  await sync();
  await sync();
  assert.equal(hw.refill, 1);
  assert.equal((await redesign({ refill: null })).data.error, 'output_running');
  await command('refill', 0);
  await sync();
  await sync();

  await put({ limits: { refill: { maxOnSec: 60, interlocks: [{ sensor: 'tank_level', block: 'above', at: 90, clear: 80 }] } } });
  assert.match((await redesign({ refill: null })).data.message, /limits/);
  await owner.call('PATCH', `/api/projects/${(await owner.call('GET', '/api/projects')).data.projects[0].id}`, { sim: true });
  await no({ refill: null }, /has set limits/);
  await no({ tank_level: { type: 'boolean' } }, /depends on Water/);
  await no({ tank_level: { unit: 'cm' } }, /depends on Water/);
  await no({ tank_level: { max: 95 } }, /depends on Water/);
  await no({ tank_level: null }, /depends on Water/);
  assert.equal((await redesign({ tank_level: { unit: 'cm' } })).data.error, 'design_conflict', 'nor may the owner, before the condition is changed');

  await post('stop');
  await no({ refill: { type: 'number', min: 1, max: 2, initial: 1 } }, /emergency stop/i);
  assert.match((await redesign({ refill: null })).data.message, /emergency stop/i);
  assert.equal((await get()).stop, true);
});

test('an emergency stop on a full disk holds, and is saved as soon as that works', async (t) => {
  const { hub, owner, put, post, get, value, until, on } = await setUp(t);
  await put({ programs: [program(), program({ id: 'q', name: 'Q', output: 'valve_open', value: 50 })] });
  await on();
  await until(async () => (await value('refill')) === 1 && (await value('valve_open')) === 50, 'both run');
  inDatabase(hub, (db) => ['automation', 'automation_log', 'audit', 'samples'].forEach((x) => db.exec(`CREATE TRIGGER full_i_${x} BEFORE INSERT ON ${x} ${FULL}; CREATE TRIGGER full_u_${x} BEFORE UPDATE ON ${x} ${FULL}`)));
  const r = await post('stop');
  assert.deepEqual([r.status, r.data.stop, r.data.unsaved], [200, true, true]);
  assert.deepEqual([await value('refill'), await value('valve_open')], [0, 0], 'every output, not only the first');
  assert.equal((await post('stop')).data.unsaved, true);
  inDatabase(hub, (db) => ['automation', 'automation_log', 'audit', 'samples'].forEach((x) => db.exec(`DROP TRIGGER full_i_${x}; DROP TRIGGER full_u_${x}`)));
  await until(async () => !(await get()).unsaved, 'saved without another press');
  await hub.restart();
  await owner.refresh();
  const a = await get();
  assert.deepEqual([a.stop, a.enabled], [true, false]);
});

test('hardware that still runs when the owner goes to Simulation is switched off', async (t) => {
  const { owner, base, post, command, controller } = await setUp(t, { sim: false });
  const { hw, sync } = await controller({ valve_open: 0, refill: 0, tank_level: 50 });
  await command('refill', 1);
  await sync();
  assert.equal(hw.refill, 1);
  await owner.call('PATCH', base, { sim: true });
  assert.deepEqual((await sync({ obey: false, report: [] })).map((c) => [c.channel, c.value]), [['refill', 0]], 'even if it is not reported');
  assert.deepEqual((await sync()).map((c) => [c.channel, c.value]), [['refill', 0]], 'again, until it is done');
  assert.deepEqual(await sync(), []);
  await command('refill', 1); // in the simulator
  assert.deepEqual(await sync(), []);
  await post('stop');
  hw.valve_open = 30; // by hand
  assert.deepEqual((await sync()).map((c) => [c.channel, c.value]), [['valve_open', 0]]);
});

test('a busy hub still takes the emergency stop and "off" from the owner', async (t) => {
  const { hub, owner, base, post, command } = await setUp(t);
  for (let i = 0; i < 620; i += 40) await Promise.all(Array.from({ length: 40 }, () => hub.request('GET', '/api/state')));
  assert.equal((await owner.call('GET', base)).status, 429);
  assert.equal((await command('refill', 1)).status, 429);
  assert.equal((await command('refill', 0)).status, 200);
  assert.equal((await hub.json('POST', `${base}/stop`, {}, { Origin: hub.origin, 'X-EG-Request': 'fetch' })).status, 429, 'strangers get nowhere');
  assert.equal((await post('stop')).data.stop, true);
});

test('pulses between two rounds count, and a pause is a pause', async (t) => {
  const { put, get, command } = await setUp(t);
  await put({ limits: { valve_open: { maxOnSec: 2, restSec: 60 }, refill: { minOffSec: 60 } } });
  let refused = 0, on = 0;
  for (let i = 0; i < 12; i++) {
    const r = await command('valve_open', 50);
    if (r.status === 409) refused++;
    const from = performance.now();
    await wait(400);
    await command('valve_open', 0);
    if (r.status === 200) on += performance.now() - from;
  }
  assert.ok(refused > 3, `refused ${refused} of 12 after ${Math.round(on)} ms`);
  assert.ok((await get()).outputs.valve_open.todayMs >= on * 0.9, 'all of it was counted');
  await command('refill', 1);
  await command('refill', 0);
  assert.equal((await command('refill', 1)).data.error, 'output_blocked');
});

test('a stop by a limit is said again until it is confirmed, also for an output nobody reports', async (t) => {
  const { hub, put, command, controller, until } = await setUp(t, { sim: false });
  const { sync } = await controller({ tank_level: 50 });
  await put({ limits: { refill: { maxOnSec: 5 } } });
  await command('refill', 1);
  assert.equal((await sync({ obey: false })).length, 1);
  await wait(1200);
  await hub.advance(6 * SECOND);
  const offs = [];
  const seen = async (n) => until(async () => {
    offs.push(...(await sync({ obey: false })).filter((c) => c.channel === 'refill'));
    return offs.length >= n;
  }, `told ${n} times`);
  await seen(1); // this reply is lost
  await hub.advance(11 * SECOND);
  await seen(2);
  assert.ok(offs.every((c) => c.value === 0));
  await sync({ obey: false, acks: [offs.at(-1).id] });
  await hub.advance(11 * SECOND);
  await wait(1200);
  assert.deepEqual(await sync({ obey: false }), [], 'confirmed, so that is enough');
});

test('with two controllers, a stop reaches an output that is no longer reported', async (t) => {
  const { post, command, controller } = await setUp(t, { sim: false });
  const a = await controller({ refill: 0, valve_open: 0 }, 'A'), b = await controller({ tank_level: 50 }, 'B');
  await command('refill', 1);
  assert.deepEqual(await b.sync(), []);
  await a.sync();
  assert.equal(a.hw.refill, 1);
  await a.sync({ report: ['valve_open'] }); // reading it back failed
  await post('stop');
  await b.sync();
  await a.sync({ report: ['valve_open'] });
  assert.equal(a.hw.refill, 0);
});

test('what was started by hand does not stay on when its timer or its schedule goes', async (t) => {
  const { hub, put, post, value, until, on } = await setUp(t);
  const other = program({ id: 'q', name: 'Q', output: 'valve_open', value: 50 });
  await put({ programs: [program({ from: '00:00', to: '00:01', days: [1] }), other] });
  await on();
  await post('automation/manual', { channel: 'refill', value: 1, minutes: 1 });
  assert.equal((await put({ programs: [program({ from: '00:00', to: '00:01', days: [1], on: false }), other] })).data.enabled, true);
  assert.equal(await value('refill'), 1);
  await hub.advance(MINUTE + SECOND);
  await until(async () => (await value('refill')) === 0, 'off when the timer ends');
  await post('automation/manual', { channel: 'valve_open', value: 80, minutes: 30 });
  await post('automation/off');
  await until(async () => (await value('valve_open')) === 0, 'off when automation goes off');
});

test('a removed sensor breaks only its own rule, and removed limits block nothing', async (t) => {
  const { owner, put, get, command, redesign, until } = await setUp(t);
  const rule = { id: 'r', name: 'Top up', on: true, output: 'refill', value: 1, type: 'rule', sensor: 'tank_level', when: 'below', start: 30, stop: 80 };
  await put({ programs: [rule, program({ output: 'valve_open', value: 50 })] });
  const gone = await redesign({ tank_level: null });
  assert.equal(gone.status, 200, gone.text);
  const r = await put({ limits: { valve_open: { maxOnSec: 60 } } });
  assert.deepEqual([r.status, r.data.doc.programs.map((p) => p.on), r.data.doc.sensors], [200, [false, true], {}]);
  assert.equal((await put({ programs: [rule] })).status, 400, 'but it cannot be switched on');
  assert.equal((await put({ programs: [] })).status, 200);

  await put({ limits: { refill: { interlocks: [{ sensor: 'water_temp', block: 'above', at: 1, clear: 0.5 }] } } });
  await until(async () => (await command('refill', 1)).status === 409, 'blocked');
  await owner.stepUp();
  await put({ limits: {} });
  assert.equal((await command('refill', 1)).status, 200);
  assert.equal((await get()).outputs.refill.refused, null);
});

test('a preview shows short runs, also over a week', async (t) => {
  const { put, post } = await setUp(t);
  await put({ programs: [program({ days: [1, 2, 3, 4, 5, 6], everySec: 60, forSec: 2 })] });
  const { preview } = (await post('automation/preview')).data;
  const { starts, runSec } = preview.outputs.refill;
  assert.equal(preview.days, 7);
  assert.ok(Math.abs(starts - 6 * 1440) < 5 && Math.abs(runSec - starts * 2) < 10, `${starts} runs, ${runSec} s`);
  await put({ programs: [program()], limits: { refill: { maxOnSec: 3 } } });
  const [from, to] = (await post('automation/preview')).data.preview.outputs.refill.spans[0];
  assert.ok(to - from <= 4000, `${to - from} ms`);
});

test('settings that cannot be read stop the project, and are kept until the owner starts over', async (t) => {
  const { hub, owner, base, put, get, post, command, controller, until } = await setUp(t, { sim: false });
  const { hw, sync } = await controller({ refill: 0, valve_open: 0, tank_level: 50 });
  await put({ limits: { refill: { maxOnSec: 600 } } });
  await command('refill', 1);
  await sync();
  assert.equal(hw.refill, 1);
  for (const [column, damaged] of [['doc', '{"version":1,"lim'], ['doc', '{"version":1,"timeZone":"UTC","sensors":{},"limits":{"refill":{"maxOnSec":"x"}},"programs":[]}'], ['state', 'null'], ['revision', 2n ** 60n]]) {
    let good;
    await hub.restart(() => inDatabase(hub, (db) => {
      const read = db.prepare(`SELECT ${column} AS x FROM automation`);
      read.setReadBigInts(true);
      good = read.get().x;
      db.prepare(`UPDATE automation SET ${column} = ?`).run(damaged);
    }));
    await owner.refresh();
    const a = await get();
    assert.deepEqual([a.broken, a.stop], [true, true], column);
    assert.equal((await command('refill', 1)).data.error, 'output_blocked');
    assert.equal((await command('refill', 0)).status, 200);
    assert.equal((await post('stop')).status, 200);
    assert.equal((await put({ limits: {} })).data.error, 'automation_unreadable');
    hw.refill = 1;
    await until(async () => (await sync(), hw.refill === 0), 'the pump is switched off');
    await wait(1100);
    const kept = inDatabase(hub, (db) => {
      const read = db.prepare(`SELECT ${column} AS x FROM automation`);
      read.setReadBigInts(true);
      return read.get().x;
    });
    assert.equal(kept, damaged, 'the damaged row is untouched');
    await hub.restart(() => inDatabase(hub, (db) => db.prepare(`UPDATE automation SET ${column} = ?`).run(good)));
    await owner.refresh();
    assert.equal((await get()).broken, false, 'good again once repaired');
  }
  await hub.restart(() => inDatabase(hub, (db) => db.exec("UPDATE automation SET doc = '{'")));
  await owner.refresh();
  await hub.advance(HOUR);
  assert.equal((await post('automation/reset')).data.error, 'step_up_required');
  await owner.stepUp();
  assert.equal((await post('stop/release')).data.error, 'automation_unreadable');
  const a = (await post('automation/reset')).data;
  assert.deepEqual([a.broken, a.stop, a.doc.limits], [false, true, {}], 'still stopped');
  assert.equal((await post('stop/release')).data.stop, false);
  assert.equal((await owner.call('GET', base)).status, 200);
});

test('a controller cannot push the revision out of range', async (t) => {
  const { hub, owner, id, put, get } = await setUp(t, { sim: false });
  const node = await NodeClient.add(hub, owner, id);
  await put({ limits: { refill: { maxOnSec: 60 } } });
  for (const limits of [Number.MAX_SAFE_INTEGER, 2 ** 52]) assert.equal((await node.sync({ values: {}, limits })).status, 200);
  await hub.restart();
  await owner.refresh();
  assert.equal((await get()).broken, false);
  assert.equal(JSON.parse((await node.sync({ values: {}, limits: 0 })).data.limits.set).limits.refill.maxOnSec, 60);
});
