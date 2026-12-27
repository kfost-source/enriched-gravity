// SPDX-License-Identifier: AGPL-3.0-or-later
// Ways around the limits and the emergency stop that a review found. Each of them worked once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { Hub, Browser, NodeClient, MINUTE, HOUR, SECOND, removeNode } from './support/hub.js';
import { openDatabase } from '../tools/lib/database.js';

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
  const project = async () => (await owner.call('GET', base)).data.project;
  const command = async (channel, value) => post('commands', { channel, value, source: (await project()).sim ? 'simulation' : 'live hardware' });
  const value = async (key) => (await project()).values[key]?.v;
  /** Change channels: { key: patch, or null to remove it }. By the owner, or by an agent with a token. */
  const redesign = async (patch, token) => {
    const channels = (await project()).channelDefs.filter((c) => patch[c.key] !== null).map((c) => ({ ...c, ...patch[c.key], sim: undefined })); // the simulator models point at each other
    if (token) return hub.setChannels(token, id, channels);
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
    let done = [];
    /** One sync. `obey` carries the commands out and confirms them in the next one; `report` says which outputs it reads back. */
    const sync = async ({ obey = true, report = Object.keys(hw), acks = done } = {}) => {
      const { commands } = (await node.sync({ values: Object.fromEntries(report.map((k) => [k, hw[k]])), acks })).data;
      done = obey ? commands.map((c) => c.id) : [];
      if (obey) for (const c of commands) hw[c.channel] = c.value;
      return commands;
    };
    await sync();
    return { hw, sync, id: node.id, node };
  };
  return { hub, owner, id, base, get, put, post, command, project, value, redesign, until, on, controller };
}
const inDatabase = (hub, fn) => {
  const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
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
  assert.equal((await redesign({ tank_level: { group: 'Water' } }, token)).isError, false, 'the rest is still open to it');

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
  await no({ tank_level: { type: 'boolean' } }, /depends on Tank level/);
  await no({ tank_level: { unit: 'cm' } }, /depends on Tank level/);
  await no({ tank_level: { max: 95 } }, /depends on Tank level/);
  await no({ tank_level: null }, /depends on Tank level/);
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
  const { hub, owner, base, post } = await setUp(t);
  for (let i = 0; i < 620; i += 40) await Promise.all(Array.from({ length: 40 }, () => owner.call('GET', '/api/state')));
  assert.equal((await owner.call('GET', '/api/security')).status, 429);
  assert.equal((await post('commands', { channel: 'refill', value: 1 })).status, 429);
  assert.equal((await post('commands', { channel: 'refill', value: 0 })).status, 200);
  assert.equal((await hub.json('POST', `${base}/stop`, {}, { Origin: hub.origin, 'X-EG-Request': 'fetch' })).status, 401, 'strangers get nowhere');
  assert.equal((await post('stop')).data.stop, true);
});

