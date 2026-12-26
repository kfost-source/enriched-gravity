// SPDX-License-Identifier: AGPL-3.0-or-later
// Decides when a small dosing pump should run. docs/dosing.md is the specification.
//
// No clock, database or hardware in here, and nothing that is passed in gets changed. What comes out is
// a wish: limits.js, the interlocks and the emergency stop decide whether a pump really runs.

const REPORT_MS = 60_000; // how long an output's own report counts, as in limits.js
const ANSWER_MS = 15_000; // how long a pump may take to report that it did what it was told
const STEP_MS = 5000; // the most that one call may add to mixing or measuring: nobody watched the rest
const GAP_MS = 60_000; // after such a break, nothing that was under way still counts
const SETTLE_MS = 5000; // a report this long after a command is surely from after it
const LEAVING_MS = 600_000; // how long a pump that was taken out of the plan is still told to be off
const MIN_DOSE_SEC = 10; // reports come every 2 to 5 seconds, and "off" can reach a controller late
const MAX_DOSE_SEC = 120;
const BELIEVABLE = { ph: [3, 10], ec: [0.05, 9.9] }; // broken probes like to report the ends of their scale
const JUMP = { ph: 1, ec: 0.8 }; // more than one dose should ever do
const FLAT = 0.03; // less than three doses should do
const DAY = 86_400_000;
const GRACE_DAYS = 7;
const NEEDS_MS = DAY; // so long the same thing is missing before the owner hears of it
const FINE_MS = 1_800_000; // and so long it is there again before that is over
const BY_STOP = 'emergency stop', BY_SWITCH = 'dosing was switched off';
/** The reason in `blocked` for a pump that the owner has switched off. */
export const BY_OWNER = 'it was switched off by hand';
const BY_PERSON = [BY_STOP, BY_SWITCH, BY_OWNER];
const PIECE_MS = 1_800_000; // amounts are kept in pieces of up to this length, and each counts until all of it is a day old
const LOST_ML = 1e6; // for an amount that nobody knows: more than any plan allows
// The most one plan may give, in mL for each litre in the tank. Rough guards against a slip in the numbers.
const MOST = { acid: { doseMl: 0.2, dailyMl: 2 }, base: { doseMl: 0.2, dailyMl: 2 }, feed: { doseMl: 2, dailyMl: 20 } };

/** What dosing needs of the limits is set when a plan is saved on the Dosing tab. */
const AGAIN = 'Open the plan and save it again, which sets this.';

