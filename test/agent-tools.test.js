// SPDX-License-Identifier: AGPL-3.0-or-later
// What an AI connection can ask, and what it is told: new projects, alerts, automation, times and mistakes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Hub, NodeClient } from './support/hub.js';
import { setUp } from './support/messages.js';
import { openDatabase } from '../tools/lib/database.js';

const MINUTE = 60_000;
async function setup(t, scopes = ['read', 'design', 'control']) {
  const { hub, owner } = await Hub.claimed(t);
  const { token, id } = await owner.token(scopes);
  const ask = async (name, args) => { const r = await hub.tool(token, name, args); return r.isError ? r.text : JSON.parse(r.text); };
  return { hub, owner, token, tokenId: id, ask };
}
const CHANNELS = [{ key: 'tank', label: 'Tank', kind: 'sensor', unit: '%', warnLow: 20 }, { key: 'pump', label: 'Pump', kind: 'actuator', type: 'boolean' }];

test('an agent creates empty projects in Simulation, a few of them, and only with Design', async (t) => {
  const { hub, owner, ask } = await setup(t);
  const made = await ask('create_project', { name: 'Well house', brief: 'One pump.' });
  const { project } = (await owner.call('GET', `/api/projects/${made.project_id}`)).data;
  assert.deepEqual([project.name, project.brief, project.sim, project.aiControl, project.channelDefs, project.createdBy, project.settings.power], ['Well house', 'One pump.', true, false, [], 'ai:Agent', 'undecided']);
  assert.ok(typeof await ask('set_channels', { project_id: made.project_id, revision: made.revision, channels: CHANNELS }) === 'object');
  assert.match(await ask('create_project', { name: ' well HOUSE ' }), /^name_taken: .*p_/);
  assert.match(await ask('create_project', { name: 'x', settings: { power: 'solar' } }), /^invalid_arguments: "settings"/);
  assert.match(await ask('create_project', { name: '  ' }), /^bad_name/);
  for (let i = 2; i <= 5; i++) assert.ok((await ask('create_project', { name: `Number ${i}` })).project_id);
  assert.match(await ask('create_project', { name: 'One more' }), /^rate_limited: .*5 projects a day/);
  assert.equal((await owner.call('POST', '/api/projects', { name: 'Mine' })).status, 200, 'the owner is not held up');
  const { token } = await owner.token(['read', 'control']);
  assert.match((await hub.tool(token, 'create_project', { name: 'No' })).text, /"design" permission/);
});

