// SPDX-License-Identifier: AGPL-3.0-or-later
// Keeps the dosing plan, its state, log and calibrations, and asks dosing.js what to wish for.
// It never commands an output. automation.js calls run() once a second and treats the result like the wish
// of a schedule: limits, the emergency stop and manual control come first. See docs/dosing.md.
import { mustBeActive } from './archive.js';
import { log } from './log.js';
import { audit, col, db, transaction } from './store.js';
import * as S from './security.js';
import { uptime } from './clock.js';
import { HttpError } from './security.js';
import { BY_OWNER, PlanError, checkPlan, decide, isLoose, isPlan, newDosing, pumpsOf, runsOn, usedOf } from './dosing.js';
import { Tank, tankFor } from './dosing-sim.js';
import { newState, noteSent, step, wallClock } from './limits.js';
import { broadcast, latest } from './telemetry.js';
import { namesIn, spoken } from './names.js';
import { NO_BATCH, OFF, isHubsReason } from './automation-format.js';

const now = S.now;
const LOOSE_MS = 60_000; // a pump that ran on is named for this long after it was seen last, so that one that chatters does not change the text
const EARLY_MS = 45_000; // after a start, until it is known which pumps run on
const SAVE_MS = 10_000; // while a pump runs or liquid mixes; a crash during a dose counts the most it could be
const LOG_ROWS = 2000;
const NAME = 'Dosing';

const q = {
  load: db.prepare('SELECT * FROM dosing WHERE project = ?'),
  save: db.prepare('INSERT OR REPLACE INTO dosing (project, plan, state, enabled, off_reason, previewed) VALUES (:project, :plan, :state, :enabled, :offReason, :previewed)'),
  // A plan that cannot be read stays as it is until the owner has decided. It must not start dosing should it be readable again.
  saveState: db.prepare('UPDATE dosing SET state = :state, off_reason = CASE WHEN enabled = 1 THEN :why ELSE off_reason END, enabled = NULL WHERE project = :project'),
  log: db.prepare('INSERT INTO dosing_log (project, ts, type, data) VALUES (?, ?, ?, ?)'),
  recent: db.prepare('SELECT ts, type, data FROM dosing_log WHERE project = ? ORDER BY id DESC LIMIT ?'),
  trim: db.prepare('DELETE FROM dosing_log WHERE project = :project AND id <= (SELECT id FROM dosing_log WHERE project = :project ORDER BY id DESC LIMIT 1 OFFSET :keep)'),
  calibrate: db.prepare('INSERT INTO calibrations (project, probe, ts, note, before, after) VALUES (:project, :probe, :ts, :note, :before, :after)'),
  calibrated: db.prepare('SELECT ts, note, before, after FROM calibrations WHERE project = ? AND probe = ? ORDER BY id DESC LIMIT 1'),
  batch: db.prepare('SELECT name, stages, stage FROM batches WHERE id = ? AND project = ? AND finished IS NULL'),
};

const loaded = new Map(); // projectId -> what is saved, plus what only matters now

function of(project) {
  let d = loaded.get(project.id);
  if (d) return d;
  const r = q.load.get(project.id);
  d = {
    project: project.id, plan: null, state: r ? null : newDosing(), enabled: false, offReason: null, previewed: null, broken: false,
    restarted: true, wish: null, status: null, savedAt: -Infinity, unsaved: false, resume: false, rows: 0,
    loadedAt: uptime(),
    ranOn: {}, // pumps that ran although they should be off: output -> ms since they were last not known to be off
    start: null, skipped: 0, // a dose that is to begin once it is written down, and the time not yet looked at because of it
    due: false, pending: [], offs: [], failed: null, // for flush(): lines for the log, and why it is off for the audit log
  };
  if (r) {
    try {
      const plan = JSON.parse(r.plan);
      if (plan !== null && !isPlan(plan)) throw new Error('it does not have the form of a plan');
      Object.assign(d, { plan, enabled: !!r.enabled, offReason: r.off_reason, previewed: r.previewed });
    } catch (e) {
      log.error('dosing_unreadable', `The dosing plan of project ${project.id} cannot be read, so nothing is dosed.`, { error: e });
      d.broken = true;
    }
    try {
      d.state = JSON.parse(r.state);
    } catch {
      /* stays null: decide() then counts the amounts for 24 hours as used up */
    }
  }
  loaded.set(project.id, d);
  return d;
}