test('a page that is opened while the hub is busy still gets what the emergency stop needs', async (t) => {
  const { hub, owner, base } = await setUp(t);
  const ask = (url, headers) => owner.call('GET', url, undefined, headers);
  const stranger = new Browser(hub), nobody = () => stranger.call('GET', '/api/state');
  for (let i = 0; i < 620; i += 40) await Promise.all(Array.from({ length: 40 }, () => [ask('/api/security'), nobody()]).flat());
  assert.equal((await nobody()).status, 429, 'only for who is signed in');
  assert.equal((await ask(base, { 'X-EG-Background': '1' })).status, 429, 'not for what a page asks by itself');
  const page = ['/api/state', '/api/projects', base];
  for (let i = 0; i < 20; i++) for (const url of page) assert.equal((await ask(url)).status, 200, `${url}, time ${i + 1}`);
  assert.equal((await ask('/api/state')).status, 429, 'and not without end');
  assert.equal((await owner.call('POST', `${base}/stop`, {})).data.stop, true);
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

/* ---------- found by a second review ---------- */

const told = (commands) => commands.map((c) => [c.channel, c.value]);

test('nothing that is designed or set in Simulation ever reaches real hardware', async (t) => {
  const { owner, base, put, post, redesign, command, controller, get } = await setUp(t, { sim: false });
  const { hw, sync } = await controller({ valve_open: 0, refill: 0, tank_level: 50 });
  await command('refill', 1);
  await sync();
  await owner.call('PATCH', base, { sim: true });
  assert.equal((await redesign({ refill: { type: 'number', min: 0, max: 2, initial: 0 } })).status, 200);
  await owner.stepUp();
  assert.equal((await put({ limits: { refill: { safe: 1 }, valve_open: { safe: 60 } } })).status, 200);
  assert.equal((await redesign({ valve_open: { min: 60, initial: 60 } })).status, 200);
  assert.deepEqual(told(await sync()), [['refill', 0]], 'back to rest by the settings that held for the hardware');
  assert.deepEqual(await sync(), []);
  await owner.stepUp();
  assert.equal((await put({ limits: { refill: { safe: 2 }, valve_open: { safe: 100 } } })).status, 200);
  assert.deepEqual(await sync(), []);
  await post('stop');
  assert.deepEqual(await sync(), []);
  assert.equal((await get()).stop, true);
  assert.deepEqual(hw, { valve_open: 0, refill: 0, tank_level: 50 });
});

test('on a full disk, the emergency stop and "off" still reach live hardware', async (t) => {
  const { hub, post, command, controller, until } = await setUp(t, { sim: false });
  const { hw, sync } = await controller({ valve_open: 0, refill: 0, tank_level: 50 });
  await command('refill', 1);
  await command('valve_open', 40);
  await sync();
  await sync();
  assert.deepEqual([hw.refill, hw.valve_open], [1, 40]);
  const tables = inDatabase(hub, (db) => db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name));
  inDatabase(hub, (db) => tables.forEach((x) => db.exec(`CREATE TRIGGER full_i_${x} BEFORE INSERT ON "${x}" ${FULL}; CREATE TRIGGER full_u_${x} BEFORE UPDATE ON "${x}" ${FULL}`)));
  await hub.advance(70 * SECOND); // samples and the controller's last contact are due
  assert.equal((await command('valve_open', 0)).status, 200);
  await sync();
  assert.equal(hw.valve_open, 0);
  assert.equal((await post('stop')).data.unsaved, true);
  await until(async () => (await sync(), hw.refill === 0), 'the stop arrives');
  inDatabase(hub, (db) => tables.forEach((x) => db.exec(`DROP TRIGGER full_i_${x}; DROP TRIGGER full_u_${x}`)));
});

test('an "off" by hand is said again when the reply that carries it gets lost', async (t) => {
  const { hub, command, controller, until } = await setUp(t, { sim: false });
  const { hw, sync } = await controller({ refill: 0, tank_level: 50 });
  await command('refill', 1);
  await sync();
  await sync();
  await command('refill', 0);
  assert.deepEqual(told(await sync({ obey: false })), [['refill', 0]]);
  await hub.advance(11 * SECOND);
  await until(async () => (await sync(), hw.refill === 0), 'told again');
  await sync();
  await wait(1200);
  await hub.advance(30 * SECOND);
  await sync();
  await wait(1200);
  hw.refill = 1; // somebody switches it on at the device: not the hub's business without limits
  await sync();
  await hub.advance(11 * SECOND);
  await wait(1200);
  assert.deepEqual(await sync(), []);
});

test('an output counts as off only once its own controller says so', async (t) => {
  const { hub, owner, base, command, controller, redesign } = await setUp(t, { sim: false });
  const a = await controller({ refill: 0 }, 'A'), b = await controller({ tank_level: 50 }, 'B');
  await command('refill', 1);
  await a.sync();
  await a.sync({ report: [] });
  await command('refill', 0);
  await b.sync({ obey: false });
  await a.sync({ obey: false, report: [] }); // lost
  assert.equal((await redesign({ refill: null })).data.error, 'output_running');
  await owner.call('PATCH', base, { sim: true });
  assert.deepEqual(await b.sync(), [], 'the other one has nothing to do with it');
  await a.sync({ obey: false, report: [] }); // lost again
  await hub.restart();
  await owner.refresh();
  const again = await a.sync({ report: [] });
  assert.deepEqual(told(again), [['refill', 0]], 'also after a restart');
  assert.deepEqual(await a.sync({ report: [], acks: [again[0].id] }), []);
});

test('an output of a controller that is gone can be redesigned, and a restart in Simulation locks nothing', async (t) => {
  const { hub, owner, base, command, controller, redesign } = await setUp(t, { sim: false });
  const a = await controller({ refill: 0 }, 'A');
  await controller({ tank_level: 50 }, 'B');
  await command('refill', 1);
  await a.sync();
  await a.sync();
  assert.equal((await redesign({ refill: null })).data.error, 'output_running');
  await owner.stepUp();
  assert.equal((await removeNode(hub, owner, a.id)).status, 200);
  assert.equal((await redesign({ refill: null })).status, 200);

  await owner.call('PATCH', base, { sim: true });
  await command('valve_open', 50);
  await wait(1100);
  await hub.restart();
  await owner.refresh();
  await owner.call('PATCH', base, { sim: false });
  assert.equal((await redesign({ valve_open: null })).status, 200);
});

test('a dial that never reports its exact lowest value can be started again', async (t) => {
  const { hub, put, command, controller, until, get } = await setUp(t, { sim: false });
  const { hw, sync } = await controller({ valve_open: 0 });
  await put({ limits: { valve_open: { minOffSec: 20 } } });
  await command('valve_open', 50);
  await sync();
  await sync();
  await command('valve_open', 0);
  await sync();
  for (let i = 0; i < 5; i++) {
    hw.valve_open = 2; // where it always ends up when told 0
    await sync();
  }
  assert.equal((await command('valve_open', 50)).status, 409);
  await wait(1200); // automation has looked
  await hub.advance(MINUTE);
  for (let i = 0; i < 3; i++) {
    await sync(); // still 2
    await wait(1100);
  }
  assert.ok((await get()).outputs.valve_open.todayMs < 10_000, 'it does not count as running');
  await until(async () => (await command('valve_open', 50)).status === 200, 'allowed again');
});

test('Simulation and live hardware keep their own running times, and an "on" after the switch stays on', async (t) => {
  const { hub, owner, base, put, command, controller, until, on, value } = await setUp(t);
  await put({ timeZone: hub.noonZone(), limits: { refill: { maxDailySec: 30 } }, programs: [program({ output: 'valve_open', value: 50 })] });
  await on();
  await command('refill', 1);
  await until(async () => (await owner.call('GET', `${base}/automation`)).data.outputs.refill.todayMs, 'counting');
  await hub.advance(40 * SECOND);
  await until(async () => (await command('refill', 1)).status === 409, 'used up in Simulation');
  await owner.call('PATCH', base, { sim: false });
  const { hw, sync } = await controller({ refill: 0, valve_open: 0 });
  assert.equal((await command('refill', 1)).status, 200, 'the real one has not run yet');
  assert.equal((await command('valve_open', 20)).status, 200);
  await sync();
  await wait(1200);
  await sync();
  assert.deepEqual([hw.refill, hw.valve_open], [1, 20]);
  await hub.advance(40 * SECOND);
  await until(async () => (await sync(), hw.refill === 0), 'its own time is used up');
  await owner.call('PATCH', base, { sim: true });
  await owner.call('PATCH', base, { sim: false });
  assert.equal((await command('refill', 1)).status, 409, 'and going back and forth does not refresh it');
  void value;
});

test('the stop stays unsaved until it really is saved, and a simulated output stays off through a redesign', async (t) => {
  const { hub, owner, post, get, redesign, value, until } = await setUp(t);
  await until(async () => (await value('refill')) !== undefined, 'the simulator runs');
  inDatabase(hub, (db) => ['i:INSERT', 'u:UPDATE'].forEach((x) => db.exec(`CREATE TRIGGER full_${x[0]} BEFORE ${x.slice(2)} ON automation ${FULL}`)));
  assert.equal((await post('stop')).data.unsaved, true);
  // Saving works again, but the note that belongs to it does not: all of it is undone.
  inDatabase(hub, (db) => db.exec(`DROP TRIGGER full_i; DROP TRIGGER full_u; CREATE TRIGGER full_a BEFORE INSERT ON audit WHEN NEW.action = 'emergency_stop_released' ${FULL}`));
  await owner.stepUp();
  assert.equal((await post('stop/release')).status, 500);
  await until(async () => !(await get()).unsaved, 'saved');
  assert.equal(inDatabase(hub, (db) => db.prepare('SELECT stop FROM automation').get().stop), 1);
  const { token } = await owner.token(['read', 'design']);
  await redesign({ refill: { initial: 1 } }, token);
  await until(async () => (await value('refill')) !== undefined, 'simulated again');
  assert.equal(await value('refill'), 0);
});

test('one controller cannot keep the others from getting limits', async (t) => {
  const { hub, id, owner, put, post, controller } = await setUp(t, { sim: false });
  const { node } = await controller({ refill: 0 });
  await put({ limits: { refill: { maxOnSec: 60 } } });
  await owner.stepUp();
  const other = await NodeClient.add(hub, owner, id, 'B');
  const had = setOf(await other.sync({ values: {}, limits: 0 })).revision;
  for (const far of [2 ** 52 - 1, Number.MAX_SAFE_INTEGER]) assert.equal((await node.sync({ values: {}, limits: far })).status, 200);
  await post('stop');
  const { revision, stop } = setOf(await other.sync({ values: {}, limits: had }));
  assert.equal(stop, true);
  assert.ok(revision > had && revision < Date.now() + 400 * 24 * HOUR, String(revision));
});

/* ---------- found by a third look ---------- */

const setOf = (reply) => JSON.parse(reply.data.limits.set);

test('a controller never gets safe values that were designed or set in Simulation', async (t) => {
  const { owner, base, put, post, redesign, command, controller } = await setUp(t);
  const { node, hw, sync } = await controller({ valve_open: 0, refill: 0 });
  await owner.stepUp();
  const trick = async () => {
    assert.equal((await put({ limits: { refill: { safe: 1 }, valve_open: { safe: 60 } } })).status, 200);
    assert.equal((await redesign({ valve_open: { min: 60, initial: 60 } })).status, 200);
  };
  await trick();
  await post('stop');
  let set = setOf(await node.sync({ values: {}, limits: 0 }));
  assert.deepEqual([set.stop, set.limits], [true, { refill: { safe: 0 }, valve_open: { safe: 0 } }], 'never Live: off is safe, whatever the design says');
  assert.deepEqual(set.channels.map((c) => [c.key, c.min]).sort(), [['refill', 0], ['valve_open', 0]]);
  assert.equal((await owner.call('PATCH', base, { sim: false })).data.error, 'stopped', 'and these cannot become the safe values of a stopped project');
  await owner.stepUp();
  await post('stop/release');
  await redesign({ valve_open: { min: 0, initial: 0 } });
  assert.equal((await put({ limits: {} })).status, 200);
  await owner.call('PATCH', base, { sim: false });
  await sync();
  await command('valve_open', 80);
  await sync();
  await sync();
  await owner.call('PATCH', base, { sim: true });
  await owner.stepUp();
  await trick();
  await post('stop');
  set = setOf(await node.sync({ values: { valve_open: 80 }, limits: 0 }));
  assert.deepEqual([set.stop, set.limits, set.channels.find((c) => c.key === 'valve_open').min], [true, { refill: { safe: 0 }, valve_open: { safe: 0 } }, 0], 'as it was in Live');
  assert.deepEqual(told(await sync()), [['valve_open', 0]]);
  hw.valve_open = 80; // switched on at the device, during the stop
  hw.refill = 1;
  assert.deepEqual(told(await sync()).sort(), [['refill', 0], ['valve_open', 0]]);
});

test('on a full disk, the stop also reaches a controller that keeps limits', async (t) => {
  const { hub, put, post, command, controller } = await setUp(t, { sim: false });
  const { node, sync } = await controller({ refill: 0 });
  await put({ limits: { refill: { maxOnSec: 600 } } });
  const { revision } = setOf(await node.sync({ values: { refill: 0 }, limits: 0 }));
  await command('refill', 1);
  await sync();
  await sync();
  inDatabase(hub, (db) => ['i:INSERT', 'u:UPDATE'].forEach((x) => db.exec(`CREATE TRIGGER full_${x[0]} BEFORE ${x.slice(2)} ON automation ${FULL}`)));
  assert.equal((await post('stop')).data.unsaved, true);
  await wait(1200);
  const reply = await node.sync({ values: { refill: 1 }, limits: revision });
  assert.equal(reply.status, 200);
  assert.ok(told(reply.data.commands).some(([k, v]) => k === 'refill' && v === 0));
  assert.equal(setOf(reply).stop, true);
  const again = setOf(await node.sync({ values: { refill: 0 }, limits: revision })).revision;
  assert.equal(again, setOf(reply).revision, 'one number for one set');
});

test('an output that was running goes to rest after a change in Simulation, also back in Live', async (t) => {
  const { hub, owner, base, redesign, command, controller, until } = await setUp(t, { sim: false });
  const { node, hw, sync } = await controller({ valve_open: 0 });
  const toSim = async () => {
    await command('valve_open', 50);
    await sync();
    await sync();
    assert.equal(hw.valve_open, 50);
    await owner.call('PATCH', base, { sim: true });
    await sync({ obey: false }); // lost
  };
  await toSim();
  await redesign({ valve_open: { max: 90 } });
  await owner.call('PATCH', base, { sim: false });
  await until(async () => (await sync(), hw.valve_open === 0), 'at rest in Live');
  await sync();
  await toSim();
  await redesign({ valve_open: null });
  await owner.call('PATCH', base, { sim: false });
  const set = setOf(await node.sync({ values: {}, limits: 0 }));
  assert.deepEqual([set.channels.some((c) => c.key === 'valve_open'), set.limits.valve_open], [true, { safe: 0 }], 'its controller still accepts the command');
  assert.deepEqual(told(await sync()), [['valve_open', 0]]);
  assert.deepEqual(await sync(), []);
  assert.equal(setOf(await node.sync({ values: {}, limits: 0 })).channels.some((c) => c.key === 'valve_open'), false);
  void hub;
});

test('an "off" ends: with a confirmation, or when the controller does not know the output', async (t) => {
  const { hub, command, controller, redesign } = await setUp(t, { sim: false });
  const { hw, sync } = await controller({ valve_open: 0 });
  const rounds = async (n, fn) => {
    let count = 0;
    for (let i = 0; i < n; i++) {
      count += (await fn()).length;
      await hub.advance(11 * SECOND);
      await wait(1100);
    }
    return count;
  };
  await command('valve_open', 50);
  await sync();
  await sync();
  await command('valve_open', 0);
  const [off] = await sync();
  hw.valve_open = 2;
  await sync({ acks: [off.id] });
  const closes = async () => {
    const sent = await sync();
    hw.valve_open = 2;
    return sent;
  };
  assert.equal(await rounds(5, closes), 1, 'told once more, and then it is closed, although it reports 2 %');
  assert.equal((await redesign({ valve_open: { max: 90 } })).status, 200);

  await command('refill', 1); // this controller refuses it, and neither reports nor confirms it
  await sync({ obey: false });
  await command('refill', 0);
  assert.equal((await redesign({ refill: null, valve_open: { max: 90 } })).data.error, 'output_running');
  for (let i = 0; i < 60; i++) assert.deepEqual(told(await sync({ obey: false })), [['refill', 0]]);
  await wait(1100);
  await hub.advance(6 * MINUTE);
  await wait(1100);
  assert.equal(await rounds(2, () => sync({ obey: false })), 0, 'not for ever');
  assert.equal((await redesign({ refill: null, valve_open: { max: 90 } })).status, 200);
});

test('every controller that runs an output is told to stop, and a finished one is not told again after a restart', async (t) => {
  const { hub, owner, base, command, controller, until } = await setUp(t, { sim: false });
  const a = await controller({ refill: 0 }, 'A'), b = await controller({ refill: 0 }, 'B');
  const both = async () => [told(await a.sync()), told(await b.sync())];
  a.hw.refill = b.hw.refill = 1;
  await both();
  await command('refill', 0);
  await until(async () => (await both(), !a.hw.refill && !b.hw.refill), 'both off in Live');
  await both();
  await wait(1200); // this "off" is finished
  a.hw.refill = b.hw.refill = 1;
  await both();
  assert.deepEqual([a.hw.refill, b.hw.refill], [1, 1]);
  await owner.call('PATCH', base, { sim: true });
  assert.deepEqual(await both(), [[['refill', 0]], [['refill', 0]]]);
  await both();
  await wait(1500);
  a.hw.refill = 1; // at the device
  assert.deepEqual(await both(), [[], []]);
  await hub.restart();
  assert.deepEqual(await both(), [[], []]);
});

test('an "on" that is confirmed after the switch to Simulation counts, and is switched off until that is confirmed', async (t) => {
  const { owner, base, command, controller } = await setUp(t, { sim: false });
  const { sync } = await controller({ tank_level: 50 });
  await command('refill', 1);
  const [on] = await sync();
  await owner.call('PATCH', base, { sim: true });
  await sync({ obey: false, acks: [on.id] });
  for (let i = 0; i < 14; i++) assert.deepEqual(told(await sync({ obey: false })), [['refill', 0]]);
});

test('a controller that does not confirm the limits is named, and does not count as protected', async (t) => {
  const { put, get, post, owner, controller } = await setUp(t, { sim: false });
  const { node } = await controller({ refill: 0 }, 'Small board');
  await put({ limits: { refill: { maxOnSec: 60 } }, programs: [program()] });
  assert.deepEqual((await get()).unprotected, ['Small board']);
  await post('automation/preview');
  await owner.stepUp();
  assert.equal((await post('automation/on')).data.error, 'limits_not_enforced');
  const { revision } = setOf(await node.sync({ values: {}, limits: 0 }));
  assert.deepEqual((await get()).unprotected, ['Small board'], 'sent is not confirmed');
  await node.sync({ values: {}, limits: revision });
  assert.deepEqual((await get()).unprotected, []);
  assert.equal((await post('automation/on')).status, 409, 'Live is not open yet for anybody');
  await put({ limits: { refill: { maxOnSec: 30 } } });
  assert.deepEqual((await get()).unprotected, ['Small board'], 'an older set does not count');
});

test('saved states of an earlier version are read, and damaged ones stop the project', async (t) => {
  const { hub, owner, put, get } = await setUp(t);
  await put({ limits: { refill: { maxOnSec: 60 } } });
  const change = (fn) => hub.restart(() => inDatabase(hub, (db) => {
    const state = JSON.parse(db.prepare('SELECT state FROM automation').get().state);
    fn(state);
    db.prepare('UPDATE automation SET state = ?').run(JSON.stringify(state));
  }));
  await change((s) => ['real', 'parked', 'held'].forEach((k) => delete s[k]));
  await owner.refresh();
  assert.deepEqual([(await get()).broken, (await get()).stop], [false, false]);
  for (const bad of [(s) => (s.outs = { refill: 5 }), (s) => (s.real = { x: 1 }), (s) => (s.manual = { refill: 'on' })]) {
    await change((s) => {
      Object.assign(s, { outs: {}, real: {}, manual: {} });
      bad(s);
    });
    await owner.refresh();
    assert.deepEqual([(await get()).broken, (await get()).stop], [true, true]);
  }
});

test('a waiting "off" goes on after a visit to Simulation, with the safe value that the owner set there', async (t) => {
  const { owner, base, command, controller, redesign, put } = await setUp(t, { sim: false });
  const { node } = await controller({ valve_open: 0 });
  await wait(200); // or its report of 0, a moment before, counts as the answer to the "off" on a slow computer
  await command('valve_open', 0);
  const values = async (limits) => (await node.sync({ values: {}, ...(limits !== undefined && { limits }) })).data.commands.map((c) => c.value);
  assert.deepEqual(await values(0), [0]);
  assert.equal((await put({ limits: { valve_open: { safe: 5 } } })).data.error, 'output_not_off', 'on live hardware not while it waits');
  await owner.call('PATCH', base, { sim: true });
  assert.equal((await put({ limits: { valve_open: { safe: 5 } } })).status, 200);
  assert.equal((await redesign({ valve_open: { min: 5, initial: 5 } })).status, 200);
  await owner.call('PATCH', base, { sim: false });
  const seen = [];
  for (let i = 0; i < 40 && !seen.length; i++) {
    await new Promise((r) => setTimeout(r, 100));
    seen.push(...(await values(0)));
  }
  assert.deepEqual(seen, [5], 'it goes on by itself, to where the owner set it');
});

test('the controller program accepts every set the hub sends, whatever was redesigned before a stop', async (t) => {
  const python = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))']).status === 0);
  if (!python) return t.skip('Python 3.8 or newer is not available');
  const sets = [];
  for (const sim of [true, false]) {
    const { owner, base, get, put, post, redesign, controller } = await setUp(t, { sim });
    const { node } = await controller({ refill: 0 });
    const keep = async (what, stop) => {
      const set = setOf(await node.sync({ values: {}, limits: 0 }));
      assert.equal(set.stop, stop, what);
      sets.push([`${sim ? 'Simulation' : 'Live'}: ${what}`, set]);
    };
    const { channelDefs } = (await owner.call('GET', base)).data.project;
    const added = [...channelDefs.map((c) => ({ ...c, sim: undefined })), { key: 'air', label: 'Air', kind: 'sensor', type: 'number', unit: 'C', min: 0, max: 40 }];
    assert.equal((await owner.call('PUT', `${base}/design`, { channels: added })).status, 200);
    const rule = { ...program(), type: 'rule', sensor: 'air', when: 'above', start: 30, stop: 25, output: 'valve_open', value: 50 };
    for (const k of ['days', 'from', 'to']) delete rule[k];
    assert.equal((await put({ programs: [rule], sensors: { air: { maxAgeSec: 60, min: 1, max: 39 } }, limits: { refill: { maxOnSec: 60, interlocks: [{ sensor: 'tank_level', block: 'below', at: 10, clear: 20 }] } } })).status, 200);
    await keep('as made', false);
    assert.equal((await redesign({ tank_level: { max: 15 } })).data.error, 'design_conflict', 'the limits would not fit any more');
    assert.equal((await redesign({ air: { min: 10, max: 20 } })).status, 200);
    await keep('a smaller range for a sensor', false);
    assert.equal((await redesign({ air: null })).status, 200);
    await keep('a sensor removed that only a rule used', false);
    await node.sync({ values: { valve_open: 0 }, limits: 0 }); // it is off, so its safe value may change
    assert.equal((await put({ limits: { ...(await get()).doc.limits, valve_open: { safe: 5 } } })).status, 200);
    assert.equal((await redesign({ valve_open: { min: 5, initial: 5 } })).status, 200);
    await post('stop');
    await keep('stopped', true);
    if (sim) continue;
    await owner.call('PATCH', base, { sim: true });
    await keep('stopped, back in Simulation', true);
  }
  const code = 'import json, sys; sys.dont_write_bytecode = True; sys.path.insert(0, sys.argv[1]); import eg_node\nfor what, s in json.load(sys.stdin):\n  try: eg_node.check_set(s)\n  except Exception as e: print(what, "->", e)';
  const { stdout, stderr, status } = spawnSync(python, ['-c', code, path.join(import.meta.dirname, '..', 'hardware')], { input: JSON.stringify(sets), encoding: 'utf8' });
  assert.deepEqual([status, stdout.trim(), stderr], [0, '', '']);
  assert.equal(sets.length, 9);
});

