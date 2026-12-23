// SPDX-License-Identifier: AGPL-3.0-or-later
// The link to the Nutrient Dosing Machine (docs/machine.md), with a pretend machine. Its answers
// have the form of the machine's own simulator, version 3.11.0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDone, readMachine, requestFor, strengthFor } from '../server/machines/ndm3-requests.js';

const zone = (more) => ({ on: 1, link: 0, pct: 0, ec: 1.5, now: 0, max: 1.9, today: 0, cap: 90, blocked: 0, ...more });
const alarm = (level, title) => ({ id: 1, level, zone: 255, title, cause: 'c', fix: 'f' });
const STATE = {
  h: 1, speed: 1, state: 'IDLE', zone: -1, ec: 0.25, caldays: 3, safedays: 4, alarms: [alarm(1, 'Zone link lost')], log: [],
  zones: [zone(), zone({ blocked: 1 }), zone({ on: 0 }), zone({ link: 1, now: 1.75, pct: 52 }), zone(), zone(), zone(), zone()],
  age: 0.3, sim: true, locked: false, nocode: false,
};
const state = (more) => readMachine({ ...structuredClone(STATE), ...more });
const ask = (wish, more, now = {}) => requestFor(state(more), wish, { age: 1000, sinceLast: Infinity, idle: 60_000, ...now });
const STRONGER = { what: 'strength', zone: 1, value: 1.6 }, SEND = { what: 'send', zone: 1, hasRoom: true };

/** Takes lines as the machine does: it refuses without a word. */
class Machine {
  constructor() {
    this.raw = structuredClone(STATE);
  }
  take(line) {
    const [verb, zone, value] = line.split(' '), z = this.raw.zones[zone - 1];
    if (verb === 'ec' && value >= 0.5 && value <= z.max) z.ec = Number(value);
    if (verb === 'sendnow' && z.on && !z.blocked && !z.link && this.raw.state === 'IDLE') Object.assign(this.raw, { state: 'FILL', zone: zone - 1 });
  }
}

test('the state is read, and nothing in it is trusted', () => {
  const m = state({ alarms: [alarm(2, '<b>x</b>\u0007'), alarm(9, 'y')], extra: { any: 1 } });
  assert.deepEqual([m.state, m.zone, m.zones.length, m.zones[1].blocked, m.zones[3].tankEc, m.zones[0].tankEc], ['IDLE', null, 8, true, 1.75, null]);
  assert.equal(m.alarms[0].title, '<b>x</b> ');
  assert.equal(m.alarms[1].level, 3, 'an unknown level counts as critical');
  assert.ok(!('extra' in m));
  for (const raw of [null, 1, 'x', [], {}, { ...STATE, zones: [] }, { ...STATE, zones: Array(8).fill(null) }, { ...STATE, state: 'a b' }, { ...STATE, alarms: undefined }, { ...STATE, alarms: [1] }]) assert.equal(readMachine(raw), null);
  assert.equal(state({ zones: Array(8).fill({}) }).zones[0].blocked, true, 'what is not said counts as blocked');
});

test('the two requests, and done only when the machine shows it', () => {
  const machine = new Machine();
  for (const wish of [STRONGER, SEND]) {
    assert.equal(isDone(readMachine(machine.raw), wish), false);
    machine.take(requestFor(readMachine(machine.raw), wish, { age: 0, sinceLast: Infinity, idle: 60_000 }).line);
    assert.equal(isDone(readMachine(machine.raw), wish), true);
  }
  assert.equal(ask(STRONGER).line, 'ec 1 1.60');
  assert.equal(ask(SEND).line, 'sendnow 1');
  assert.equal(strengthFor(1.8, 0.4), 1.4);
  assert.equal(isDone(null, SEND), false);
  for (const at of ['SAFE', 'CAL', 'DUMP', 'HOLD', 'IDLE']) assert.equal(isDone(state({ state: at, zone: 0 }), SEND), false, at);
});

test('what the app refuses to pass on', () => {
  const no = (r, reason) => assert.match(r.refused || `sent ${r.line}`, reason);
  for (const wish of [STRONGER, SEND]) {
    no(ask(wish, {}, { age: 11_000 }), /lately/);
    no(ask(wish, {}, { age: -1 }), /lately/);
    no(ask(wish, {}, { age: undefined }), /lately/);
    no(ask(wish, { age: 9.5 }), /lately/); // the cable to the machine is out, the screen computer still answers
    no(ask(wish, { age: undefined }), /lately/);
    no(ask(wish, {}, { sinceLast: 600_000 }), /10 minutes/);
    no(ask(wish, {}, { sinceLast: undefined }), /10 minutes/);
    no(ask(wish, {}, { age: 0, stop: true }), /emergency stop/);
    no(ask(wish, { state: 'DELIVER' }), /busy/);
    no(ask(wish, { state: 'SAFE' }), /busy/);
    no(ask(wish, { locked: true }), /locked/);
    no(ask(wish, { locked: undefined }), /locked/);
    no(ask(wish, { alarms: [alarm(3, 'Leak detected')] }), /critical/);
    no(ask(wish, { alarms: [alarm(2, 'A recipe or limit has changed by itself')] }), /recipe/);
    no(requestFor(null, wish, { age: 0, sinceLast: Infinity }), /lately/);
  }
  for (const value of [0.4, 1.91, NaN, Infinity, '1.5', undefined]) no(ask({ ...STRONGER, value }), /strength/);
  no(ask({ ...STRONGER, value: 1 }, { zones: Array(8).fill({}) }), /strength/);
  no(ask({ ...SEND, zone: 2 }), /blocked/);
  no(ask({ ...SEND, zone: 3 }), /switched off/);
  no(ask({ ...SEND, zone: 4 }), /kit/);
  no(ask({ what: 'send', zone: 1 }), /batch fits/);
  no(ask(SEND, { alarms: [alarm(1, 'Probe calibration is due')] }), /Probe calibration/);
  assert.ok(ask(STRONGER, { alarms: [alarm(1, 'Probe calibration is due')] }).line);
  no(ask(SEND, {}, { idle: 59_000 }), /minute/);
  no(ask(SEND, {}, { idle: undefined }), /minute/);
  assert.ok(ask(STRONGER, {}, { idle: 0 }).line);
  no(ask(SEND, { zones: Array(8).fill(zone({ today: 84 })) }), /for today/);
  assert.ok(ask(SEND, { zones: Array(8).fill(zone({ today: 83 })) }).line);
  for (const zone of [0, 9, 1.5, '1', undefined, '1\nack 1']) no(ask({ ...SEND, zone }), /zones 1 to 8/);
});

test('an alarm, a lockout and an outlet can only be changed at the machine', () => {
  for (const what of ['ack', 'zone', 'reset', 'clean', 'unlock', 'constructor', undefined]) assert.match(ask({ what, zone: 1, value: 1 }).refused, /cannot ask/);
});
