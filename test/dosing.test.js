// SPDX-License-Identifier: AGPL-3.0-or-later
// The dosing decision (docs/dosing.md), against a pretend tank and the real limits of limits.js.
// Nothing here is connected to the hub or to hardware.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BY_OWNER, checkPlan, decide, newDosing, PlanError, pumpsOf, usedOf } from '../server/dosing.js';
import { Tank } from '../server/dosing-sim.js';
import { newState, noteSent, step as limitStep, wallClock } from '../server/limits.js';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const START = Date.UTC(2026, 5, 1, 6);
const pump = (output, doseMl, dailyMl, mlPerSec = 1) => ({ output, mlPerSec, doseMl, dailyMl });
const PLAN = {
  version: 1, sensors: { ph: 'ph', ec: 'ec', level: 'level' }, mixer: 'mixer', batch: 'b_1', litres: 100,
  acid: pump('acid', 5, 60, 0.5), base: pump('base', 5, 60, 0.5), feeds: [pump('feed_a', 20, 400), pump('feed_b', 20, 400)],
  mixSec: 600, steadySec: 60, oppositeSec: 14_400, maxDoses: 10, calibrateDays: 30,
};
const sensor = (key, max) => ({ key, label: key, kind: 'sensor', type: 'number', unit: '', min: 0, max });
const output = (key) => ({ key, label: key, kind: 'actuator', type: 'boolean', unit: '', min: 0, max: 1 });
const CHANNELS = [sensor('ph', 14), sensor('ec', 10), sensor('level', 100), ...['mixer', 'acid', 'base', 'feed_a', 'feed_b'].map(output)];
const held = (sec, daily) => ({ safe: 0, maxOnSec: sec, restSec: 60, maxDailySec: daily, interlocks: [{ sensor: 'mixer', block: 'off' }, { sensor: 'level', block: 'below', at: 30, clear: 35 }] });
const LIMITS = { acid: held(25, 130), base: held(25, 130), feed_a: held(40, 420), feed_b: held(40, 420) };
const HARD = { alkalinity: 0.002, carbonate: 0.0022 }; // pH 7.3
const TARGETS = { ph: [5.5, 6.5], ec: [1.2, 1.8] };

/** What was given up to now, in one piece each. */
const gave = (ml, { age = 0, feeds = 1 } = {}) => Object.entries(ml).map(([output, n]) => ({ output, role: output.startsWith('feed') ? 'feed' : output, feeds, ml: n, age, span: age }));

/** What `decide` would be told next, with fresh reports. */
const input = (rig, { age = 0 } = {}) => ({
  elapsed: 1000, now: START + rig.t, on: true, stop: false, blocked: {}, targets: TARGETS, calibrated: rig.calibrated,
  usable: { ph: { ok: true }, ec: { ok: true } }, readings: Object.fromEntries(Object.entries({ ...rig.tank.read(), level: 80, mixer: 1, ...rig.doing }).map(([k, v]) => [k, { v, age }])),
});

/** The decision, the limits, two seconds of delay, and a tank. */
class Rig {
  constructor(tank = {}, plan = PLAN) {
    const p = { acid: { mlPerSec: 0.5, acid: 2 }, base: { mlPerSec: 0.5, base: 2 }, feed_a: { mlPerSec: 1, ec: 0.25 }, feed_b: { mlPerSec: 1, ec: 0.25 } };
    this.tank = new Tank(p, tank);
    Object.assign(this, { plan, state: newDosing(), limits: newState(), t: 0, level: 80, mixer: 1, targets: TARGETS, on: true, stop: false, calibrated: { ph: START, ec: START }, events: [], sent: {}, age: {}, ran: {}, most: 0, silent: new Set() });
    this.doing = { acid: 0, base: 0, feed_a: 0, feed_b: 0 };
    this.onFor = {};
    this.reports = {};
    this.clock = wallClock('UTC');
  }

  tick(ms = 1000, extra = {}) {
    this.t += ms;
    const now = START + this.t, at = this.clock(now);
    const all = { ...this.tank.read(), level: this.level, mixer: this.mixer, ...this.doing };
    if (this.t % 2000 === 0 && !this.lost) for (const [k, v] of Object.entries(all)) if (!this.silent.has(k) && v !== undefined) this.reports[k] = { v: Number(v), t: this.t };
    const readings = Object.fromEntries(Object.entries(this.reports).map(([k, r]) => [k, { v: r.v, age: this.t - r.t }]));
    const { usable, outputs: ruled } = limitStep({ sensors: {}, limits: LIMITS, programs: [] }, CHANNELS, this.limits, { elapsed: ms, at, readings, stop: this.stop });
    const blocked = Object.fromEntries(Object.keys(LIMITS).filter((k) => this.limits.outs[k]?.blocked).map((k) => [k, this.limits.outs[k].blocked]));
    const frozen = JSON.stringify(this.state);
    const r = decide(this.plan, this.state, { elapsed: ms, now, on: this.on, stop: this.stop, readings, usable, blocked, targets: this.targets, calibrated: this.calibrated, ...extra });
    assert.equal(JSON.stringify(this.state), frozen, 'nothing that is passed in may change');
    this.state = JSON.parse(JSON.stringify(r.state)); // it has to survive being saved
    this.status = r.status;
    this.events.push(...r.events.map((e) => ({ ...e, t: this.t })));
    assert.ok(Object.values(r.outputs).filter(Boolean).length <= 1, 'one pump at a time');
    const real = {};
    for (const [k, v] of Object.entries(r.outputs)) {
      const value = ruled[k]?.by === 'limit' || ruled[k]?.by === 'stop' ? 0 : v; // the limits have the last word
      noteSent(this.limits, k, value);
      // Without a link the controller keeps going until its own longest running time.
      real[k] = this.lost ? (this.doing[k] && this.onFor[k] < LIMITS[k].maxOnSec * 1000 ? 1 : 0) : value;
    }
    const before = { ...this.doing };
    this.doing = this.tank.step(ms, { ...real, ...this.byHand }, this.mixer > 0);
    for (const k of Object.keys(this.doing)) {
      this.onFor[k] = this.doing[k] ? (this.onFor[k] || 0) + ms : 0;
      if (this.doing[k] && !before[k]) (this.ran[k] ||= []).push(this.t);
    }
    return r;
  }
  run(ms, each) {
    for (const end = this.t + ms; this.t < end; ) {
      this.tick();
      if (each?.() === false) return;
    }
  }
  until(phase, max = 6 * HOUR) {
    this.run(max, () => this.state.phase !== phase);
    assert.equal(this.state.phase, phase, this.status.text);
  }
  get used() {
    return usedOf(this.plan, this.state);
  }
  get doses() {
    return this.events.filter((e) => e.type === 'dose');
  }
}

test('a good tank is left alone', () => {
  const rig = new Rig({ alkalinity: 0.0003 });
  assert.ok(rig.tank.ph > 5.5 && rig.tank.ph < 6.5, String(rig.tank.ph));
  rig.run(3 * HOUR);
  assert.deepEqual([rig.doses, rig.status.text], [[], 'All is well.']);
});

