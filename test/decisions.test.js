// SPDX-License-Identifier: AGPL-3.0-or-later
// The decision function: shared cases for the limits, and programs, manual mode and refusals here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { newState, noteSent, refusal, setManual, step, takeOver, wallClock } from '../server/limits.js';
import { loosened, validateAutomation } from '../server/automation-format.js';

const { channels, cases } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'limits-cases.json'), 'utf8'));
const byKey = new Map(channels.map((c) => [c.key, c]));

/** Plays steps against a make-believe installation. */
class Rig {
  constructor({ limits = {}, sensors = {}, programs = [], timeZone = 'UTC', start = '2026-03-10T10:00:00Z', follow = true, targets }) {
    this.doc = validateAutomation({ version: 1, timeZone, sensors, limits, programs }, channels);
    Object.assign(this, { state: newState(), values: {}, silent: {}, start: Date.parse(start), follow, targets, clock: wallClock(timeZone) });
  }
  /** @param sec    time passed since the start, by a clock nobody can set
   *  @param clock  what the calendar says; normally it agrees */
  at(sec, { set = {}, send = {}, stop = false, programsOn = true, clock } = {}) {
    const t = clock ? Date.parse(clock) : this.start + sec * 1000;
    const elapsed = (sec - (this.sec ?? sec)) * 1000;
    this.sec = sec;
    for (const [k, v] of Object.entries(set)) {
      if (v === null) this.silent[k] = { ...this.readings[k] };
      else {
        delete this.silent[k];
        this.values[k] = v;
      }
    }
    for (const [k, v] of Object.entries(send)) this.send(k, v);
    for (const r of Object.values(this.silent)) r.age += elapsed;
    this.readings = { ...Object.fromEntries(Object.entries(this.values).map(([k, v]) => [k, { v, age: 0 }])), ...this.silent };
    this.stop = stop;
    const r = step(this.doc, channels, this.state, { elapsed, at: this.clock(t), readings: this.readings, stop, programsOn, targets: this.targets });
    for (const [k, o] of Object.entries(r.outputs)) this.tell(k, o.value);
    this.last = r;
    return r;
  }
  tell(k, v) {
    noteSent(this.state, k, v);
    if (this.follow) this.values[k] = v;
  }
  send(k, v) {
    this.tell(k, v);
    takeOver(this.state, k);
  }
  value(k) {
    return this.last.outputs[k]?.value ?? null;
  }
  refused(k) {
    const c = byKey.get(k);
    return refusal(this.doc, c, this.state, c.type === 'boolean' ? 1 : 50, this.stop) !== null;
  }
}

for (const c of cases) {
  test(`limits: ${c.name}`, () => {
    const rig = new Rig(c);
    for (const s of c.steps) {
      rig.at(s.at, { ...s, programsOn: false });
      for (const [k, v] of Object.entries(s.expect || {})) assert.equal(rig.value(k), v, `${k} at ${s.at} s`);
      for (const [k, v] of Object.entries(s.refused || {})) assert.equal(rig.refused(k), v, `${k} refused at ${s.at} s`);
    }
  });
}

const schedule = (extra) => ({ id: 's', name: 'S', on: true, output: 'pump', value: 1, type: 'schedule', days: [1, 2, 3, 4, 5, 6, 7], from: '06:00', to: '22:00', ...extra });
const rule = (extra) => ({ id: 'r', name: 'R', on: true, output: 'vent', value: 80, type: 'rule', sensor: 'temp', when: 'above', start: 28, stop: 26, ...extra });
const HOUR = 3600;