test('a waiting "off" of a reversible output stays at its safe value of 0, whatever happens to its range', async (t) => {
  const { owner, command, controller, redesign, put } = await setUp(t, { sim: false });
  const { node } = await controller({ valve_open: 0 });
  assert.equal((await redesign({ valve_open: { min: -100, initial: 0 } })).status, 200);
  await owner.stepUp();
  assert.equal((await put({ limits: { valve_open: { safe: 0 } } })).status, 200);
  await command('valve_open', 0);
  const values = async (limits) => (await node.sync({ values: {}, ...(limits !== undefined && { limits }) })).data.commands.map((c) => c.value);
  assert.deepEqual([await values(0), await values()], [[0], [0]]);
  assert.equal((await redesign({ valve_open: { min: -50 } })).status, 200);
  assert.deepEqual([await values(0), await values()], [[0], [0]]);
});

test('without a safe value, "off" and the emergency stop mean the value closest to 0', async (t) => {
  for (const [min, max, off] of [[-100, 100, 0], [-100, -20, -20], [0, 100, 0], [20, 100, 20]]) {
    const what = `${min} to ${max}`, far = off === max ? min : max;
    const { command, controller, redesign, post, value, owner, base } = await setUp(t);
    assert.equal((await redesign({ valve_open: { min, max, initial: far } })).status, 200);
    assert.equal((await command('valve_open', far)).status, 200);
    await post('stop');
    assert.equal(await value('valve_open'), off, `simulated, ${what}`);
    await owner.stepUp();
    await post('stop/release');
    await owner.call('PATCH', base, { sim: false });
    const old = await controller({ valve_open: far }), { node } = await controller({}, 'keeps the limits');
    assert.equal((await command('valve_open', off)).status, 200);
    assert.deepEqual((await old.sync()).map((c) => c.value), [off], what);
    assert.equal((await command('valve_open', far)).status, 200);
    await old.sync();
    await old.sync();
    const { limits, channels } = setOf(await node.sync({ values: {}, limits: 0 }));
    for (const c of channels.filter((x) => x.kind === 'actuator')) assert.equal(limits[c.key].safe, c.key === 'valve_open' ? off : 0, `${c.key} says what is safe`);
    await post('stop');
    assert.equal(setOf(await node.sync({ values: {}, limits: 0 })).limits.valve_open.safe, off);
    await old.sync();
    assert.equal(old.hw.valve_open, off, `stopped, ${what}`);
    if (min !== off) assert.equal((await command('valve_open', min)).data.error, 'output_blocked', `the lowest value is not off, ${what}`);
  }
});