test('pH that is too high comes down in small doses, with time to mix after each', () => {
  const rig = new Rig({ alkalinity: 0.0009 });
  assert.ok(rig.tank.ph > 6.6);
  rig.run(8 * HOUR);
  assert.equal(rig.status.text, 'All is well.');
  assert.ok(rig.tank.ph > 5.5 && rig.tank.ph < 6.3, String(rig.tank.ph));
  assert.ok(rig.doses.length >= 2 && rig.doses.every((d) => d.output === 'acid' && d.how === 'complete'));
  const [first, ...others] = rig.ran.acid;
  others.reduce((a, b) => (assert.ok(b - a >= 660_000, 'mixed and measured in between'), b), first);
  for (const d of rig.doses) assert.ok(d.ml >= 5 && d.ml <= 10, `counted ${d.ml}`);
  assert.ok(rig.used.acid >= rig.tank.given.acid, 'never counts less than what came out');
});

test('nutrients come first, one after the other, and always as a full round', () => {
  const rig = new Rig({ ec: 1, alkalinity: 0.0009 });
  rig.run(8 * HOUR);
  const order = rig.doses.map((d) => d.output);
  const firstAcid = order.indexOf('acid');
  assert.ok(firstAcid > 0, order.join());
  assert.deepEqual(order.slice(0, 4), ['feed_a', 'feed_b', 'feed_a', 'feed_b']);
  assert.equal(order.filter((o) => o === 'feed_a').length, order.filter((o) => o === 'feed_b').length);
  for (const [i, t] of rig.ran.feed_b.entries()) assert.ok(t - rig.ran.feed_a[i] >= 600_000);
  assert.ok(rig.tank.ec >= 1.2 && rig.tank.ec < 1.8, String(rig.tank.ec));
});

test('EC that is too high is not a reason to dose nutrients, but pH is still looked after', () => {
  const rig = new Rig({ ec: 2.5, alkalinity: 0.0009 });
  rig.run(8 * HOUR);
  assert.ok(rig.doses.length && rig.doses.every((d) => d.output === 'acid'));
  assert.match(rig.status.text, /fresh water/);
});

test('acid and base are never used close together', () => {
  const rig = new Rig({ alkalinity: 0.0009 });
  rig.run(2 * HOUR);
  const last = rig.ran.acid.at(-1);
  rig.targets = { ...TARGETS, ph: [6.9, 7.3] }; // a new stage wants the opposite
  rig.run(8 * HOUR);
  assert.ok(rig.ran.base[0] - last >= 14_400_000, 'four hours');
  assert.match(rig.events.map((e) => e.type).join(), /dose/);
});

test('bad, old and moving readings, a still mixer and a low tank: no dose', async (t) => {
  const cases = {
    'pH at the end of its scale': (r) => (r.tank.fault.frozen = { ph: 14, ec: 1.4 }),
    'pH that cannot be right': (r) => (r.tank.fault.frozen = { ph: 11, ec: 1.4 }),
    'a silent pH probe': (r) => r.silent.add('ph'),
    'a silent EC probe': (r) => r.silent.add('ec'),
    'the mixer is off': (r) => (r.mixer = 0),
    'the mixer does not report': (r) => r.silent.add('mixer'),
    'EC at the end of its scale': (r) => (r.tank.fault.frozen = { ph: 6, ec: 0 }),
    'a pH probe that goes silent before the time is up': (r) => {
      r.run(30_000);
      r.silent.add('ph');
      r.run(20_000);
      delete r.reports.ph;
    },
    'the level is low': (r) => (r.level = 20),
    'the level is not known': (r) => r.silent.add('level'),
    'no calibration': (r) => (r.calibrated = { ph: START }),
    'an old calibration': (r) => (r.calibrated = { ph: START - 38 * DAY, ec: START }),
    'a calibration from the future': (r) => (r.calibrated = { ph: START + 400 * DAY, ec: START }),
    'no target': (r) => (r.targets = { ec: [1, 2] }),
    'no targets at all': (r) => (r.targets = undefined),
    'switched off': (r) => (r.on = false),
    'emergency stop': (r) => (r.stop = true),
  };
  const control = new Rig(HARD);
  control.run(2 * HOUR);
  assert.ok(control.doses.length > 3, 'without a fault this tank gets doses');
  for (const [name, spoil] of Object.entries(cases)) {
    await t.test(name, () => {
      const rig = new Rig(HARD);
      spoil(rig);
      rig.run(2 * HOUR);
      assert.deepEqual(rig.doses, [], rig.status.text);
      assert.equal(rig.state.phase, 'idle');
      assert.doesNotMatch(rig.status.text, /well/);
    });
  }
  await t.test('a probe that jumps about', () => {
    const rig = new Rig(HARD);
    rig.run(2 * HOUR, () => {
      rig.tank.fault.phOff = Math.floor(rig.t / 20_000) % 2 ? 0.3 : 0;
    });
    assert.deepEqual(rig.doses, []);
  });
});

test('whatever goes wrong during a dose ends it, and the rest is mixed first', async (t) => {
  const cases = {
    'emergency stop': (r) => (r.stop = true),
    'switched off': (r) => (r.on = false),
    'the pH probe goes silent': (r) => delete r.reports.ph && r.silent.add('ph'),
    'the mixer stops': (r) => (r.mixer = 0),
    'the level drops': (r) => (r.level = 10),
  };
  for (const [name, spoil] of Object.entries(cases)) {
    await t.test(name, () => {
      const rig = new Rig({ ec: 1 });
      rig.until('dosing');
      rig.run(5000);
      spoil(rig);
      rig.run(4000);
      assert.equal(rig.doing.feed_a, 0);
      assert.ok(rig.tank.given.feed_a < 12, String(rig.tank.given.feed_a));
      rig.run(20_000);
      assert.equal(rig.state.phase, 'mixing', rig.status.text);
      assert.notEqual(rig.doses[0].how, 'complete');
      assert.ok(rig.used.feed_a >= rig.tank.given.feed_a);
    });
  }
});

test('a fault that needs a person stops dosing until the owner continues', async (t) => {
  const stops = (name, reason, make) => t.test(name, () => {
    const rig = new Rig(...(make.start || [HARD]));
    make(rig);
    rig.until('stopped', 12 * HOUR);
    assert.match(rig.status.text, reason);
    const before = { ...rig.used }, doses = rig.doses.length;
    rig.run(2 * HOUR);
    assert.equal(rig.state.phase, 'stopped', 'time alone does not end it');
    assert.equal(rig.doses.length, doses);
    rig.tick(1000, { resume: true });
    assert.notEqual(rig.state.phase, 'stopped');
    for (const [k, ml] of Object.entries(before)) assert.ok(rig.used[k] >= ml, 'the day still counts');
    return rig;
  });
  await stops('an empty bottle', /almost nothing/, (r) => (r.tank.fault.empty = 'acid'));
  await stops('a frozen probe', /almost nothing/, (r) => (r.tank.fault.frozen = { ph: 7.5, ec: 1.4 }));
  await stops('a pump that does not switch off', /does not switch off|runs although/, (r) => {
    r.until('dosing');
    r.run(3000);
    r.tank.fault.stuck = 'acid';
  });
  await stops('a pump that starts by itself', /runs although/, (r) => (r.tank.fault.stuck = 'base'));
  await stops('a dose far too big for the tank', /moved the reading/, (r) => (r.tank.litres = 5));
  await stops('a dose that wrecks the tank', /After a dose/, (r) => (r.tank.litres = 2));
  await stops('a pump that does not run', /told to run|never reported/, (r) => {
    const { step } = r.tank;
    r.tank.step = (ms, on, mixing) => step.call(r.tank, ms, { ...on, acid: 0 }, mixing);
  });
  const many = () => {};
  many.start = [{ alkalinity: 0.0035, carbonate: 0.004 }, { ...PLAN, maxDoses: 4 }];
  await stops('too many doses', /not enough/, many);
  const narrow = (r) => (r.targets = { ec: [1.2, 1.8], ph: [6.55, 6.6] });
  narrow.start = [{ alkalinity: 0.0008, litres: 40 }];
  await stops('past the other end of the range', /other end/, narrow);
});