function save(d) {
  if (d.broken) q.saveState.run({ project: d.project, why: 'The saved plan could not be read for a while.', state: JSON.stringify(d.state) });
  else q.save.run({ project: d.project, plan: JSON.stringify(d.plan), state: JSON.stringify(d.state), enabled: d.enabled ? 1 : null, offReason: d.offReason, previewed: d.previewed });
  d.savedAt = uptime();
  d.unsaved = false;
}

/** Save a change, or leave everything as it was. */
function change(d, next, note) {
  const before = { unsaved: d.unsaved, savedAt: d.savedAt, ...Object.fromEntries(Object.keys(next).map((k) => [k, d[k]])) };
  Object.assign(d, next);
  try {
    transaction(() => {
      save(d);
      note?.();
    });
  } catch (e) {
    Object.assign(d, before);
    throw e;
  }
}

const isDosing = (d) => ['dosing', 'ending'].includes(d.state?.phase);
/** The plan for the copy of a project: off, not previewed, for no batch yet, and without anything that was given or calibrated. */
export function copyPlan(from, to) {
  const { plan, broken } = of(from);
  if (broken) throw new HttpError(409, 'dosing_unreadable', 'The saved dosing plan of this project cannot be read. Delete it on the Dosing page first.');
  if (plan) change(of(to), { plan: { ...structuredClone(plan), batch: NO_BATCH } });
}

/** The plan that amounts are counted for. Without one it is the last, because its liquids still count for a plan that is made soon after. */
function countedPlan(d) {
  if (d.plan || typeof d.state?.plan !== 'string') return d.plan;
  if (d.last?.text !== d.state.plan) {
    let plan = null;
    try {
      plan = JSON.parse(d.state.plan);
    } catch {
      /* none */
    }
    d.last = { text: d.state.plan, plan: isPlan(plan) ? plan : null };
  }
  return d.last.plan;
}
const pumpKeys = (d) => (d.plan ? pumpsOf(d.plan).map((p) => p.output) : []);

/** Everything that a preview was made for. */
function printOf(plan, channels, limits) {
  const keys = [plan.sensors.ph, plan.sensors.ec, plan.sensors.level, plan.mixer, ...pumpsOf(plan).map((p) => p.output)];
  const shape = keys.map((k) => channels.find((c) => c.key === k)).map((c) => c && [c.key, c.kind, c.type, c.unit, c.min, c.max]);
  return S.sha256(JSON.stringify([plan, shape, keys.map((k) => limits[k] ?? null)]));
}

/** Why this plan cannot be used with these channels, limits and programs, or null. */
function unfit(plan, channels, doc) {
  try {
    checkPlan(plan, channels, doc.limits);
  } catch (e) {
    if (e instanceof PlanError) return e.message;
    throw e;
  }
  const taken = doc.programs.find((p) => pumpsOf(plan).some((x) => x.output === p.output));
  return taken ? `“${taken.name}” on the Automation page uses the pump "${taken.output}". A dosing pump cannot have a schedule or rule.` : null;
}

function targetsOf(project, plan) {
  const b = q.batch.get(plan.batch, project.id);
  const t = b && JSON.parse(b.stages).find((s) => s.id === b.stage)?.targets;
  return { ph: t?.ph, ec: t?.ec };
}
const calibratedAt = (project) => Object.fromEntries(['ph', 'ec'].map((k) => [k, q.calibrated.get(project.id, k)?.ts]));

/* ---------- running ---------- */

/** For pumps of a plan: who holds them by hand, and why others may not run. */
function heldBy(d, plan, { outs, manual }) {
  const byHand = {}, blocked = {};
  for (const { output: key } of pumpsOf(plan)) {
    if (outs[key]?.blocked) blocked[key] = outs[key].blocked;
    if (manual[key]?.value === 0) blocked[key] = manual[key].by === 'agent' ? 'an AI connection switched it off' : BY_OWNER;
    // Told to run, and not by the last wish from here.
    const isOurs = d.wish ? d.wish[key] > 0 : d.state?.dose?.output === key; // after a restart, the dose tells
    if ((outs[key]?.sent > 0 && !isOurs) || manual[key]?.value > 0) byHand[key] = true;
  }
  return { byHand, blocked };
}

/**
 * One look, once a second and before each command from a person.
 * @param x { elapsed, stop, byHub, readings, usable, outs, manual, doc } usable and outs are those of the last step of limits.js
 * @returns { output: { value: 0 or 1, name } } for every dosing pump, or null while dosing is off
 */