test('a waiting "off" does not become an "on" through what is set and designed in Simulation', async (t) => {
  const { owner, base, command, controller, redesign, put } = await setUp(t, { sim: false });
  const { node } = await controller({}, 'keeps the limits');
  await command('valve_open', 0);
  await command('refill', 0);
  await owner.call('PATCH', base, { sim: true });
  assert.equal((await put({ limits: { valve_open: { safe: 60 } } })).status, 200);
  assert.equal((await redesign({ valve_open: { min: 60, initial: 60 } })).status, 200);
  await owner.call('PATCH', base, { sim: false });
  assert.deepEqual(told((await node.sync({ values: {}, limits: 0 })).data.commands), [['refill', 0]]);
});

test('an "off" is never too old for a controller, however long it waited', async (t) => {
  const { hub, command, controller } = await setUp(t, { sim: false });
  const { node } = await controller({ refill: 0 });
  await command('refill', 0);
  await hub.advance(2 * MINUTE);
  const { commands, serverTime } = (await node.sync({ values: {} })).data;
  assert.deepEqual(told(commands), [['refill', 0]]);
  assert.ok(serverTime - commands[0].issued < 5000);
});

test('a restart of the hub right after "off" does not forget it', async (t) => {
  const { hub, command, controller } = await setUp(t, { sim: false });
  const { node } = await controller({ refill: 1 });
  await command('refill', 0);
  await hub.restart();
  await wait(1200);
  assert.deepEqual(told((await node.sync({ values: { refill: 1 } })).data.commands), [['refill', 0]]);
});