test('schedules: pulses, nights that belong to the day they began on, and clock changes', () => {
  let rig = new Rig({ programs: [schedule({ everySec: 3600, forSec: 600 })], start: '2026-03-10T00:00:00Z' });
  for (const [sec, v] of [[5.9 * HOUR, 0], [6 * HOUR, 1], [6 * HOUR + 599, 1], [6 * HOUR + 600, 0], [7 * HOUR, 1], [21.9 * HOUR, 0], [22 * HOUR, 0]]) {
    rig.at(sec);
    assert.equal(rig.value('pump'), v, `${sec}`);
  }
  // Tuesday 10 March 2026, only on Tuesdays, 20:00 to 04:00.
  rig = new Rig({ programs: [schedule({ days: [2], from: '20:00', to: '04:00' })], start: '2026-03-10T00:00:00Z' });
  for (const [h, v] of [[3, 0], [20, 1], [27.9, 1], [28, 0], [44, 0]]) {
    rig.at(h * HOUR);
    assert.equal(rig.value('pump'), v, `hour ${h}`);
  }
  // Berlin, 29 March 2026: 02:00 becomes 03:00 at 01:00 UTC. 06:00 on the wall is 04:00 UTC.
  rig = new Rig({ programs: [schedule({})], timeZone: 'Europe/Berlin', start: '2026-03-29T00:00:00Z' });
  for (const [h, v] of [[3.99, 0], [4, 1], [19.99, 1], [20, 0]]) {
    rig.at(h * HOUR);
    assert.equal(rig.value('pump'), v, `UTC hour ${h}`);
  }
});

test('rules: dead band, shortest run, sensor faults and target ranges', () => {
  const rig = new Rig({ programs: [rule({})], limits: { vent: { minOnSec: 100, minOffSec: 50 } } });
  const go = (sec, temp) => {
    rig.at(sec, temp === undefined ? {} : { set: { temp } });
    return rig.value('vent');
  };
  assert.deepEqual([go(0, 27), go(1, 28), go(2, 27), go(3, 25), go(90, 25), go(104, 25)], [0, 80, 80, 80, 80, 0], 'keeps running for 100 seconds');
  assert.deepEqual([go(106, 29), go(150, 29), go(160, 29)], [0, 0, 80], 'pauses for 50 seconds');
  assert.equal(go(170, 60) ?? 'x', 0, 'an impossible reading stops it at once, whatever the shortest run');
  assert.match(rig.last.faults.r, /cannot be right/);
  assert.deepEqual([go(180, 29), go(215, 29), go(235, 29)], [0, 0, 80]);

  const t = new Rig({ programs: [rule({ start: undefined, stop: undefined, target: { batch: 'b_1', measure: 'air_temp', band: 2 } })].map((p) => JSON.parse(JSON.stringify(p))), targets: { b_1: { air_temp: [20, 24] } } });
  t.at(0, { set: { temp: 24 } });
  assert.equal(t.value('vent'), 80);
  t.at(1, { set: { temp: 22 } });
  assert.equal(t.value('vent'), 0);
  t.targets = {};
  t.at(2, { set: { temp: 40 } });
  assert.deepEqual([t.value('vent'), t.last.faults.r], [0, 'the batch has no target range for this now']);
});

test('several programs, manual mode and switching off', () => {
  const rig = new Rig({ programs: [rule({}), rule({ id: 'q', value: 30, start: 20, stop: 18 })], limits: { vent: { maxOnSec: 1000 } } });
  rig.at(0, { set: { temp: 22 } });
  assert.equal(rig.value('vent'), 30);
  rig.at(1, { set: { temp: 29 } });
  assert.equal(rig.value('vent'), 80, 'the value furthest from safe wins');
  setManual(rig.state, 'vent', 0, 60_000);
  rig.at(2);
  assert.deepEqual([rig.value('vent'), rig.last.outputs.vent.by], [0, 'manual']);
  rig.at(63);
  assert.equal(rig.value('vent'), 80, 'automatic again after the timer');
  setManual(rig.state, 'vent', 55, 5_000_000);
  rig.at(64);
  assert.equal(rig.value('vent'), 55);
  rig.at(1100);
  assert.deepEqual([rig.value('vent'), rig.last.outputs.vent.by, rig.state.manual.vent], [0, 'limit', undefined], 'a limit ends manual mode');
  rig.at(1101);
  rig.at(1170);
  assert.equal(rig.value('vent'), 80);
  rig.at(1171, { programsOn: false });
  rig.at(1172, { programsOn: false });
  assert.equal(rig.value('vent'), 0, 'switching automation off stops what it started');
  rig.send('vent', 20);
  rig.at(1173, { programsOn: false });
  assert.equal(rig.value('vent'), null, 'and then leaves the output to the owner');
});

