// SPDX-License-Identifier: AGPL-3.0-or-later
// The limits that the Dosing page sets are the ones that the hub asks for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPlan, pumpsOf } from '../server/dosing.js';
import { limitsFor, lowestLevel, weakened } from '../public/js/dosing/limits.js';

const sensor = (key, min, max) => ({ key, kind: 'sensor', type: 'number', min, max }), output = (key) => ({ key, kind: 'actuator', type: 'boolean', min: 0, max: 1 });
const level = sensor('level', 0, 40), CHANNELS = [sensor('ph', 0, 14), sensor('ec', 0, 10), level, output('mixer'), output('a'), output('b'), output('c')];
const planWith = (doseMl, mlPerSec, dailyMl) => {
  const pump = (o) => ({ output: o, mlPerSec, doseMl, dailyMl });
  return { version: 1, sensors: { ph: 'ph', ec: 'ec', level: 'level' }, mixer: 'mixer', batch: 'b', litres: 1000, acid: pump('a'), base: pump('b'), feeds: [pump('c')], mixSec: 600, steadySec: 60, oppositeSec: 14_400, maxDoses: 10, calibrateDays: 30 };
};

test('the limits set by the page are accepted, for short and long doses and whatever was set before', () => {
  const locks = [{ sensor: 'mixer', block: 'off' }, { sensor: 'level', block: 'below', at: 1, clear: 2 }, { sensor: 'ec', block: 'above', at: 5, clear: 4 }];
  for (const [dose, rate, daily] of [[5, 0.5, 60], [7, 0.7, 7], [120, 1, 2000], [33, 1.7, 100]]) {
    const plan = planWith(dose, rate, daily);
    for (const before of [undefined, {}, { safe: 1, maxOnSec: 5, restSec: 1, maxDailySec: 9e4, interlocks: locks }, { maxOnSec: 3600, maxDailySec: 60 }]) {
      for (const at of [lowestLevel(level), 12, 39.9]) {
        const limits = Object.fromEntries(pumpsOf(plan).map((p) => [p.output, limitsFor(plan, p, before, level, at)]));
        checkPlan(plan, CHANNELS, limits);
        const L = limits.a, lock = L.interlocks.find((x) => x.sensor === 'level');
        assert.ok(lock.at === at && lock.clear > at && lock.clear <= level.max);
        if (before?.maxDailySec) assert.ok(L.maxDailySec <= before.maxDailySec, 'a tighter limit stays');
        if (before?.interlocks) assert.ok(L.interlocks.some((x) => x.sensor === 'ec'), 'other conditions stay');
        assert.deepEqual(limitsFor(plan, plan.acid, L, level, at), L, 'and saving again changes nothing');
      }
    }
  }
});

test('the page names every limit of the owner that a plan would make weaker', () => {
  const plan = planWith(5, 0.5, 60), before = { maxOnSec: 12, interlocks: [{ sensor: 'level', block: 'below', at: 24, clear: 38 }] };
  const after = limitsFor(plan, plan.acid, before, level, 12);
  assert.deepEqual(weakened(before, after, level), ['longest run 22 s instead of 12 s', 'no run below 12 instead of 24']);
  assert.equal(after.interlocks[1].clear, 26, 'the distance to "again from" stays');
  assert.deepEqual(weakened(after, limitsFor(plan, plan.acid, after, level, 12), level), []);
  assert.deepEqual(weakened(after, limitsFor(plan, plan.acid, after, level, 20), level), []);
  assert.deepEqual(weakened(undefined, after, level), []);
});
