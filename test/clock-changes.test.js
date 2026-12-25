// SPDX-License-Identifier: AGPL-3.0-or-later
// Days on which the clocks change, in zones that do it differently.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newState, noteSent, scheduled, step, wallClock } from '../server/limits.js';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { Hub, NodeClient } from './support/hub.js';

const MIN = 60_000, HOUR = 60 * MIN;
// Local dates of the changes in 2026: an hour, half an hour, at midnight, and none at all.
const DAYS = {
  'Europe/Berlin': ['2026-03-29', '2026-10-25'], 'America/Los_Angeles': ['2026-03-08', '2026-11-01'], 'America/Havana': ['2026-03-08', '2026-11-01'],
  'Asia/Beirut': ['2026-03-29', '2026-10-25'], 'America/Santiago': ['2026-04-05', '2026-09-06'], 'Atlantic/Azores': ['2026-03-29', '2026-10-25'],
  'America/Godthab': ['2026-03-28', '2026-10-24'], // the hour before midnight is skipped
  'Australia/Lord_Howe': ['2026-04-05', '2026-10-04'], 'Asia/Kolkata': ['2026-03-29'], 'Asia/Kathmandu': ['2026-03-29'], 'Pacific/Kiritimati': ['2026-03-29'],
};
const dateIn = (zone) => { const f = new Intl.DateTimeFormat('sv', { timeZone: zone }); return (t) => f.format(t); };
const around = (day) => [Date.parse(day) - 36 * HOUR, Date.parse(day) + 72 * HOUR];
const channels = [{ key: 'pump', kind: 'actuator', type: 'boolean', min: 0, max: 1, label: 'Pump' }];

test('running time per day: every minute belongs to one day, the one on the wall', () => {
  for (const [zone, days] of Object.entries(DAYS)) for (const day of days) {
    const clock = wallClock(zone), date = dateIn(zone), state = newState(), real = {}, counted = {};
    noteSent(state, 'pump', 1);
    const [from, to] = around(day);
    for (let t = from; t <= to; t += MIN) {
      const at = clock(t);
      assert.equal(at.date, date(t), `${zone} ${new Date(t).toISOString()}`);
      step({ sensors: {}, limits: { pump: { maxDailySec: 86_400 } }, programs: [] }, channels, state, { elapsed: t === from ? 0 : MIN, at, today: clock.day(t).since, readings: { pump: { v: 1, age: 0 } } });
      counted[state.outs.pump.date] = state.outs.pump.daily;
      if (t > from) real[date(t - 1)] = (real[date(t - 1)] || 0) + MIN;
    }
    for (const d of Object.keys(real)) assert.ok(Math.abs((counted[d] ?? 0) - real[d]) <= MIN, `${zone} ${d}: counted ${counted[d] / MIN} of ${real[d] / MIN} minutes`);
  }
});

test('after a night asleep in which the clocks changed, the time since midnight counts, no more and no less', () => {
  for (const [day, hours] of [['2026-03-29', 5], ['2026-10-25', 7]]) { // 6 o'clock in Berlin
    const clock = wallClock('Europe/Berlin'), state = newState(), doc = { sensors: {}, limits: { pump: { maxDailySec: 86_400 } }, programs: [] };
    const six = Date.parse(`${day}T0${day.includes('-03-') ? 4 : 5}:00:00Z`);
    noteSent(state, 'pump', 1);
    const look = (t, elapsed) => { const at = clock(t); step(doc, channels, state, { elapsed, at, today: clock.day(t).since, readings: { pump: { v: 1, age: 0 } } }); };
    look(six - 9 * HOUR, 0);
    look(six, 9 * HOUR);
    assert.equal(state.outs.pump.daily / HOUR, hours, day);
  }
});

const seen = {};
/** The runs of a schedule from two days before until three days after a date, as [begin, minutes]. */
function runs(zone, day, p) {
  const out = [], from = Date.parse(day) - 48 * HOUR;
  const { [`${zone} ${day}`]: looks = (seen[`${zone} ${day}`] = Array.from({ length: 120 * 60 }, ((clock) => (_, i) => clock(from + i * MIN))(wallClock(zone)))) } = seen;
  let last = null;
  for (const at of looks) {
    const t = at.now;
    if (!scheduled({ days: [1, 2, 3, 4, 5, 6, 7], ...p }, at)) last = null;
    else if (last) last[1]++;
    else out.push((last = [t, 1]));
  }
  return out;
}
const wall = (zone, t) => new Intl.DateTimeFormat('sv', { timeZone: zone, dateStyle: 'short', timeStyle: 'short' }).format(t);
const onDay = (zone, day, p) => runs(zone, day, p).map(([t, n]) => [wall(zone, t), n]).filter(([w]) => w.startsWith(day)).map(([w, n]) => `${w.slice(11)} ${n}`);

