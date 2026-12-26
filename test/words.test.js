// SPDX-License-Identifier: AGPL-3.0-or-later
// Schedules and rules in words, also when a new design has changed what they use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describe } from '../public/js/automation/words.js';

test('a rule whose sensor was changed or removed still has its words, so that its page opens', () => {
  const pump = { key: 'pump', label: 'Pump', type: 'boolean' }, say = (sensor, rule) => describe({ type: 'rule', output: 'pump', value: 1, sensor: 's', ...rule }, (k) => (k === 'pump' ? pump : sensor));
  const number = { key: 's', label: 'Hatch', type: 'number', unit: '%' }, flag = { ...number, type: 'boolean' }, limits = { when: 'below', start: 20, stop: 60 };
  assert.equal(say(flag, { when: 'on' }), 'Pump on while Hatch is on.');
  assert.equal(say(number, limits), 'Pump on when Hatch falls to 20 %, until it rises to 60 %.');
  assert.equal(say(number, { when: 'on' }), 'Pump on, but Hatch is another kind of sensor now.');
  assert.equal(say(flag, limits), 'Pump on, but Hatch is another kind of sensor now.');
  assert.equal(say({ ...number, unit: '', labels: ['Dry', 'Damp', 'Wet'] }, { when: 'above', start: 2, stop: 1 }), 'Pump on when Hatch rises to “Wet”, until it falls to “Damp”.');
  assert.equal(say(undefined, limits), 'Pump on, but the sensor "s" was removed.');
});