export class PlanError extends Error {}

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isAmount = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const copy = (v) => structuredClone(v);
export const pumpsOf = (plan) => [
  ...['acid', 'base'].filter((r) => plan[r]).map((role) => ({ ...plan[role], role, index: 0 })),
  ...plan.feeds.map((f, index) => ({ ...f, role: 'feed', index })),
];
const NAMES = { acid: 'pH down', base: 'pH up', feed: 'nutrients', ec: 'nutrients' };
/** The longest a pump may really have run when nobody knows: the most `maxOnSec` that checkPlan allows, and a late "off". */
const worstMs = (p) => (2 * p.doseMl / p.mlPerSec + 30) * 1000;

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
  /** @param per how many of the plan's units make one of the unit that the owner enters */
  const number = (v, where, min, max, { whole = false, unit = '', per = 1, more = '' } = {}) => {
    if (typeof v !== 'number' || !(v >= min && v <= max) || (whole && !Number.isInteger(v))) bad(`${where} must be a ${whole && per === 1 ? 'whole ' : ''}number from ${min / per} to ${max / per}${unit && ` ${unit}`}${more}.`);
  };
  const byKey = new Map(channels.map((c) => [c.key, c]));
  const channel = (key, kind, type, where) => {
    const c = byKey.get(key);
    if (!c || c.kind !== kind || c.type !== type) bad(`${where}: "${key}" is not ${kind === 'sensor' ? 'a number sensor' : 'an on/off output'} of this project.`);
    return c;
  };

  fields(plan, 'The plan', ['version', 'sensors', 'mixer', 'batch', 'litres', 'feeds', 'mixSec', 'steadySec', 'oppositeSec', 'maxDoses', 'calibrateDays'], ['acid', 'base']);
  if (plan.version !== 1) bad('This version of the plan is not known.');
  if (typeof plan.batch !== 'string' || !plan.batch) bad('Choose a batch.');
  fields(plan.sensors, 'Sensors', ['ph', 'ec', 'level']);
  for (const k of ['ph', 'ec', 'level']) channel(plan.sensors[k], 'sensor', 'number', k);
  if (new Set(Object.values(plan.sensors)).size !== 3) bad('pH, EC and level need a sensor each.');
  channel(plan.mixer, 'actuator', 'boolean', 'Mixer');
  number(plan.litres, 'The litres in the tank', 5, 10_000);
  number(plan.mixSec, 'The time to mix after a dose', 120, 7200, { whole: true, unit: 'minutes', per: 60 });
  number(plan.steadySec, 'The time that readings must be steady', 30, 600, { whole: true, unit: 'seconds' });
  number(plan.oppositeSec, 'The pause between acid and base', 3600, 86_400, { whole: true, unit: 'hours', per: 3600 });
  number(plan.maxDoses, 'The doses before you have to look', 1, 50, { whole: true });
  number(plan.calibrateDays, 'The days between calibrations', 7, 90, { whole: true });
  if (!Array.isArray(plan.feeds) || plan.feeds.length > 4) bad('There can be up to 4 nutrient pumps.');
  if (!plan.feeds.length && !plan.acid && !plan.base) bad('There is no dosing pump in this plan.');
  const PUMP = ['output', 'mlPerSec', 'doseMl', 'dailyMl'];
  for (const role of ['acid', 'base']) if (role in plan) fields(plan[role], `The pump for ${NAMES[role]}`, PUMP);
  plan.feeds.forEach((f, i) => fields(f, `Nutrient pump ${i + 1}`, PUMP));

  const level = byKey.get(plan.sensors.level), lowest = level.min + (level.max - level.min) / 10;
  const seen = new Set([plan.mixer]);
  for (const p of pumpsOf(plan)) {
    const where = `Pump "${p.output}"`, L = limits[p.output] || {}, most = MOST[p.role];
    channel(p.output, 'actuator', 'boolean', where);
    if (seen.has(p.output)) bad(`${where} is used twice.`);
    seen.add(p.output);
    const forTank = { unit: 'mL', more: `, for the ${plan.litres} litres in the tank` };
    number(p.mlPerSec, `${where}: what it gives in one second`, 0.01, 100, { unit: 'mL' });
    number(p.doseMl, `${where}: one dose`, 0.1, round(most.doseMl * plan.litres), forTank);
    number(p.dailyMl, `${where}: the most in 24 hours`, p.doseMl, round(most.dailyMl * plan.litres), forTank);
    const sec = p.doseMl / p.mlPerSec;
    if (sec < MIN_DOSE_SEC) bad(`${where}: one dose would take ${sec.toFixed(1)} s. It has to take at least ${MIN_DOSE_SEC} s, so use a slower pump or a weaker liquid.`);
    if (sec > MAX_DOSE_SEC) bad(`${where}: one dose would take ${Math.round(sec)} s. It may take at most ${MAX_DOSE_SEC} s.`);
    if ((L.safe ?? 0) !== 0) bad(`${where}: its safe value must be off. ${AGAIN}`);
    if (!(L.maxOnSec >= sec + 12 && L.maxOnSec <= 2 * sec + 25)) bad(`${where} needs a longest run from ${Math.ceil(sec + 12)} to ${Math.floor(2 * sec + 25)} s. ${AGAIN}`);
    if (L.restSec !== undefined && !(L.restSec >= 60)) bad(`${where}: the break after its longest run must be at least 60 s. ${AGAIN}`);
    const daily = Math.floor((p.dailyMl + p.doseMl) / p.mlPerSec);
    if (!(L.maxDailySec <= daily)) bad(`${where} needs a limit of at most ${daily} s of running in one day. ${AGAIN}`);
    const locks = L.interlocks || [];
    if (!locks.some((k) => k.sensor === plan.mixer && k.block === 'off')) bad(`${where} needs a condition that forbids it to run while "${plan.mixer}" is off. ${AGAIN}`);
    if (!locks.some((k) => k.sensor === plan.sensors.level && k.block === 'below' && k.at >= lowest)) bad(`${where} needs a condition that forbids it to run while "${plan.sensors.level}" is below a value of at least ${round(lowest)}. ${AGAIN}`);
  }
}

/* ---------- the state ---------- */

export const newDosing = () => ({
  plan: null, // the plan of the last call, as text
  phase: 'idle', // idle, dosing, ending (told off, waiting for the report), mixing, stopped
  // While dosing or ending. `ran`: by the pump's reports. `told`: how long the command was "on".
  // `zero`: the pump still reported 0 this long after the command.
  dose: null, // { output, role, wanted, mlPerSec, ran, age, told, zero, running, seen, before, how }
  mixLeft: 0,
  aim: null, // the correction under way: { what, range, doses, first, next, before, check, flat, flatFrom, cuts }
  // `first`: the nutrient this round began with, `next`: how many the round has had, 0 when it is complete
  steady: null, // { ph: [lowest, highest], ec: [...], ages: [of the last reports], wait, ms }
  since: { acid: null, base: null }, // ms since the last one ended; null: never
  // What was given in the last 24 hours, without the time in which the hub was off. No calendar and no clock can change it. `age`: ms since the
  // end of this piece, `span`: ms since its beginning, `feeds`: which list of nutrient pumps the plan had then.
  used: [], // { output, role, feeds, ml, age, span }
  feeds: 1, // goes up with every change of that list, also back to an earlier one: the bottles may have changed places
  // Pumps that run without an order from here. `alone`: ms that nobody asked for. `grace`: ms that a pump
  // may still run after somebody ran it by hand. `quiet`: ms since then. `silent`: ms without a report. `seen`: a report said that it ran.
  other: {}, // { ms, alone, grace, quiet, silent, seen }
  away: 0, // ms that dosing was switched off or stopped
  leaving: {}, // pumps that were taken out of the plan while they may have run: ms
  why: null, // of a stop
  stops: 0, // how many there were, so that Continue answers the right one
});