test('the state survives being saved', () => {
  const rig = new Rig({ limits: { pump: { maxOnSec: 100, maxDailySec: 150 } } });
  rig.at(0, { send: { pump: 1 } });
  rig.at(60);
  rig.state = JSON.parse(JSON.stringify(rig.state));
  rig.at(101);
  assert.equal(rig.value('pump'), 0);
});

test('what is refused, and what counts as weaker', () => {
  const ok = { version: 1, timeZone: 'UTC', sensors: {}, limits: {}, programs: [] };
  const no = (patch, rx) => assert.throws(() => validateAutomation({ ...ok, ...patch }, [...channels, { key: 'ph', label: 'pH', kind: 'sensor', type: 'number', unit: 'pH', min: 0, max: 14 }]), rx);
  no({ limits: { pump: { maxOnSecs: 5 } } }, /not a known setting/);
  no({ limits: { level: {} } }, /is a sensor/);
  no({ limits: { nope: {} } }, /not a known setting/);
  no({ limits: { pump: { minOnSec: 60, maxOnSec: 30 } } }, /shortest run/);
  no({ limits: { pump: { maxOnSec: '30' } } }, /whole number/);
  no({ limits: { pump: { interlocks: [{ sensor: 'level', block: 'below', at: 20, clear: 20 }] } } }, /rise above/);
  no({ limits: { pump: { interlocks: [{ sensor: 'pump', block: 'on' }] } } }, /itself/);
  no({ programs: [rule({ stop: 28 })] }, /lower value/);
  no({ programs: [rule({ sensor: 'ph', start: 7, stop: 6 })] }, /Dosing/);
  no({ programs: [rule({ offline: true })] }, /not a known setting/);
  no({ programs: [rule({}), rule({})] }, /used twice/);
  no({ programs: [schedule({ value: 0 })] }, /already has this value/);
  no({ programs: [schedule({ from: '24:00' })] }, /06:30/);
  no({ programs: [schedule({ everySec: 600 })] }, /whole number/);
  no({ programs: [schedule({ days: [] })] }, /day/);
  no({ timeZone: 'Mars/Base' }, /time zone/);
  no(JSON.parse('{"limits":{"__proto__":{"maxOnSec":1}}}'), /not a known setting/);

  const doc = (pump, extra = {}) => validateAutomation({ ...ok, limits: { pump }, ...extra }, channels);
  const lock = { sensor: 'level', block: 'below', at: 15, clear: 20 };
  const a = doc({ maxOnSec: 100, restSec: 90, interlocks: [lock] });
  for (const [b, weak] of [
    [doc({ maxOnSec: 90, restSec: 90, interlocks: [lock] }), 0],
    [doc({ maxOnSec: 100, restSec: 100, minOffSec: 5, maxDailySec: 50, interlocks: [{ sensor: 'leak', block: 'on' }, lock] }), 0],
    [doc({ maxOnSec: 101, restSec: 90, interlocks: [lock] }), 1],
    [doc({ restSec: undefined, interlocks: [lock] }), 1],
    [doc({ maxOnSec: 100, interlocks: [lock] }), 1],
    [doc({ maxOnSec: 100, restSec: 90, interlocks: [{ ...lock, at: 10 }] }), 1],
    [doc({ maxOnSec: 100, restSec: 90, interlocks: [lock] }, { sensors: { level: { maxAgeSec: 600 } } }), 1],
  ]) assert.equal(loosened(a, b, channels).length, weak, JSON.stringify(b));
});

