// SPDX-License-Identifier: AGPL-3.0-or-later
// Checks and completes an automation document. docs/automation.md is the specification.
import { cleanText } from './text.js';
import { newState, safeOf, same } from './limits.js';

/** Why schedules, rules or dosing are off. These are the owner's own doing, or follow from it. For any other reason there is an alert. */
export const OFF = {
  byOwner: 'You switched it off.',
  stop: 'The emergency stop was pressed.',
  changed: 'It was changed. Preview it again, then switch it on.',
  planChanged: 'The plan was changed. Preview it again, then switch it on.',
  live: 'The project was switched to live hardware.',
  startedOver: 'The saved settings could not be read.',
  givenUp: 'It was off, or stopped, when the other version was given up.',
};
/** At the end of a reason in STOPPED: the schedules did not go off with that stop, so nothing waits after its release. */
const ALREADY_OFF = ' Schedules and rules were off before.';
const OWNERS = new Set(Object.values(OFF));
export const isHubsReason = (reason) => typeof reason === 'string' && reason !== '' && !OWNERS.has(reason) && !reason.endsWith(ALREADY_OFF);
/** Why the hub itself pressed the emergency stop. */
export const STOPPED = {
  olderCopy: 'An older copy of the data was put in place, so nobody can tell what was stopped since.',
  tried: 'Nobody can tell what was stopped while another version was tried.',
  unreadable: 'The settings from before the restore could not be read, so nobody can tell what was stopped.',
};
const BY_HUB = new Set(Object.values(STOPPED));
/** Why the hub pressed the stop, or null when the owner did. @param reason what is saved as the reason for being off */
export function stopReason(reason) {
  const why = typeof reason === 'string' && reason.endsWith(ALREADY_OFF) ? reason.slice(0, -ALREADY_OFF.length) : reason;
  return BY_HUB.has(why) ? why : null;
}
/** What to save when the hub presses the stop. @param was the row until now */
export const stoppedBecause = (why, was) => (was.enabled || isHubsReason(was.off_reason) ? why : why + ALREADY_OFF);
/** What to save when the owner presses the stop. What the hub had switched off before that still waits after the release. */
export const pressedAfter = (reason) => (isHubsReason(reason) ? 'The emergency stop was pressed. The hub had switched off schedules and rules before that.' : OFF.stop);
/** What to save when the owner leaves off what the hub switched off. While the stop is on, it still says who pressed that. */
export function leftOff(reason, stop) {
  if (!stop) return OFF.byOwner;
  const why = stopReason(reason);
  return why ? why + ALREADY_OFF : OFF.stop;
}

export class Refused extends Error {}
const bad = (msg) => {
  throw new Refused(msg);
};

export const EMPTY = Object.freeze({ version: 1, timeZone: 'UTC', sensors: {}, limits: {}, programs: [] });
/** Stands in the copy of a project for the batch it still has to get. No batch ever has this id: real ones are longer. */
export const NO_BATCH = 'b_none';
export const TARGET_MEASURES = ['air_temp', 'humidity', 'water_temp'];

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
function fields(v, what, allowed) {
  if (!isObject(v)) bad(`${what}: this is not in the right format.`);
  for (const k of Object.keys(v)) if (!allowed.includes(k)) bad(`${what}: "${String(k).slice(0, 40)}" is not a known setting.`);
  return v;
}
function whole(v, what, min, max) {
  if (v === undefined) return undefined;
  if (!Number.isInteger(v) || v < min || v > max) bad(`${what} must be a whole number of seconds from ${min} to ${max}.`);
  return v;
}
function number(v, what, min, max) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) bad(`${what} must be a number from ${min} to ${max}.`);
  return v;
}
const time = (v, what) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : bad(`${what} must be a time such as 06:30.`));
const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const isDosing = (c) => /^(ph|ec|orp|ms\/cm|[µμu]s\/cm)$/i.test(c.unit.trim()) || /^(ph|ec|orp)(_|$)|_(ph|ec|orp)$/.test(c.key);

