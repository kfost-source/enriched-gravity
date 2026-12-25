// SPDX-License-Identifier: AGPL-3.0-or-later
// A setting that the owner has not decided is never told as the owner's choice, to a page or to an AI agent,
// and what is stored for it can still be read by an older version of the hub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hub } from './support/hub.js';

const stored = (hub, id) => {
  const db = new DatabaseSync(path.join(hub.dataDir, 'enriched-gravity.db'), { readOnly: true });
  try {
    return JSON.parse(db.prepare("SELECT data FROM docs WHERE col = 'projects' AND id = ?").get(id).data);
  } finally {
    db.close();
  }
};

test('what the owner has not decided says so, to the pages and to an agent', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { token } = await owner.token(['read']);
  const { project } = (await owner.call('POST', '/api/projects', { name: 'Workshop', tier: null, settings: { power: 'hybrid', water: 'undecided', budget: null } })).data;
  assert.equal(project.tier, null);
  assert.equal(project.tierName, '');
  assert.equal(project.settings.power, 'hybrid');
  for (const k of ['environment', 'water', 'controller', 'connectivity', 'units', 'skill', 'viz', 'vizDetail', 'dashboard', 'automation']) assert.equal(project.settings[k], 'undecided', k);
  assert.equal(project.settings.budget, null);
  assert.equal(project.settings.growMethod, 'none');

  const { text } = await hub.tool(token, 'get_project', { project_id: project.id });
  assert.match(text, /"power":\s*"hybrid"/);
  for (const k of ['tier', 'tierName', 'controller', 'budget', 'skill']) assert.match(text, new RegExp(`"${k}":\\s*"not decided"`), k);
  assert.doesNotMatch(text, /esp32|USD|Benchtop|undecided|beginner/);
  assert.match((await hub.tool(token, 'list_projects')).text, /"tierName":\s*"not decided"/);
  assert.match((await hub.tool(token, 'get_design_guide')).text, /"not decided" was not chosen by the owner/);
});

test('each one can be decided and opened again, and saving the rest changes neither', async (t) => {
  const { owner } = await Hub.claimed(t);
  const { project: { id } } = (await owner.call('POST', '/api/projects', { name: 'Workshop' })).data;
  const patch = async (body) => {
    const r = await owner.call('PATCH', `/api/projects/${id}`, body);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r.data.project;
  };
  // Choosing the very value that is stored for an open one is a choice too.
  let p = await patch({ tier: 2, settings: { power: 'grid', budget: 100 } });
  assert.deepEqual([p.tier, p.tierName, p.settings.power, p.settings.budget, p.settings.water], [2, 'Benchtop system', 'grid', 100, 'undecided']);
  p = await patch({ name: 'Shed', tier: p.tier, settings: p.settings }); // as the Settings tab saves
  assert.deepEqual([p.tier, p.settings.power, p.settings.budget, p.settings.water], [2, 'grid', 100, 'undecided']);
  p = await patch({ settings: { retentionDays: 90 } });
  assert.deepEqual([p.settings.power, p.settings.water, p.settings.retentionDays], ['grid', 'undecided', 90]);
  p = await patch({ tier: null, settings: { power: 'undecided', budget: null } });
  assert.deepEqual([p.tier, p.settings.power, p.settings.budget], [null, 'undecided', null]);

  for (const body of [{ tier: 9 }, { tier: 'big' }, { settings: { power: 'nope' } }, { settings: { budget: 'much' } }, { settings: null }, { settings: 'x' }, { settings: [] }]) {
    assert.equal((await owner.call('PATCH', `/api/projects/${id}`, body)).status, 400, JSON.stringify(body));
  }
});

test('an older version reads the project as before, and a change made there counts as decided', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const { project: { id } } = (await owner.call('POST', '/api/projects', { name: 'Workshop' })).data;
  const p = stored(hub, id);
  assert.equal(p.tier, 2);
  const { repair, safety, ...plain } = p.settings;
  assert.deepEqual(plain, { environment: 'indoor', growMethod: 'none', power: 'grid', water: 'mains', controller: 'undecided', connectivity: 'wifi', viz: '3d', vizDetail: 'standard', dashboard: 'standard', automation: 'assisted', units: 'metric', skill: 'beginner', budget: 100, retentionDays: 30, currency: 'USD', crops: '', footprint: '', climate: '' }, 'only values that 1.0.0 knows');

  // What 1.0.0 does when its owner saves: it keeps what it does not know, and writes the settings.
  const { undecided, ...old } = p;
  await hub.restart(() => {
    const db = new DatabaseSync(path.join(hub.dataDir, 'enriched-gravity.db'));
    db.prepare("UPDATE docs SET data = ? WHERE col = 'projects' AND id = ?").run(JSON.stringify({ ...p, settings: { ...p.settings, power: 'solar_battery' } }), id);
    // And a project from before, which has nothing about what is open.
    db.prepare("INSERT INTO docs (col, id, data) VALUES ('projects', 'p_before', ?)").run(JSON.stringify({ ...old, id: 'p_before' }));
    db.close();
  });
  const now = (await owner.call('GET', `/api/projects/${id}`)).data.project;
  assert.deepEqual([now.settings.power, now.settings.water, now.tier], ['solar_battery', 'undecided', null]);
  const before = (await owner.call('GET', '/api/projects/p_before')).data.project;
  assert.deepEqual([before.settings.power, before.settings.budget, before.tierName], ['grid', 100, 'Benchtop system'], 'older projects keep what they have');
  assert.ok(undecided.power);
});