test('a controller that keeps the limits is told the real age of an "off", since its own safe value may be another one', async (t) => {
  const { hub, owner, base, command, controller } = await setUp(t, { sim: false });
  const { node, sync } = await controller({ refill: 1 });
  await command('refill', 0);
  await hub.advance(40 * SECOND);
  const age = async (limits) => {
    const { commands, serverTime } = (await node.sync({ values: {}, ...(limits !== undefined && { limits }) })).data;
    assert.deepEqual(told(commands), [['refill', 0]]);
    return Math.max(0, Math.round((serverTime - commands[0].issued) / SECOND)); // a clock can be a millisecond behind
  };
  assert.deepEqual([await age(0), await age()], [40, 0]);
  await sync({ obey: false }); // still on when the project goes to Simulation
  await owner.call('PATCH', base, { sim: true });
  await hub.advance(40 * SECOND);
  assert.deepEqual([await age(0), await age()], [40, 0], 'also when it is told to go back to rest');
});

test('for an output that is safe when it is on, 0 is a command like any other: it grows old and is not repeated', async (t) => {
  const { hub, command, controller, put, owner } = await setUp(t, { sim: false });
  await owner.stepUp();
  assert.equal((await put({ limits: { refill: { safe: 1 } } })).status, 200);
  const { node } = await controller({ refill: 1 });
  await command('refill', 0);
  await hub.advance(10 * SECOND);
  const { commands, serverTime } = (await node.sync({ values: {} })).data;
  assert.deepEqual(told(commands), [['refill', 0]]);
  assert.ok(serverTime - commands[0].issued >= 10 * SECOND, 'its real age');
  assert.deepEqual((await node.sync({ values: {} })).data.commands, [], 'given once');
  await command('refill', 0);
  await hub.advance(31 * SECOND); // the controller is away with a fault
  assert.deepEqual((await node.sync({ values: { refill: 1 } })).data.commands, []);
});

