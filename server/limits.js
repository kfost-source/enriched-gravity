// SPDX-License-Identifier: AGPL-3.0-or-later
// Decides what every output may do and should do. docs/automation.md is the specification.
//
// No clock, database or hardware in here: the same function drives the hub, the preview and the
// shared test cases in test/limits-cases.json. The caller says how much time has passed, from a clock
// nobody can set, and separately what the calendar says, which only schedules and daily limits need.

const SETTLE_MS = 30_000; // a sensor must be good for this long after a fault
const TRUST_SENT_MS = 30_000; // how long a command counts as running although the hardware says otherwise
const REPORT_MS = 60_000; // how long an output's own report counts
const DAY_SEC = 86_400;

const QUARTER = 900_000; // the clocks of every zone differ from UTC, and change, by whole quarters of an hour
/** The first quarter of an hour in `[from, to]` for which `is` holds. It holds for all later ones, and for `to`. */
function firstQuarter(from, to, is) {
  let [low, high] = [Math.floor(from / QUARTER), Math.floor(to / QUARTER)];
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (is(middle * QUARTER)) high = middle;
    else low = middle + 1;
  }
  return high * QUARTER;
}

/**
 * Local calendar and time of day in a zone. Looked up once per quarter of an hour.
 * `clock(t)` says what the clock on the wall shows. `clock.day(t)` says how long the local day has really lasted and will
 * last, in ms: when the clocks change, a day has 23 or 25 hours, in a few places others.
 */