export function run(project, x) {
  const d = of(project), plan = countedPlan(d);
  d.start = null;
  if (!project.sim?.enabled) return settle(project);
  if (!plan) return null;
  if (d.enabled) {
    const why = project.archived ? OFF.byOwner : x.stop ? (x.byHub ? 'The hub pressed the emergency stop.' : OFF.stop) : unfit(plan, project.channels, x.doc)
      || (d.previewed !== printOf(plan, project.channels, x.doc.limits) ? 'A channel or limit that it uses was changed. Run a preview again.' : null);
    if (why) switchOff(project, d, why);
  }
  const { restarted, resume } = d, elapsed = x.elapsed + d.skipped;
  const r = decide(plan, d.state, {
    elapsed, now: now(), on: d.enabled, stop: x.stop, resume, restarted, readings: x.readings, usable: x.usable,
    ...heldBy(d, plan, x), targets: targetsOf(project, plan), isBatchOver: !q.batch.get(plan.batch, project.id), calibrated: calibratedAt(project),
  });
  // First written down, then dosed: otherwise a restart would forget that it was given. flush() does it for all projects
  // at once, and only after every "off" went out. Until then, nothing of this look counts.
  if (r.state.phase === 'dosing' && d.state?.phase !== 'dosing') {
    Object.assign(d, { start: r, skipped: elapsed, wish: {}, due: true });
    return wishes(d);
  }
  const news = r.events.length > 0 || r.state.phase !== d.state?.phase;
  Object.assign(d, { state: r.state, skipped: 0, ranOn: stillNamed(project, d.ranOn, r.status, elapsed) });
  if (news || d.unsaved || uptime() - d.savedAt >= SAVE_MS) note(d, r.events);
  const said = d.status?.text;
  Object.assign(d, { restarted: false, resume: false, status: r.status, wish: r.outputs });
  if (news || said !== r.status.text) broadcast(project.id, 'dosing', { has: hasDosing(project) });
  return wishes(d);
}
const lines = (events) => events.map(({ type, ...data }) => [now(), type, JSON.stringify(data)]);
/** To be saved by flush(), once the outputs have their commands. */
const note = (d, events) => Object.assign(d, { due: true, pending: [...d.pending, ...lines(events)].slice(-200) });
function put(d, stateOnly) {
  const { savedAt, unsaved, state } = d;
  try {
    if (d.start) d.state = d.start.state;
    save(d);
  } finally {
    Object.assign(d, { savedAt, unsaved, state }); // until it is committed
  }
  if (stateOnly) return;
  const all = [...d.pending, ...lines(d.start?.events || [])];
  for (const x of d.offs) audit(x.actor, 'dosing_off', x.text, x.ip);
  for (const line of all) q.log.run(d.project, ...line);
  if (all.length && d.rows++ % 50 === 0) q.trim.run({ project: d.project, keep: LOG_ROWS });
}
/**
 * Write down what has happened, with one wait for the disk for all projects. Call it after the commands went out: a slow
 * or full disk must not hold up an "off". What cannot be saved is tried again.
 * @param only the id of one project @param starts may doses begin? Then look at those projects again, to run their pumps
 * @returns { error, started: ids of the projects where a dose begins now }
 */
export function flush({ only, starts = false } = {}) {
  const out = { error: null, started: new Set() };
  const fail = (d, e) => {
    if (!d.failed) log.warn('dosing_not_saved', `dosing: could not save its state: ${e.message}`); // once, until it works again
    Object.assign(d, { unsaved: true, failed: e });
    out.error = e;
    if (d.start) {
      d.status = { ...d.start.status, phase: d.state?.phase, text: 'Waiting: the hub cannot save anything. Is the disk full?' };
      Object.assign(d, { start: null, skipped: 0 });
    }
    try {
      transaction(() => put(d, true)); // the amounts matter more than their lines in the log
      d.savedAt = uptime();
    } catch {
      /* tried again next time */
    }
  };
  const attempt = (some) => {
    try {
      transaction(() => some.forEach((d) => put(d)));
    } catch (e) {
      if (some.length > 1) some.forEach((d) => attempt([d])); // one cannot hold up the others
      else fail(some[0], e);
      return;
    }
    for (const d of some) {
      Object.assign(d, { savedAt: uptime(), unsaved: false, due: false, pending: [], offs: [], failed: null });
      if (!d.start) continue;
      Object.assign(d, { state: d.start.state, status: d.start.status, start: null, skipped: 0, restarted: false, resume: false });
      out.started.add(d.project);
      broadcast(d.project, 'dosing', { has: true });
    }
  };
  const all = [...loaded.values()].filter((d) => d.due && (!only || d.project === only) && col.projects.get(d.project));
  if (!starts) for (const d of all) d.start = null; // the next look comes to the same result
  if (all.length) attempt(all);
  return out;
}

