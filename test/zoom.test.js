// SPDX-License-Identifier: AGPL-3.0-or-later
// The arithmetic behind zooming and moving a chart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zoomBy, panBy, pinch, timeMarks } from '../public/js/zoom.js';
import { projectClock } from '../public/js/automation/words.js';

const ALL = [1000, 2000];
const HOUR = 3_600_000, wall = ([t]) => { const d = new Date(t), two = (n) => String(n).padStart(2, '0'); return `${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`; };
test('the marks of a time line follow the clock on the wall, also when it changes', (t) => {
  const zone = process.env.TZ;
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  process.env.TZ = 'America/New_York';
  // Forward on 8 March 2026, back on 1 November.
  for (const [from, to, days] of [[[2026, 2, 6, 15], [2026, 2, 10, 9], ['07', '08', '09', '10']], [[2026, 9, 30, 15], [2026, 10, 3, 9], ['31', '01', '02', '03']]]) {
    const a = +new Date(...from), b = +new Date(...to), marks = timeMarks(a, b, 6 * HOUR);
    assert.deepEqual([...new Set(marks.map((m) => wall(m).slice(3)))].sort(), ['00:00', '06:00', '12:00', '18:00']);
    assert.deepEqual(marks.filter((m) => m[1]).map(wall), days.map((d) => `${d} 00:00`));
    assert.ok(marks.every(([at], i) => at >= a && at <= b && (!i || at > marks[i - 1][0])));
    assert.deepEqual(timeMarks(a, b, 24 * HOUR).map(wall), days.map((d) => `${d} 00:00`));
    assert.equal(timeMarks(a, b, HOUR).length, Math.floor((b - a) / HOUR) + 1, 'no hour is missing');
  }
  // Every second hour: 2 o'clock does not exist, and 3 and 4 would be on each other.
  assert.deepEqual(timeMarks(+new Date(2026, 2, 8), +new Date(2026, 2, 8, 6), 2 * HOUR).map(wall), ['08 00:00', '08 03:00', '08 06:00']);
  process.env.TZ = 'Asia/Kathmandu';
  assert.deepEqual(timeMarks(+new Date(2026, 5, 1, 1), +new Date(2026, 5, 2, 1), 12 * HOUR).map((m) => [wall(m), m[1]]), [['01 12:00', false], ['02 00:00', true]]);
});
test('times of a project are told in its own zone, which is named only when the clocks differ', (t) => {
  const zone = process.env.TZ;
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  process.env.TZ = 'Europe/Berlin';
  const at = Date.UTC(2026, 5, 1, 4, 15);
  assert.equal(projectClock('Europe/Paris', [at]).name, '', 'another name for the same clock');
  const far = projectClock('America/New_York', [at]);
  assert.equal(far.name, 'America/New York');
  assert.match(far.text(at), /12:15|00:15/);
  // Phoenix and Los Angeles agree in summer only.
  process.env.TZ = 'America/Los_Angeles';
  assert.equal(projectClock('America/Phoenix', [at]).name, '');
  assert.equal(projectClock('America/Phoenix', [at, Date.UTC(2026, 11, 1)]).name, 'America/Phoenix');
});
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