const isPair = (v) => Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === 'number' && Number.isFinite(x));
const isValues = (v) => isObject(v) && isAmount(v.ph) && isAmount(v.ec);
const allAmounts = (o) => isObject(o) && Object.values(o).every(isAmount);

/** Has a saved plan the form of one? Whether it fits the project is for checkPlan. */
export function isPlan(p) {
  const isText = (v) => typeof v === 'string' && v !== '';
  return isObject(p) && isObject(p.sensors) && ['ph', 'ec', 'level'].every((k) => isText(p.sensors[k])) && isText(p.mixer) && isText(p.batch) && Array.isArray(p.feeds)
    && [p.litres, p.mixSec, p.steadySec, p.oppositeSec, p.maxDoses, p.calibrateDays].every(isAmount)
    && pumpsOf(p).every((x) => isText(x.output) && x.mlPerSec > 0 && isAmount(x.doseMl) && isAmount(x.dailyMl));
}
function isPlanText(text) {
  try {
    return isPlan(JSON.parse(text));
  } catch {
    return false;
  }
}

/** Does the plan have the pumps that this correction goes on with? */
function fits({ what, first, next }, planText) {
  const pumps = planText ? pumpsOf(JSON.parse(planText)).filter((p) => p.role === (what === 'ec' ? 'feed' : what)) : [];
  return ['acid', 'base', 'ec'].includes(what) && [first, next].every((n) => Number.isInteger(n) && n >= 0 && n < pumps.length);
}

/** Can this saved state be trusted? Anything unexpected counts as damage. */
function isIntact(s) {
  if (!isObject(s) || Object.keys(newDosing()).some((k) => s[k] === undefined)) return false;
  const d = s.dose, a = s.aim, w = s.steady;
  return (
    (s.plan === null || isPlanText(s.plan)) &&
    ['idle', 'dosing', 'ending', 'mixing', 'stopped'].includes(s.phase) &&
    (s.phase === 'dosing' || s.phase === 'ending'
      ? isObject(d) && typeof d.output === 'string' && ['acid', 'base', 'feed'].includes(d.role) && [d.wanted, d.ran, d.age, d.told, d.zero].every(isAmount) && d.mlPerSec > 0 && typeof d.seen === 'boolean' && typeof d.running === 'boolean' && isValues(d.before)
      : d === null) &&
    isAmount(s.mixLeft) &&
    (a === null || (isObject(a) && fits(a, s.plan) && isPair(a.range) && Number.isInteger(a.doses) && isAmount(a.cuts) && isAmount(a.flat) && isAmount(a.flatFrom) && typeof a.check === 'boolean' && (a.before === null ? !a.check : isValues(a.before)))) &&
    (w === null || (isObject(w) && isPair(w.ph) && isPair(w.ec) && isPair(w.ages) && isAmount(w.wait) && isAmount(w.ms))) &&
    isObject(s.since) && ['acid', 'base'].every((k) => s.since[k] === null || isAmount(s.since[k])) &&
    Array.isArray(s.used) && s.used.every((e) => isObject(e) && typeof e.output === 'string' && ['acid', 'base', 'feed'].includes(e.role) && isAmount(e.feeds) && [e.ml, e.age, e.span].every(isAmount)) && isAmount(s.feeds) &&
    isObject(s.other) && Object.values(s.other).every((o) => isObject(o) && [o.ms, o.alone, o.grace, o.quiet, o.silent].every(isAmount) && typeof o.seen === 'boolean') &&
    isAmount(s.away) && isAmount(s.stops) &&
    allAmounts(s.leaving)
  );
}

/* ---------- what was given in the last 24 hours ---------- */

const feedsOf = (plan) => JSON.stringify(plan.feeds.map((f) => f.output));

/**
 * The most that this pump's liquid may have had. Acid and base count on whichever output they were. Nobody says which
 * nutrient is which: after a change among their pumps, the most that any of them gave before it counts for all.
 */
