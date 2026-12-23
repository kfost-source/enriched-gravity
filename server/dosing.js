// SPDX-License-Identifier: AGPL-3.0-or-later
// Decides when a small dosing pump should run. docs/dosing.md is the specification.
//
// No clock, database or hardware in here, and nothing that is passed in gets changed. What comes out is
// a wish: limits.js, the interlocks and the emergency stop decide whether a pump really runs.

const REPORT_MS = 60_000; // how long an output's own report counts, as in limits.js
const ANSWER_MS = 15_000; // how long a pump may take to report that it did what it was told
const MIN_DOSE_SEC = 5; // "off" can reach a controller about 2 seconds late
const BELIEVABLE = { ph: [3, 10], ec: [0, 10] }; // broken probes like to report the ends of their scale
const JUMP = { ph: 1, ec: 0.8 }; // more than one dose should ever do
const FLAT = 0.03; // less than three doses should do
const DAY = 86_400_000;
const GRACE_DAYS = 7;

export class PlanError extends Error {}

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const copy = (v) => structuredClone(v);
const pumpsOf = (plan) => [
  ...['acid', 'base'].filter((r) => plan[r]).map((role) => ({ role, ...plan[role] })),
  ...plan.feeds.map((f, i) => ({ role: 'feed', index: i, ...f })),
];
const NAMES = { acid: 'pH down', base: 'pH up', feed: 'nutrients', ec: 'nutrients' };

/* ---------- checking a plan ---------- */

/** Throws PlanError unless this plan is complete and every pump is held by the limits it needs. */
export function checkPlan(plan, channels, limits) {
  const bad = (message) => {
    throw new PlanError(message);
  };
  const fields = (o, where, needed, optional = []) => {
    if (!isObject(o)) bad(`${where} is missing.`);
    for (const k of Object.keys(o)) if (![...needed, ...optional].includes(k)) bad(`${where}: there is no setting "${k}".`);
    for (const k of needed) if (o[k] === undefined) bad(`${where}: "${k}" is missing.`);
  };
  const number = (v, where, min, max, whole) => {
    if (typeof v !== 'number' || !(v >= min && v <= max) || (whole && !Number.isInteger(v))) bad(`${where} must be a ${whole ? 'whole ' : ''}number from ${min} to ${max}.`);
  };
  const byKey = new Map(channels.map((c) => [c.key, c]));
  const channel = (key, kind, type, where) => {
    const c = byKey.get(key);
    if (!c || c.kind !== kind || c.type !== type) bad(`${where}: "${key}" is not ${kind === 'sensor' ? 'a number sensor' : 'an on/off output'} of this project.`);
  };

  fields(plan, 'The plan', ['version', 'sensors', 'mixer', 'batch', 'feeds', 'mixSec', 'steadySec', 'oppositeSec', 'maxDoses', 'calibrateDays'], ['acid', 'base']);
  if (plan.version !== 1) bad('This version of the plan is not known.');
  if (typeof plan.batch !== 'string' || !plan.batch) bad('Choose a batch.');
  fields(plan.sensors, 'Sensors', ['ph', 'ec', 'level']);
  for (const k of ['ph', 'ec', 'level']) channel(plan.sensors[k], 'sensor', 'number', k);
  if (new Set(Object.values(plan.sensors)).size !== 3) bad('pH, EC and level need a sensor each.');
  channel(plan.mixer, 'actuator', 'boolean', 'Mixer');
  number(plan.mixSec, 'mixSec', 120, 7200, true);
  number(plan.steadySec, 'steadySec', 30, 600, true);
  number(plan.oppositeSec, 'oppositeSec', 3600, 86_400, true);
  number(plan.maxDoses, 'maxDoses', 1, 50, true);
  number(plan.calibrateDays, 'calibrateDays', 7, 90, true);
  if (!Array.isArray(plan.feeds) || plan.feeds.length > 4) bad('There can be up to 4 nutrient pumps.');
  if (!plan.feeds.length && !plan.acid && !plan.base) bad('There is no dosing pump in this plan.');

  const seen = new Set([plan.mixer]);
  for (const role of ['acid', 'base']) if (role in plan && !isObject(plan[role])) bad(`${NAMES[role]} is not described.`);
  if (!plan.feeds.every(isObject)) bad('A nutrient pump is not described.');
  for (const { role, index, ...p } of pumpsOf(plan)) {
    const where = `Pump "${p.output}"`, L = limits[p.output] || {};
    fields(p, where, ['output', 'mlPerSec', 'doseMl', 'dailyMl']);
    channel(p.output, 'actuator', 'boolean', where);
    if (seen.has(p.output)) bad(`${where} is used twice.`);
    seen.add(p.output);
    number(p.mlPerSec, `${where}: mlPerSec`, 0.01, 100);
    number(p.doseMl, `${where}: doseMl`, 0.1, 5000);
    number(p.dailyMl, `${where}: dailyMl`, p.doseMl, 50_000);
    const sec = p.doseMl / p.mlPerSec;
    if (sec < MIN_DOSE_SEC) bad(`${where}: one dose would take ${sec.toFixed(1)} s. It has to take at least ${MIN_DOSE_SEC} s, so use a slower pump or a weaker liquid.`);
    if ((L.safe ?? 0) !== 0) bad(`${where}: its safe value must be off.`);
    if (!(L.maxOnSec >= sec + 2 && L.maxOnSec <= 2 * sec + 10)) bad(`${where} needs a longest running time (maxOnSec) from ${Math.ceil(sec + 2)} to ${Math.floor(2 * sec + 10)} s.`);
    if (L.restSec !== undefined && L.restSec < 60) bad(`${where}: its break (restSec) must be at least 60 s.`);
    const most = Math.floor((p.dailyMl + p.doseMl) / p.mlPerSec);
    if (!(L.maxDailySec <= most)) bad(`${where} needs a daily running time (maxDailySec) of at most ${most} s.`);
    const locked = (sensor, block) => (L.interlocks || []).some((k) => k.sensor === sensor && k.block === block);
    if (!locked(plan.mixer, 'off')) bad(`${where} needs a condition that forbids it to run while "${plan.mixer}" is off.`);
    if (!locked(plan.sensors.level, 'below')) bad(`${where} needs a condition that forbids it to run while "${plan.sensors.level}" is too low.`);
  }
}