/**
 * The project is on live hardware: what was dosed in Simulation says nothing about a real tank, so nothing of it goes on
 * there. A dose or a run by hand that was going on is over, and the most it could have been is counted.
 */
export function settle(project) {
  const d = of(project), plan = countedPlan(d);
  if (project.sim?.enabled) return null;
  if (d.enabled) switchOff(project, d, OFF.live);
  if (plan && (isDosing(d) || Object.values(d.state?.other || {}).some((o) => o?.ms))) {
    const r = decide(plan, d.state, { elapsed: 0, now: now(), on: false, restarted: 'live', readings: {}, calibrated: {} });
    d.state = r.state;
    note(d, r.events);
  }
  Object.assign(d, { restarted: true, resume: false, wish: null, status: null, ranOn: {}, start: null, skipped: 0 });
  return null;
}
/** Pumps that ran on, until they have been off for a while. One that is not known to be off stays. */
function stillNamed(project, ranOn, { loose, running, unheard }, elapsed) {
  const isThere = (k) => project.channels.some((c) => c.key === k);
  const old = Object.entries(ranOn).filter(([k]) => isThere(k)).map(([k, ms]) => [k, running.includes(k) || unheard.includes(k) ? 0 : ms + Math.min(elapsed, 5000)]); // one look after a sleep says little
  return Object.fromEntries([...old.filter(([, ms]) => ms < LOOSE_MS), ...loose.map((k) => [k, 0])]);
}
/** Only while it is on. After that, automation.js stops what it left running. */
const wishes = (d) => (d.enabled ? Object.fromEntries(pumpKeys(d).map((k) => [k, { value: d.wish[k] || 0, name: NAME }])) : null);

/** It is off at once. flush() writes it down. */
function switchOff(project, d, reason, actor = 'hub', ip = '') {
  Object.assign(d, { enabled: false, offReason: reason, due: true });
  d.offs.push({ actor, text: `${project.name}: ${reason}`, ip });
}

/** The owner wants it off, or to stay off. */
export function leaveOff(project, ip) {
  const d = of(project);
  if (d.enabled || (d.plan && isHubsReason(d.offReason))) switchOff(project, d, OFF.byOwner, 'owner', ip);
}