const usual = (p) => JSON.stringify({ ...p, on: 0, name: 0 });

/**
 * @param before the saved document. What a redesign broke in it may stay, switched off, so that the
 *   owner can still change everything else.
 * @returns the checked document, with the plausible range of every sensor it depends on written out.
 */
export function validateAutomation(input, channels, before = EMPTY) {
  const d = fields(input, 'Automation', ['version', 'timeZone', 'sensors', 'limits', 'programs']);
  if (d.version !== 1) bad('This automation format is not supported.');
  let timeZone;
  try {
    if (typeof d.timeZone !== 'string' || d.timeZone.length > 60) throw new Error();
    timeZone = new Intl.DateTimeFormat('en', { timeZone: d.timeZone }).resolvedOptions().timeZone;
  } catch {
    bad('Choose a time zone, such as Europe/Berlin.');
  }
  const byKey = new Map(channels.map((c) => [c.key, c]));
  const known = (key, what) => byKey.get(key) || bad(`${what}: there is no channel called "${String(key).slice(0, 40)}".`);
  const output = (key, what) => {
    const c = known(key, what);
    return c.kind === 'actuator' ? c : bad(`${what}: ${c.label} is a sensor, not an output.`);
  };
  const used = new Set();
  const doc = { version: 1, timeZone, sensors: {}, limits: {}, programs: [] };

  const limits = fields(d.limits ?? {}, 'Limits', [...byKey.keys()]);
  // A safe value alone does not count: every output has one, and the hub writes it down where a design has to keep it.
  if (Object.values(limits).filter((L) => Object.keys(Object(L)).some((k) => k !== 'safe')).length > 40) bad('At most 40 outputs can have limits.');
  for (const [key, raw] of Object.entries(limits)) {
    const c = output(key, 'Limits');
    const L = fields(raw, c.label, ['safe', 'maxOnSec', 'restSec', 'maxDailySec', 'minOnSec', 'minOffSec', 'interlocks']);
    const out = {
      safe: L.safe === undefined ? undefined : number(L.safe, `${c.label}: the safe value`, c.min, c.max),
      maxOnSec: whole(L.maxOnSec, `${c.label}: the longest run`, 1, 86_400),
      restSec: whole(L.restSec, `${c.label}: the break`, 1, 86_400),
      maxDailySec: whole(L.maxDailySec, `${c.label}: the daily limit`, 1, 86_400),
      minOnSec: whole(L.minOnSec, `${c.label}: the shortest run`, 0, 3600),
      minOffSec: whole(L.minOffSec, `${c.label}: the shortest pause`, 0, 3600),
    };
    if (c.type === 'boolean' && out.safe !== undefined && ![0, 1].includes(out.safe)) bad(`${c.label}: the safe value is on or off.`);
    if (out.restSec !== undefined && out.maxOnSec === undefined) bad(`${c.label}: a break needs a longest run.`);
    if (out.minOnSec > (out.maxOnSec ?? Infinity)) bad(`${c.label}: the shortest run is longer than the longest run.`);
    const locks = L.interlocks ?? [];
    if (!Array.isArray(locks) || locks.length > 5) bad(`${c.label}: at most 5 conditions.`);
    if (locks.length) out.interlocks = locks.map((x) => {
      const what = `${c.label}, condition`;
      fields(x, what, ['sensor', 'block', 'at', 'clear']);
      const s = known(x.sensor, what);
      if (s === c) bad(`${what}: an output cannot depend on itself.`);
      used.add(s.key);
      if (s.type === 'boolean') {
        if (!['on', 'off'].includes(x.block) || x.at !== undefined || x.clear !== undefined) bad(`${what}: ${s.label} is either on or off.`);
        return { sensor: s.key, block: x.block };
      }
      if (!['below', 'above'].includes(x.block)) bad(`${what}: choose below or above for ${s.label}.`);
      const at = number(x.at, `${what}: the value for ${s.label}`, s.min, s.max), clear = number(x.clear, `${what}: the value to allow it again`, s.min, s.max);
      if (x.block === 'below' ? clear <= at : clear >= at) bad(`${what}: ${s.label} must ${x.block === 'below' ? 'rise above' : 'fall below'} ${at} ${s.unit} before it is allowed again.`);
      return { sensor: s.key, block: x.block, at, clear };
    });
    doc.limits[key] = compact(out);
  }

  const programs = d.programs ?? [];
  if (!Array.isArray(programs) || programs.length > 50) bad('A project can have up to 50 schedules and rules.');
  const ids = new Set();
  doc.programs = programs.map((p) => {
    const old = isObject(p) && before.programs.find((x) => x.id === p.id);
    try {
      return program(p);
    } catch (e) {
      if (!(e instanceof Refused) || !old || usual(old) !== usual(p) || (p.on && !old.on) || programs.filter((x) => x?.id === p.id).length > 1) throw e;
      return { ...old, on: false };
    }
  });
  function program(p) {
    if (!isObject(p)) bad('A schedule or rule is not in the right format.');
    const name = cleanText(p.name, 60) || bad('Give every schedule and rule a name.');
    const common = ['id', 'name', 'on', 'output', 'value', 'type'];
    if (typeof p.id !== 'string' || !/^[a-z0-9_-]{1,40}$/.test(p.id) || ids.has(p.id)) bad(`${name}: its id is missing, not valid or used twice.`);
    ids.add(p.id);
    if (typeof p.on !== 'boolean') bad(`${name}: say whether it is on.`);
    const c = output(p.output, name);
    const value = number(p.value, `${name}: the value for ${c.label}`, c.min, c.max);
    if (c.type === 'boolean' && ![0, 1].includes(value)) bad(`${name}: ${c.label} is either on or off.`);
    if (same(c, value, safeOf(doc, c))) bad(`${name}: ${c.label} already has this value when nothing runs. Choose another one.`);
    const base = { id: p.id, name, on: p.on, output: c.key, value, type: p.type };

    if (p.type === 'schedule') {
      fields(p, name, [...common, 'days', 'from', 'to', 'everySec', 'forSec']);
      if (!Array.isArray(p.days) || !p.days.length || p.days.some((x) => !Number.isInteger(x) || x < 1 || x > 7)) bad(`${name}: choose at least one day.`);
      const s = { ...base, days: [...new Set(p.days)].sort(), from: time(p.from, `${name}: the start`), to: time(p.to, `${name}: the end`) };
      if (p.everySec === undefined && p.forSec === undefined) return s;
      s.everySec = whole(p.everySec ?? NaN, `${name}: "every"`, 60, 86_400);
      s.forSec = whole(p.forSec ?? NaN, `${name}: "for"`, 1, 86_400);
      if (s.forSec >= s.everySec) bad(`${name}: it must run for less time than there is from one start to the next.`);
      return s;
    }
    if (p.type !== 'rule') bad(`${name}: this must be a schedule or a rule.`);
    fields(p, name, [...common, 'sensor', 'when', 'start', 'stop', 'target']);
    const s = known(p.sensor, name);
    if (s === c) bad(`${name}: an output cannot follow itself.`);
    if (isDosing(s)) bad(`${name}: rules cannot use pH or EC yet. Dosing needs extra protection and will get its own.`);
    used.add(s.key);
    const r = { ...base, sensor: s.key, when: p.when };
    if (s.type === 'boolean') {
      if (!['on', 'off'].includes(p.when) || p.start !== undefined || p.stop !== undefined || p.target !== undefined) bad(`${name}: ${s.label} is either on or off.`);
      return r;
    }
    if (!['above', 'below'].includes(p.when)) bad(`${name}: choose above or below for ${s.label}.`);
    if (p.target !== undefined) {
      if (p.start !== undefined || p.stop !== undefined) bad(`${name}: use either your own values or the target range of a batch.`);
      const t = fields(p.target, name, ['batch', 'measure', 'band']);
      if (typeof t.batch !== 'string' || !/^b_[\w-]{1,40}$/.test(t.batch)) bad(`${name}: choose a batch.`);
      if (!TARGET_MEASURES.includes(t.measure)) bad(`${name}: a rule can follow the air temperature, humidity or water temperature of a batch.`);
      if (s.unit !== (t.measure === 'humidity' ? '%' : '°C')) bad(`${name}: target ranges are in ${t.measure === 'humidity' ? '%' : '°C'}, but ${s.label} is measured in ${s.unit || 'something else'}.`);
      const band = number(t.band, `${name}: the dead band`, 0, s.max - s.min);
      if (band === 0) bad(`${name}: the dead band must be more than 0.`);
      return { ...r, target: { batch: t.batch, measure: t.measure, band } };
    }
    r.start = number(p.start, `${name}: the value to start at`, s.min, s.max);
    r.stop = number(p.stop, `${name}: the value to stop at`, s.min, s.max);
    if (p.when === 'above' ? r.stop >= r.start : r.stop <= r.start) bad(`${name}: it must stop at a ${p.when === 'above' ? 'lower' : 'higher'} value than it starts at. The space between them keeps it from switching all the time.`);
    return r;
  }

  const sensors = fields(d.sensors ?? {}, 'Sensors', [...byKey.keys(), ...Object.keys(before.sensors)]);
  for (const key of new Set([...Object.keys(sensors), ...used])) {
    const c = byKey.get(key);
    if (!c) continue; // removed by a redesign
    let s = fields(sensors[key] ?? {}, c.label, ['maxAgeSec', 'min', 'max']);
    if (before.sensors[key] && JSON.stringify(s) === JSON.stringify(before.sensors[key])) {
      // Saved for the range this sensor had then; keep what still lies within the new one.
      const [lo, hi] = [Math.max(s.min, c.min), Math.min(s.max, c.max)];
      s = lo < hi ? { ...s, min: lo, max: hi } : { maxAgeSec: s.maxAgeSec };
    }
    const min = number(s.min ?? c.min, `${c.label}: the lowest believable reading`, c.min, c.max), max = number(s.max ?? c.max, `${c.label}: the highest believable reading`, c.min, c.max);
    if (max <= min) bad(`${c.label}: the highest believable reading must be above the lowest.`);
    const checked = { maxAgeSec: whole(s.maxAgeSec ?? 60, `${c.label}: how old a reading may be`, 5, 3600), min, max };
    if (used.has(key)) doc.sensors[key] = checked;
  }
  return doc;
}

