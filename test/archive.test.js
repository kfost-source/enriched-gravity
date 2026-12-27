// SPDX-License-Identifier: AGPL-3.0-or-later
// A project in the archive keeps everything, and nothing in it runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openDatabase } from '../tools/lib/database.js';
import { Hub, NodeClient, MINUTE } from './support/hub.js';

async function setUp(t, live, at = { refill: 0, valve_open: 0, tank_level: 50 }) {
  const { hub, owner } = await Hub.claimed(t), { id } = await owner.project(), base = `/api/projects/${id}`;
  if (live) await owner.call('PATCH', base, { sim: false });
  const node = await NodeClient.add(hub, owner, id);
  const beat = async () => {
    const { data } = await node.sync({ values: { ...at } });
    if (!data.commands.length) return;
    for (const c of data.commands) at[c.channel] = c.value;
    await node.sync({ values: { ...at }, acks: data.commands.map((c) => c.id) });
  };
  if (live) await beat();
  const code = (r) => r.data.error ?? r.status;
  const archive = async (body = {}) => code(await owner.call('POST', `${base}/archive`, body));
  const press = async (channel, value) => code(await owner.call('POST', `${base}/commands`, { channel, value, source: live ? 'live hardware' : 'simulation', pressed: await owner.pressTime(id) }));
  const project = async () => (await owner.call('GET', base)).data.project;
  return { hub, owner, id, base, node, at, beat, code, archive, press, project };
}

test('it leaves nothing running, refuses every start, and comes back as it was', async (t) => {
  const { hub, owner, id, base, code, archive, press, project } = await setUp(t);
  const { data: { base: read, doc } } = await owner.call('GET', `${base}/automation`);
  const programs = [{ id: 's1', name: 'All day', type: 'schedule', on: true, output: 'refill', value: 1, days: [1, 2, 3, 4, 5, 6, 7], from: '00:00', to: '23:59' }];
  assert.equal(code(await owner.call('PUT', `${base}/automation`, { base: read, doc: { ...doc, programs } })), 200);
  assert.equal(code(await owner.call('POST', `${base}/automation/preview`, {})), 200);
  assert.equal(code(await owner.call('POST', `${base}/automation/on`)), 200);
  await hub.live(3);
  assert.equal((await project()).values.refill.v ?? (await project()).values.refill, 1, 'the schedule runs');

  assert.equal(await archive(), 200);
  await hub.live(3);
  const kept = await project();
  assert.ok(kept.archived);
  assert.equal((await owner.call('GET', `${base}/automation`)).data.enabled, false);
  assert.equal(kept.values.refill.v ?? kept.values.refill, 0, 'what the schedule had started has stopped');
  await owner.stepUp();
  assert.equal(await press('refill', 1), 'output_blocked');
  assert.equal(await press('refill', 0), 200, '"off" always works');
  for (const [method, path, body] of [['POST', '/automation/on'], ['POST', '/nodes', { name: 'New' }], ['POST', '/pairing'], ['POST', '/links', { name: 'New' }], ['PATCH', '', { sim: false }], ['PATCH', '', { aiControl: true }]]) {
    assert.equal(code(await owner.call(method, base + path, body)), 'archived', method + path);
  }
  assert.equal(code(await owner.call('PATCH', base, { name: 'Tank of 2026' })), 200, 'its owner may still rename it');
  assert.equal((await owner.call('GET', '/api/projects')).data.projects.find((p) => p.id === id).name, 'Tank of 2026');

  await hub.restart();
  assert.ok((await project()).archived, 'also after a restart');
  assert.equal(await archive({ archived: false }), 200);
  assert.equal((await owner.call('GET', `${base}/automation`)).data.enabled, false, 'nothing starts by itself');
  assert.equal(await press('refill', 1), 200);
});