/** Does dosing use this output? Then no schedule, rule or AI connection may. */
export function usesOutput(project, key) {
  const d = of(project), plan = d.broken ? countedPlan(d) : d.plan;
  return !!plan && pumpsOf(plan).some((p) => p.output === key);
}
/** Is there anything to look after? */
export const isPresent = (project) => !!project.sim?.enabled && !!countedPlan(of(project));
/** Someone runs this pump by hand from now on. Saved before it runs, so that a crash counts the most it can give. */
export function byHand(project, key) {
  if (project.sim?.enabled && usesOutput(project, key)) flush({ only: project.id });
}
/** Does dosing rely on this output, as a pump or as the mixer? */
export const reliesOn = (project, key) => usesOutput(project, key) || of(project).plan?.mixer === key;
/** Is this sensor or output named in the plan? */
export const inPlan = (project, key) => named(of(project).plan, key);
const named = (plan, key) => !!plan && [...Object.values(plan.sensors), plan.mixer, ...pumpsOf(plan).map((p) => p.output)].includes(key);
/** Or was it in the last one, or are amounts still counted for it? Then nothing new may take its key. */
export function remembers(project, key) {
  const d = of(project), { used, other, leaving, dose } = d.state || {};
  return inPlan(project, key) || named(countedPlan(d), key) || !!used?.some((e) => e.output === key) || Object.hasOwn(other || {}, key) || Object.hasOwn(leaving || {}, key) || dose?.output === key;
}
/** Does the project use dosing at all? Only then its page is shown. */
export const hasDosing = (project) => !!of(project).plan || of(project).broken;
/** What goes on only once the owner has looked: { kind, subject, label, detail }, or for a pump of which that is not known, isUnsure. Dosing that waits and then goes on by itself is not in it, unless the owner has to do something for that and a day has passed (kind 'wait'). */
export function waitsForOwner(project) {
  const d = of(project);
  if (!project.sim?.enabled) return [];
  // First of all, and also while dosing is off, has no plan any more or cannot be read: a pump that nobody stops.
  const plan = countedPlan(d), why = d.state?.phase === 'stopped' ? d.state.why : null, keys = plan ? pumpsOf(plan).map((p) => p.output) : [];
  const isStopped = !!d.plan && !d.broken && isLoose(why, keys); // until the owner continues
  const named = isStopped || d.status?.loose.length ? keys.filter((k) => Object.hasOwn(d.ranOn, k) && !(isStopped && isLoose(why, [k]))) : [];
  const texts = [...(isStopped ? [why] : []), ...named.map(runsOn)];
  // Not known to be off: right after a start, or without a report. That opens no alert, and ends none.
  const isUnsure = plan && (!d.status || [...d.status.running, ...d.status.unheard].some((k) => project.channels.some((c) => c.key === k)));
  // Right after a start, nobody knows yet which others run on. Until then, what the alert says stays as it is.
  const isEarly = uptime() - d.loadedAt < EARLY_MS && (!d.status || [...d.status.running, ...d.status.unheard].some((k) => !named.includes(k) && !(isStopped && isLoose(why, [k]))));
  const loose = !texts.length ? (isUnsure ? [{ kind: 'pump', subject: 'dosing', isUnsure: true }] : []) : [{ kind: 'pump', subject: 'dosing', isUnsure: isEarly, label: 'A dosing pump', detail: `${texts.join(' ')}${isStopped ? ' Nothing is dosed until you press Continue on the Dosing tab. First check the tank: nobody knows how much went in.' : ''}` }];
  return [...loose, ...othersThatWait(d, isStopped)];
}
function othersThatWait(d, isTold) {
  if (d.broken) return [{ kind: 'off', subject: 'plan', label: NAME, detail: 'The saved dosing plan cannot be read, so nothing is dosed. On the Dosing tab, make a new plan or delete this one, or restore a backup.' }];
  if (!d.plan) return [];
  if (!d.enabled) return isHubsReason(d.offReason) ? [{ kind: 'off', subject: 'dosing', label: NAME, detail: `${d.offReason} Look at the plan and the tank, then preview dosing and switch it on again on the Dosing tab.` }] : [];
  return d.state?.phase === 'stopped' && !isTold ? [{ kind: 'dosing', subject: 'dosing', label: NAME, detail: `${d.state.why} Nothing is dosed until you press Continue on the Dosing tab. First check that every pump is off, that the tank is mixed, and that pH and EC read what you expect.` }]
    : Object.entries(d.state?.needs || {}).filter(([, x]) => x.isDue).map(([subject, x]) => ({ kind: 'wait', subject, label: NAME, detail: x.text }));
}
/** What to tell the owner before a run by hand that can give more than the amount for 24 hours, or null. @param sec the longest it may run */
export function overDay(project, c, sec) {
  if (!project.sim?.enabled || !usesOutput(project, c.key)) return null; // amounts count in Simulation only
  const { plan, state } = of(project), p = plan && pumpsOf(plan).find((x) => x.output === c.key);
  if (!p) return null;
  const { label } = namesIn(project).find((x) => x.key === c.key) ?? c, used = usedOf(plan, state)[c.key], more = sec * p.mlPerSec, ml = (v) => Math.round(v * 10) / 10;
  if (used + more <= p.dailyMl) return null;
  const given = used >= 1e6 ? `Nobody knows how much ${label} gave in the last 24 hours, so its amount of ${p.dailyMl} mL counts as used up.` : `${label} gave ${ml(used)} of at most ${p.dailyMl} mL in the last 24 hours.`;
  return `${given} This run can add up to ${ml(more)} mL. Its other limits still hold.`;
}
/** Is dosing on, so that a person who sets this output does so for a limited time? */
export const runsOutput = (project, key) => !!project.sim?.enabled && of(project).enabled && usesOutput(project, key);

/* ---------- the pretend tank ---------- */

const tanks = new Map(); // projectId -> { tank, plan }