/** Outputs that would go to another value when nothing may run. */
export const otherSafe = (before, after, channels) => channels.filter((c) => c.kind === 'actuator' && safeOf(before, c) !== safeOf(after, c)).map((c) => c.key);

/** Which protections the new document weakens. Those need an authenticator code. */
export function loosened(before, after, channels) {
  const out = new Set(otherSafe(before, after, channels));
  const at = (v, other) => v ?? other;
  for (const [key, a] of Object.entries(before.limits)) {
    const b = after.limits[key] || {};
    const weaker =
      at(b.maxOnSec, Infinity) > at(a.maxOnSec, Infinity) ||
      at(b.maxDailySec, Infinity) > at(a.maxDailySec, Infinity) ||
      (a.maxOnSec !== undefined && at(b.restSec, 60) < at(a.restSec, 60)) ||
      at(b.minOffSec, 0) < at(a.minOffSec, 0) ||
      at(b.minOnSec, 0) > at(a.minOnSec, 0) ||
      (a.interlocks || []).some((x) => !(b.interlocks || []).some((y) => JSON.stringify(x) === JSON.stringify(y)));
    if (weaker) out.add(key);
    if (a.maxDailySec !== undefined && before.timeZone !== after.timeZone) out.add(key); // a new midnight starts a new day
    for (const { sensor } of a.interlocks || []) {
      const [x, y] = [before.sensors[sensor], after.sensors[sensor]];
      if (x && y && (y.maxAgeSec > x.maxAgeSec || y.min < x.min || y.max > x.max)) out.add(key);
    }
  }
  return [...out];
}