test('on live hardware, what runs comes first, as before deleting it', async (t) => {
  const { hub, beat, archive, press, project, at } = await setUp(t, true);
  await press('refill', 1);
  await beat();
  assert.equal(await archive(), 'outputs_not_off');
  assert.equal(await archive({ accepted: ['refill'] }), 'outputs_not_off');
  await hub.advance(30_000);
  assert.equal(await archive(), 'outputs_unknown');
  assert.equal(await archive({ accepted: ['refill', 'valve_open'] }), 200);
  assert.equal(at.refill, 1);
  await hub.advance(MINUTE);
  await beat();
  assert.equal(at.refill, 0, 'it is switched off as soon as its controller is back');
  assert.equal((await project()).values.tank_level.v ?? (await project()).values.tank_level, 50, 'readings are still kept');
});

test('it raises no alert, and those that are open end', async (t) => {
  const { hub, owner, beat, archive } = await setUp(t, true);
  const open = async () => (await owner.call('GET', '/api/alerts')).data.open.length;
  await hub.live(400); // quiet since the start: its controller is offline
  assert.ok(await open());
  await owner.stepUp();
  assert.equal(await archive({ accepted: ['refill', 'valve_open'] }), 200);
  await hub.live(2);
  assert.equal(await open(), 0);
  await beat();
  await hub.live(400);
  assert.equal(await open(), 0);
  assert.equal((await owner.call('GET', '/api/alerts/history')).data.alerts[0].reason, 'archived');
  await archive({ archived: false });
  await hub.live(400);
  assert.ok(await open(), 'back in use, it is watched again');
});