test('the amount for 24 hours is never exceeded, whatever the clock says', () => {
  const rig = new Rig({ alkalinity: 0.0035, carbonate: 0.004 }, { ...PLAN, maxDoses: 50, acid: pump('acid', 5, 20, 0.5) });
  rig.run(17 * HOUR);
  const { acid } = rig.tank.given;
  assert.ok(acid <= 20 && acid > 5, String(acid));
  assert.match(rig.status.text, /for 24 hours is used up. Dosing can go on in about \d+ hours/);
  rig.run(5 * HOUR); // over midnight
  assert.equal(rig.tank.given.acid, acid);
  rig.run(8 * HOUR);
  assert.ok(rig.tank.given.acid > acid && rig.tank.given.acid <= 40, String(rig.tank.given.acid));
});

test('a hub that dies in the middle of a dose: the limits end it, and the most possible is counted', () => {
  const rig = new Rig({ ec: 1 });
  rig.until('dosing');
  rig.run(3000);
  rig.doing.feed_a = 0; // the controller has switched it off by then
  rig.reports = {};
  rig.t += 30 * MIN;
  rig.tick(0, { restarted: true });
  assert.equal(rig.state.phase, 'stopped');
  assert.ok(rig.used.feed_a >= 60);
  assert.match(rig.status.text, /restarted/);
});

test('a break during a dose or a run by hand counts the most that the limits allow, once', () => {
  for (const byHand of [false, true]) {
    const rig = new Rig({ ec: 1 });
    rig.until('dosing');
    if (byHand) rig.state = { ...newDosing(), plan: rig.state.plan, other: { feed_a: { ms: 3000, alone: 0, grace: 15_000, quiet: 0, silent: 0, seen: true } }, used: gave({ feed_a: 3 }) };
    rig.doing.feed_a = 1;
    const r = decide(PLAN, rig.state, { ...input(rig), elapsed: 2 * HOUR, byHand: { feed_a: byHand } }), used = usedOf(PLAN, r.state).feed_a;
    assert.ok(used >= 65 && used <= 75, `${byHand}: ${used}`);
  }
});

test('a pump that a sleep cut off gets its "off" only now, so it does not run on yet', () => {
  const rig = new Rig({ ec: 1 });
  rig.until('dosing');
  const plan = { ...PLAN, feeds: PLAN.feeds.map((p) => ({ ...p, dailyMl: p.doseMl })) }; // the most that is counted is over the amount for the day
  const at = { ...rig.state, plan: JSON.stringify(plan) }, on = { ...input(rig), readings: { ...input(rig).readings, feed_a: { v: 1, age: 0 } } };
  let r = decide(plan, at, { ...on, elapsed: 2 * MIN });
  assert.deepEqual([r.state.phase, r.status.loose], ['stopped', []]);
  for (let i = 0; i < 14; i++) r = decide(plan, r.state, on);
  assert.deepEqual(r.status.loose, []);
  for (let i = 0; i < 20; i++) r = decide(plan, r.state, on);
  assert.deepEqual(r.status.loose, ['feed_a'], 'and if it goes on, it does');
});

test('a pump run by hand uses up the day and needs mixing time', () => {
  const rig = new Rig({ alkalinity: 0.0003 });
  rig.run(5 * MIN);
  rig.byHand = { base: 1 };
  const hand = { byHand: { base: true } };
  for (let i = 0; i < 8; i++) rig.tick(1000, hand);
  rig.byHand = {};
  for (let i = 0; i < 6; i++) rig.tick(1000);
  assert.equal(rig.state.phase, 'mixing');
  assert.ok(rig.used.base >= rig.tank.given.base && rig.tank.given.base >= 4);
  assert.equal(rig.events.filter((e) => e.type === 'by_hand').length, 1);
  rig.targets = { ...TARGETS, ph: [4.5, 5] }; // now acid would be wanted
  rig.run(3 * HOUR);
  assert.equal(rig.ran.acid, undefined, 'not so soon after base');
});

test('only what was watched counts as mixed or measured', async (t) => {
  await t.test('mixing', () => {
    const rig = new Rig({ ec: 1 });
    rig.until('dosing');
    rig.until('mixing');
    rig.run(10_000);
    rig.t += 2 * HOUR; // the computer slept
    rig.tick(0);
    const r = decide(PLAN, rig.state, { ...input(rig), elapsed: 2 * HOUR });
    assert.equal(r.state.phase, 'mixing');
    assert.ok(r.state.mixLeft > 580_000, String(r.state.mixLeft));
  });
  await t.test('a mixer that stands still', () => {
    const rig = new Rig({ ec: 1 });
    rig.until('mixing');
    rig.mixer = 0;
    rig.run(2 * HOUR);
    assert.equal(rig.state.phase, 'mixing');
    assert.ok(rig.state.mixLeft > 520_000);
  });
  await t.test('measuring', () => {
    const rig = new Rig(HARD);
    rig.run(2000);
    const r = decide(PLAN, rig.state, { ...input(rig), elapsed: 61_000 });
    assert.equal(r.state.phase, 'idle');
  });
  await t.test('one report seen again and again', () => {
    const plan = { ...PLAN, steadySec: 30 }, rig = new Rig(HARD, plan);
    rig.run(2000);
    let { state } = rig;
    for (let i = 1; i < 60; i++) state = decide(plan, state, input(rig, { age: i * 1000 })).state;
    assert.equal(state.phase, 'idle');
    assert.ok(state.steady.ms < 5000);
  });
  await t.test('a round of nutrients is not finished after a long break', () => {
    const rig = new Rig({ ec: 1 });
    rig.until('mixing');
    rig.t += DAY;
    rig.tick(0);
    const { state } = decide(PLAN, rig.state, { ...input(rig), elapsed: DAY });
    assert.equal(state.aim.next, 0);
    assert.equal(state.aim.check, true);
  });
});

test('a round of nutrients ends when the targets go or the EC is high', () => {
  for (const spoil of [(r) => (r.targets = null), (r) => (r.tank.ec = 3)]) {
    const rig = new Rig({ ec: 1 });
    rig.until('mixing');
    spoil(rig);
    rig.run(3 * HOUR);
    assert.equal(rig.tank.given.feed_b, 0, rig.status.text);
  }
});