test('an agent can say what is wrong and why a pump does not run, but change none of it', async (t) => {
  const { hub, owner, ask } = await setup(t);
  const { project_id: id } = await ask('create_project', { name: 'Well house' });
  await ask('set_channels', { project_id: id, revision: 1, channels: CHANNELS });
  const { data: a } = await owner.call('GET', `/api/projects/${id}/automation`);
  const program = { id: 'fill', name: 'Fill the tank', on: true, output: 'pump', value: 1, type: 'schedule', days: [1, 7], from: '08:00', to: '09:00' };
  assert.equal((await owner.call('PUT', `/api/projects/${id}/automation`, { base: a.base, doc: { ...a.doc, timeZone: 'Asia/Tokyo', limits: { pump: { maxOnSec: 60 } }, programs: [program] } })).status, 200);
  await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
  const node = await NodeClient.add(hub, owner, id);
  await node.sync({ values: { tank: 5, pump: 0 } });
  await owner.call('POST', `/api/projects/${id}/stop`, {});

  const now = await ask('get_automation', { project_id: id });
  assert.equal(now.time_zone, 'Asia/Tokyo');
  assert.deepEqual([now.emergency_stop.on, now.schedules_and_rules_run, now.limits.pump.maxOnSec, now.outputs.pump.name, now.outputs.pump.may_not_run_now], [true, false, 60, 'Pump', 'emergency stop']);
  assert.deepEqual([now.schedules_and_rules[0].output_name, now.schedules_and_rules[0].days], ['Pump', ['Mon', 'Sun']]);
  let alerts;
  for (const until = Date.now() + 10_000; Date.now() < until; ) {
    alerts = await ask('get_alerts');
    if (alerts.open.some((x) => x.what === 'The emergency stop is on')) break;
    await new Promise((r) => { setTimeout(r, 100); });
  }
  const stop = alerts.open.find((x) => x.what === 'The emergency stop is on');
  assert.deepEqual([stop.project, stop.project_id, stop.source, stop.seen_by_owner], ['Well house', id, 'live hardware', false]);
  assert.match(stop.since, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  assert.ok((await ask('get_alerts', { project_id: id })).ended, 'those that ended are there for one project');
  const { tools } = (await hub.mcp((await owner.token(['read', 'design', 'control'])).token, 'tools/list')).data.result;
  assert.equal(tools.some((x) => /alert|automation|limit|schedule|stop/.test(x.name) && !x.annotations.readOnlyHint), false);
});

test('nothing about alerts outside the app reaches an agent, not even that they fail', async (t) => {
  const s = await setUp(t);
  s.answer = (req, res) => { res.statusCode = 500; res.end(); };
  const { destination } = await s.on(), { token } = await s.owner.token(['read']), { id } = await s.owner.project();
  await s.press(await s.real('Well house'));
  await s.pass(30 * MINUTE);
  const failing = (await s.owner.call('GET', '/api/alerts')).data.open;
  assert.ok(failing.some((a) => a.kind.startsWith('notify')), 'the owner sees that messages do not arrive');
  const seen = (await Promise.all([['get_alerts'], ['get_alerts', { project_id: id }], ['get_automation', { project_id: id }], ['get_project', { project_id: id }], ['list_projects']].map(([name, args]) => s.hub.tool(token, name, args)))).map((r) => r.text).join();
  for (const word of ['push.home', 'geheim', destination.id, 'Messages to', 'do not arrive']) assert.equal(seen.includes(word), false, word);
});

test('a connection from before reads alerts and schedules only once its owner has agreed', async (t) => {
  const { hub, owner, token, ask } = await setup(t, ['read']);
  const { id } = await owner.project();
  await hub.stop();
  const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
  db.prepare("UPDATE docs SET data = json_remove(data, '$.reads') WHERE col = 'tokens'").run();
  db.close();
  await hub.boot();
  for (const [name, args] of [['get_alerts', {}], ['get_automation', { project_id: id }]]) assert.match(await ask(name, args), /^owner_has_to_agree: .*AI connection/);
  assert.equal(typeof await ask('get_project', { project_id: id }), 'object', 'what it had, it keeps');
  const [conn] = (await owner.call('GET', '/api/ai/connections')).data.tokens;
  assert.equal(conn.readsAll, false);
  for (const reads of [1, 3, true, '2', null]) assert.equal((await owner.call('PATCH', `/api/ai/tokens/${conn.id}`, { reads })).data.error, 'reads_changed');
  assert.equal((await hub.json('PATCH', `/api/ai/tokens/${conn.id}`, { reads: 2 }, { Authorization: `Bearer ${token}` })).status >= 400, true, 'not by itself');
  assert.match(await ask('get_alerts'), /^owner_has_to_agree/);
  assert.equal((await owner.call('PATCH', `/api/ai/tokens/${conn.id}`, { reads: 2 })).status, 200);
  assert.deepEqual((await ask('get_alerts')).open.length >= 0, true);
  assert.equal((await owner.call('GET', '/api/ai/connections')).data.tokens[0].readsAll, true);
});

test('the owner can take permissions away, at once, and never add any', async (t) => {
  const { hub, owner, token, ask } = await setup(t);
  const { id } = await owner.project();
  await owner.call('PATCH', `/api/projects/${id}`, { aiControl: true, sim: false });
  const node = await NodeClient.add(hub, owner, id);
  assert.equal((await ask('send_command', { project_id: id, channel: 'valve_open', value: 30, source: 'live hardware' })).status, 'pending');
  const [conn] = (await owner.call('GET', '/api/ai/connections')).data.tokens, change = (scopes) => owner.call('PATCH', `/api/ai/tokens/${conn.id}`, { scopes });
  assert.equal((await change(['read', 'design'])).status, 200);
  assert.match(await ask('send_command', { project_id: id, channel: 'valve_open', value: 20, source: 'live hardware' }), /"control" permission/);
  assert.deepEqual((await node.sync({ values: {} })).data.commands ?? [], [], 'nor does the command that still waited go out');
  assert.equal((await change(['read', 'design', 'control'])).data.error, 'bad_scopes');
  assert.equal((await change(['design'])).data.error, 'bad_scopes');
  assert.equal((await hub.mcp(token, 'tools/list')).data.result.tools.some((x) => x.name === 'send_command'), false);
});

test('mistakes are named, not guessed around', async (t) => {
  const { owner, ask } = await setup(t);
  const { id } = await owner.project();
  for (const [name, args, says] of [
    ['get_telemetry', { project_id: id, hours: 5 }, /^invalid_arguments: "hours" .*minutes/],
    ['get_telemetry', { project_id: id, channel: 'valve_open', minutes: 'a week' }, /^invalid_arguments: "minutes" has to be a number\. .*10080 a week/],
    ['get_telemetry', { project_id: id, channel: 'valve_open', minutes: 0 }, /^invalid_arguments: "minutes" has to be from 1 to 43200/],
    ['get_telemetry', { channel: 'valve_open' }, /^invalid_arguments: "project_id" is missing/],
    ['get_telemetry', { project_id: 'other' }, new RegExp(`^not_found: .*${id}`)],
    ['get_telemetry', { project_id: id, channel: 'Valve' }, /^unknown_channel: .*valve_open/],
    ['get_telemetry', [], /^invalid_arguments: The arguments have to be an object/],
    ['set_scene', { project_id: id, scene: '{}' }, /^invalid_arguments: "scene" has to be an object/],
    ['list_projects', { all: true }, /takes no inputs/],
    ['get_project', { project_id: id, __proto__: null, constructor: 1 }, /^invalid_arguments: "constructor"/],
  ]) assert.match(await ask(name, args), says);
  assert.equal(typeof await ask('get_telemetry', { project_id: id, channel: null, minutes: null }), 'object', 'null stands for left out');
  await owner.call('PATCH', `/api/projects/${id}`, { aiControl: true });
  const off = await ask('send_command', { project_id: id, channel: 'valve_open', value: 0, source: 'nonsense', reason: 'leak' });
  assert.equal(off.status, 'acked', 'nothing holds up an "off"');
});

test('times can be read, and an agent sees what became of its own commands', async (t) => {
  const { hub, owner, ask } = await setup(t);
  const { id } = await owner.project();
  await owner.call('PATCH', `/api/projects/${id}`, { aiControl: true, sim: false });
  const node = await NodeClient.add(hub, owner, id), other = await owner.token(['read']);
  await node.sync({ values: { valve_open: 10 } });
  await hub.advance(MINUTE);
  const sent = await ask('send_command', { project_id: id, channel: 'valve_open', value: 40, source: 'live hardware' });
  assert.match(sent.meaning, /your_commands/);
  assert.match(await ask('send_command', { project_id: id, channel: 'valve_open', value: 40 }), /^source_missing: .*Call get_telemetry/);
  let seen = await ask('get_telemetry', { project_id: id, channel: 'valve_open', minutes: 5 });
  assert.deepEqual([seen.your_commands.length, seen.your_commands[0].status], [1, 'pending']);
  assert.ok(seen.latest.valve_open.age_seconds >= 59 && seen.latest.valve_open.age_seconds < 90);
  assert.ok(seen.history.length && seen.history.every(([at]) => at >= seen.history_from && at <= seen.now), 'all in one form');
  await hub.advance(10 * MINUTE);
  seen = await ask('get_telemetry', { project_id: id });
  assert.deepEqual(seen.your_commands.map((c) => c.status), ['expired']);
  assert.match(seen.your_commands[0].meaning, /NOT confirmed/);
  assert.equal('your_commands' in JSON.parse((await hub.tool(other.token, 'get_telemetry', { project_id: id })).text), false, 'another connection does not');
});

test('a version of the protocol that does not exist is refused', async (t) => {
  const { hub, token } = await setup(t);
  const status = async (version) => (await hub.json('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: `Bearer ${token}`, ...(version && { 'MCP-Protocol-Version': version }) })).status;
  assert.deepEqual([await status('1999-01-01'), await status('2025-11-25'), await status('2025-06-18'), await status()], [400, 200, 200, 200]);
});
