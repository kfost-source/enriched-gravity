// SPDX-License-Identifier: AGPL-3.0-or-later
// Schedules, rules, limits and the emergency stop in a running hub, with simulated hardware.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { Hub, NodeClient, MINUTE, HOUR, SECOND } from './support/hub.js';
import { openDatabase } from '../tools/lib/database.js';

const ALL_DAY = { type: 'schedule', days: [1, 2, 3, 4, 5, 6, 7], from: '00:00', to: '00:00' };
const refill = (extra) => ({ id: 'refill', name: 'Refill the tank', on: true, output: 'refill', value: 1, ...ALL_DAY, ...extra });

async function setUp(t, { sim = true } = {}) {
  const { hub, owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  if (!sim) await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const url = `/api/projects/${id}/automation`;
  const get = async () => (await owner.call('GET', url)).data;
  const put = async (patch) => {
    const { doc, base } = await get();
    return owner.call('PUT', url, { base, doc: { ...doc, ...patch } });
  };
  const post = (what, body = {}) => owner.call('POST', `${url}/${what}`, body);
  const command = (channel, value) => owner.call('POST', `/api/projects/${id}/commands`, { channel, value, source: sim ? 'simulation' : 'live hardware' });
  const value = async (key) => (await owner.call('GET', `/api/projects/${id}`)).data.project.values[key]?.v;
  const until = async (check, what) => {
    for (let i = 0; i < 160; i++) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail(`did not happen: ${what}: ${JSON.stringify(await get())}`);
  };
  const on = async () => {
    assert.equal((await post('preview')).status, 200);
    await owner.stepUp();
    return post('on');
  };
  return { hub, owner, id, get, put, post, command, value, until, on };
}

test('a schedule needs a preview, a code and simulation, and hands back after a manual override', async (t) => {
  const { hub, owner, id, get, put, post, command, value, until, on } = await setUp(t);
  assert.deepEqual([(await get()).enabled, (await get()).doc.programs], [false, []], 'off by default');
  assert.equal((await put({ programs: [refill()] })).status, 200);
  await owner.stepUp();
  assert.equal((await post('on')).data.error, 'preview_first');
  const { preview } = (await post('preview')).data;
  assert.equal(preview.days, 1);
  assert.equal(preview.outputs.refill.runSec, 86_400);
  await until(async () => (await value('refill')) !== undefined, 'the simulator runs');
  assert.equal(await value('refill'), 0, 'a preview moves nothing');
  await hub.advance(HOUR);
  assert.equal((await post('on')).data.error, 'step_up_required');
  assert.equal((await on()).data.enabled, true);
  await until(async () => (await value('refill')) === 1, 'the schedule starts the pump');

  await command('refill', 0);
  let a = await get();
  assert.ok(a.outputs.refill.manualLeftMs > 29 * MINUTE && a.outputs.refill.manualLeftMs <= 30 * MINUTE);
  assert.equal((await post('manual', { channel: 'refill', value: 0, minutes: 5 })).status, 200);
  await hub.advance(4 * MINUTE);
  assert.equal(await value('refill'), 0);
  await hub.advance(MINUTE + SECOND);
  await until(async () => (await value('refill')) === 1, 'automatic again');
  await post('manual', { channel: 'refill', value: 0, minutes: 5 });
  a = (await post('manual', { channel: 'refill' })).data;
  assert.equal(a.outputs.refill.by, 'program', 'given back sooner');
  assert.equal((await post('manual', { channel: 'refill', value: 1, minutes: 2000 })).status, 400);

  // Off for one program keeps the rest going; any other change needs a new preview.
  await put({ programs: [refill(), refill({ id: 'b', name: 'B' })] });
  a = await get();
  assert.deepEqual([a.enabled, a.previewed], [false, false]);
  await until(async () => (await value('refill')) === 0, 'stopped when switched off');
  await on();
  a = (await put({ programs: [refill(), refill({ id: 'b', name: 'B', on: false })] })).data;
  assert.equal(a.enabled, true);
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  await until(async () => !(await get()).enabled, 'off when the project goes to live hardware');
  await owner.stepUp();
  assert.equal((await post('on')).data.error, 'simulation_only');
});

test('limits hold for the owner and for agents, and outlast a restart', async (t) => {
  const { hub, owner, id, get, put, command, value, until } = await setUp(t);
  const lock = { sensor: 'tank_level', block: 'below', at: 15, clear: 20 };
  assert.equal((await put({ timeZone: hub.noonZone(), limits: { refill: { maxOnSec: 600, restSec: 300 }, valve_open: { interlocks: [lock] } } })).status, 200);
  await command('refill', 1);
  const counting = async () => (await get()).outputs.refill.todayMs;
  await until(counting, 'counting');
  await hub.advance(5 * MINUTE);
  await until(async () => (await get()).outputs.refill.todayMs > 4 * MINUTE, 'time is counted');
  const saved = () => {
    const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'), { readOnly: true });
    try {
      return JSON.parse(db.prepare('SELECT state FROM automation').get().state).outs.refill.run > 4 * MINUTE;
    } finally {
      db.close();
    }
  };
  await until(saved, 'and saved');
  await hub.restart();
  await owner.refresh();
  await command('refill', 1);
  const was = await counting();
  await until(async () => (await counting()) > was, 'counting again');
  await hub.advance(6 * MINUTE);
  await until(async () => (await value('refill')) === 0, 'the longest run includes the time before the restart');
  const no = await command('refill', 1);
  assert.deepEqual([no.status, no.data.error], [409, 'output_blocked']);
  await owner.call('PATCH', `/api/projects/${id}`, { aiControl: true });
  await owner.stepUp();
  await owner.call('PATCH', `/api/projects/${id}`, { aiControl: true });
  const agent = await owner.token(['read', 'control']);
  const said = await hub.tool(agent.token, 'send_command', { project_id: id, channel: 'refill', value: 1 });
  assert.equal(said.isError, true);
  assert.match(said.text, /takes a break/);
  assert.equal((await command('refill', 0)).status, 200, 'off is always allowed');

  // Weaker limits need a code; stricter ones do not.
  await hub.advance(HOUR);
  assert.equal((await put({ limits: {} })).data.error, 'step_up_required');
  const { doc } = await get();
  assert.equal((await put({ limits: { ...doc.limits, refill: { maxOnSec: 60, restSec: 300 } } })).status, 200);
  const stale = await owner.call('PUT', `/api/projects/${id}/automation`, { base: 'x', doc });
  assert.equal(stale.status, 409);
});

test('the emergency stop reaches the hardware, catches waiting commands and outlasts a restart', async (t) => {
  const { hub, owner, id, get, put, post, command, until } = await setUp(t, { sim: false });
  const node = await NodeClient.add(hub, owner, id);
  const hw = { valve_open: 0, refill: 0, tank_level: 50 };
  const sync = async (obey = true) => {
    const { commands } = (await node.sync({ values: hw })).data;
    for (const c of commands) if (obey) hw[c.channel] = c.value;
    return commands.map((c) => [c.channel, c.value]);
  };
  await sync();
  await command('valve_open', 40);
  assert.deepEqual(await sync(), [['valve_open', 40]]);
  await sync();
  await command('refill', 1); // still waiting when the stop is pressed
  const r = await owner.call('POST', `/api/projects/${id}/stop`, {});
  assert.equal(r.data.stop, true);
  assert.ok((await sync(false)).every(([, v]) => v === 0));
  assert.equal((await command('valve_open', 10)).data.error, 'output_blocked');
  await hub.advance(11 * SECOND);
  await sync(false);
  let again = [];
  await until(async () => (again = again.concat(await sync(false))).some(([k, v]) => k === 'valve_open' && v === 0), 'said again, because the valve still reports 40');
  await hub.restart();
  await owner.refresh();
  assert.equal((await get()).stop, true);
  assert.equal((await command('valve_open', 10)).status, 409);
  await hub.advance(HOUR);
  assert.equal((await owner.call('POST', `/api/projects/${id}/stop/release`, {})).data.error, 'step_up_required');
  await owner.stepUp();
  assert.equal((await owner.call('POST', `/api/projects/${id}/stop/release`, {})).data.stop, false);
  assert.equal((await command('valve_open', 10)).status, 200);
  // A limit that is added later also catches a command that is still waiting.
  await command('refill', 1);
  await put({ limits: { refill: { interlocks: [{ sensor: 'tank_level', block: 'above', at: 40, clear: 30 }] } } });
  assert.ok(!(await sync()).some(([k, v]) => k === 'refill' && v === 1));
  void post;
});

test('a preview shows limits stepping in, a silent sensor, and a redesign switches automation off', async (t) => {
  const { owner, id, get, put, post, value, until, on } = await setUp(t);
  const rule = { id: 'r', name: 'Top up', on: true, output: 'refill', value: 1, type: 'rule', sensor: 'tank_level', when: 'below', start: 30, stop: 80 };
  await put({ programs: [rule], limits: { refill: { maxOnSec: 10, restSec: 60 } } });
  const { preview } = (await post('preview', { set: { tank_level: 20 }, silent: 'tank_level' })).data;
  assert.ok(preview.outputs.refill.starts > 1);
  assert.match(preview.events[0].reason, /takes a break/);
  assert.match(preview.faults.r.why, /stopped sending/);
  const halfway = (preview.from + preview.to) / 2 + 2 * MINUTE;
  assert.ok(preview.outputs.refill.spans.every(([from]) => from < halfway), 'nothing runs without its sensor');
  assert.equal((await post('preview', { set: { tank_level: 200 } })).status, 400);

  await on();
  await owner.call('POST', `/api/projects/${id}/commands`, { channel: 'valve_open', value: 100, source: 'simulation' });
  const design = (await owner.call('GET', `/api/projects/${id}`)).data.project.channelDefs;
  await owner.call('PUT', `/api/projects/${id}/design`, { channels: design.map((c) => (c.key === 'tank_level' ? { ...c, max: 200 } : c)) });
  await until(async () => !(await get()).enabled, 'off after the redesign');
  assert.match((await get()).offReason, /changed or removed/);
  void value;
});

test('only the signed-in owner reaches it, and a deleted project leaves nothing behind', async (t) => {
  const { hub, owner, id, put } = await setUp(t);
  for (const [m, u] of [['GET', 'automation'], ['PUT', 'automation'], ['POST', 'automation/on'], ['POST', 'stop'], ['POST', 'stop/release']]) {
    assert.ok([401, 403].includes((await hub.json(m, `/api/projects/${id}/${u}`, {})).status), u);
  }
  await put({ programs: [refill()] });
  await owner.call('POST', `/api/projects/${id}/stop`, {});
  await owner.stepUp();
  await owner.call('DELETE', `/api/projects/${id}`, {});
  await hub.stop();
  const db = new DatabaseSync(path.join(hub.dataDir, 'enriched-gravity.db'));
  assert.deepEqual(['automation', 'automation_log'].map((x) => db.prepare(`SELECT COUNT(*) AS n FROM ${x}`).get().n), [0, 0]);
  db.close();
});

test('the set for the controller: complete, and its revision only goes up', async (t) => {
  const { hub, id, put, owner } = await setUp(t, { sim: false });
  await put({ limits: { refill: { maxOnSec: 60, interlocks: [{ sensor: 'tank_level', block: 'below', at: 10, clear: 20 }] } } });
  const url = (f) => new URL(`../server/${f}`, import.meta.url).href;
  // Nothing sends the set yet, so ask the module, in a process of its own on the stopped hub's data.
  const ask = async () => {
    await hub.stop();
    const { execFileSync } = await import('node:child_process');
    const { cleanEnv } = await import('./support/hub.js');
    const code = `const { col } = await import(${JSON.stringify(url('store.js'))}); const { limitSet } = await import(${JSON.stringify(url('automation.js'))});
      const p = col.projects.get(${JSON.stringify(id)}); const a = limitSet(p), b = limitSet(p); p.name = 'x'; process.stdout.write(JSON.stringify([a, b, limitSet(p)])); process.exit()`;
    const out = JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code], { env: cleanEnv({ EG_DATA_DIR: hub.dataDir, EG_PORT: String(hub.port) }), encoding: 'utf8' }));
    await hub.boot();
    await owner.refresh();
    return out;
  };
  const [a, b, c] = await ask();
  assert.deepEqual(b, a);
  assert.deepEqual(c, a, 'a new name does not matter to the controller');
  assert.deepEqual(a.channels.map((x) => x.key).sort(), ['refill', 'tank_level', 'valve_open']);
  assert.deepEqual([a.stop, a.limits.refill.maxOnSec, a.sensors.tank_level.maxAgeSec], [false, 60, 60]);
  await owner.call('POST', `/api/projects/${id}/stop`, {});
  const [d] = await ask();
  assert.equal(d.stop, true);
  assert.ok(d.revision > a.revision);
});