test('a date that goes back and is set right again frees no daily time, and the next day does', () => {
  const RIGHT = '2026-03-10T12:0', used = () => {
    const rig = new Rig({ limits: { pump: { maxDailySec: 60 } } });
    rig.at(0, { set: { pump: 0 } });
    rig.at(1, { send: { pump: 1 } });
    rig.at(70);
    assert.equal(rig.refused('pump'), true);
    return rig;
  };
  const ways = {
    'at once': ['2024-06-01T00:00:01Z'],
    'in steps': ['1970-01-01T00:00:01Z', '2024-06-01T08:00:00Z', '2025-12-31T23:59:59Z', '2026-03-09T12:00:00Z'],
    'back twice': ['2026-01-01T12:00:00Z', '2024-01-01T12:00:00Z', '2026-02-01T12:00:00Z'],
    'too little to matter': ['2026-03-09T12:00:00Z'],
  };
  for (const [how, dates] of Object.entries(ways)) {
    for (const restarted of [false, true]) {
      const rig = used();
      let sec = 80;
      for (const clock of [...dates, `${RIGHT}2:00Z`, `${RIGHT}2:01Z`]) {
        rig.at(sec++, { clock });
        assert.equal(rig.refused('pump'), true, `${how}, at ${clock}`);
        if (restarted) rig.state = JSON.parse(JSON.stringify(rig.state));
      }
      rig.at(sec + 1, { clock: '2026-03-10T23:59:59Z' });
      assert.equal(rig.refused('pump'), true);
      rig.at(sec + 3, { clock: '2026-03-11T00:00:01Z' });
      assert.equal(rig.refused('pump'), false, `${how}: the next midnight`);
    }
    // The date is set right only on the next day.
    const rig = used();
    for (const [i, clock] of dates.entries()) rig.at(80 + i, { clock });
    rig.at(90, { clock: '2026-03-11T09:00:00Z' });
    assert.equal(rig.refused('pump'), false, `${how}, right on the next day`);
  }
});

test('a damaged note about an uncertain date holds the daily time for 24 hours at most', () => {
  for (const since of ['x', '5', {}, [], null, -1e15, undefined]) {
    const rig = new Rig({ limits: { pump: { maxDailySec: 60 } } }), clock = '2026-03-10T12:00:00Z';
    rig.at(0, { set: { pump: 0 }, clock });
    rig.at(1, { send: { pump: 1 }, clock });
    rig.at(70, { clock });
    Object.assign(rig.state.outs.pump, { back: '2090-01-01', since });
    for (let h = 1; h <= 23; h++) rig.at(70 + h * HOUR, { clock });
    assert.equal(rig.refused('pump'), true, JSON.stringify(since));
    rig.at(70 + 24 * HOUR, { clock });
    assert.equal(rig.refused('pump'), false, JSON.stringify(since));
  }
});

test('after a date that was far ahead, a hub that runs only now and then frees the daily time again', () => {
  const rig = new Rig({ limits: { pump: { maxDailySec: 60 } } });
  rig.at(0, { set: { pump: 0 }, clock: '2028-01-01T12:00:00Z' });
  rig.at(1, { send: { pump: 1 }, clock: '2028-01-01T12:00:01Z' });
  rig.at(70, { clock: '2028-01-01T12:01:10Z' });
  let sec = 80, freed = null;
  // 8 hours on every second or third day. The stopwatch stands still while the hub is off.
  for (const [n, day] of ['09', '11', '13', '16', '18'].entries()) {
    for (let minute = 0; minute <= 480; minute++) {
      rig.at((sec += 60), { clock: new Date(Date.parse(`2026-03-${day}T08:00:00Z`) + minute * 60_000).toISOString() });
      if (freed === null && !rig.refused('pump')) freed = n;
    }
    sec -= 60;
    rig.at(sec);
  }
  assert.ok(freed !== null && freed <= 3, `free on working day ${freed}`);
});

test('a date that was wrong for a while does not use up the daily time for ever', () => {
  for (const wrong of ['2090-01-01T12:00:00Z', '2026-03-14T12:00:00Z']) {
    const rig = new Rig({ limits: { pump: { maxDailySec: 60 } } });
    rig.at(0, { set: { pump: 0 }, clock: wrong });
    rig.at(1, { send: { pump: 1 }, clock: wrong });
    rig.at(70, { clock: wrong });
    assert.equal(rig.refused('pump'), true);
    rig.at(80, { clock: '2026-03-10T12:00:00Z' });
    assert.equal(rig.refused('pump'), true, 'setting the clock back frees nothing by itself');
    rig.at(90, { clock: '2026-03-10T23:59:00Z' });
    assert.equal(rig.refused('pump'), true);
    rig.at(100, { clock: '2026-03-11T00:01:00Z' });
    assert.equal(rig.refused('pump'), false, `the next midnight counts again, after ${wrong}`);
  }
});
