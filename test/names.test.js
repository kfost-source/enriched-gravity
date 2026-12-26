// SPDX-License-Identifier: AGPL-3.0-or-later
// Sensors and outputs that share a name, and sign-ins beside their device.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freeName, namesIn, origins, takenNames, told } from '../public/js/names.js';
import { devicesWithSignIns } from '../public/js/sign-ins.js';

const ch = (key, label) => ({ key, label, kind: 'sensor', type: 'number' });

test('only names that are there more than once say where they come from', () => {
  const channels = [ch('temp', 'Temperature'), ch('temp_2', ' temperature '), ch('level', 'Level')];
  const devices = [{ name: 'Shed controller', channels: ['temp', 'level'] }, { name: 'Workshop plug', channels: ['temp_2'] }];
  assert.deepEqual([...origins(channels, devices)], [['temp', 'Shed controller'], ['temp_2', 'Workshop plug']]);
  assert.deepEqual(told(channels, devices).map((c) => c.label), ['Temperature (Shed controller)', ' temperature  (Workshop plug)', 'Level']);
  assert.equal(told(channels, devices)[2], channels[2], 'a name that is unique stays as it is');
  assert.equal(channels[0].label, 'Temperature', 'and the channel itself is not changed');
  const unique = [channels[0], channels[2]];
  assert.equal(told(unique, devices), unique);
});

test('the key tells them apart where devices cannot', () => {
  const channels = [ch('a', 'Pump'), ch('b', 'Pump'), ch('c', 'Pump'), ch('d', 'Pump')];
  const from = origins(channels, [{ name: 'Board', channels: ['a', 'b'] }, { name: 'Plug', channels: ['c'] }]);
  assert.deepEqual([...from.values()], ['a', 'b', 'Plug', 'd'], 'one device with two of them, and one that is not known');
  assert.deepEqual([...origins(channels.slice(0, 2), [{ name: 'Board', channels: ['a'] }, { name: 'board', channels: ['b'] }]).values()], ['a', 'b'], 'two devices with one name');
  assert.deepEqual([...origins(channels.slice(0, 2), [{ name: 'B', channels: ['a'] }]).values()], ['a', 'b'], 'a device that is called like the key of the other');
  const odd = [ch('a', 'Pump'), ch('b', 'Pump'), ch('c', 'Pump (Plug)')];
  assert.equal(new Set(told(odd, [{ name: 'Plug', channels: ['a'] }]).map((c) => c.label)).size, 3);
  assert.deepEqual(namesIn({ channelDefs: channels.slice(0, 2) }).map((c) => c.from), ['a', 'b'], 'a copy that was saved for later knows no devices');
  assert.deepEqual([...origins(channels.slice(0, 2), [{ name: 'Old' }, { name: 'Board', channels: ['a'] }]).values()], ['Board', 'b'], 'a device without a list');
});

test('no two are shown with the same name, whatever they are called', () => {
  const channels = [ch('pump', 'Pump'), ch('pump_2', 'Pump (a)'), ch('a', 'Pump'), ch('b', 'Pump (key a)')];
  const labels = told(channels, []).map((c) => c.label);
  assert.deepEqual(labels, ['Pump (pump)', 'Pump (a)', 'Pump (key a, 2)', 'Pump (key a)']);
});

test('a taken name gets another one offered', () => {
  const channels = [ch('a', 'Pump'), ch('b', 'Pump 2')], names = takenNames(channels);
  assert.equal(freeName('pump ', names), 'pump 3');
  assert.equal(freeName('Pump 2', names), 'Pump 3');
  const wide = `${'x'.repeat(54)}\u{1f4a7} tank`;
  assert.equal(freeName(wide, [wide]), `${'x'.repeat(54)} 2`, 'no half sign');
  assert.equal(told([{ key: 'a', label: '\u0627\u200c\u0653' }, { key: 'b', label: '\u0622' }], [])[1].from, 'b');
  assert.equal(told([{ key: 'a', label: 'Pump' }, { key: 'b', label: 'Pump\u200d' }], [])[1].label, 'Pump\u200d (b)');
  assert.equal(freeName('Room 101', ['room 101']), 'Room 102');
  assert.equal(freeName('Fan', names), null);
  assert.equal(freeName('', names), null);
  assert.equal(freeName('Pump', takenNames(channels, 'a')), null, 'its own name is not taken');
  const long = 'x'.repeat(60);
  assert.ok(freeName(long, [long]).length <= 60, 'a name has at most 60 characters');
});

test('every sign-in is in the list of devices, also one whose device is not', () => {
  const devices = [{ id: 'd1' }, { id: 'd2' }], sessions = [{ id: 's1', deviceId: 'd2' }, { id: 's2', deviceId: 'gone' }, { id: 's3', deviceId: 'd2' }, { id: 's4' }];
  const rows = devicesWithSignIns(devices, sessions);
  assert.deepEqual(rows.map((r) => [r.dev?.id ?? null, r.signIns.map((s) => s.id)]), [[null, ['s2']], [null, ['s4']], ['d1', []], ['d2', ['s1', 's3']]]);
  assert.equal(rows.flatMap((r) => r.signIns).length, sessions.length);
});