for (const [what, zone, day, p, want] of [
  ['in the skipped hour', 'Europe/Berlin', '2026-03-29', { from: '02:15', to: '02:45' }, ['03:00 30']],
  ['in the skipped hour, up to its end', 'Europe/Berlin', '2026-03-29', { from: '02:15', to: '03:00' }, ['03:00 45']],
  ['in the skipped hour, elsewhere', 'America/Los_Angeles', '2026-03-08', { from: '02:15', to: '02:45' }, ['03:00 30']],
  ['just after a midnight that is skipped', 'America/Havana', '2026-03-08', { from: '00:15', to: '00:45' }, ['01:00 30']],
  ['on across the skipped hour', 'Europe/Berlin', '2026-03-29', { from: '01:30', to: '03:30' }, ['01:30 60']],
  ['begins in the skipped hour', 'Europe/Berlin', '2026-03-29', { from: '02:30', to: '03:30' }, ['03:00 30']],
  ['ends in the skipped hour', 'Europe/Berlin', '2026-03-29', { from: '01:30', to: '02:30' }, ['01:30 30']],
  ['in the repeated hour', 'Europe/Berlin', '2026-10-25', { from: '02:15', to: '02:45' }, ['02:15 30']],
  ['in the repeated hour, elsewhere', 'America/Los_Angeles', '2026-11-01', { from: '01:15', to: '01:45' }, ['01:15 30']],
  ['in an hour that is repeated before midnight', 'Asia/Beirut', '2026-10-24', { from: '23:15', to: '23:45' }, ['23:15 30']],
  ['on across the repeated hour', 'Europe/Berlin', '2026-10-25', { from: '01:30', to: '03:30' }, ['01:30 180']],
  ['ends in the repeated hour', 'Europe/Berlin', '2026-10-25', { from: '01:30', to: '02:30' }, ['01:30 60']],
  ['after the change', 'Europe/Berlin', '2026-10-25', { from: '06:00', to: '22:00' }, ['06:00 960']],
  ['no change', 'Asia/Kolkata', '2026-03-29', { from: '02:15', to: '02:45' }, ['02:15 30']],
  ['pulses, one of them due in the skipped hour', 'Europe/Berlin', '2026-03-29', { from: '01:00', to: '05:00', everySec: 3600, forSec: 600 }, ['01:00 10', '03:00 10', '04:00 10']],
  ['one pulse a day, in the skipped hour', 'Europe/Berlin', '2026-03-29', { from: '02:15', to: '02:15', everySec: 86_400, forSec: 600 }, ['03:00 10']],
  ['pulses on the evening before a shorter day', 'Europe/Berlin', '2026-03-28', { from: '20:00', to: '22:00', everySec: 3600, forSec: 600 }, ['20:00 10', '21:00 10']],
  ['on without a pause, the last hour of the day skipped', 'America/Godthab', '2026-03-29', { from: '23:35', to: '23:35' }, []],
  ['ends in a skipped last hour of the day', 'America/Godthab', '2026-03-28', { from: '06:00', to: '23:50' }, ['06:00 1020']],
  ['begins in a skipped last hour of the day', 'America/Godthab', '2026-03-29', { from: '23:30', to: '00:15' }, ['00:00 15', '23:30 45']],
  ['in a skipped last hour of the day', 'America/Godthab', '2026-03-29', { from: '23:15', to: '23:45' }, ['00:00 30', '23:15 30']],
  ['one pulse a day, all day, before a longer day', 'Europe/Berlin', '2026-10-24', { days: [6], from: '06:00', to: '06:00', everySec: 86_400, forSec: 600 }, ['06:00 10']],
  ['one pulse a day, all day, no second one at its end', 'Europe/Berlin', '2026-10-25', { days: [6], from: '06:00', to: '06:00', everySec: 86_400, forSec: 600 }, []],
  ['one pulse a day, on across the repeated hour', 'Europe/Berlin', '2026-10-25', { from: '01:00', to: '04:00', everySec: 10_800, forSec: 600 }, ['01:00 10']],
  ['pulses, on across the repeated hour', 'Europe/Berlin', '2026-10-25', { from: '01:00', to: '05:00', everySec: 3600, forSec: 600 }, ['01:00 10', '02:00 10', '02:00 10', '03:00 10']],
  ['one pulse a day, in the repeated hour', 'Europe/Berlin', '2026-10-25', { from: '02:15', to: '02:15', everySec: 86_400, forSec: 600 }, ['02:15 10']],
]) test(`a schedule, ${what}: ${zone}`, () => assert.deepEqual(onDay(zone, day, p), want));