function usedBy(p, used, feeds) {
  let ml = 0;
  const before = {}; // list -> output -> mL
  for (const e of used) {
    if (p.role === 'feed' && e.role === 'feed' && e.feeds !== feeds) {
      const was = (before[e.feeds] ||= {});
      was[e.output] = (was[e.output] || 0) + e.ml;
    } else if (e.output === p.output || (p.role !== 'feed' && e.role === p.role)) ml += e.ml;
  }
  for (const was of Object.values(before)) ml += Math.max(...Object.values(was));
  return ml;
}
/** { output: mL of the last 24 hours, without the time in which the hub was off } for the pumps of a plan. */
export function usedOf(plan, state) {
  const used = Array.isArray(state?.used) ? state.used : [], isSame = isPlanText(state?.plan) && feedsOf(JSON.parse(state.plan)) === feedsOf(plan);
  return Object.fromEntries(pumpsOf(plan).map((p) => [p.output, usedBy(p, used, !state?.plan || isSame ? state?.feeds : null)]));
}

const useUp = (s) => {
  for (const role of ['acid', 'base', 'feed']) s.used.push({ output: '', role, feeds: 0, ml: LOST_ML, age: 0, span: 0 });
  s.since = { acid: 0, base: 0 };
};
/** An older state: nobody knows what was given since, so the amounts for 24 hours count as used up. */
export function outdated(state) {
  if (!isIntact(state)) return null; // decide() then does the same
  const s = copy(state);
  useUp(s);
  return s;
}

/* ---------- the decision ---------- */

export const runsOn = (output) => `The pump "${output}" runs although it should be off. Cut its power and look at it.`;
const staysOn = (output) => `The pump "${output}" does not switch off. Cut its power.`;
/** Did dosing stop because one of these pumps ran on? Then liquid may still go into the tank. */
export const isLoose = (why, outputs) => outputs.some((k) => why === runsOn(k) || why === staysOn(k));