/* ---------- the decision ---------- */

export const newDosing = () => ({
  phase: 'idle', // idle, dosing, ending (told off, waiting for the report), mixing, stopped
  dose: null, // { output, role, index, goal, ran, age, seen, before, told, how } while dosing or ending
  mixLeft: 0,
  aim: null, // the correction under way: { what, range, doses, next, before, check, flat, flatFrom }
  steady: null, // { ph: [lowest, highest], ec: [...], ms }
  since: { acid: null, base: null }, // ms since the last one ended; null: never
  day: { date: '', ml: {} },
  stray: {}, // pumps that run although nobody told them to: how long
  running: {}, // which pumps counted as running at the last look
  why: null, // of a stop
});

/** See "The decision" in docs/dosing.md. */
export function decide(plan, state, input) {
  const s = copy(state), events = [], pumps = pumpsOf(plan);
  const dt = Math.max(0, input.elapsed), { readings, on = false, stop = false } = input;
  const values = () => ({ ph: readings[plan.sensors.ph]?.v ?? null, ec: readings[plan.sensors.ec]?.v ?? null });
  const report = (key) => (readings[key]?.age >= 0 && readings[key].age <= REPORT_MS ? readings[key] : null);
  const pumpOf = (output) => pumps.find((p) => p.output === output);

  if (input.date > s.day.date) s.day = { date: input.date, ml: {} };
  for (const k of ['acid', 'base']) if (s.since[k] !== null) s.since[k] += dt;
  const active = s.phase === 'dosing' || s.phase === 'ending';
  if (active) s.dose.age += dt;

  const count = (p, ml) => (s.day.ml[p.output] = (s.day.ml[p.output] || 0) + ml);
  const halt = (why) => {
    if (s.phase === 'stopped') return;
    if (s.dose) finish('stopped');
    Object.assign(s, { phase: 'stopped', why, aim: null });
    events.push({ type: 'stopped', why, ...values() });
  };
  /** The dose is over, one way or another: write it down, and give it time to mix. */
  function finish(how) {
    const { dose } = s, p = pumpOf(dose.output);
    events.push({ type: 'dose', output: dose.output, role: dose.role, wanted: p.doseMl, ml: round(dose.ran / 1000 * p.mlPerSec), how, before: dose.before });
    if (dose.role !== 'feed') s.since[dose.role] = 0;
    s.dose = null;
    mix();
  }
  function mix() {
    Object.assign(s, { phase: 'mixing', mixLeft: plan.mixSec * 1000, steady: null });
  }

  // 1. What has gone in since the last look. Counting a little too much is the safe side.
  for (const p of pumps) {
    const r = report(p.output), mine = active && s.dose.output === p.output;
    const told = mine && s.phase === 'dosing';
    const runs = r?.v > 0 || (told && (!r || r.age >= s.dose.age));
    if (runs || s.running[p.output]) {
      count(p, dt / 1000 * p.mlPerSec);
      if (mine) s.dose.ran += dt;
      else if (dt) {
        if (!s.stray[p.output]) events.push({ type: 'by_hand', output: p.output, ...values() });
        s.stray[p.output] = (s.stray[p.output] || 0) + dt;
        if (p.role !== 'feed') s.since[p.role] = 0;
        if (s.phase === 'idle' || s.phase === 'mixing') {
          s.aim = null;
          mix();
        }
      }
    }
    if (!runs) delete s.stray[p.output];
    s.running[p.output] = runs;
    if (mine && r?.v > 0 && r.age < s.dose.age) s.dose.seen = true;
  }

  // 2. What must end now.
  if (input.restarted && s.dose) {
    const p = pumpOf(s.dose.output), missing = Math.max(0, s.dose.goal - s.dose.ran);
    s.dose.ran += missing;
    count(p, missing / 1000 * p.mlPerSec);
    halt(`The hub restarted during a dose of ${NAMES[p.role]}. The whole dose is counted as given.`);
  }
  if (input.resume && s.phase === 'stopped') {
    Object.assign(s, { why: null, stray: {} });
    events.push({ type: 'continued' });
    mix();
  }
  for (const p of pumps) {
    if (s.stray[p.output] > ANSWER_MS && !input.byHand?.[p.output] && report(p.output)?.v > 0) halt(`The pump "${p.output}" runs although it should be off. Cut its power and look at it.`);
  }

  const trouble = notReady();
  if (s.phase === 'dosing') {
    const { dose } = s, r = report(dose.output);
    const cut = stop ? 'emergency stop' : !on ? 'dosing was switched off' : trouble || input.blocked?.[dose.output];
    if (cut || dose.ran >= dose.goal) Object.assign(s, { phase: 'ending' }, { dose: { ...dose, age: 0, told: dose.age, how: cut || 'complete' } });
    else if (r && r.v === 0 && r.age < dose.age && dose.age > (dose.seen ? 0 : ANSWER_MS)) {
      halt(dose.seen ? `The pump "${dose.output}" stopped in the middle of a dose.` : `The pump "${dose.output}" was told to run and does not. Look at it before you continue.`);
    }
  } else if (s.phase === 'ending') {
    const { dose } = s, r = report(dose.output);
    if (r && r.v === 0 && r.age < dose.age) {
      if (!dose.seen && dose.told >= MIN_DOSE_SEC * 1000) halt(`The pump "${dose.output}" never reported that it ran, so nobody knows what arrived.`);
      else if (dose.how === 'complete') finish('complete');
      else {
        s.aim = null;
        finish(dose.how);
      }
    } else if (dose.age > (r ? ANSWER_MS : REPORT_MS)) halt(r ? `The pump "${dose.output}" does not switch off. Cut its power.` : `The controller of the pump "${dose.output}" does not answer after a dose.`);
  } else if (s.phase === 'mixing' && report(plan.mixer)?.v > 0) {
    s.mixLeft -= dt; // only while it is really mixed
    if (s.mixLeft <= 0) Object.assign(s, { phase: 'idle', mixLeft: 0, steady: null });
  }

  // 3. Is there something to do?
  let text = null;
  if (s.phase === 'idle') {
    const wild = s.aim?.check && ['ph', 'ec'].find((k) => { // the first look after a dose
      const r = report(plan.sensors[k]);
      return r && !(r.v >= BELIEVABLE[k][0] && r.v <= BELIEVABLE[k][1]);
    });
    if (wild) halt(`After a dose of ${NAMES[s.aim.what]}, ${wild === 'ph' ? 'pH' : 'EC'} reads ${values()[wild]}. Check the tank and the probe before you continue.`);
    else text = stop ? 'Emergency stop.' : !on ? 'Dosing is switched off.' : trouble || calibration() || look();
    if (s.phase === 'idle' && (stop || !on)) Object.assign(s, { aim: null, steady: null });
  }

  /** Why nothing may be dosed now, or null. */
  function notReady() {
    for (const k of ['ph', 'ec']) {
      const r = readings[plan.sensors[k]], name = k === 'ph' ? 'pH' : 'EC';
      if (!r || !(r.age >= 0 && r.age <= REPORT_MS) || !input.usable?.[plan.sensors[k]]?.ok) return `Waiting: the ${name} probe sends no usable readings.`;
      if (!(r.v >= BELIEVABLE[k][0] && r.v <= BELIEVABLE[k][1])) return `Waiting: ${name} ${r.v} cannot be right.`;
    }
    if (!(report(plan.mixer)?.v > 0)) return 'Waiting: the mixer is off.';
    return null;
  }

  function calibration() {
    for (const k of ['ph', 'ec']) {
      const days = (input.now - input.calibrated?.[k]) / DAY;
      if (!(days >= 0)) return `Waiting: the ${k === 'ph' ? 'pH' : 'EC'} probe has not been calibrated.`;
      if (days > plan.calibrateDays + GRACE_DAYS) return `Waiting: the calibration of the ${k === 'ph' ? 'pH' : 'EC'} probe is overdue.`;
    }
    return null;
  }

  function begin(p) {
    const reason = input.blocked?.[p.output];
    if (reason) return `Waiting: ${reason}.`;
    s.dose = { output: p.output, role: p.role, index: p.index ?? 0, goal: p.doseMl / p.mlPerSec * 1000, ran: 0, age: 0, seen: false, before: values() };
    s.phase = 'dosing';
    s.running[p.output] = false;
    return null;
  }

  function look() {
    const now = values(), t = input.targets;
    // A round of nutrients is finished, so that their ratio stays right.
    if (s.aim?.what === 'ec' && s.aim.next > 0) {
      const p = pumpOf(plan.feeds[s.aim.next].output);
      const wait = begin(p);
      if (!wait) roundDone();
      return wait;
    }

    const w = (s.steady ||= { ph: [now.ph, now.ph], ec: [now.ec, now.ec], ms: 0 });
    for (const k of ['ph', 'ec']) w[k] = [Math.min(w[k][0], now[k]), Math.max(w[k][1], now[k])];
    w.ms += dt;
    if (w.ph[1] - w.ph[0] > 0.1 || w.ec[1] - w.ec[0] > 0.05 + 0.03 * now.ec) {
      s.steady = null;
      return 'Waiting: the readings are still moving.';
    }
    if (w.ms < plan.steadySec * 1000) return 'Measuring.';

    if (s.aim?.check) {
      const { aim } = s, k = aim.what === 'ec' ? 'ec' : 'ph', way = aim.what === 'acid' ? -1 : 1;
      const moved = now[k] - aim.before[k];
      aim.check = false;
      events.push({ type: 'result', what: aim.what, before: aim.before, after: now });
      if (Math.abs(moved) > JUMP[k]) return stopNow(`One dose of ${NAMES[aim.what]} moved the reading by ${Math.abs(moved).toFixed(1)}. Check the water level, the size of the dose and the probe.`);
      if (k === 'ph' && (now.ph - aim.range[way < 0 ? 0 : 1]) * way > 0) return stopNow(`A dose of ${NAMES[aim.what]} went past the other end of the range. Make the dose smaller.`);
      if (++aim.flat === 3) {
        if ((now[k] - aim.flatFrom) * way < FLAT) return stopNow(`Three doses of ${NAMES[aim.what]} changed almost nothing. Check the bottle, the tube and the probe.`);
        Object.assign(aim, { flat: 0, flatFrom: now[k] });
      }
    }

    if (!goodRange(t?.ph) || !goodRange(t?.ec)) {
      s.aim = null;
      return 'Waiting: the batch has no pH and EC range for this stage.';
    }
    const middle = (r) => (r[0] + r[1]) / 2;
    if (s.aim) {
      const { what, range } = s.aim, r = what === 'ec' ? t.ec : t.ph, v = what === 'ec' ? now.ec : now.ph;
      if (r[0] !== range[0] || r[1] !== range[1] || (what === 'acid' ? v <= middle(r) : v >= middle(r))) s.aim = null;
    }
    if (!s.aim) {
      const what = now.ec < t.ec[0] && plan.feeds.length ? 'ec' : now.ph > t.ph[1] ? 'acid' : now.ph < t.ph[0] ? 'base' : null;
      if (!what) return now.ec > t.ec[1] ? 'EC is too high. Add fresh water: dosing cannot lower it.' : now.ec < t.ec[0] ? 'EC is too low, and there is no nutrient pump.' : 'All is well.';
      if (what !== 'ec' && !plan[what]) return `pH is too ${what === 'acid' ? 'high' : 'low'}, and there is no pump for ${NAMES[what]}.`;
      s.aim = { what, range: copy(what === 'ec' ? t.ec : t.ph), doses: 0, next: 0, before: null, check: false, flat: 0, flatFrom: what === 'ec' ? now.ec : now.ph };
    }

    const { aim } = s, round = aim.what === 'ec' ? plan.feeds : [plan[aim.what]];
    if (aim.doses >= plan.maxDoses) return stopNow(`${aim.doses} doses of ${NAMES[aim.what]} were not enough. Look at the tank before you continue.`);
    const other = { acid: 'base', base: 'acid' }[aim.what];
    if (other && s.since[other] !== null && s.since[other] < plan.oppositeSec * 1000) return `Waiting: ${NAMES[other]} was used too recently.`;
    for (const p of round) {
      if ((s.day.ml[p.output] || 0) + p.doseMl > p.dailyMl) return `Waiting: today's amount of ${NAMES[aim.what]} is used up.`;
      if (input.blocked?.[p.output]) return `Waiting: ${input.blocked[p.output]}.`;
    }
    aim.doses += 1;
    aim.before = now;
    begin(pumpOf(round[0].output));
    roundDone();
    return null;
  }
  function roundDone() {
    const { aim } = s, size = aim.what === 'ec' ? plan.feeds.length : 1;
    aim.next = (aim.next + 1) % size;
    aim.check = aim.next === 0;
  }
  function stopNow(why) {
    halt(why);
    return null;
  }

  const outputs = Object.fromEntries(pumps.map((p) => [p.output, s.phase === 'dosing' && !stop && s.dose.output === p.output ? 1 : 0]));
  text = { dosing: () => `Dosing ${NAMES[s.dose.role]}.`, ending: () => 'Waiting for the pump to stop.', mixing: () => (report(plan.mixer)?.v > 0 ? 'Mixing.' : 'Waiting: the mixer is off.'), stopped: () => s.why }[s.phase]?.() ?? text;
  const reminders = ['ph', 'ec'].filter((k) => !((input.now - input.calibrated?.[k]) / DAY < plan.calibrateDays)).map((k) => `Calibrate the ${k === 'ph' ? 'pH' : 'EC'} probe.`);
  return { state: s, outputs, status: { phase: s.phase, text, reminders }, events };
}

const goodRange = (r) => Array.isArray(r) && r.length === 2 && r.every(Number.isFinite) && r[0] <= r[1];
const round = (v) => Math.round(v * 100) / 100;
