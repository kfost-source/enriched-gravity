// SPDX-License-Identifier: AGPL-3.0-or-later
// The arithmetic behind zooming and moving a chart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zoomBy, panBy, pinch } from '../public/js/zoom.js';

const ALL = [1000, 2000];
test('zooming keeps the moment under the pointer where it is', () => {
  const [a, b] = zoomBy(ALL, ALL, 0.5, 10, 1250);
  assert.deepEqual([a, b], [1125, 1625]);
  assert.equal((1250 - a) / (b - a), 0.25);
});
test('a window never leaves the period, nor gets shorter than allowed', () => {
  assert.deepEqual(zoomBy([1000, 1100], ALL, 2, 10, 1100), [1000, 1200]);
  assert.deepEqual(zoomBy([1500, 1520], ALL, 0.1, 10), [1505, 1515]);
  assert.deepEqual(panBy([1100, 1200], ALL, -500), [1000, 1100]);
  assert.deepEqual(panBy([1100, 1200], ALL, 5000), [1900, 2000]);
});
test('zooming all the way out is the full view', () => {
  assert.equal(zoomBy([1200, 1800], ALL, 2, 10), null);
  assert.equal(panBy(ALL, ALL, 10), null);
  assert.equal(zoomBy(ALL, ALL, 0.5, 5000), null, 'a period shorter than the shortest window');
});
test('a pinch keeps both moments under the fingers, whichever finger is left', () => {
  // The chart is 100 px wide; the fingers hold 1400 and 1600 and are now at 20 and 80.
  const [a, b] = pinch([1400, 1600], [20, 80], [0, 100], ALL, 10), at = (x) => a + (x / 100) * (b - a);
  assert.ok(Math.abs(at(20) - 1400) < 1e-6 && Math.abs(at(80) - 1600) < 1e-6);
  assert.deepEqual(pinch([1600, 1400], [80, 20], [0, 100], ALL, 10), [a, b]);
  assert.equal(pinch([1200, 1800], [50, 51], [0, 100], ALL, 10), null);
  assert.ok(pinch([1500, 1500], [50, 50], [0, 100], ALL, 10).every(Number.isFinite));
});
