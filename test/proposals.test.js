// SPDX-License-Identifier: AGPL-3.0-or-later
// Schedules and rules that an AI connection suggests: they wait, change nothing, and only the owner makes one count.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openDatabase } from '../tools/lib/database.js';
import { Hub } from './support/hub.js';

const CHANNELS = [
  { key: 'level', label: 'Tank level', kind: 'sensor', unit: '%', min: 0, max: 100 },
  { key: 'ph', label: 'pH', kind: 'sensor', unit: 'pH', min: 0, max: 14 },
  { key: 'open', label: 'Hatch', kind: 'sensor', type: 'boolean' },
  { key: 'pump', label: 'Pump', kind: 'actuator', type: 'boolean' },
];
const SCHEDULE = { name: 'Fill the tank', reason: 'The level falls overnight.', type: 'schedule', output: 'pump', value: 1, from: '08:00', to: '09:00' };
const RULE = { name: 'Fill when low', reason: 'So that it never runs dry.', type: 'rule', output: 'pump', value: 1, sensor: 'level', when: 'below', start: 20, stop: 60 };

async function setup(t) {
  const { hub, owner } = await Hub.claimed(t), { data: { project: { id } } } = await owner.call('POST', '/api/projects', { name: 'Well house' });
  assert.equal((await owner.call('PUT', `/api/projects/${id}/design`, { channels: CHANNELS })).status, 200);
  const as = (token) => async (name, args) => { const { text } = await hub.tool(token, name, { project_id: id, ...args }); try { return JSON.parse(text); } catch { return text; } };
  const automation = async () => (await owner.call('GET', `/api/projects/${id}/automation`)).data;
  const { token } = await owner.token(['read', 'design']);
  return { hub, owner, id, as, token, automation, suggest: (more, by = token) => as(by)('propose_automation', { ...SCHEDULE, ...more }), base: `/api/projects/${id}` };
}

test('a suggestion waits, changes nothing, and counts only once the owner saves it', async (t) => {
  const { hub, owner, as, token, automation, suggest, base } = await setup(t);
  const before = await automation();
  assert.match((await suggest()).next, /Nothing runs yet/);
  assert.match((await as(token)('propose_automation', RULE)).next, /Automation tab/);
  await hub.stop();
  await hub.boot();
  const now = await automation();
  assert.deepEqual([now.base, now.doc, now.enabled], [before.base, before.doc, false], 'the settings are as they were');
  assert.deepEqual(now.proposals.map((x) => [x.by, x.reason, x.program.name, x.program.days ?? null, 'on' in x.program]), [
    ['ai:Agent', SCHEDULE.reason, SCHEDULE.name, [1, 2, 3, 4, 5, 6, 7], false], ['ai:Agent', RULE.reason, RULE.name, null, false]]);
  assert.ok(now.proposals.every((x) => x.zone === Intl.DateTimeFormat().resolvedOptions().timeZone));
  await owner.stepUp();
  assert.equal((await owner.call('POST', `${base}/automation/on`, {})).data.error, 'nothing_to_run');
  const seen = await as(token)('get_automation');
  assert.deepEqual([seen.schedules_and_rules, seen.suggested.map((x) => x.state)], [[], Array(2).fill('waits until the owner has checked and saved it')]);

  // What the owner saves may differ from it. Somebody who is not signed in can do neither.
  const [first, second] = now.proposals, doc = { ...now.doc, programs: [{ ...first.program, on: true, to: '08:30' }] };
  assert.ok([401, 403].includes((await hub.json('DELETE', `${base}/automation/proposals/${first.id}`, undefined, { Authorization: `Bearer ${token}` })).status));
  for (const x of [{ base: 'old' }, { base: now.base, proposal: { id: first.id, shown: first.facts.replace('Pump', 'Fan') } }, { base: now.base, proposal: { id: first.id } }]) assert.equal((await owner.call('PUT', `${base}/automation`, { doc, proposal: { id: first.id, shown: first.facts }, ...x })).status, 409);
  assert.equal((await automation()).proposals.length, 2, 'it stays if saving fails');
  assert.equal((await owner.call('PUT', `${base}/design`, { guide: { summary: 'New', steps: [{ id: 'a', title: 'A' }] } })).status, 200); // that has nothing to do with it
  const { data: saved } = await owner.call('PUT', `${base}/automation`, { base: now.base, doc, proposal: { id: first.id, shown: first.facts } });
  assert.deepEqual([saved.doc.programs[0].to, saved.enabled, saved.proposals.map((x) => x.id)], ['08:30', false, [second.id]]);
  assert.match(await suggest({ name: 'Again', to: '08:30' }), /^already_there/);
  const { data: left } = await owner.call('DELETE', `${base}/automation/proposals/${second.id}`);
  assert.deepEqual([left.proposals, left.doc.programs.length], [[], 1]);
});