/** Lets the simulated pH and EC follow the pumps of the plan. Changes `vals`. */
export function simulateTank(project, vals, dt) {
  const { plan } = of(project);
  if (!plan) return void tanks.delete(project.id);
  let t = tanks.get(project.id);
  const text = JSON.stringify(plan);
  if (t?.plan !== text) tanks.set(project.id, (t = { plan: text, tank: tankFor(plan, { ph: vals[plan.sensors.ph], ec: vals[plan.sensors.ec] }) }));
  t.tank.step(dt * 1000, vals, vals[plan.mixer] > 0);
  const { ph, ec } = t.tank.read();
  Object.assign(vals, { [plan.sensors.ph]: ph, [plan.sensors.ec]: ec });
}

const breathe = () => new Promise((r) => setImmediate(r));

/** Play a plan for a day, with the real decision and the real limits, in a tank that begins outside its ranges. */
export async function previewPlan(project, plan, doc, start = {}) {
  const targets = targetsOf(project, plan), from = now(), clock = wallClock(doc.timeZone);
  if (!targets.ph || !targets.ec) throw new HttpError(409, 'no_targets', 'The batch has no pH and EC range for its stage now. Add them under “Plant records” first.');
  const tank = tankFor(plan, { ph: Math.min(9, targets.ph[1] + 0.6), ec: Math.max(0.1, targets.ec[0] - 0.2), ...start });
  const limits = newState(), level = project.channels.find((c) => c.key === plan.sensors.level), pumps = pumpsOf(plan).map((p) => p.output);
  const events = [], trace = [], usedUp = {}, held = {}; // output -> { reason, sec }
  const others = Object.fromEntries(Object.entries(latest(project.id)).map(([k, x]) => [k, x.v])); // conditions may ask for any channel
  let state = newDosing(), doing = {}, usable = {}, status = null, pause = performance.now();
  for (let i = 0; i < 86_400; i++) {
    const t = from + i * 1000, at = clock(t), read = tank.read();
    const values = { ...others, ...Object.fromEntries(pumps.map((k) => [k, 0])), [plan.sensors.ph]: read.ph, [plan.sensors.ec]: read.ec, [plan.sensors.level]: level.max, [plan.mixer]: 1, ...doing };
    const readings = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, { v, age: 0 }]));
    const blocked = Object.fromEntries(pumps.filter((k) => limits.outs[k]?.blocked).map((k) => [k, limits.outs[k].blocked]));
    const r = decide(plan, state, { elapsed: i ? 1000 : 0, now: t, on: true, readings, usable, blocked, targets, calibrated: { ph: from, ec: from } });
    ({ state, status } = r);
    const amount = /^Waiting: the amount of (.+) for 24 hours is used up/.exec(status.text)?.[1];
    if (amount) usedUp[amount] ??= t;
    for (const e of r.events) if (events.length < 300) events.push({ ...e, t });
    const wishes = Object.fromEntries(pumps.map((k) => [k, { value: r.outputs[k] || 0, name: NAME }]));
    const s = step({ ...doc, programs: [] }, project.channels, limits, { elapsed: i ? 1000 : 0, at, readings, wishes });
    ({ usable } = s);
    const told = Object.fromEntries(pumps.map((k) => [k, s.outputs[k]?.value ?? 0]));
    for (const k of pumps) {
      noteSent(limits, k, told[k]);
      const reason = limits.outs[k]?.blocked;
      if (reason) held[k] = { reason, sec: (held[k]?.sec || 0) + 1 };
    }
    doing = tank.step(1000, told);
    if (i % 300 === 0) trace.push([t, read.ph, read.ec]);
    if (performance.now() - pause > 12) {
      await breathe();
      pause = performance.now();
    }
  }
  // Held back nearly all day: what else the plan does was not really tried.
  const never = Object.fromEntries(Object.entries(held).filter(([, x]) => x.sec > 86_000).map(([k, x]) => [k, x.reason]));
  return { never, usedUp, from, to: from + 86_400_000, targets, trace, events: events.map((e) => (e.why ? { ...e, why: spoken(project, e.why) } : e)), given: Object.fromEntries(pumps.map((k) => [k, Math.round(tank.given[k] * 10) / 10])), end: spoken(project, status.text) };
}

/* ---------- routes ---------- */

const stopId = (d) => `${d.state.stops} ${d.state.why}`;