/** See "The decision" in docs/dosing.md. */
export function decide(plan, state, input) {
  const events = [], pumps = pumpsOf(plan), { readings, on = false, stop = false } = input;
  const intact = isIntact(state), timed = isAmount(input.elapsed);
  const s = intact ? copy(state) : newDosing();
  const dt = timed ? input.elapsed : 0, step = Math.min(dt, STEP_MS), gap = dt > GAP_MS;
  const report = (key) => (Number.isFinite(readings[key]?.v) && readings[key].age >= 0 && readings[key].age <= REPORT_MS ? readings[key] : null);
  const values = () => ({ ph: readings[plan.sensors.ph]?.v ?? null, ec: readings[plan.sensors.ec]?.v ?? null });
  const isOpen = () => s.phase === 'dosing' || s.phase === 'ending';
  const usedNow = (p) => usedBy(p, s.used, s.feeds);
  const count = ({ output, role }, ml) => {
    if (!(ml > 0)) return;
    const last = s.used.findLast((e) => e.output === output && e.role === role && e.feeds === s.feeds);
    if (last && last.span < PIECE_MS) Object.assign(last, { ml: last.ml + ml, age: 0 });
    else s.used.push({ output, role, feeds: s.feeds, ml, age: 0, span: 0 });
  };
  const mix = () => Object.assign(s, { phase: 'mixing', mixLeft: plan.mixSec * 1000, steady: null });

  /** The dose is over, one way or another: write it down, and give it time to mix. */
  function finish(how, ran) {
    const { dose } = s, more = Math.max(0, ran - dose.ran);
    count(dose, more / 1000 * dose.mlPerSec);
    events.push({ type: 'dose', output: dose.output, role: dose.role, wanted: dose.wanted, ml: round((dose.ran + more) / 1000 * dose.mlPerSec), most: how === 'stopped', how, before: dose.before });
    if (dose.role !== 'feed') s.since[dose.role] = 0;
    s.dose = null;
    mix();
  }
  const halt = (why) => {
    if (s.phase === 'stopped') return;
    // Nobody knows how long the pump really ran, so count the longest time that its limits allow.
    if (s.dose) finish('stopped', worstMs({ ...s.dose, doseMl: s.dose.wanted }));
    Object.assign(s, { phase: 'stopped', why, aim: null, stops: s.stops + 1 });
    events.push({ type: 'stopped', why, ...values() });
  };
  /** Nobody can say how long a run by hand goes on from here: count the longest time that the limits allow. */
  const countRest = (p) => {
    const o = s.other[p.output];
    if (!o?.ms) return false;
    count(p, Math.max(0, worstMs(p) - o.ms) / 1000 * p.mlPerSec);
    if (p.role !== 'feed') s.since[p.role] = 0;
    delete s.other[p.output];
    return true;
  };
  /** What was under way is no longer worth finishing. What the last dose did is still checked. */
  const dropRound = () => {
    s.steady = null;
    if (s.aim?.next) Object.assign(s.aim, { next: 0, check: true });
  };

  // 1. Can the state be used, and does it belong to this plan?
  if (!intact) {
    useUp(s);
    halt("What was saved about dosing cannot be read. The amounts for 24 hours count as used up.");
  }
  for (const e of s.used) {
    e.age += dt;
    e.span += dt;
  }
  s.used = s.used.filter((e) => e.age < DAY);
  for (const k of ['acid', 'base']) if (s.since[k] !== null) s.since[k] += dt;
  const planText = JSON.stringify(plan);
  if (s.plan !== planText) {
    if (s.plan !== null) {
      for (const old of pumpsOf(JSON.parse(s.plan))) {
        if (!pumps.some((p) => p.output === old.output)) s.leaving[old.output] = 0;
        // A pump that somebody runs by hand is not looked after any more, or not as the same one.
        if (!pumps.some((p) => p.output === old.output && p.role === old.role && p.mlPerSec === old.mlPerSec)) countRest(old);
      }
      if (s.dose) halt('The plan was changed during a dose. Look at the pump before you continue.');
      else if (s.phase !== 'stopped') mix();
      s.aim = null;
    }
    if (s.plan !== null && feedsOf(JSON.parse(s.plan)) !== feedsOf(plan)) s.feeds += 1;
    s.plan = planText;
  }
  for (const key of Object.keys(s.leaving)) {
    s.leaving[key] += dt;
    if (pumps.some((p) => p.output === key) || s.leaving[key] > LEAVING_MS) delete s.leaving[key];
  }

  // 2. A break in which nobody watched.
  const covered = new Set(); // pumps for which the most that this break can have added is counted here already
  if (input.restarted || gap || !timed) {
    const cutOff = s.dose?.output;
    if (cutOff) covered.add(cutOff);
    if (cutOff) halt(`The ${input.restarted === 'live' ? 'project went to live hardware' : input.restarted ? 'hub restarted' : 'hub was not running'} during a dose of ${NAMES[s.dose.role]}. The most that its limits allow is counted as given.`);
    dropRound();
    // A pump that somebody ran by hand may have gone on until its limits ended it.
    for (const p of pumps) {
      if (!countRest(p)) continue;
      covered.add(p.output);
      if (s.phase === 'idle' || s.phase === 'mixing') {
        s.aim = null;
        mix();
      }
    }
  }

  // 3. What has gone in since the last look. Counting a little too much is the safe side.
  let foreign = null;
  const loose = []; // pumps that run now although they should be off
  if (isOpen()) {
    const { dose } = s, r = report(dose.output);
    dose.age += dt;
    if (s.phase === 'dosing') dose.told += dt;
    if (r?.v > 0 && r.age < dose.age) dose.seen = true;
    if (r?.v === 0 && !dose.seen && s.phase === 'dosing' && r.age < dose.age) dose.zero = dose.told - r.age;
    // No report at all: take it that the pump does what it was told.
    const runs = r ? r.v > 0 : s.phase === 'dosing';
    if (runs || dose.running) { // it may have stopped anywhere since the last look
      dose.ran += dt;
      count(dose, dt / 1000 * dose.mlPerSec);
    }
    dose.running = runs;
  }
  for (const p of pumps) {
    if (s.dose?.output === p.output) continue;
    const since = covered.has(p.output) ? 0 : dt; // only what is not counted yet
    const r = report(p.output), hand = !!input.byHand?.[p.output], asleep = { ms: 0, alone: 0, grace: 0, quiet: LEAVING_MS, silent: 0, seen: false };
    const o = s.other[p.output] || asleep;
    Object.assign(o, hand ? { grace: ANSWER_MS, quiet: 0 } : { quiet: Math.min(o.quiet + dt, LEAVING_MS) });
    const runs = r?.v > 0 || hand;
    o.seen ||= r?.v > 0;
    // After a run, only a report from later on says that it is over. A 0 from right after it may be older than its start.
    const silent = !runs && o.ms > 0 && !(r && r.age < o.quiet - (o.seen ? 0 : SETTLE_MS)) && o.silent < worstMs(p);
    if (runs || silent) {
      s.other[p.output] = o;
      foreign ||= p.output;
      if (!o.ms) events.push({ type: 'by_hand', output: p.output, ...values() });
      o.ms += Math.max(since, 1);
      o.silent = silent ? o.silent + dt : 0;
      if (!hand) {
        o.alone += Math.max(0, since - o.grace);
        o.grace = covered.has(p.output) ? ANSWER_MS : Math.max(0, o.grace - dt); // after a break, its "off" goes out only now
      }
      if (p.role !== 'feed') s.since[p.role] = 0;
    } else if (!s.other[p.output]) continue;
    if (o.ms) count(p, since / 1000 * p.mlPerSec); // it may have stopped anywhere since the last look
    if (!runs && !silent) {
      Object.assign(o, { ms: 0, silent: 0, seen: false, alone: Math.max(0, o.alone - dt / 10) }); // a relay that chatters adds up
      if (!o.alone && !o.grace) delete s.other[p.output];
      else o.grace = Math.max(0, o.grace - dt);
    } else if (!hand && !o.grace && r?.v > 0 && (o.alone > ANSWER_MS || usedNow(p) > p.dailyMl)) {
      loose.push(p.output);
      halt(runsOn(p.output));
    }
  }
  if (foreign && (s.phase === 'idle' || s.phase === 'mixing')) {
    s.aim = null;
    mix();
  }

  if (!timed) halt('The time since the last look is not known.');
  if (input.resume && s.phase === 'stopped' && intact && timed) {
    Object.assign(s, { why: null, other: {} });
    events.push({ type: 'continued' });
    mix();
  }

  // 4. What must end now, and what is over.
  const trouble = notReady();
  if (s.phase === 'dosing') {
    const { dose } = s, r = report(dose.output);
    const cut = stop ? BY_STOP : !on ? BY_SWITCH : foreign ? `the pump "${foreign}" runs too` : trouble || input.blocked?.[dose.output];
    if (cut || dose.ran >= dose.wanted / dose.mlPerSec * 1000) {
      s.phase = 'ending';
      Object.assign(dose, { age: 0, how: cut || 'complete' });
    } else if (r?.v === 0 && r.age < dose.age && dose.age > (dose.seen ? 0 : ANSWER_MS)) {
      halt(dose.seen ? `The pump "${dose.output}" stopped in the middle of a dose.` : `The pump "${dose.output}" was told to run and does not. Look at it before you continue.`);
    }
  } else if (s.phase === 'ending') {
    const { dose } = s, r = report(dose.output);
    if (r?.v === 0 && r.age < dose.age) {
      if (!dose.seen && dose.told >= MIN_DOSE_SEC * 1000) halt(`The pump "${dose.output}" never reported that it ran, so nobody knows what arrived.`);
      else {
        const { how } = dose, { aim } = s;
        // It may have started right after its last 0, and stopped right before this one.
        finish(how, Math.min(Math.max(dose.ran, dose.told + dose.age - r.age - dose.zero), worstMs({ ...dose, doseMl: dose.wanted })));
        if (how !== 'complete' && aim) {
          Object.assign(aim, { next: 0, check: true });
          // Again and again only the first concentrate would go in, or doses of an unknown size.
          if (!BY_PERSON.includes(how) && ++aim.cuts >= 2) halt(`Two doses of ${NAMES[aim.what]} were cut short, the last one because of: ${how}. Look at it before you continue.`);
        } else if (aim && !aim.next) aim.cuts = 0;
      }
    } else if (dose.age > (r ? ANSWER_MS : REPORT_MS)) halt(r?.v > 0 && r.age < ANSWER_MS ? staysOn(dose.output) : `The controller of the pump "${dose.output}" does not answer after a dose.`);
  }

  // What was measured before a longer pause says nothing about the tank now. Somebody may have changed the water.
  // Not after one of the mixer or a probe: with a mixer on a timer, no round and no check would ever be finished.
  s.away = stop || !on ? s.away + dt : 0;
  if (s.away > plan.mixSec * 1000 && !s.dose) s.aim = null;

  // 5. Mixing, measuring or a new dose: one of them in each call.
  let text = null, measured = null; // the readings, once they have been steady for long enough
  if (s.phase === 'mixing' && !foreign) {
    if (report(plan.mixer)?.v > 0) s.mixLeft = Math.max(0, s.mixLeft - step); // only while it is really mixed
    if (!s.mixLeft) Object.assign(s, { phase: 'idle', steady: null });
  } else if (s.phase === 'idle') {
    const wild = s.aim?.check && ['ph', 'ec'].find((k) => { // the first look after a dose
      const r = report(plan.sensors[k]);
      return r && !isBelievable(k, r.v);
    });
    if (wild) halt(`After a dose of ${NAMES[s.aim.what]}, ${wild === 'ph' ? 'pH' : 'EC'} reads ${values()[wild]}. Check the tank and the probe before you continue.`);
    else {
      text = stop ? 'Emergency stop.' : !on ? 'Dosing is switched off.' : trouble || calibration();
      if (text) s.steady = null;
      else text = look();
    }
  }

  /** Why nothing may be dosed now, or null. */
  function notReady() {
    for (const k of ['ph', 'ec']) {
      const r = report(plan.sensors[k]), name = k === 'ph' ? 'pH' : 'EC';
      if (!r || !input.usable?.[plan.sensors[k]]?.ok) return `Waiting: the ${name} probe sends no usable readings.`;
      if (!isBelievable(k, r.v)) return `Waiting: ${name} ${r.v} cannot be right.`;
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
    s.dose = { output: p.output, role: p.role, wanted: p.doseMl, mlPerSec: p.mlPerSec, ran: 0, age: 0, told: 0, zero: 0, running: false, seen: false, before: values(), how: null };
    s.phase = 'dosing';
    s.aim.next = s.aim.what === 'ec' ? (s.aim.next + 1) % plan.feeds.length : 0;
    s.aim.check = s.aim.next === 0;
  }

  function look() {
    const now = values(), t = input.targets, targets = isRange(t?.ph) && isRange(t?.ec);
    // Finish a round of nutrients without measuring, so that their ratio stays right.
    if (s.aim?.what === 'ec' && s.aim.next > 0) {
      const p = pumps.find((x) => x.role === 'feed' && x.index === (s.aim.first + s.aim.next) % plan.feeds.length);
      if (targets && now.ec <= t.ec[1] && usedNow(p) + p.doseMl <= p.dailyMl) {
        if (input.blocked?.[p.output]) return `Waiting: ${input.blocked[p.output]}.`;
        begin(p);
        return null;
      }
      dropRound();
    }

    if (!isSteady(now)) return s.steady ? 'Measuring.' : 'Waiting: the readings are still moving.';
    measured = now;

    if (s.aim?.check) {
      const { aim } = s, k = aim.what === 'ec' ? 'ec' : 'ph', way = aim.what === 'acid' ? -1 : 1;
      const moved = now[k] - aim.before[k];
      aim.check = false;
      events.push({ type: 'result', what: aim.what, before: aim.before, after: now });
      if (Math.abs(moved) > JUMP[k]) return stopNow(`One dose of ${NAMES[aim.what]} moved the reading by ${Math.abs(moved).toFixed(1)}. Check the water level, the size of the dose and the probe, and whether somebody changed the water.`);
      if (k === 'ph' && (now.ph - aim.range[way < 0 ? 0 : 1]) * way > 0) return stopNow(`A dose of ${NAMES[aim.what]} went past the other end of the range. Make the dose smaller, unless somebody changed the water.`);
      if (++aim.flat === 3) {
        if ((now[k] - aim.flatFrom) * way < FLAT) return stopNow(`Three doses of ${NAMES[aim.what]} changed almost nothing. Check the bottle, the tube and the probe.`);
        Object.assign(aim, { flat: 0, flatFrom: now[k] });
      }
    }

    if (!targets) {
      s.aim = null;
      return input.isBatchOver ? 'Waiting: the batch of this plan is finished or deleted. Choose another one in the plan.' : 'Waiting: the batch has no pH and EC range for this stage.';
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
      s.aim = { what, range: copy(what === 'ec' ? t.ec : t.ph), doses: 0, first: 0, next: 0, before: null, check: false, flat: 0, flatFrom: what === 'ec' ? now.ec : now.ph, cuts: 0 };
    }

    const { aim } = s, needed = pumps.filter((p) => p.role === (aim.what === 'ec' ? 'feed' : aim.what));
    if (aim.doses >= plan.maxDoses) return stopNow(`${aim.doses === 1 ? 'One dose' : `${aim.doses} doses`} of ${NAMES[aim.what]} ${aim.doses === 1 ? 'was' : 'were'} not enough. Look at the tank before you continue.`);
    const other = { acid: 'base', base: 'acid' }[aim.what];
    if (other && s.since[other] !== null && s.since[other] < plan.oppositeSec * 1000) return `Waiting: ${NAMES[other]} was used too recently.`;
    const full = needed.filter((p) => usedNow(p) + p.doseMl > p.dailyMl);
    if (full.length) return `Waiting: the amount of ${NAMES[aim.what]} for 24 hours is used up. ${freeAgain(full)}`;
    for (const p of needed) {
      if (input.blocked?.[p.output]) return `Waiting: ${input.blocked[p.output]}.`;
    }
    aim.doses += 1;
    aim.before = now;
    // Rounds that end early would always leave out the last ones. So the concentrate that got the fewest doses goes first.
    const had = needed.map((p) => s.used.reduce((ml, e) => (e.output === p.output && e.feeds === s.feeds ? ml + e.ml : ml), 0) / p.doseMl);
    aim.first = had.findIndex((n) => n < Math.min(...had) + 0.5);
    begin(needed[aim.first]);
    return null;
  }
  /** When there is room for a dose of all of these again. */
  function freeAgain(list) {
    const ages = [...new Set(s.used.map((e) => e.age))].sort((a, b) => b - a); // these go one after the other
    const isFree = (age) => list.every((p) => usedBy(p, s.used.filter((e) => e.age < age), s.feeds) + p.doseMl <= p.dailyMl);
    let low = 0, high = ages.length - 1;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (isFree(ages[mid])) high = mid;
      else low = mid + 1;
    }
    const minutes = Math.ceil((DAY - ages[low]) / 60_000);
    return `Dosing can go on in ${minutes > 90 ? `about ${Math.ceil(minutes / 60)} hours` : `${minutes} min`}. Time in which the hub is off does not count.`;
  }
  function stopNow(why) {
    halt(why);
    return null;
  }

  /** Have both probes stood still for long enough? Only time between new reports counts. */
  function isSteady(now) {
    const ages = [readings[plan.sensors.ph].age, readings[plan.sensors.ec].age];
    const w = (s.steady ||= { ph: [now.ph, now.ph], ec: [now.ec, now.ec], ages, wait: 0, ms: 0 });
    for (const k of ['ph', 'ec']) w[k] = [Math.min(w[k][0], now[k]), Math.max(w[k][1], now[k])];
    if (w.ph[1] - w.ph[0] > 0.1 || w.ec[1] - w.ec[0] > 0.05 + 0.03 * now.ec) {
      s.steady = null;
      return false;
    }
    w.wait = Math.min(w.wait + step, 3 * STEP_MS);
    if (ages.every((age, i) => age + 500 < w.ages[i] + w.wait)) {
      w.ms += w.wait;
      Object.assign(w, { ages, wait: 0 });
    }
    return w.ms >= plan.steadySec * 1000;
  }

  // 6. Only the owner can end some waits. After a day of the same one, it is worth a quiet alert.
  /** What can be missing: { name: [is it?, text] }. The first is undefined if that cannot be told now. No numbers that move, or each would be news. */
  function missing() {
    const dark = stop || trouble, t = input.targets, targets = isRange(t?.ph) && isRange(t?.ec), out = {};
    for (const k of ['ph', 'ec']) {
      const days = (input.now - input.calibrated?.[k]) / DAY, name = `The ${k === 'ph' ? 'pH' : 'EC'} probe`;
      out[`calibration-${k}`] = [dark ? undefined : !(days >= 0 && days <= plan.calibrateDays + GRACE_DAYS), `${name} ${days >= 0 ? 'was calibrated too long ago' : 'has not been calibrated'}. Nothing is dosed until you calibrate it and write that down on the Dosing tab.`];
    }
    out.range = [dark ? undefined : !targets, input.isBatchOver ? 'The batch of the dosing plan is finished or deleted, so nothing is dosed. Choose another batch in the plan.' : 'The batch has no pH and EC range for this stage, so nothing is dosed. Set both under “Plant records”, or choose another batch in the plan.'];
    const is = (fn) => (dark || !measured || !targets ? undefined : fn(measured));
    out.water = [is((m) => m.ec > t.ec[1]), 'EC is too high. Add fresh water: dosing cannot lower it.'];
    if (!plan.feeds.length) out.feed = [is((m) => m.ec < t.ec[0]), 'EC is too low, and there is no nutrient pump. Add nutrients by hand, or a pump to the plan.'];
    if (!plan.acid) out.acid = [is((m) => m.ph > t.ph[1]), `pH is too high, and there is no pump for ${NAMES.acid}. Correct it by hand, or add a pump to the plan.`];
    if (!plan.base) out.base = [is((m) => m.ph < t.ph[0]), `pH is too low, and there is no pump for ${NAMES.base}. Correct it by hand, or add a pump to the plan.`];
    return out;
  }
  const before = isObject(s.needs) ? s.needs : {}, needs = {};
  if (on && s.phase !== 'stopped') for (const [name, [is, text]] of Object.entries(missing())) { // off, or an alert already
    const old = isObject(before[name]) && isAmount(before[name].ms) && isAmount(before[name].fine) ? before[name] : null;
    if (!is && !old) continue;
    const ms = old ? old.ms + dt : 0, fine = is || !old || (is === undefined && !old.fine) ? 0 : old.fine + Math.max(dt, 1);
    // A reading that hovers around the end of its range is one matter, so it has to be fine for a while.
    if (is === false && (fine >= FINE_MS || !['water', 'feed', 'acid', 'base'].includes(name))) continue;
    needs[name] = { text, ms, fine, isDue: old?.isDue === true || (!!is && ms >= NEEDS_MS) }; // begins only while it is certain
  }
  if (Object.keys(needs).length) s.needs = needs;
  else delete s.needs;

  const outputs = Object.fromEntries([...Object.keys(s.leaving), ...pumps.map((p) => p.output)].map((key) => [key, s.phase === 'dosing' && !stop && s.dose.output === key ? 1 : 0]));
  text = { dosing: () => `Dosing ${NAMES[s.dose.role]}.`, ending: () => 'Waiting for the pump to stop.', mixing: () => (report(plan.mixer)?.v > 0 ? `Mixing, for ${s.mixLeft > 90_000 ? `about ${Math.ceil(s.mixLeft / 60_000)} more minutes` : 'about a minute more'}.` : 'Waiting: the mixer is off.'), stopped: () => s.why }[s.phase]?.() ?? text ?? 'Measuring.';
  const reminders = ['ph', 'ec'].filter((k) => !((input.now - input.calibrated?.[k]) / DAY < plan.calibrateDays)).map((k) => `Calibrate the ${k === 'ph' ? 'pH' : 'EC'} probe.`);
  const others = pumps.map((p) => p.output).filter((k) => !input.byHand?.[k] && s.dose?.output !== k);
  const running = others.filter((k) => report(k)?.v > 0), unheard = others.filter((k) => !report(k));
  return { state: s, outputs, status: { phase: s.phase, text, reminders, next: s.aim?.what ?? null, loose, running, unheard }, events };
}

const isBelievable = (k, v) => v >= BELIEVABLE[k][0] && v <= BELIEVABLE[k][1];
const isRange = (r) => isPair(r) && r[0] <= r[1];
const round = (v) => Math.round(v * 100) / 100;