test('any schedule: once a day, and the pauses between pulses are never shorter than planned', () => {
  let seed = 7;
  const random = (n) => (seed = (seed * 48_271) % 2_147_483_647) % n, text = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  for (const [zone, days] of Object.entries(DAYS)) for (const day of days) for (let i = 0; i < 12; i++) {
    const from = random(96) * 15, long = 15 + random(95) * 15, p = { from: text(from), to: text((from + long) % 1440) }, name = `${zone} ${day} ${JSON.stringify(p)}`;
    const begins = runs(zone, day, p).map((r) => r[0]).slice(1); // the first may have begun before
    for (const [k, t] of begins.entries()) if (k) assert.ok(Math.abs(t - begins[k - 1] - 24 * HOUR) <= 2 * HOUR, `${name}: ${begins.map((x) => wall(zone, x))}`);
    const every = 20 + random(200), on = 1 + random(10), pulse = { ...p, everySec: every * 60, forSec: on * 60 };
    // The shortest time from one pulse to the next, within a day and to the next day, on days without a change.
    const usual = runs('UTC', day, pulse), least = Math.min(...usual.slice(1).map(([t], k) => t - usual[k][0])), longest = Math.max(...usual.map((r) => r[1]));
    const got = runs(zone, day, pulse).slice(1);
    // At most what falls into the hour that is missing is left out, and one more.
    assert.ok(got.length + 1 >= usual.length - Math.ceil(60 / every) - 1, `${name} ${every}/${on}: ${got.length + 1} of ${usual.length} pulses`);
    for (const [k, [t, n]] of got.entries()) {
      assert.ok(n <= longest, `${name} ${every}/${on}: not longer`);
      if (k) assert.ok(t - got[k - 1][0] >= Math.min(least, every * MIN), `${name} ${every}/${on}: ${wall(zone, got[k - 1][0])}, ${wall(zone, t)}`);
    }
  }
});

test('pulses, seldom or often, also across midnight: never more than on any other day, and only a shorter day has fewer', () => {
  let seed = 11;
  const random = (n) => (seed = (seed * 48_271) % 2_147_483_647) % n, text = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  for (const [zone, days] of Object.entries(DAYS)) for (const day of days) for (let i = 0; i < 24; i++) {
    const from = random(96) * 15, long = i % 3 ? 15 + random(96) * 15 : 1440, every = i % 2 ? 20 + random(1421) : [1440, 720, 180, long][random(4)];
    const weekday = new Date(Date.parse(day) - random(2) * 24 * HOUR).getUTCDay() || 7; // one time only: on the day itself, or on the evening before
    const p = { days: [weekday], from: text(from), to: text((from + long) % 1440), everySec: every * 60, forSec: 60 };
    const usual = runs('UTC', day, p).length, got = runs(zone, day, p).length, date = wallClock(zone);
    const shorter = [0, 1].some((k) => { const d = date.day(date(Date.parse(day) + 12 * HOUR).first(-k, 43_200)); return d.since + d.left < 24 * HOUR; });
    assert.ok(got <= usual && got >= usual - (shorter ? Math.ceil(60 / every) : 0), `${zone} ${day} ${JSON.stringify(p)}: ${got} instead of ${usual}`);
  }
});

test('the end of the day, as a controller is told: never more than it accepts, also on a day of 26 hours', () => {
  for (const [zone, day, hours] of [['Europe/Berlin', '2026-03-29', 23], ['Europe/Berlin', '2026-10-25', 25], ['Asia/Beirut', '2026-10-24', 25], ['America/Havana', '2026-03-08', 23], ['Antarctica/Troll', '2026-10-25', 26], ['Asia/Kolkata', '2026-10-25', 24]]) {
    const clock = wallClock(zone);
    let t = Date.parse(day) - 20 * HOUR;
    while (clock(t).date < day) t += MIN;
    assert.deepEqual(clock.day(t), { since: 0, left: hours * HOUR }, `${zone} ${day}`);
    assert.equal(clock(t + hours * HOUR - 1).date, day, zone);
    assert.notEqual(clock(t + hours * HOUR).date, day, zone);
  }
});

