// SPDX-License-Identifier: AGPL-3.0-or-later
// How values are written on the pages: thousands, decimals, and lengths of time.
import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.document ??= { addEventListener() {}, documentElement: {} };
globalThis.window ??= globalThis;
const { fmtValue, shownAs, withUnit } = await import('../public/js/dom.js');
const number = (more) => ({ kind: 'sensor', type: 'number', unit: '', precision: 0, ...more }), plain = (x) => x.replaceAll('\u202f', '_');

test('thousands are set apart from 10 000 on, and never the decimals', () => {
  for (const [v, precision, text] of [[12345.678, 4, '12_345.6780'], [-1234567, 0, '-1_234_567'], [9999.5, 1, '9999.5'], [10000, 0, '10_000'], [0, 2, '0.00'], [-9999, 0, '-9999']]) assert.equal(plain(fmtValue(number({ precision }), v)), text);
  assert.equal(plain(withUnit(number({ unit: 'kWh', precision: 2 }), 12345.678)), '12_345.68 kWh');
});

test('seconds from an hour on are a length of time on a card', () => {
  const s = number({ unit: 's' });
  for (const [v, text] of [[59, '59'], [3599, '3599'], [3600, '1 h'], [4000, '1 h 6 min'], [86400, '1 d'], [864210, '10 d'], [90000, '1 d 1 h']]) assert.deepEqual(shownAs(s, v), [text, v < 3600 ? 's' : ''], String(v));
  assert.deepEqual(shownAs({ ...s, kind: 'actuator' }, 7200), ['7200', 's'], 'an output is set in seconds');
  assert.deepEqual(shownAs(number({ unit: 'W' }), 5), ['5', 'W']);
  assert.deepEqual(shownAs({ kind: 'sensor', type: 'boolean', labels: ['Closed', 'Open'] }, 1), ['Open', '']);
});