test('after the update, a controller gets the set that says what is safe as a newer one', async (t) => {
  const { hub, id, controller, put } = await setUp(t, { sim: false });
  const { node } = await controller({ refill: 0 });
  await put({ limits: { refill: { maxOnSec: 60 } } });
  const { revision, ...set } = setOf(await node.sync({ values: {}, limits: 0 }));
  const before = { ...set, limits: { refill: { maxOnSec: 60 } } }; // as the hub wrote it before
  await hub.restart(() => inDatabase(hub, (db) => db.prepare('UPDATE automation SET set_print = ? WHERE project = ?').run(createHash('sha256').update(JSON.stringify(before)).digest('hex'), id)));
  const now = setOf(await node.sync({ values: {}, limits: revision }));
  assert.ok(now.revision > revision);
  assert.deepEqual(now.limits, { refill: { maxOnSec: 60, safe: 0 }, valve_open: { safe: 0 } });
});

test('a restart of the hub right after an "on" does not undo it because of an earlier "off"', async (t) => {
  const { hub, command, controller } = await setUp(t, { sim: false });
  const { hw, sync } = await controller({ refill: 1 });
  await command('refill', 0);
  await sync();
  await sync();
  await command('refill', 1);
  await sync();
  await hub.restart();
  await wait(1200);
  await sync();
  await sync();
  assert.equal(hw.refill, 1);
});