test('what a controller is told about the end of the day is right on a day with 23 or 25 hours', async (t) => {
  const wrong = [];
  for (const [zone, at, hours] of [
    ['Asia/Kolkata', '2027-03-20T19:30:00Z', 23], ['Europe/Berlin', '2027-03-28T00:00:00Z', 22], ['Europe/Berlin', '2027-10-30T23:00:00Z', 24], ['America/Los_Angeles', '2027-11-07T08:00:00Z', 24],
    ['Antarctica/Troll', '2027-10-31T00:00:00Z', 24], ['Antarctica/Troll', '2027-10-30T22:00:01Z', 25], // a day of 26 hours, of which controllers accept 25
  ]) {
    const hub = await Hub.start(t);
    await hub.setClock(Date.parse(at) - hub.now());
    const owner = await hub.claim(), { id } = await owner.project(), url = `/api/projects/${id}/automation`;
    await owner.call('PATCH', `/api/projects/${id}`, { sim: false });
    const node = await NodeClient.add(hub, owner, id), { doc, base } = (await owner.call('GET', url)).data;
    assert.equal((await owner.call('PUT', url, { base, doc: { ...doc, timeZone: zone, limits: { valve_open: { maxDailySec: 600 } } } })).status, 200);
    const { day } = (await node.sync({ values: {}, limits: 0 })).data;
    if (Math.abs(day.left / 3600 - hours) > 0.02) wrong.push(`${zone} ${at}: ${(day.left / 3600).toFixed(2)} h, really ${hours} h`);
  }
  assert.deepEqual(wrong, []);
});

test('history: days and hours around the change, against the calendar of the computer', async (t) => {
  const { hub, owner } = await Hub.claimed(t);
  const project = await owner.project(), key = project.channelDefs.find((c) => c.kind === 'sensor').key;
  await owner.call('PATCH', `/api/projects/${project.id}`, { sim: false });
  const top = Math.floor(hub.now() / HOUR) * HOUR, hours = [];
  await hub.restart(() => {
    const db = new DatabaseSync(path.join(hub.dataDir, 'enriched-gravity.db'));
    db.prepare("DELETE FROM samples").run();
    const add = db.prepare('INSERT INTO hourly (project, channel, simulated, hour, n, ms, avg, min, max) VALUES (?, ?, 0, ?, 1, 3600000, ?, ?, ?)');
    for (let h = top - 75 * 24 * HOUR, i = 0; h < top; h += HOUR, i++) { add.run(project.id, key, h, i, i, i); hours.push([h, i]); }
    db.close();
  });
  for (const zone of ['Europe/Berlin', 'America/Los_Angeles', 'Asia/Kolkata', 'Australia/Lord_Howe', 'Asia/Beirut', 'America/Havana']) {
    await hub.advance(61_000); // 10 downloads a minute
    const date = dateIn(zone), want = {};
    for (const [h, v] of hours) (want[date(h)] ||= []).push(v);
    const csv = async (what) => (await owner.call('GET', `/api/projects/${project.id}/export?what=${what}&days=70&tz=${encodeURIComponent(zone)}`)).text.trim().split('\r\n').slice(1).map((l) => l.split(','));
    const daily = await csv('daily');
    assert.ok(daily.length >= 69, `${zone}: ${daily.length} days`);
    for (const [d, , , , low, high, n] of daily) assert.deepEqual([+low, +high, +n], [want[d][0], want[d].at(-1), want[d].length], `${zone} ${d}`);
    const stamp = new Intl.DateTimeFormat('sv', { timeZone: zone, dateStyle: 'short', timeStyle: 'medium' });
    for (const [local, utc] of await csv('hourly')) assert.equal(local, stamp.format(new Date(`${utc.replace(' ', 'T')}Z`)), zone);
    const { points } = (await owner.call('GET', `/api/projects/${project.id}/summary?channel=${key}&days=70&by=day&tz=${encodeURIComponent(zone)}`)).data;
    assert.equal(new Set(points.map((p) => date(p[0]))).size, points.length, `${zone}: each day once on the chart`);
    for (const p of points) assert.equal(p[2], want[date(p[0])][0], `${zone}: at its own date`);
  }
});