/** The channels a document depends on, as text: if this changes, it has to be previewed again. */
export function channelPrint(doc, channels) {
  const keys = new Set([...Object.keys(doc.limits), ...Object.keys(doc.sensors), ...doc.programs.map((p) => p.output)]);
  return JSON.stringify([...keys].sort().map((k) => {
    const c = channels.find((x) => x.key === k);
    return c ? [k, c.kind, c.type, c.unit, c.min, c.max] : [k, null];
  }));
}

/** All that an AI connection must leave as it is for an output in use: what it allows, and what the owner knows it by. */
export const outputFacts = (c) => JSON.stringify([c.kind, c.type, c.min, c.max, c.label, c.unit, c.step, c.precision]);

/**
 * Why the channels may not be changed like this, or null. Limits and the emergency stop work through
 * the channels, so a redesign must not be a way around them.
 * @param agent whether an AI connection asks, not the owner
 */
export function designConflict(doc, before, after, { agent, stop, live }) {
  const next = new Map(after.map((c) => [c.key, c]));
  const shape = (c) => c && [c.kind, c.type, c.min, c.max].join(' ');
  const facts = (c) => c && (agent ? outputFacts(c) : shape(c));
  const outputs = [...before, ...after].filter((c) => c.kind === 'actuator' && facts(before.find((x) => x.key === c.key)) !== facts(next.get(c.key)));
  const names = [...new Set(outputs.map((c) => c.label))].join(', ');
  if (outputs.length && stop) return `The emergency stop is on, so outputs cannot be added, removed or changed now: ${names}. The owner has to release it first.`;
  if (outputs.length && agent && live) return `This project controls live hardware, so a connection cannot add, remove or change its outputs: ${names}. Ask the owner to make this change, or to switch to Simulation while you redesign.`;
  const limited = outputs.filter((c) => doc.limits[c.key]);
  if (limited.length && agent) return `The owner has set limits for ${limited.map((c) => c.label).join(', ')}. A connection cannot remove or change an output that has limits.`;
  for (const [key, L] of Object.entries(doc.limits)) {
    const out = before.find((c) => c.key === key);
    for (const { sensor } of L.interlocks || []) {
      const a = before.find((c) => c.key === sensor), b = next.get(sensor);
      if (!a || (b && a.type === b.type && a.unit === b.unit && a.kind === b.kind && (!agent || shape(a) === shape(b)))) continue;
      return `${out?.label ?? key} has a condition that depends on ${a.label}. ${agent ? 'Ask the owner to change that condition' : 'Change that condition on the Automation page'} first.`;
    }
  }
  try {
    validateAutomation({ ...doc, programs: [] }, after, doc);
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    return `The saved limits no longer fit these channels. ${e.message} Change the limits on the Automation page first.`;
  }
  return null;
}

/** What is saved about a project, or an error if any of it cannot be relied on. The hub then stops the project. */
export function checkSaved(r, channels) {
  const doc = JSON.parse(r.doc), saved = JSON.parse(r.state), state = isObject(saved) ? { ...newState(), ...saved } : null;
  if (!isObject(doc) || !isObject(doc.sensors) || !isObject(doc.limits) || !Array.isArray(doc.programs) || !doc.programs.every(isObject)) throw new Error('the settings are incomplete');
  if (!isObject(state) || !Object.keys(newState()).every((k) => isObject(state[k]) && Object.values(state[k]).every((v) => (['rules', 'locks'].includes(k) ? v !== null : isObject(v))))) throw new Error('the running times are incomplete');
  if (!Object.values(state.real).every((x) => typeof x.key === 'string' && typeof x.node === 'string')) throw new Error('the list of running outputs is incomplete');
  // Limits always fit the channels, because a redesign that breaks them is refused.
  validateAutomation({ ...doc, programs: [] }, channels, doc);
  return { doc, state };
}