test('an output that is back in the design keeps what the owner sets before its controller syncs', async (t) => {
  const { owner, base, command, controller, redesign, project } = await setUp(t, { sim: false });
  const { hw, sync } = await controller({ valve_open: 80 });
  const channels = (await project()).channelDefs.map((c) => ({ ...c, sim: undefined }));
  await owner.call('PATCH', base, { sim: true });
  assert.equal((await redesign({ valve_open: null })).status, 200);
  await owner.call('PATCH', base, { sim: false });
  assert.equal((await owner.call('PUT', `${base}/design`, { channels })).status, 200);
  await command('valve_open', 50);
  await sync();
  await wait(1200); // automation has looked
  await sync();
  await sync();
  assert.equal(hw.valve_open, 50);
});

test('a page is told what "off" is for each output, also when the owner chose it', async (t) => {
  const { owner, put, project } = await setUp(t);
  assert.deepEqual((await project()).safe, { valve_open: 0, refill: 0 });
  await owner.stepUp();
  assert.equal((await put({ limits: { valve_open: { safe: 100 } } })).status, 200);
  assert.deepEqual((await project()).safe, { valve_open: 100, refill: 0 });
});

test('an output that was off and is moved a little at the device is not taken for off', async (t) => {
  for (const what of ['stop', 'limit', 'moved at once']) {
    for (const [min, max, moved] of [[-100, 100, 10], [-100, 100, -10], [0, 100, 5]]) {
      const { post, put, command, controller, redesign } = await setUp(t, { sim: false });
      assert.equal((await redesign({ valve_open: { min, max, initial: 0 } })).status, 200);
      const { hw, sync } = await controller({ valve_open: 50 });
      await command('valve_open', 0);
      for (let i = 0; i < (what === 'moved at once' ? 1 : 3); i++) await sync(); // the next one confirms it
      if (what !== 'stop') await put({ limits: { valve_open: { maxOnSec: 1 } } });
      hw.valve_open = moved;
      await sync();
      if (what === 'stop') await post('stop');
      if (what === 'stop') await sync(); // at once, although an "off" was sent a moment ago
      else for (let i = 0; i < 30 && hw.valve_open; i++) {
        await wait(500);
        await sync();
      }
      assert.equal(hw.valve_open, 0, `${what}, ${min} to ${max}, at ${moved}`);
    }
  }
});