/** What the owner and AI connections may see. */
export function dosingView(project, { log: rows = 60 } = {}) {
  const d = of(project), { plan } = d, used = plan ? usedOf(plan, d.state) : {};
  const { running: _, unheard: __, ...status } = d.status ?? {}; // these two are only for the alert
  const say = (text) => spoken(project, text);
  if (status.text) status.text = say(status.text);
  return {
    plan, enabled: d.enabled && !!project.sim?.enabled, offReason: d.enabled ? null : say(d.offReason), broken: d.broken, simulation: !!project.sim?.enabled, unsaved: d.unsaved,
    status: plan && d.status ? status : null, stopId: d.state?.phase === 'stopped' ? stopId(d) : null, stopped: plan && project.sim?.enabled && d.state?.phase === 'stopped' ? say(d.state.why) : null, targets: plan ? targetsOf(project, plan) : null,
    // Of the last 24 hours, without the time in which the hub was off. `ml` is never more than `of` when nobody knows how much it was.
    used: plan ? Object.fromEntries(pumpsOf(plan).map((p) => [p.output, { ml: used[p.output] >= 1e6 ? p.dailyMl : Math.round(used[p.output] * 10) / 10, of: p.dailyMl }])) : {},
    calibration: Object.fromEntries(['ph', 'ec'].map((k) => [k, q.calibrated.get(project.id, k) ?? null])),
    log: q.recent.all(project.id, rows).map((r) => {
      const e = JSON.parse(r.data);
      return { ts: r.ts, type: r.type, ...e, ...(e.why && { why: say(e.why) }), ...(e.how && { how: say(e.how) }) };
    }),
  };
}

