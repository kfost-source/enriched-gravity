// SPDX-License-Identifier: AGPL-3.0-or-later
// What the simulator plays for sensors whose design says nothing about it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simFor, usualValue } from '../server/sim-values.js';
import { suggest } from '../server/link-format.js';
import { validateChannels } from '../server/schema.js';
import { Hub } from './support/hub.js';

const picked = (field) => validateChannels([suggest(field)])[0];

test('a sensor picked from equipment usually shows an ordinary value for its unit', () => {
  for (const [name, unit, value, want] of [
    ['box/temperature', '°C', 19, 21], ['box/temperature', '', 19, 21], ['box/temperature', '°F', 66, 70], ['box/humidity', '%', 40, 50], ['air/pressure', 'hPa', 1002, 1013],
    ['mains/voltage', 'V', 231, 230], ['sensor/supply', 'V', 3.1, 48], ['tank/ph', 'pH', 6, 7], ['room/co2', 'ppm', 600, 500], ['radio/rssi', 'dBm', -71, -60], ['meter/energy', 'kWh', 5321, 1000],
  ]) assert.equal(usualValue(picked({ name, unit: unit || undefined, value, type: 'number' })), want, `${name} ${unit}`);
  assert.equal(usualValue(picked({ name: 'cellar/leak', type: 'boolean', value: false })), 0);
});

test('what the owner said comes first, and nothing warns at once', () => {
  const [a, b, c, d, e, f] = validateChannels([
    { key: 'a', kind: 'sensor', unit: '°C', min: -40, max: 125, initial: 4 }, { key: 'b', kind: 'sensor', type: 'boolean', initial: 1 },
    { key: 'c', kind: 'sensor', unit: '°C', min: -40, max: 125, warnLow: 2, warnHigh: 8 }, { key: 'd', kind: 'sensor', unit: 'kg', min: 0, max: 100, warnLow: 60 },
    { key: 'e', kind: 'sensor', unit: '°C', min: 100, max: 900 }, { key: 'f', kind: 'sensor', unit: '°C', min: -40, max: 125, warnLow: 25 },
  ]);
  assert.deepEqual([a, b, c, d, e, f].map(usualValue), [4, 1, 5, 80, 500, 30]);
  const contact = (more) => simFor(validateChannels([{ key: 'x', kind: 'sensor', type: 'boolean', ...more }])[0]).value;
  assert.deepEqual([{ warnLow: 0.5 }, { warnHigh: 0.5 }, { warnLow: 0.5, warnHigh: 0.5 }, { warnLow: 0.5, labels: ['Fault', 'Ready'] }, { warnLow: 0.5, initial: 0 }, { warnLow: 0.5, sim: { model: 'constant' } }].map(contact), [1, 0, 0, 1, 0, 1]);
});

test('in Simulation, a sensor without a model of its own stays near its usual value', async (t) => {
  const { owner } = await Hub.claimed(t);
  const { id } = await owner.project();
  const sensors = [{ key: 'air', kind: 'sensor', unit: '°C', min: -40, max: 125 }, { key: 'leak', kind: 'sensor', type: 'boolean' }, { key: 'door', kind: 'sensor', type: 'boolean', initial: 1 }, { key: 'state', kind: 'sensor', min: 0, max: 2, labels: ['Idle', 'Running', 'Fault'] }];
  const url = `/api/projects/${id}`;
  assert.equal((await owner.call('PUT', `${url}/design`, { scene: { objects: [] }, channels: sensors })).status, 200);
  let seen = 0;
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const v = (await owner.call('GET', url)).data.project.values;
    if (!v?.air) continue;
    const at = (k) => v[k].v;
    assert.ok(Math.abs(at('air') - 21) < 1.5, `air ${JSON.stringify(v.air)}`);
    assert.deepEqual([at('leak'), at('door'), at('state')], [0, 1, 0]);
    seen++;
  }
  assert.ok(seen > 3, 'no reading arrived');
});