test('a damaged state, or a time that is not one, stops everything and frees nothing', async (t) => {
  const good = () => {
    const rig = new Rig(HARD);
    rig.run(5 * MIN);
    return rig;
  };
  const states = {
    nothing: () => undefined, null: () => null, 'an empty one': () => ({}), text: () => 'x',
    'no waiting times': (s) => delete s.since && s, 'half of them': (s) => ({ ...s, since: {} }),
    'an amount that is text': (s) => ({ ...s, used: gave({ acid: 'x' }) }), 'an amount that is empty': (s) => ({ ...s, used: gave({ acid: null }) }), 'an amount without an age': (s) => ({ ...s, used: [{ ...gave({ acid: 1 })[0], age: undefined }] }),
    'dosing without a dose': (s) => ({ ...s, phase: 'dosing', dose: null }), 'an unknown phase': (s) => ({ ...s, phase: 'x' }),
    'no mixing time': (s) => ({ ...s, mixLeft: null }), 'a plan that is not one': (s) => ({ ...s, plan: '{}' }), 'half an aim': (s) => ({ ...s, aim: { what: 'acid' } }), 'half a measurement': (s) => ({ ...s, steady: { ms: 1e9 } }),
  };
  for (const [name, spoil] of Object.entries(states)) {
    await t.test(name, () => {
      const rig = good();
      const r = decide(PLAN, spoil(structuredClone(rig.state)), { ...input(rig), resume: true });
      assert.ok(Object.entries(usedOf(PLAN, r.state)).every(([k, ml]) => ml >= pumpsOf(PLAN).find((p) => p.output === k).dailyMl));
      assert.deepEqual([r.state.phase, r.state.since], ['stopped', { acid: 1000, base: 1000 }]);
      assert.deepEqual(Object.values(r.outputs), [0, 0, 0, 0]);
    });
  }
  for (const elapsed of [NaN, undefined, null, -1, Infinity, '5']) {
    await t.test(`elapsed ${elapsed}`, () => {
      const rig = new Rig(HARD);
      rig.until('dosing');
      rig.run(3000);
      const r = decide(PLAN, rig.state, { ...input(rig), elapsed });
      assert.equal(r.state.phase, 'stopped');
      assert.equal(r.outputs.acid, 0);
      assert.ok(usedOf(PLAN, r.state).acid >= 20 && r.state.since.acid === 0);
    });
  }
});

test('a plan that changes in the middle of something', async (t) => {
  const { acid, ...noAcid } = PLAN;
  const swapped = { ...PLAN, feeds: [PLAN.feeds[1], PLAN.feeds[0]] };
  await t.test('the running pump is taken out', () => {
    const rig = new Rig(HARD);
    rig.until('dosing');
    rig.run(3000);
    rig.plan = noAcid;
    rig.tick();
    assert.equal(rig.state.phase, 'stopped');
    assert.equal(rig.doing.acid, 0, 'still told to be off');
    assert.ok(usedOf(PLAN, rig.state).acid >= 20);
  });
  for (const [name, plan] of [['one pump less', { ...PLAN, feeds: [PLAN.feeds[0]] }], ['another order', swapped]]) {
    await t.test(name, () => {
      const rig = new Rig({ ec: 1 });
      rig.until('mixing');
      rig.run(5 * MIN);
      rig.plan = plan;
      rig.tick();
      assert.equal(rig.state.aim, null);
      assert.ok(rig.state.mixLeft > 590_000);
      rig.until('dosing');
      assert.equal(rig.state.dose.output, plan.feeds[0].output);
    });
  }
  await t.test('acid is taken out between two doses', () => {
    const rig = new Rig(HARD);
    rig.until('mixing');
    rig.plan = noAcid;
    rig.run(HOUR);
    assert.match(rig.status.text, /no pump for pH down/);
  });
});

test('a lost link: at least as much is counted as really came out', async (t) => {
  for (const after of [0, 1000, 2000, 3000, 4000]) {
    await t.test(`${after / 1000} s into the dose`, () => {
      const rig = new Rig(HARD);
      rig.until('dosing');
      if (after) rig.run(after);
      rig.lost = true;
      rig.run(3 * MIN);
      assert.equal(rig.state.phase, 'stopped', rig.status.text);
      assert.ok(rig.used.acid >= rig.tank.given.acid, `${rig.used.acid} counted, ${rig.tank.given.acid} given`);
      assert.ok(rig.tank.given.acid > 5);
    });
  }
  await t.test('the hub is gone too', () => {
    const rig = new Rig(HARD);
    rig.until('dosing');
    rig.run(1000);
    rig.tank.given.acid += 21; // until the controller ends it
    rig.tick(1000, { restarted: true });
    assert.ok(rig.used.acid >= rig.tank.given.acid);
  });
});

test('two concentrates never run together, also not by hand', () => {
  const rig = new Rig({ ec: 1 });
  rig.until('dosing');
  rig.run(3000);
  rig.byHand = { feed_b: 1 };
  rig.tick(1000, { byHand: { feed_b: true } });
  assert.equal(rig.doing.feed_a, 0);
  for (let i = 0; i < 10; i++) rig.tick(1000, { byHand: { feed_b: true } });
  rig.byHand = {};
  rig.run(MIN);
  assert.equal(rig.state.phase, 'mixing');
  assert.match(rig.doses[0].how, /feed_b/);
});

test('a pump that was switched on by hand counts from then on, also without a report', () => {
  const rig = new Rig(HARD);
  rig.run(58_000);
  rig.silent.add('base');
  delete rig.reports.base;
  rig.byHand = { base: 1 };
  for (let i = 0; i < 10; i++) rig.tick(1000, { byHand: { base: true } });
  rig.lost = false;
  rig.byHand = {};
  rig.run(2 * MIN);
  assert.ok(rig.used.base >= 10);
  assert.equal(rig.state.phase, 'mixing');
  rig.run(3 * HOUR);
  assert.equal(rig.ran.acid, undefined, 'not so soon after base');
});

test('doses that are cut short are checked like whole ones', () => {
  const rig = new Rig({ ...HARD });
  rig.tank.fault.frozen = { ph: 7.5, ec: 1.4 };
  rig.run(12 * HOUR, () => {
    rig.mixer = rig.state.phase === 'dosing' && rig.state.dose.told > 3000 ? 0 : 1;
    return rig.state.phase !== 'stopped';
  });
  assert.match(rig.status.text, /cut short/);
  assert.equal(rig.doses.length, 2);
});

test('a first concentrate that never gets through does not go in again and again', () => {
  const rig = new Rig({ ec: 1 });
  rig.run(12 * HOUR, () => {
    rig.mixer = rig.state.phase === 'dosing' && rig.state.dose.role === 'feed' && rig.state.dose.told > 15_000 ? 0 : 1;
    return rig.state.phase !== 'stopped';
  });
  assert.match(rig.status.text, /cut short/);
  assert.ok(rig.tank.given.feed_a <= 40, String(rig.tank.given.feed_a));
});