/** @param docOf (project) => its limits and programs @param look (project) => take the change in at once */
export function registerDosing(route, { docOf, stopped, look }) {
  const get = (ctx) => col.projects.get(ctx.params.id) || (() => { throw new HttpError(404, 'not_found'); })();
  const view = (project) => {
    const d = of(project);
    return { ...dosingView(project), base: S.sha256(JSON.stringify(d.plan)), previewed: !!d.plan && d.previewed === printOf(d.plan, project.channels, docOf(project).limits), unfit: d.plan ? spoken(project, unfit(d.plan, project.channels, docOf(project))) : null, isStopOn: !!stopped(project) };
  };
  const refuse = (code, message) => {
    throw new HttpError(409, code, message);
  };
  const fit = (project, plan) => {
    const why = unfit(plan, project.channels, docOf(project));
    if (why) throw new HttpError(400, 'bad_plan', spoken(project, why));
    if (!q.batch.get(plan.batch, project.id)) throw new HttpError(400, 'bad_plan', 'Choose a batch that is still growing.');
  };
  const needPlan = (d) => d.plan || refuse('no_plan', 'Save a dosing plan first.');

  route('GET', '/api/projects/:id/dosing', { auth: 'session' }, (ctx) => view(get(ctx)));

  route('PUT', '/api/projects/:id/dosing', { auth: 'sudo' }, (ctx) => {
    const project = get(ctx), d = of(project), { plan } = ctx.body;
    look(project); // a dose may have been cut off by a sleep or by live hardware
    if (ctx.body.base !== S.sha256(JSON.stringify(d.plan))) refuse('dosing_changed', 'The plan was changed in another window. Load it again, then make your change.');
    if (isDosing(d)) refuse('dose_running', 'A dose is being given. Wait until it is over, or switch dosing off first.');
    if (plan !== null) {
      fit(project, plan);
      // Out of the plan, nobody would watch it any more. Without a plan, those of the last one still are.
      const last = countedPlan(d), isOnOrLost = (k) => d.status?.running.includes(k) || (d.status?.unheard.includes(k) && Object.hasOwn(d.ranOn, k));
      const key = last && pumpsOf(last).map((p) => p.output).find((k) => isOnOrLost(k) && !pumpsOf(plan).some((p) => p.output === k));
      if (key) refuse('pump_running', spoken(project, `The pump "${key}" still runs, or ran on when it was last heard from. Cut its power and wait until it is off, then take it out of the plan.`));
    }
    if (d.broken || JSON.stringify(plan) !== JSON.stringify(d.plan)) {
      // The state stays: what was given in the last 24 hours counts for the new plan as well.
      change(d, { plan, broken: false, enabled: false, previewed: null, offReason: d.enabled ? OFF.planChanged : null, status: null },
        () => audit('owner', plan ? 'dosing_plan_changed' : 'dosing_plan_deleted', project.name, ctx.ip));
    }
    look(project);
    broadcast(project.id, 'dosing', { has: hasDosing(project) });
    return view(project);
  });

  let busy = false;
  route('POST', '/api/projects/:id/dosing/preview', { auth: 'session' }, async (ctx) => {
    const project = get(ctx), plan = ctx.body.plan === undefined ? needPlan(of(project)) : ctx.body.plan, doc = docOf(project);
    fit(project, plan);
    if (busy) throw new HttpError(429, 'busy', 'Another preview is running. Try again in a moment.');
    if (!S.rateLimit('preview', 20, 60_000)) throw new HttpError(429, 'rate_limited', 'Too many previews. Wait a minute.');
    const seen = printOf(plan, project.channels, doc.limits);
    busy = true;
    try {
      const preview = await previewPlan(project, plan, doc);
      const p = col.projects.get(project.id);
      if (p && of(p).plan && printOf(of(p).plan, p.channels, docOf(p).limits) === seen) change(of(p), { previewed: seen });
      return { preview, dosing: view(p || project) };
    } finally {
      busy = false;
    }
  });

  route('POST', '/api/projects/:id/dosing/on', { auth: 'sudo', emptyOk: true }, (ctx) => {
    const project = get(ctx), d = of(project), plan = needPlan(d);
    mustBeActive(project);
    if (!project.sim?.enabled) refuse('simulation_only', 'Dosing only runs in Simulation. It has never been tried with a real pump, probe or tank.');
    if (stopped(project)) refuse('stopped', 'Release the emergency stop first.');
    fit(project, plan);
    if (d.previewed !== printOf(plan, project.channels, docOf(project).limits)) refuse('preview_first', 'Run a preview of exactly this plan and these limits first.');
    if (!d.enabled) change(d, { enabled: true, offReason: null }, () => audit('owner', 'dosing_on', project.name, ctx.ip));
    look(project);
    return view(project);
  });

  route('POST', '/api/projects/:id/dosing/off', { auth: 'session', emptyOk: true, urgent: true }, (ctx) => {
    const project = get(ctx);
    leaveOff(project, ctx.ip);
    look(project); // and saved with it
    return view(project);
  });

  /** The owner has looked at the tank after a stop. */
  route('POST', '/api/projects/:id/dosing/continue', { auth: 'sudo' }, (ctx) => {
    const project = get(ctx), d = of(project);
    mustBeActive(project);
    needPlan(d);
    if (!project.sim?.enabled) refuse('simulation_only', 'Dosing only runs in Simulation.');
    if (stopped(project)) refuse('stopped', 'Release the emergency stop first.');
    look(project); // what happened since the last look may be another reason to stop
    if (d.state?.phase !== 'stopped') refuse('not_stopped', 'Dosing is not stopped, so there is nothing to continue.');
    // The owner answers the stop that the page showed, not one that came after it.
    if (ctx.body.stopId !== stopId(d)) refuse('other_stop', `Dosing stopped again after what you saw: ${spoken(project, d.state.why)}`);
    audit('owner', 'dosing_continued', `${project.name}: ${d.state.why}`, ctx.ip);
    d.resume = true;
    look(project);
    return view(project);
  });

  route('POST', '/api/projects/:id/dosing/calibrations', { auth: 'sudo' }, (ctx) => {
    const project = get(ctx), { probe, before = null, after = null } = ctx.body, ts = ctx.body.ts ?? now();
    if (probe !== 'ph' && probe !== 'ec') throw new HttpError(400, 'bad_calibration', 'Choose the pH or the EC probe.');
    if (!Number.isInteger(ts) || ts > now() || ts < now() - 365 * 86_400_000) throw new HttpError(400, 'bad_calibration', 'The date must lie within the last year.');
    for (const v of [before, after]) if (v !== null && !(typeof v === 'number' && v >= 0 && v <= 20)) throw new HttpError(400, 'bad_calibration', 'What the probe read must be a number from 0 to 20.');
    const note = S.cleanText(ctx.body.note, 200, '');
    if (!note) throw new HttpError(400, 'bad_calibration', 'Say which solutions you used, such as "pH 4 and 7".');
    transaction(() => {
      q.calibrate.run({ project: project.id, probe, ts, note, before, after });
      audit('owner', 'probe_calibrated', `${project.name}: ${probe === 'ph' ? 'pH' : 'EC'}`, ctx.ip);
    });
    return view(project);
  });
}

/** Projects that were deleted. */
export function forgetDeleted() {
  for (const map of [loaded, tanks]) for (const id of map.keys()) if (!col.projects.get(id)) map.delete(id);
}