export function wallClock(timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  const offsetAt = (quarter) => {
    const p = Object.fromEntries(fmt.formatToParts(quarter).map((x) => [x.type, Number(x.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - quarter;
  };
  let slot, offset;
  const local = (t) => {
    const s = Math.floor(t / QUARTER);
    if (s !== slot) [slot, offset] = [s, offsetAt(s * QUARTER)];
    return t + offset;
  };
  const days = new Map();
  /** A local day, named by midnight of its date in UTC: when it begins and ends, and when the clocks change in it. */
  const dayOf = (date) => {
    let d = days.get(date);
    if (d) return d;
    const begins = (day) => firstQuarter(day - 16 * 3_600_000, day + 14 * 3_600_000, (q) => q + offsetAt(q) >= day);
    const from = begins(date), to = begins(date + DAY_SEC * 1000), before = offsetAt(from), after = offsetAt(to - QUARTER);
    d = { from, to, before, after, change: before === after ? to : firstQuarter(from, to - QUARTER, (q) => offsetAt(q) === after) };
    if (days.size > 20) days.clear();
    days.set(date, d);
    return d;
  };
  const dateOf = (t) => Math.floor(local(t) / (DAY_SEC * 1000)) * DAY_SEC * 1000;
  /** When the clock on the wall first shows `sec` on that date, or something later because this time is skipped. */
  const first = (date, sec) => {
    const { from, to, before, after, change } = dayOf(date), t = date + sec * 1000 - before;
    return Math.min(to, t < change ? Math.max(from, t) : Math.max(change, date + sec * 1000 - after)); // `to`: the last hour can be skipped, too
  };
  const clock = (t) => {
    const wall = new Date(local(t));
    return {
      date: wall.toISOString().slice(0, 10), weekday: wall.getUTCDay() || 7, sec: Math.floor(wall.getTime() / 1000) % DAY_SEC,
      now: t, first: (days, sec) => first(dateOf(t) + days * DAY_SEC * 1000, sec),
    };
  };
  clock.day = (t) => {
    const { from, to } = dayOf(dateOf(t));
    return { since: t - from, left: to - t };
  };
  return clock;
}

export const SAVE_MS = 10_000; // running times are saved this often, and whenever an output starts or stops. After a hard stop, up to this much is missing
export const newState = () => ({ sensors: {}, outs: {}, locks: {}, rules: {}, manual: {}, parked: {}, real: {}, held: {}, follow: {}, kept: {} }); // the last five belong to automation.js
export const outOf = (state, key) => (state.outs[key] ||= { sent: null, sentAge: 0, running: false, on: 0, run: 0, off: null, date: '', daily: 0, by: null, ending: false });

export const shape = ({ key, kind, type, min, max }) => ({ key, kind, type, min, max });
/** What a controller has to know about a project. A sensor that only a rule used may be gone: naming it would make the whole set invalid. */
export const hardwareView = (doc, channels) => ({ timeZone: doc.timeZone, sensors: Object.fromEntries(Object.entries(doc.sensors).filter(([key]) => channels.some((c) => c.key === key))), limits: doc.limits, channels: Object.fromEntries(channels.filter((c) => c.kind === 'actuator' || doc.sensors[c.key]).map((c) => [c.key, shape(c)])) });

/**
 * "Off", unless the owner says otherwise: the value in the range that is closest to 0. The lowest one would
 * run a motor with a range of -100 to 100 backwards.
 */
export const restValue = (c) => (c.type === 'boolean' ? 0 : Math.min(c.max, Math.max(c.min, 0)));

/** Always a value the output accepts, whatever the document says: a stop must never be refused for its value. */
export function safeOf(doc, c) {
  const v = doc.limits[c.key]?.safe;
  if (c.type === 'boolean') return v ? 1 : 0;
  return v === undefined ? restValue(c) : Math.min(c.max, Math.max(c.min, v));
}
/** Only for what hardware reports, never for what is commanded: within 1 % of its range counts as the same. */
export const same = (c, a, b) => (c.type === 'boolean' ? !!a === !!b : Math.abs(a - b) <= (c.max - c.min) / 100);
/** For an output that may have been told to run that slowly: nothing but "off" itself is off. */
export const exactly = (c, a, b) => (c.type === 'boolean' ? !!a === !!b : Number(a) === b);

/** A person, an agent or a program set this output. */
export function noteSent(state, key, value) {
  const o = outOf(state, key);
  if (o.sent !== value) o.sentAge = 0;
  o.sent = value;
}
export function setManual(state, key, value, ms, by) {
  state.manual[key] = { value, left: ms, ...(by && { by }) };
}
/** End every manual run now, except of the outputs that `but` names. What it left running is switched off, because its timer is gone. */
export function endManual(state, but = () => false) {
  for (const key of Object.keys(state.manual)) {
    if (but(key)) continue;
    outOf(state, key).ending = true;
    delete state.manual[key];
  }
}

export const JUST_STOPPED = 'it has only just stopped'; // an ordinary pause, not worth an alert
const secs = (n) => (n === undefined ? Infinity : n * 1000);
const restMs = (L) => Math.max(L?.restSec ?? 60, L?.minOffSec ?? 0) * 1000;

function sensorState(doc, byKey, state, readings, dt) {
  const usable = {};
  for (const [key, c] of byKey) {
    const s = doc.sensors[key] || {}, r = readings[key];
    const min = s.min ?? c.min, max = s.max ?? c.max;
    const why = !r ? 'has not sent a reading' : r.age === Infinity ? 'sends a reading of unknown age' : r.age < 0 || r.age > (s.maxAgeSec ?? 60) * 1000 ? 'has stopped sending readings' : r.v < min || r.v > max ? 'sends readings that cannot be right' : null;
    const known = state.sensors[key];
    if (why) state.sensors[key] = { bad: true, wait: SETTLE_MS };
    else if (!known) state.sensors[key] = { bad: false, wait: 0 };
    else if (known.bad) known.bad = false; // good again from now on, not since the last look
    else known.wait = Math.max(0, known.wait - dt);
    usable[key] = { ok: !why && state.sensors[key].wait === 0, why: why || 'has only just come back' };
  }
  return usable;
}

/** Dead band: true once past `on`, false once past `off`, otherwise as before. */
const band = (v, below, on, off, before) => (below ? (v <= on ? true : v >= off ? false : before) : v >= on ? true : v <= off ? false : before);

function interlocked(doc, byKey, state, usable, readings, key) {
  let reason = null;
  for (const [i, k] of (doc.limits[key]?.interlocks || []).entries()) {
    const id = `${key}/${i}`, c = byKey.get(k.sensor);
    if (!c || !usable[k.sensor].ok) {
      state.locks[id] = true;
      reason ||= c ? `${c.label} ${usable[k.sensor].why}` : `the sensor "${k.sensor}" no longer exists`;
      continue;
    }
    if ((c.type === 'boolean') !== (k.block === 'on' || k.block === 'off')) {
      state.locks[id] = true;
      reason ||= `${c.label} was changed, so its condition no longer fits`;
      continue;
    }
    const v = readings[k.sensor].v;
    const locked = k.block === 'on' ? v !== 0 : k.block === 'off' ? v === 0 : band(v, k.block === 'below', k.at, k.clear, state.locks[id] ?? true);
    state.locks[id] = locked;
    if (locked) reason ||= `${c.label} is ${{ on: 'on', off: 'off', below: 'too low', above: 'too high' }[k.block]}`;
  }
  return reason;
}

/**
 * Follows the clock on the wall, but counts in real time, so that nothing happens twice or never when the clocks change:
 * a time that is skipped comes right after the change, and one that is repeated counts only the first time.
 */
export function scheduled(p, at) {
  const [from, to] = [p.from, p.to].map((s) => Number(s.slice(0, 2)) * 3600 + Number(s.slice(3)) * 60);
  const over = to > from ? 0 : 1, planned = to - from + over * DAY_SEC;
  for (const back of [0, 1]) {
    if (!p.days.includes(((at.weekday - 1 - back + 7) % 7) + 1)) continue;
    const start = at.first(-back, from), end = at.first(over - back, to);
    const length = end > start ? (end - start) / 1000 : planned; // all of it lies in the skipped hour
    const since = (at.now - start) / 1000;
    if (since < 0 || since >= length) continue;
    if (!p.everySec) return true;
    // Never more of them than on any other day, also when the window is an hour longer: it may be a dose. On a day of 23 hours, a last one that would come too close to the next day's first one is left out.
    const n = Math.floor(since / p.everySec), most = Math.floor((planned - 1) / p.everySec);
    const least = Math.min(p.everySec, DAY_SEC - most * p.everySec), toNext = p.days.includes(((at.weekday - back + 7) % 7) + 1) ? (at.first(1 - back, from) - start) / 1000 : Infinity;
    if (since - n * p.everySec < p.forSec && n <= most && (n === 0 || n * p.everySec + least <= toNext)) return true;
  }
  return false;
}

/** @returns {{want: boolean, fault?: string}} */
function ruled(p, byKey, state, usable, readings, targets) {
  const no = (fault) => {
    delete state.rules[p.id];
    return { want: false, fault };
  };
  const c = byKey.get(p.sensor);
  if (!c) return no(`the sensor "${p.sensor}" no longer exists`);
  if (!usable[p.sensor].ok) return no(`${c.label} ${usable[p.sensor].why}`);
  const v = readings[p.sensor].v;
  if (p.when === 'on' || p.when === 'off') return { want: (v !== 0) === (p.when === 'on') };
  let { start, stop } = p;
  if (p.target) {
    const range = targets[p.target.batch]?.[p.target.measure];
    if (!range) return no('the batch has no target range for this now');
    if (p.target.band > range[1] - range[0]) return no('the dead band is wider than the target range');
    start = p.when === 'above' ? range[1] : range[0];
    stop = p.when === 'above' ? start - p.target.band : start + p.target.band;
  }
  return { want: (state.rules[p.id] = band(v, p.when === 'below', start, stop, state.rules[p.id] ?? false)) };
}

/**
 * One moment. Changes `state` and returns, for every output it has an opinion about,
 * { value, by, reason, name }: `by` is stop, limit, manual, program or idle.
 * @param input { elapsed: ms since the last call, at: wallClock(zone)(now), readings: {key: {v, age, heard, runs}} (the last two only of real hardware, see automation.js),
 *   stop, programsOn, targets: {batch: {measure: [low, high]}}, today: ms since midnight, the most that can count for the new day,
 *   wishes: {output: {value, name}} of dosing: each counts like one more program for its output,
 *   slow: outputs that were told to run within 1 % of "off", and have not confirmed an "off" since }
 */
export function step(doc, channels, state, { elapsed, at, readings, stop = false, programsOn = false, targets = {}, today = Infinity, wishes = {}, slow = [] }) {
  const byKey = new Map(channels.map((c) => [c.key, c]));
  const dt = Math.max(0, elapsed);
  const usable = sensorState(doc, byKey, state, readings, dt);
  const result = {}, faults = {};
  if (stop) state.manual = {};

  for (const c of channels) {
    if (c.kind !== 'actuator') continue;
    const { key } = c, L = doc.limits[key], safe = safeOf(doc, c), o = outOf(state, key);
    const programs = programsOn ? doc.programs.filter((p) => p.on && p.output === key) : [], wish = wishes[key], isProgrammed = programs.length > 0 || !!wish;

    // How long it has been running, by what was sent or what the hardware reports.
    const r = readings[key], fresh = r && r.age >= 0 && Math.min(r.age, r.heard ?? r.age) <= REPORT_MS; // an old report that still arrives still holds
    o.sentAge += dt;
    const sentOn = o.sent !== null && o.sent !== safe, isSlow = slow.includes(key) || (sentOn && same(c, o.sent, safe));
    const saidOn = !!r && (!!r.runs || !(isSlow ? exactly : same)(c, r.v, safe));
    const running = saidOn || (sentOn && (!fresh || r.age >= o.sentAge || o.sentAge < TRUST_SENT_MS));
    // `back`: the day that this output's time was counted for, before the date went back by more than two days. Either that day
    // was wrong, or the date is wrong now, as after a power cut on a computer without a battery for its clock. So until the date
    // is there again, only the very next day or 24 hours of the hub running (`since`) begin a new one, however the date is corrected.
    if (o.back) o.since = (Number.isFinite(o.since) && o.since > 0 ? o.since : 0) + dt;
    const later = at.date > o.date, isNext = () => Date.parse(at.date) - Date.parse(o.date) === DAY_SEC * 1000;
    const newDay = o.since >= DAY_SEC * 1000 || (later && at.date !== o.back && (!o.back || at.date > o.back || isNext()));
    if (newDay) Object.assign(o, { date: at.date, daily: 0, back: undefined, since: undefined });
    else if (later) Object.assign(o, { date: at.date }, at.date === o.back && { back: undefined, since: undefined });
    else if (Date.parse(o.date) - Date.parse(at.date) > 2 * DAY_SEC * 1000) Object.assign(o, { back: o.back > o.date ? o.back : o.date, since: o.since || 0, date: at.date });
    // The time since the last look belongs to what the output was doing then.
    if (o.running) {
      o.on += dt; // this run
      o.run += dt; // since the last full break, so that a short pause cannot get around the longest run
      o.daily += newDay ? Math.min(dt, today) : dt;
    } else if (o.off !== null) o.off += dt; // null: it has not run yet, so there is nothing to wait for
    if (o.off >= restMs(L)) o.run = 0;
    if (running !== o.running) Object.assign(o, running ? { on: 0, off: 0 } : { off: 0 });
    o.running = running;

    const blocked = blockedBy();
    function blockedBy() {
      const lock = interlocked(doc, byKey, state, usable, readings, key); // always, to keep its memory up to date
      if (stop) return 'emergency stop';
      if (lock) return lock;
      if (L && o.daily >= secs(L.maxDailySec)) return 'its running time for today is used up';
      if (L && o.run >= secs(L.maxOnSec)) return 'it has run for as long as it may and takes a break';
      if (!running && o.off !== null && o.off < (L?.minOffSec ?? 0) * 1000) return JUST_STOPPED;
      return null;
    }
    o.blocked = blocked;

    const m = state.manual[key];
    if (m) {
      m.left -= dt;
      if (m.left <= 0 || (blocked && m.value !== safe)) {
        delete state.manual[key];
        o.ending = true; // if no program takes over, it must not stay on without a timer
      }
    }

    // Every program is asked every time, so that rules keep their memory.
    let want = wish && wish.value !== safe ? wish : null, fault = null;
    for (const p of programs) {
      const w = p.type === 'schedule' ? { want: scheduled(p, at) } : ruled(p, byKey, state, usable, readings, targets);
      if (w.fault) fault = faults[p.id] = w.fault;
      if (!w.want) continue;
      const further = want ? Math.abs(p.value - safe) - Math.abs(want.value - safe) : 1;
      if (further > 0 || (further === 0 && p.value > want.value)) want = p;
    }

    const say = (value, by, reason, name) => (result[key] = { value, by, reason, name });
    const wasProgram = o.by === 'program';
    const isManual = !!state.manual[key];
    if (blocked && (stop || running || isProgrammed) && !(isManual && !running)) {
      say(safe, stop ? 'stop' : 'limit', blocked);
      o.ending = !stop && !isProgrammed;
    } else if (isManual) {
      say(state.manual[key].value, 'manual');
      o.ending = false;
    } else if (want) {
      say(want.value, 'program', undefined, want.name);
      o.ending = false;
      o.lastValue = want.value;
    } else if (isProgrammed) {
      const keep = !wish && wasProgram && !fault && running && o.on < secs(L?.minOnSec ?? 0);
      say(keep ? o.lastValue : safe, keep ? 'program' : 'idle', keep ? 'it runs a little longer, so that it does not switch too often' : fault || undefined);
    } else if (wasProgram || o.ending) {
      // Nobody is in charge any more: stop what a program or a limit left behind.
      say(safe, 'idle');
      o.ending = true;
    }
    o.by = result[key]?.by ?? null;
  }
  return { outputs: result, faults, usable };
}

/** Why a person or an agent may not set this output to `value` now, or null. Uses the last step. */
export function refusal(doc, c, state, value, stop) {
  if (value === safeOf(doc, c)) return null;
  if (stop) return 'emergency stop';
  const L = doc.limits[c.key], o = outOf(state, c.key);
  if (!L) return null;
  // Switched off a moment ago, and the hardware has not even reported it yet.
  if (L.minOffSec && o.running && o.sent === safeOf(doc, c) && o.sentAge < TRUST_SENT_MS) return JUST_STOPPED;
  return o.blocked || null;
}

/** Forget that a limit or a program ended this output: somebody has set it since. */
export function takeOver(state, key) {
  Object.assign(outOf(state, key), { ending: false, by: null, once: false });
}
/** Put it back to its safe value, unless somebody sets it first. */
export const endLater = (state, key) => (outOf(state, key).ending = true);
/** The owner switched it off, also by a stop. Said until it is confirmed, and only the owner can take it back before that. */
export const oweOff = (state, key) => Object.assign(outOf(state, key), { ending: true, once: true, owed: true });
/** The same without a press: real hardware that still runs from before. It goes on until the reports say so. */
export const oweRest = (state, key) => Object.assign(outOf(state, key), { ending: true, owed: true });
/** Back in Live hardware: what the owner switched off there, and nobody confirmed, is still to be done. */
export function resumeOwed(state) {
  for (const [key, o] of Object.entries(state.outs)) if (o.owed && !o.rest) oweOff(state, key);
}
/** Write down what "off" means for each output whose "off" is still open, before a design without it, or Simulation, takes over. */
export function describeOwed(outs, doc, channels) {
  for (const c of channels) {
    const o = outs[c.key], value = c.kind === 'actuator' ? safeOf(doc, c) : 0;
    if (c.kind === 'actuator' && o?.owed) Object.assign(o, { rest: { value, type: c.type, min: c.min, max: c.max }, to: onlyOff(o, value), done: value, sure: false });
  }
}
/** This controller has carried out the "off", which was this value. Of another value, that says nothing. */
export function carriedOut(o, node, value) {
  o.to = { ...(o.done === value && o.to), [node]: 'off' };
  o.done = value;
}
/** Who has carried it out, if "off" is still this value. Who was only told is asked again. */
export const onlyOff = (o, value) => (o.done === value ? Object.fromEntries(Object.entries(o.to || {}).filter(([, x]) => x === 'off')) : {});
export function askAll(o) {
  for (const k of ['to', 'done']) delete o[k];
}
export function forgetRest(o) {
  o.to = onlyOff(o, o.rest?.value);
  for (const k of ['rest', 'sure']) delete o[k];
}