test('an AI connection reads it and changes nothing', async (t) => {
  const { hub, owner, id, archive } = await setUp(t), agent = await owner.token(['read', 'design', 'control']);
  await archive();
  assert.match(JSON.stringify(await hub.tool(agent.token, 'get_project', { project_id: id })), /archived\\":true/);
  assert.match(JSON.stringify(await hub.tool(agent.token, 'get_telemetry', { project_id: id })), /archived\\":\\"The owner has put/);
  assert.match(JSON.stringify(await hub.tool(agent.token, 'set_channels', { project_id: id, revision: 1, channels: [] })), /archived: This project/);
  const { name } = (await owner.call('GET', `/api/projects/${id}`)).data.project;
  assert.match(JSON.stringify(await hub.tool(agent.token, 'create_project', { name })), /in the archive[^]*only the owner can take it out/);
  await archive({ archived: false });
  assert.doesNotMatch(JSON.stringify(await hub.tool(agent.token, 'get_telemetry', { project_id: id })), /archived/);
  assert.match(JSON.stringify(await hub.tool(agent.token, 'create_project', { name })), /Go on with that one/);
});

const now = async (x, key) => { const v = (await x.project()).values[key]; return v?.v ?? v; };
const limits = async (x, set) => {
  const { base, doc } = (await x.owner.call('GET', `${x.base}/automation`)).data;
  assert.equal(x.code(await x.owner.call('PUT', `${x.base}/automation`, { base, doc: { ...doc, limits: set } })), 200);
};

for (const live of [false, true]) {
  test(`an output whose safe value is "on" can be switched off in the archive, ${live ? 'on live hardware' : 'in Simulation'}`, async (t) => {
    const x = await setUp(t, live);
    await x.owner.stepUp();
    if (live) await x.owner.call('PATCH', x.base, { sim: true });
    await limits(x, { refill: { safe: 1 } });
    if (live) assert.equal((await x.owner.call('PATCH', x.base, { sim: false })).status, 200);
    assert.equal(await x.press('refill', 1), 200);
    if (live) await x.beat();
    assert.equal(await x.archive(live ? { accepted: ['refill', 'valve_open'] } : {}), 200);
    assert.equal(live ? x.at.refill : await now(x, 'refill'), 1);
    assert.equal(await x.press('refill', 0), 200);
    if (live) await x.beat();
    assert.equal(live ? x.at.refill : await now(x, 'refill'), 0);
    assert.equal(await x.press('refill', 1), 200, 'its safe value goes, too');
    assert.equal(await x.press('valve_open', 50), 'output_blocked');
  });
}

test('one that is off already is not switched on by the archive', async (t) => {
  const x = await setUp(t);
  await x.owner.stepUp();
  await limits(x, { refill: { safe: 1 } });
  assert.equal(await x.press('refill', 0), 200);
  await x.archive();
  assert.equal(await now(x, 'refill'), 0);
  await x.archive({ archived: false });
  assert.equal(await now(x, 'refill'), 0);
});

test('an "on" that still waited for its controller is not delivered after the archive', async (t) => {
  const x = await setUp(t, true, { tank_level: 50 }); // its controller does not say that it has this output
  assert.equal(await x.press('refill', 1), 200);
  assert.equal(await x.archive(), 200);
  assert.equal(await x.archive({ archived: false }), 200);
  await x.beat();
  await x.beat();
  assert.notEqual(x.at.refill, 1);
});

test('nothing starts by itself when it comes back after a restart', async (t) => {
  const x = await setUp(t), { channelDefs } = await x.project();
  const channels = channelDefs.map((c) => (c.key === 'refill' ? { ...c, initial: 1 } : c));
  assert.equal(x.code(await x.owner.call('PUT', `${x.base}/design`, { channels })), 200);
  assert.equal((await x.project()).channelDefs.find((c) => c.key === 'refill').initial, 1);
  await x.press('refill', 0);
  await x.archive();
  await x.hub.restart();
  await x.hub.live(3);
  await x.archive({ archived: false });
  await x.hub.live(3);
  assert.equal(await now(x, 'refill'), 0);
});

test('a schedule that an older hub switched on meanwhile neither runs nor starts later', async (t) => {
  const x = await setUp(t), { hub, owner, base, code } = x;
  const { data: { base: read, doc } } = await owner.call('GET', `${base}/automation`);
  const programs = [{ id: 's1', name: 'All day', type: 'schedule', on: true, output: 'refill', value: 1, days: [1, 2, 3, 4, 5, 6, 7], from: '00:00', to: '23:59' }];
  await owner.call('PUT', `${base}/automation`, { base: read, doc: { ...doc, programs } });
  await owner.call('POST', `${base}/automation/preview`, {});
  assert.equal(code(await owner.call('POST', `${base}/automation/on`)), 200);
  await hub.stop(); // the older hub leaves `archived` alone and knows nothing of it
  const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
  db.prepare("UPDATE docs SET data = json_set(data, '$.archived', 1) WHERE col = 'projects' AND id = ?").run(x.id);
  db.close();
  await hub.boot();
  await hub.live(3);
  assert.equal((await owner.call('GET', `${base}/automation`)).data.enabled, false);
  await x.archive({ archived: false });
  await hub.live(3);
  assert.equal((await owner.call('GET', `${base}/automation`)).data.enabled, false);
  assert.equal(await now(x, 'refill'), 0);
});

test('a code for a new controller from before the archive connects nothing', async (t) => {
  const x = await setUp(t);
  await x.owner.stepUp();
  const { code } = (await x.owner.call('POST', `${x.base}/pairing`)).data;
  await x.archive();
  const pair = async () => (await x.hub.json('POST', '/api/node/v1/pair', { code, name: 'Late' })).data.error ?? 200;
  assert.equal(await pair(), 'archived');
  await x.archive({ archived: false });
  assert.equal(await pair(), 200);
});

test('when the hub is full, it says that the archive counts, too', async (t) => {
  const x = await setUp(t), add = () => x.owner.call('POST', '/api/projects', { name: 'More', tier: 1 });
  let r;
  for (let i = 0; i < 50 && (r = await add()).status === 200; i++);
  assert.doesNotMatch(r.data.message, /archive/);
  await x.archive();
  r = await add();
  assert.equal(r.data.error, 'too_many_projects');
  assert.match(r.data.message, /archive count, too/);
});