test('an output that confirmed the old safe value is still told the new one in Simulation', async (t) => {
  const { owner, base, put, command, controller } = await setUp(t, { sim: false });
  const { hw, sync } = await controller({ valve_open: 50 });
  await command('valve_open', 0);
  for (let i = 0; i < 4; i++) {
    await sync();
    await wait(800);
  }
  await owner.stepUp();
  assert.equal((await put({ limits: { valve_open: { safe: 100 } } })).status, 200);
  await sync();
  await owner.call('PATCH', base, { sim: true });
  for (let i = 0; i < 4 && hw.valve_open !== 100; i++) await sync();
  assert.equal(hw.valve_open, 100);
});

test('an output that ends up somewhere else after every "off" is not told again and again', async (t) => {
  const { command, controller } = await setUp(t, { sim: false });
  const { hw, sync } = await controller({ valve_open: 50 });
  await command('valve_open', 0);
  let offs = 0;
  for (let i = 0; i < 24; i++) {
    offs += (await sync()).length;
    hw.valve_open = offs % 2 ? 2 : 4;
  }
  assert.ok(offs >= 2 && offs <= 4, `told ${offs} times`);
});

test('where an output ended up once says nothing about the next time it is switched off', async (t) => {
  for (const between of ['off', 'running']) {
    const { put, command, controller, redesign } = await setUp(t, { sim: false });
    assert.equal((await redesign({ valve_open: { min: -100, max: 100, initial: 0 } })).status, 200);
    const { hw, sync } = await controller({ valve_open: 50 });
    await put({ limits: { valve_open: { maxOnSec: 1 } } });
    const switchedOff = async (what) => {
      for (let i = 0; i < 30 && hw.valve_open; i++) {
        await wait(500);
        await sync();
      }
      assert.equal(hw.valve_open, 0, `${between}: ${what}`);
    };
    await command('valve_open', 0);
    await sync(); // told, and confirmed with the next one
    await sync();
    hw.valve_open = 10; // moved at the device
    await sync(); // so it is told a second time
    assert.equal(hw.valve_open, 0);
    if (between === 'off') for (let i = 0; i < 2; i++) await sync();
    else await sync({ report: [] }); // confirmed, but its value is not seen before it runs
    hw.valve_open = 80;
    await sync();
    await switchedOff('the limit');
    await sync({ report: [] });
    hw.valve_open = 10; // the same as the first time
    await sync();
    await switchedOff('moved again');
  }
});

/** A time zone in which it is about noon, so that no day ends during a test. */
const noon = () => {
  const k = 12 - new Date().getUTCHours();
  return `Etc/GMT${k > 0 ? `-${k}` : k < 0 ? `+${-k}` : ''}`;
};

test('no restart of the hub forgets running time, not even a crash', async (t) => {
  const { hub, get, put, command, until } = await setUp(t);
  await put({ timeZone: noon(), limits: { refill: { maxOnSec: 600 } } });
  await command('refill', 1);
  await until(async () => (await get()).outputs.refill?.todayMs > 0, 'it runs');
  await hub.live(8); // less than the time between two saves
  const before = (await get()).outputs.refill.todayMs;
  assert.ok(before >= 8000, `${before} ms`);
  assert.equal(await hub.stopCleanly(), 0);
  await hub.boot();
  const after = (await get()).outputs.refill.todayMs;
  assert.ok(after >= before && after < before + 5000, `${before} ms before, ${after} ms after`);
  await hub.live(8);
  const again = (await get()).outputs.refill.todayMs;
  await hub.cutOff();
  const crashed = (await get()).outputs.refill.todayMs;
  assert.ok(crashed >= again && crashed < again + 15_000, `${again} ms before, ${crashed} ms after`);
  await command('refill', 0);
  await hub.live(2);
  const stopped = (await get()).outputs.refill.todayMs;
  await hub.cutOff();
  assert.equal((await get()).outputs.refill.todayMs, stopped, 'nothing is added for an output that was off');
});

test('a hub that is cut off again right after a start still counts all running time', async (t) => {
  const { hub, get, put, command, controller, until } = await setUp(t, { sim: false });
  const { sync } = await controller({ refill: 0, tank_level: 50 });
  await put({ timeZone: noon(), limits: { refill: { maxOnSec: 600 } } });
  await command('refill', 1);
  await until(async () => (await sync()) && (await get()).outputs.refill.todayMs > 0, 'it runs');
  const today = async () => (await get()).outputs.refill.todayMs;
  for (const [how, startAgain] of [['a hard stop', () => hub.cutOff()], ['an ordinary stop', async () => {
    await hub.stopCleanly();
    hub.offset = 0; // the stopwatch starts at zero, as it really does
    await hub.boot();
  }]]) {
    await hub.live(12); // saved on the way
    await startAgain();
    await sync();
    await wait(2500); // a few looks, but less than the time between two saves
    const before = await today();
    await hub.cutOff();
    const after = await today();
    assert.ok(after >= before, `after ${how}: ${before} ms before, ${after} ms after`);
  }
});

test('an ordinary stop right after a sleep of the computer counts the time asleep', async (t) => {
  const { hub, get, put, command, controller, until } = await setUp(t, { sim: false });
  const { sync } = await controller({ refill: 0, tank_level: 50 });
  await put({ timeZone: noon(), limits: { refill: { maxOnSec: 3600 } } });
  await command('refill', 1);
  await until(async () => (await sync()) && (await get()).outputs.refill.todayMs > 0, 'it runs');
  await Promise.all([hub.sleep(300 * SECOND), hub.stopCleanly()]);
  await hub.boot();
  const { todayMs } = (await get()).outputs.refill;
  assert.ok(todayMs >= 300 * SECOND, `${todayMs} ms`);
});