/** A controller that talks to the hub only now and then: it reports first, then takes its commands. */
class Slow extends Rig {
  constructor(tank, plan, everySec, missed = 0) {
    super(tank, plan);
    Object.assign(this, { every: everySec * 1000, missed, got: {}, onSince: {} });
    const { step } = this.tank;
    this.tank.step = (ms, on, mixing) => {
      this.wish = on;
      return step.call(this.tank, ms, this.got, mixing);
    };
  }
  tick(ms = 1000, extra) {
    this.lost = true; // no reports by themselves
    const r = super.tick(ms, extra);
    if (this.t % this.every === 0 && !(this.state.phase === 'dosing' && this.state.dose.told > this.every && this.missed-- > 0)) {
      for (const [k, v] of Object.entries({ ...this.tank.read(), level: this.level, mixer: this.mixer, ...this.doing })) this.reports[k] = { v: Number(v), t: this.t };
      this.got = Object.fromEntries(Object.keys(this.doing).map((k) => [k, this.state.phase === 'dosing' && this.state.dose.output === k ? 1 : 0]));
    }
    for (const k of Object.keys(this.got)) {
      if (this.got[k]) this.onSince[k] ??= this.t;
      else delete this.onSince[k];
      if (this.t - this.onSince[k] >= LIMITS[k].maxOnSec * 1000) this.got[k] = 0;
    }
    return r;
  }
}
test('reports that come every 2, 3 or 5 seconds: no false stop, and never too little is counted', async (t) => {
  for (const every of [2, 3, 5]) {
    await t.test(`${every} s`, () => {
      for (const tank of [{ ec: 1 }, HARD]) {
        const rig = new Slow(tank, PLAN, every);
        rig.run(12 * HOUR);
        assert.ok(rig.doses.length > 1, rig.status.text);
        // Counting is on the safe side, so the day can be used up during the last dose.
        for (const [i, d] of rig.doses.entries()) assert.ok(d.how === 'complete' || (i === rig.doses.length - 1 && /for today is used up/.test(d.how)), d.how);
        assert.notEqual(rig.state.phase, 'stopped', rig.status.text);
        for (const [k, ml] of Object.entries(rig.tank.given)) assert.ok((rig.used[k] || 0) >= ml, `${k}: ${rig.used[k]} counted, ${ml} given`);
        assert.ok(Math.abs(rig.tank.given.feed_a - rig.tank.given.feed_b) <= 10);
      }
    });
  }
  await t.test('missed at the start of a dose', () => {
    const rig = new Slow({ ec: 1 }, PLAN, 2, 4);
    rig.run(HOUR);
    for (const [k, ml] of Object.entries(rig.tank.given)) assert.ok((rig.used[k] || 0) >= ml, `${k}: ${rig.used[k]} counted, ${ml} given`);
  });
});

test('ages with fractions do not make one old report look new', () => {
  const rig = new Rig(HARD);
  rig.run(2000);
  let { state } = rig;
  for (let i = 1; i < 60; i++) state = decide(PLAN, state, { ...input(rig, { age: i * 1000 }), elapsed: 1000.4 }).state;
  assert.ok(state.steady.ms < 6000, String(state.steady.ms));
});

test('priming a pump by hand is no fault, a hand run whose end is lost is counted', () => {
  const rig = new Rig({ alkalinity: 0.0003 });
  for (let i = 0; i < 20; i++) {
    rig.byHand = { base: 1 };
    for (let k = 0; k < 3; k++) rig.tick(1000, { byHand: { base: true } });
    rig.tick(); // the "off" comes a little late
    rig.tick();
    rig.byHand = {};
    rig.run(5000);
  }
  assert.equal(rig.state.phase, 'mixing', rig.status.text);
  assert.ok(rig.used.base >= rig.tank.given.base);

  const lost = new Rig({ alkalinity: 0.0003 });
  lost.run(10_000);
  lost.byHand = { base: 1 };
  for (let k = 0; k < 4; k++) {
    lost.lost = true;
    lost.tick(1000, { byHand: { base: true } });
  }
  lost.run(16_000);
  lost.byHand = {};
  lost.run(MIN);
  assert.ok(lost.used.base >= lost.tank.given.base, `${lost.used.base} counted, ${lost.tank.given.base} given`);
});

test('after a longer pause, nothing is compared with the water from before', () => {
  for (const pause of ['on', 'stop']) {
    const rig = new Rig({ ec: 1 });
    rig.until('dosing');
    rig.until('mixing');
    rig[pause] = pause === 'stop';
    rig.run(HOUR);
    assert.equal(rig.state.aim, null);
    rig.tank.ec = 2.4; // other water
    rig[pause] = pause !== 'stop';
    rig.run(HOUR);
    assert.notEqual(rig.state.phase, 'stopped', rig.status.text);
  }
});

test('short bursts that nobody asked for are noticed once they pass the amount for a day', () => {
  const rig = new Rig({ alkalinity: 0.0003, litres: 1000 });
  rig.run(DAY - 7 * HOUR, () => {
    rig.byHand = { base: rig.t % MIN < 4000 ? 1 : 0 };
    return rig.state.phase !== 'stopped';
  });
  assert.equal(rig.state.phase, 'stopped');
  assert.ok(rig.tank.given.base < 80, String(rig.tank.given.base));
});

test('a liquid that moves to another output does not get a second amount for the day', () => {
  const rig = new Rig(HARD);
  rig.state = { ...rig.state, plan: JSON.stringify(PLAN), used: gave({ acid: 58 }) };
  const moved = { ...PLAN, acid: { ...PLAN.acid, output: 'base' }, base: { ...PLAN.base, output: 'acid' } };
  assert.equal(usedOf(moved, decide(moved, rig.state, input(rig)).state).base, 58);
});

test('each protection by itself, without the limits behind it', async (t) => {
  // One second before a dose that would begin.
  const rig = new Rig(HARD);
  rig.run(5000);
  const ready = { ...rig.state, steady: { ph: [7.3, 7.3], ec: [1.4, 1.4], ages: [0, 0], wait: 0, ms: 59_000 } };
  const go = (change = {}, state = ready) => {
    const i = input(rig);
    i.readings.ph.v = 7.3;
    i.readings.ec.v = 1.4;
    Object.assign(i.readings, change.readings);
    return decide(PLAN, state, { ...i, ...change, readings: i.readings });
  };
  assert.equal(go().state.phase, 'dosing', 'it would begin');
  const holds = {
    'the mixer is off': { readings: { mixer: { v: 0, age: 0 } } }, 'the mixer said so long ago': { readings: { mixer: { v: 1, age: 61_000 } } },
    'an old reading': { readings: { ph: { v: 7.3, age: 61_000 } } }, 'a probe that is not usable': { usable: { ph: { ok: false }, ec: { ok: true } } },
    stop: { stop: true }, off: { on: false }, blocked: { blocked: { acid: 'x' } }, 'another pump runs': { readings: { feed_a: { v: 1, age: 0 } } }, 'by hand': { byHand: { feed_a: true } },
  };
  for (const [name, change] of Object.entries(holds)) await t.test(name, () => assert.notEqual(go(change).state.phase, 'dosing'));

  const running = go().state;
  for (const [name, change] of Object.entries(holds)) await t.test(`during a dose: ${name}`, () => assert.equal(Object.values(go(change, running).outputs).some(Boolean), false));

  await t.test('waiting starts the measurement again', () => assert.equal(go({ stop: true }).state.steady, null));
  await t.test('the second concentrate has its own amount and its own limits', () => {
    const between = { ...ready, steady: null, aim: { what: 'ec', range: [1.2, 1.8], doses: 1, first: 0, next: 1, before: { ph: 6, ec: 1.3 }, check: false, flat: 0, flatFrom: 1.3, cuts: 0 } };
    assert.equal(go({}, between).state.dose.output, 'feed_b');
    assert.equal(go({ blocked: { feed_b: 'x' } }, between).state.phase, 'idle');
    assert.equal(go({}, { ...between, used: gave({ feed_b: 390 }) }).state.phase, 'idle');
    const damaged = go({}, { ...between, aim: { ...between.aim, next: 7 } });
    assert.equal(damaged.state.phase, 'stopped');
  });
  await t.test('a pump that stops in the middle', () => {
    let s = go({ readings: { acid: { v: 1, age: 0 } } }, running).state;
    s = go({ readings: { acid: { v: 0, age: 0 } } }, s).state;
    assert.match(s.why, /in the middle/);
  });
  await t.test('no report at all counts as running', () => {
    let s = running;
    for (let i = 0; i < 4; i++) s = go({ readings: { acid: undefined } }, s).state;
    assert.equal(usedOf(PLAN, s).acid, 2);
  });
});