test('who may suggest, how many, and what is refused with a reason', async (t) => {
  const { hub, owner, as, automation, suggest, base, token } = await setup(t);
  const { token: reader } = await owner.token(['read']), { token: other } = await owner.token(['read', 'design'], { name: 'Other' });
  assert.match(await suggest({}, reader), /"design" permission/);
  assert.match(await suggest({ output: 'level' }), /^invalid_proposal: .*Tank level is a sensor/);
  assert.match(await suggest({ value: 0 }), /already has this value when nothing runs/);
  assert.match(await suggest({ from: '8' }), /must be a time such as/);
  assert.match(await suggest({ sensor: 'level' }), /"sensor" is not a known setting/);
  assert.match(await suggest({ name: '\u200b' }), /^invalid_proposal/);
  assert.match(await suggest({ on: true }), /^invalid_arguments/);
  assert.match(await as(token)('propose_automation', { ...RULE, sensor: 'ph', start: 5, stop: 6 }), /cannot use pH/);
  assert.equal((await automation()).proposals.length, 0);
  const odd = { key: 'tank_ph_1', label: 'Tank', kind: 'sensor', min: 0, max: 14 }, down = { key: 'p2', label: 'pH down pump', kind: 'actuator', type: 'boolean' }, soil = { key: 'soil', label: 'Soil', kind: 'sensor', unit: 'dS/m', min: 0, max: 14 };
  assert.equal((await owner.call('PUT', `${base}/design`, { channels: [...CHANNELS, odd, down, soil] })).status, 200);
  for (const x of [{ ...RULE, sensor: odd.key, start: 5, stop: 6 }, { ...RULE, sensor: soil.key, start: 5, stop: 6 }, { ...SCHEDULE, output: down.key }]) assert.match(await as(token)('propose_automation', x), /looks like part of dosing/);

  for (const [by, from] of [[token, 0], [other, 5]]) for (let i = from; i < from + 5; i++) assert.ok((await suggest({ name: `Turn ${i}`, to: `10:0${i}` }, by)).suggested, `${i}`);
  const { token: third } = await owner.token(['read', 'design'], { name: 'Third' });
  assert.match(await suggest({ name: 'More', to: '11:00' }, third), /^too_many_proposals: 10 /);
  assert.match(await suggest({ name: 'More', to: '11:00' }), /^too_many_proposals: 5 suggestions of yours/);
  assert.match(await suggest({ name: 'Turn 3', to: '10:05' }), /^already_there/);
  assert.ok((await suggest({ name: 'Turn 3', to: '12:00', reason: 'Line one\nline two” <b>\u202e' })).suggested, 'a correction of its own');
  const { proposals } = await automation();
  assert.deepEqual([proposals.length, proposals.at(-1).program.to, proposals.at(-1).reason], [10, '12:00', "Line one line two' <b>"]);
  await owner.call('DELETE', `${base}/automation/proposals/${proposals[0].id}`);
  assert.ok((await suggest({ name: 'Turn 3', to: '13:00' }, third)).suggested, 'another connection does not replace it');
  assert.equal((await automation()).proposals.length, 10);

  // A connection from before has not been given the right to read schedules, and answers here would show some of them.
  await hub.stop();
  const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
  db.prepare("UPDATE docs SET data = json_remove(data, '$.reads') WHERE col = 'tokens'").run();
  db.close();
  await hub.boot();
  assert.match(await suggest({ name: 'Late' }), /^owner_has_to_agree/);
});

test('what looks like dosing is left to the dosing plan, and an EC fan is not dosing', async (t) => {
  const { owner, id, suggest, base } = await setup(t);
  const names = ['pHDown', 'pH-', 'ec_up', 'Dosage', 'Dosierpumpe', 'Säurepumpe', 'Bomba dosificadora', 'Peristaltic pump', 'Nutrient A', 'EC fan', 'Phase pump', 'Record light', 'Dosimeter lamp'];
  const channels = names.map((label, i) => ({ key: `o${i}`, label, kind: 'actuator', type: 'boolean' }));
  assert.equal((await owner.call('PUT', `${base}/design`, { channels })).status, 200, id);
  const refused = [];
  for (const [i, label] of names.entries()) {
    const { token } = await owner.token(['read', 'design'], { name: `T${i}` }), r = await suggest({ output: `o${i}`, name: label }, token);
    if (/looks like part of dosing/.test(r)) refused.push(label);
    else assert.ok(r.suggested, `${label}: ${r}`);
  }
  assert.deepEqual(refused, names.slice(0, 9));
});

test('a suggestion of a connection that was removed says so', async (t) => {
  const { owner, automation, suggest } = await setup(t);
  await suggest();
  assert.equal((await automation()).proposals[0].ended, false);
  const [{ id }] = (await owner.call('GET', '/api/ai/connections')).data.tokens;
  assert.equal((await owner.call('DELETE', `/api/ai/tokens/${id}`)).status, 200);
  assert.equal((await automation()).proposals[0].ended, true);
});

test('a suggestion that no longer fits says so', async (t) => {
  const { owner, as, token, automation, base } = await setup(t);
  await as(token)('propose_automation', RULE);
  const design = (channels) => owner.call('PUT', `${base}/design`, { channels });
  await design(CHANNELS.map((c) => (c.key === 'level' ? { ...c, label: 'Room' } : c)));
  assert.match((await automation()).proposals[0].problem, /was changed since/, 'also if only the name is another one');
  await design(CHANNELS);
  assert.equal((await automation()).proposals[0].problem, undefined);
  assert.equal((await owner.call('PUT', `${base}/design`, { channels: CHANNELS.filter((c) => c.key !== 'level') })).status, 200);
  assert.match((await automation()).proposals[0].problem, /no channel called "level"/);
  assert.match((await as(token)('get_automation')).suggested[0].state, /can't be used any more/);
});