test('a relay that chatters is noticed', () => {
  const rig = new Rig({ alkalinity: 0.0003 });
  rig.run(HOUR, () => {
    rig.byHand = { base: Math.floor(rig.t / 6000) % 2 };
  });
  assert.equal(rig.state.phase, 'stopped');
  assert.ok(rig.events.find((e) => e.type === 'stopped').t < 2 * MIN);
});

test('continuing after a stop starts with mixing', () => {
  const rig = new Rig({ ...HARD });
  rig.tank.fault.stuck = 'base';
  rig.until('stopped');
  rig.tank.fault = {};
  rig.run(10_000);
  rig.tick(1000, { resume: true });
  assert.equal(rig.state.phase, 'mixing');
  assert.ok(rig.state.mixLeft >= 595_000);
});

test('thousands of random situations never break the rules', () => {
  let seed = 7;
  const random = () => ((seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647);
  for (let round = 0; round < 20; round++) {
    const rig = new Rig({ alkalinity: 0.0001 + random() * 0.003, carbonate: 0.0012 + random() * 0.002, ec: random() * 3, litres: 30 + random() * 200 });
    const lastRun = {};
    rig.run(10 * HOUR, () => {
      if (random() < 0.0005) rig.mixer = 1 - rig.mixer;
      if (random() < 0.0002) rig.level = random() * 100;
      if (random() < 0.0002) rig.stop = !rig.stop;
      if (random() < 0.0002) rig.tank.fault = [{}, { phOff: random() * 4 - 2 }, { empty: 'acid' }, { frozen: { ph: random() * 14, ec: random() * 5 } }][Math.floor(random() * 4)];
      if (random() < 0.0003 && rig.state.phase === 'stopped') rig.tick(1000, { resume: true });
      const { doing } = rig, on = Object.keys(doing).filter((k) => doing[k]);
      assert.ok(on.length <= 1, on.join());
      for (const k of on) {
        for (const other of Object.keys(lastRun)) {
          if (other === k) continue;
          const gap = rig.t - lastRun[other], pair = [k, other].sort().join();
          assert.ok(gap >= (pair === 'acid,base' ? 14_400_000 : 600_000), `${other}, then ${k} after ${gap / 1000} s`);
        }
        lastRun[k] = rig.t;
      }
      if (!on.length || !(rig.stop || !rig.mixer)) rig.wrong = 0;
      else assert.ok((rig.wrong = (rig.wrong || 0) + 1) <= 4, 'a pump runs on although it must not');
    });
    for (const [k, p] of [['acid', PLAN.acid], ['base', PLAN.base], ['feed_a', PLAN.feeds[0]], ['feed_b', PLAN.feeds[1]]]) assert.ok(rig.tank.given[k] <= p.dailyMl, `${k}: ${rig.tank.given[k]}`);
  }
});

test('a plan without the limits it needs is refused', async (t) => {
  checkPlan(PLAN, CHANNELS, LIMITS);
  const cases = {
    'an unknown setting': [(p) => (p.speed = 1), /no setting/],
    'a missing setting': [(p) => delete p.mixSec, /missing/],
    'the wrong version': [(p) => (p.version = 2), /version/],
    'no pump': [(p) => { delete p.acid; delete p.base; p.feeds = []; }, /no dosing pump/],
    'a role of its own': [(p) => (p.acid.role = 'feed'), /no setting/],
    'an index of its own': [(p) => (p.feeds[0].index = 3), /no setting/],
    'far too much acid at once': [(p) => (p.acid = { output: 'acid', mlPerSec: 100, doseMl: 5000, dailyMl: 50_000 }), /one dose must be a number from 0.1 to 20 mL, for the 100 litres/],
    'far too much acid a day': [(p) => (p.acid.dailyMl = 500), /most in 24 hours must be .* to 200 mL/],
    'a dose that takes too long': [(p) => (p.feeds[0].mlPerSec = 0.1), /at most 120 s/],
    'no size of the tank': [(p) => delete p.litres, /missing/],
    'a level condition that does nothing': [(_p, l) => (l.acid.interlocks[1].at = 0), /at least 10/],
    'a level condition without a value': [(_p, l) => delete l.acid.interlocks[1].at, /at least 10/],
    'one pump for two liquids': [(p) => (p.base.output = 'acid'), /used twice/],
    'the mixer as a dosing pump': [(p) => (p.acid.output = 'mixer'), /used twice/],
    'a sensor as a pump': [(p) => (p.acid.output = 'ph'), /not an on\/off output/],
    'one sensor for two things': [(p) => (p.sensors.ec = 'ph'), /sensor each/],
    'a dose that is too short': [(p) => (p.acid.mlPerSec = 1), /at least 10 s/],
    'mixing for a moment only': [(p) => (p.mixSec = 10), /mix after a dose must be a number from 2 to 120 minutes/],
    'not a number': [(p) => (p.acid.doseMl = NaN), /one dose must be a number/],
    'no pump description': [(p) => (p.feeds[0] = null), /missing/],
    'acid that is null': [(p) => (p.acid = null), /missing/],
    'no limits': [(_p, l) => delete l.acid, /longest run from/],
    'a limit that is too long': [(_p, l) => (l.acid.maxOnSec = 600), /longest run from/],
    'a limit that cuts every dose': [(_p, l) => (l.acid.maxOnSec = 7), /longest run from/],
    'no daily limit': [(_p, l) => delete l.acid.maxDailySec, /running in one day/],
    'a loose daily limit': [(_p, l) => (l.acid.maxDailySec = 5000), /running in one day/],
    'a safe value of on': [(_p, l) => (l.acid.safe = 1), /safe value/],
    'a short break': [(_p, l) => (l.acid.restSec = 5), /break/],
    'no condition for the mixer': [(_p, l) => l.acid.interlocks.shift(), /while "mixer" is off/],
    'no condition for the level': [(_p, l) => l.acid.interlocks.pop(), /below a value/],
  };
  for (const [name, [spoil, reason]] of Object.entries(cases)) {
    await t.test(name, () => {
      const plan = structuredClone(PLAN), limits = structuredClone(LIMITS);
      spoil(plan, limits);
      assert.throws(() => checkPlan(plan, CHANNELS, limits), (e) => e instanceof PlanError && reason.test(e.message));
    });
  }
});

test('a hub restart during a run by hand counts the most that the limits allow', () => {
  const rig = new Rig({ alkalinity: 0.0003 });
  rig.run(5 * MIN);
  rig.byHand = { base: 1 };
  for (let i = 0; i < 3; i++) rig.tick(1000, { byHand: { base: true } });
  rig.byHand = {};
  rig.reports = {};
  rig.tick(1000, { restarted: true });
  assert.equal(rig.state.phase, 'mixing');
  assert.ok(rig.used.base >= 12.5, String(rig.used.base)); // 25 s of maxOnSec
  assert.ok(rig.state.since.base <= 1000);
});

test('a short run by hand is not over because of a report from before it began', () => {
  const rig = new Rig(HARD);
  rig.run(5 * MIN);
  const go = (s, more) => decide(PLAN, s, { ...input(rig), ...more }).state;
  const zero = (age) => ({ readings: { ...input(rig).readings, base: { v: 0, age } } });
  let s = go(rig.state, { byHand: { base: true } });
  for (let i = 0; i < 4; i++) s = go(s, zero(i * 1000 + 500)); // the report of the request that brought the command
  assert.ok(s.other.base.ms > 4000, JSON.stringify(s.other));
  for (let i = 0; i < 4; i++) s = go(s, zero(0));
  assert.equal(s.other.base?.ms ?? 0, 0, 'a later one counts');
});

test('a liquid that was out of the plan for a while keeps what it used today', () => {
  const rig = new Rig(HARD);
  rig.run(5000);
  const s = { ...rig.state, used: gave({ acid: 60 }) };
  const { acid, ...without } = PLAN;
  const gone = decide(without, s, input(rig)).state;
  const later = { ...PLAN, acid: { ...acid, output: 'acid2' } };
  assert.equal(usedOf(later, decide(later, gone, input(rig)).state).acid2, 60);
});

test('only a pause with dosing off starts the correction again', () => {
  const rig = new Rig({ ec: 1 });
  rig.until('mixing');
  const { aim } = rig.state;
  rig.mixer = 0;
  rig.run(20 * MIN);
  assert.deepEqual(rig.state.aim, aim, 'the mixer may be on a timer');
  rig.on = false;
  rig.run(20 * MIN);
  assert.equal(rig.state.aim, null);
});


test('a pump may run on for a moment after a run by hand', () => {
  const rig = new Rig(HARD);
  rig.run(5 * MIN);
  let s = decide(PLAN, rig.state, { ...input(rig), byHand: { base: true } }).state;
  const on = { ...input(rig), readings: { ...input(rig).readings, base: { v: 1, age: 0 } } };
  for (let i = 0; i < 14; i++) s = decide(PLAN, s, on).state;
  assert.equal(s.other.base.alone, 0);
  for (let i = 0; i < 20; i++) s = decide(PLAN, s, on).state;
  assert.equal(s.phase, 'stopped');
});

test('time in which the hub was off makes no room for more', () => {
  const rig = new Rig();
  rig.run(20 * MIN);
  const inp = input(rig), at = { ...rig.state, used: gave({ acid: 60, feed_a: 100 }) };
  const go = (state, more) => decide(PLAN, state, { ...inp, ...more }).state, acid = (s) => usedOf(PLAN, s).acid;
  let s = at;
  // The clock jumps, by any amount and either way, the hub was off, and Continue is pressed.
  for (const now of [inp.now + DAY, inp.now - 3 * DAY, inp.now + 400 * DAY, inp.now]) for (const more of [{}, { restarted: true, elapsed: 0 }, { resume: true }]) s = go(s, { now, ...more });
  assert.equal(acid(s), 60);
  for (let h = 0; h < 23; h++) s = go(s, { elapsed: HOUR });
  assert.equal(acid(s), 60);
  assert.equal(acid(go(s, { elapsed: HOUR })), 0);
});

test('a hub that is off every night still doses every day', () => {
  const rig = new Rig({ alkalinity: 0.0035, carbonate: 0.004 }, { ...PLAN, maxDoses: 50, acid: pump('acid', 5, 20, 0.5) });
  const given = [];
  for (let day = 0; day < 6; day++) {
    rig.tick(1000, { restarted: true });
    rig.run(16 * HOUR);
    given.push(rig.tank.given.acid);
    rig.t += 8 * HOUR;
    rig.reports = {};
  }
  assert.ok(given[5] >= 60 && given[5] <= 6 * 20, `${given}, ${rig.status.text}`);
});

test('amounts are kept in few pieces, and none of them is let go too early', () => {
  const rig = new Rig();
  rig.run(20 * MIN);
  let s = rig.state;
  const hand = { ...input(rig), byHand: { base: true } };
  for (let i = 0; i < 30 * 60; i++) { // by hand for one second in every minute, for 30 hours
    s = decide(PLAN, s, hand).state;
    s = decide(PLAN, s, { ...hand, byHand: {}, elapsed: 59_000 }).state;
  }
  assert.ok(s.used.length <= 50, String(s.used.length));
  assert.ok(usedOf(PLAN, s).base >= 24 * 60 * 0.5, String(usedOf(PLAN, s).base));
});

test('the owner ends a dose with the switch of the pump, and it is no fault', () => {
  const rig = new Rig({ alkalinity: 0.0009 });
  for (let i = 0; i < 3; i++) {
    rig.until('dosing');
    assert.equal(rig.status.next, 'acid', 'the only one that is called for');
    rig.run(4000);
    const off = () => rig.tick(1000, { blocked: { acid: BY_OWNER } });
    off();
    assert.equal(rig.doing.acid, 0);
    for (let k = 0; k < 10; k++) off();
    const dose = rig.doses.at(-1);
    assert.deepEqual([rig.state.phase, dose.how, dose.most], ['mixing', BY_OWNER, false]);
    assert.ok(dose.ml < 5 && rig.used.acid >= rig.tank.given.acid, `${dose.ml}`);
  }
});

test('an emergency stop ends a dose at once, and the log has at least what went in', () => {
  const rig = new Rig({ alkalinity: 0.0009 });
  rig.until('dosing');
  rig.run(4000);
  rig.stop = true;
  rig.tick();
  assert.equal(rig.doing.acid, 0);
  rig.run(10_000);
  assert.ok(rig.doses[0].how === 'emergency stop' && rig.doses[0].ml >= rig.tank.given.acid && rig.doses[0].ml < 5);
});

test('a mixer on a timer: nutrient B follows A, and what does not work is still noticed', () => {
  for (const [on, off] of [[11, 15], [15, 15], [5, 11], [30, 30]]) {
    const rig = new Rig({ ec: 0.9 });
    const timer = () => { rig.mixer = rig.t % ((on + off) * MIN) < on * MIN ? 1 : 0; };
    rig.run(17 * HOUR, timer);
    const { feed_a: a, feed_b: b } = rig.tank.given;
    assert.ok(rig.state.phase === 'stopped' || (a > 0 && Math.abs(a - b) <= 25), `${on}/${off}: A ${a}, B ${b}, ${rig.status.text}`);
  }
  for (const [on, off] of [[15, 15], [30, 30]]) {
    const rig = new Rig({ alkalinity: 0.0009 });
    rig.tank.fault.empty = 'acid';
    rig.run(20 * HOUR, () => { rig.mixer = rig.t % ((on + off) * MIN) < on * MIN ? 1 : 0; });
    assert.equal(rig.state.phase, 'stopped');
    assert.match(rig.status.text, /changed almost nothing|cut short/);
  }
  const small = new Rig({ alkalinity: 0.0009, litres: 6 });
  small.run(20 * HOUR, () => { small.mixer = small.t % (39 * MIN) < 12 * MIN ? 1 : 0; });
  assert.deepEqual([small.state.phase, small.doses.length], ['stopped', 1]);
});


test('a nutrient that changes its place and its output does not get a second amount', () => {
  const rig = new Rig();
  rig.run(20 * MIN);
  const [a, b] = PLAN.feeds, c = pump('feed_c', 20, 400);
  const go = (feeds, state) => decide({ ...PLAN, feeds }, state, input(rig)).state, used = (feeds, state) => usedOf({ ...PLAN, feeds }, state);
  let s = { ...rig.state, used: gave({ feed_a: 400, feed_b: 100 }) };
  assert.deepEqual([used([a, b], s).feed_a, used([a, b], s).feed_b], [400, 100], 'no change');
  s = go([b, c], go([b], s));
  assert.ok(used([b, c], s).feed_c >= 400 && used([b, c], s).feed_b >= 400);
  s = go([a, b], s);
  assert.deepEqual([used([a, b], s).feed_a, used([a, b], s).feed_b], [400, 400], 'the bottles may have changed places');
  // Some of each before and after a change adds up.
  s = go([b, c], { ...rig.state, feeds: 2, plan: JSON.stringify({ ...PLAN, feeds: [b, c] }), used: [...gave({ feed_a: 100 }), ...gave({ feed_b: 30 }, { feeds: 2 })] });
  assert.deepEqual([used([b, c], s).feed_b, used([b, c], s).feed_c], [130, 100]);
});

test('a run by hand is still counted when its pump leaves the plan', () => {
  const rig = new Rig();
  rig.run(20 * MIN);
  const hand = { ...input(rig), byHand: { acid: true } }, moved = { ...PLAN, acid: { ...PLAN.acid, output: 'acid2' } };
  let s = rig.state;
  for (let i = 0; i < 3; i++) s = decide(PLAN, s, hand).state;
  s = decide(moved, s, hand).state;
  assert.ok(usedOf(moved, s).acid2 >= 12.5, String(usedOf(moved, s).acid2)); // 25 s of maxOnSec
  assert.ok(s.since.acid <= 1000);
});

test('with two nutrients used up, the status names the later time', () => {
  const rig = new Rig({ ec: 1 });
  rig.run(59_000);
  const at = { ...rig.state, used: [...gave({ feed_a: 400 }, { age: 22 * HOUR }), ...gave({ feed_b: 400 }, { age: 14 * HOUR })] };
  let r = { state: at };
  for (let i = 0; i < 70; i++) r = decide(PLAN, r.state, input(rig));
  assert.match(r.status.text, /in about 10 hours/);
});

test('rounds that end after their first dose do not leave out the second nutrient', () => {
  const ends = {
    'a restart': (rig) => { rig.tick(1000, { restarted: true }); },
    'switched off for a while': (rig) => { rig.on = false; rig.run(11 * MIN); rig.on = true; },
  };
  for (const [name, end] of Object.entries(ends)) {
    const rig = new Rig({ ec: 0.4 }, { ...PLAN, maxDoses: 50 });
    let doses = 0;
    rig.run(14 * HOUR, () => {
      if (rig.doses.length > doses) {
        doses = rig.doses.length;
        end(rig);
      }
      return rig.state.phase !== 'stopped';
    });
    const { feed_a: a, feed_b: b } = rig.tank.given;
    assert.ok(a > 60 && Math.abs(a - b) <= 25, `${name}: A ${a}, B ${b}, ${rig.status.text}`);
  }
});

test('what only the owner can end: known at once, and due after a day of the same', () => {
  const FINE = { ph: [5.5, 7.5], ec: [1.2, 1.8] }, r = new Rig({ ec: 1.6 });
  r.targets = FINE;
  const leap = (ms) => { for (const k of Object.keys(r.reports)) r.reports[k].t += ms - 1000; r.tick(ms); r.run(3 * MIN); }; // a long time, in one look
  const steps = (hours) => { for (let i = 0; i < hours * 120; i++) { for (const k of Object.keys(r.reports)) r.reports[k].t = r.t + 29_000; r.tick(30_000); } };
  r.run(5 * MIN);
  assert.equal(r.state.needs, undefined, 'all is well');
  // A calibration.
  r.calibrated = { ph: START - 400 * DAY, ec: START };
  r.run(MIN);
  assert.match(r.state.needs['calibration-ph'].text, /^The pH probe was calibrated too long ago\. Nothing is dosed until/);
  steps(23);
  assert.equal(r.state.needs['calibration-ph'].isDue, false);
  // While it cannot be told, time goes on, but nothing begins, and nothing ends.
  r.mixer = 0;
  steps(2);
  assert.equal(r.state.needs['calibration-ph'].isDue, false, 'nobody knows now');
  r.mixer = 1;
  r.run(MIN);
  assert.equal(r.state.needs['calibration-ph'].isDue, true);
  r.mixer = 0;
  r.run(2 * MIN);
  assert.equal(r.state.needs['calibration-ph'].isDue, true);
  r.mixer = 1;
  r.calibrated = { ph: START, ec: START };
  r.run(MIN);
  assert.equal(r.state.needs, undefined, 'done');
  // No range, and then dosing is switched off.
  r.targets = {};
  r.run(MIN);
  assert.match(r.state.needs.range.text, /no pH and EC range/);
  r.on = false;
  r.tick();
  assert.equal(r.state.needs, undefined);
  r.on = true;
  // Too much salt in the water. It is measured again and again, and that is no other alert.
  r.targets = { ph: [5.5, 7.5], ec: [1, 1.2] };
  r.run(5 * MIN);
  assert.match(r.state.needs.water.text, /Add fresh water/);
  leap(DAY);
  assert.equal(r.state.needs.water.isDue, true, 'also when the computer slept');
  r.targets = FINE;
  r.run(20 * MIN);
  assert.equal(r.state.needs.water.isDue, true, 'a reading that hovers around the end of its range is one matter');
  r.run(20 * MIN);
  assert.equal(r.state.needs, undefined);
  // A state that somebody changed by hand.
  r.state.needs = { water: { text: 5 }, x: 1 };
  r.run(MIN);
  assert.equal(r.state.needs, undefined);
});

test('a pump that the plan does not have is missing, and one that it has is not', () => {
  const { acid: _, ...noAcid } = PLAN;
  const r = new Rig({ ec: 1.6 }, noAcid); // pH 7
  r.run(20 * MIN);
  assert.match(r.state.needs.acid.text, /pH is too high, and there is no pump for pH down/);
  // Fresh water is missing now and then, too. Each counts for itself.
  for (let i = 0; i < 26 * 6; i++) {
    r.targets = i % 2 ? TARGETS : { ...TARGETS, ec: [1, 1.2] };
    for (const k of Object.keys(r.reports)) r.reports[k].t += 8 * MIN - 1000;
    r.tick(8 * MIN);
    r.run(2 * MIN);
  }
  assert.deepEqual([r.state.needs.acid.isDue, r.state.needs.water.isDue], [true, true]);
  const other = new Rig({ ec: 1.6 });
  other.run(20 * MIN);
  assert.equal(other.state.needs, undefined);
});
