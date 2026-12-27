// SPDX-License-Identifier: AGPL-3.0-or-later
// Runs schedules, rules and limits, and the emergency stop. docs/automation.md is the specification,
// limits.js decides, and every command goes through telemetry.js like one from the owner.
import crypto from 'node:crypto';
import { log } from './log.js';
import { col, db, audit, markDatabase, transaction } from './store.js';
import * as S from './security.js';
import { lived } from './lived.js';
import { HttpError } from './security.js';
import { arrivals, broadcast, commandWaits, dropCheck, dropOff, latest, nodeView, noPressBefore, simulatedValue, queueCommand, setOutputGuard, simulate } from './telemetry.js';
import { SAVE_MS, askAll, carriedOut, describeOwed, endLater, endManual, exactly, forgetRest, hardwareView, newState, noteSent, onlyOff, outOf, oweOff, oweRest, refusal, restValue, safeOf, same, scheduled, setManual, shape, step, takeOver, wallClock } from './limits.js';
import { uptime } from './clock.js';
import * as dosing from './dosing-hub.js';
import { REASON as ARCHIVED, mustBeActive } from './archive.js';
import { dropProposal, mustBeAsShown, proposalsOf } from './proposals.js';
import { EMPTY, NO_BATCH, OFF, Refused, channelPrint, checkSaved, designConflict, isHubsReason, leftOff, loosened, otherSafe, pressedAfter, stopReason, validateAutomation } from './automation-format.js';

const now = S.now;
const counted = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const MANUAL_MS = 30 * 60_000;
const RESEND_MS = 10_000;
const LOG_ROWS = 500;
const LONGEST_DAY = 25 * 3600; // seconds. Controllers refuse more, and a few places have a day of 26 hours
const MAX_AHEAD = 365 * 86_400_000; // a controller that reports a later revision is broken, and must not push it out of reach

const q = {
  load: db.prepare('SELECT * FROM automation WHERE project = ?'),
  save: db.prepare(`INSERT OR REPLACE INTO automation (project, doc, state, enabled, off_reason, stop, previewed, set_print, revision)
    VALUES (:project, :doc, :state, :enabled, :offReason, :stop, :previewed, :setPrint, :revision)`),
  saveState: db.prepare('UPDATE automation SET state = ? WHERE project = ?'),
  log: db.prepare('INSERT INTO automation_log (project, ts, output, value, cause, reason) VALUES (?, ?, ?, ?, ?, ?)'),
  recent: db.prepare('SELECT ts, output, value, cause, reason FROM automation_log WHERE project = ? ORDER BY id DESC LIMIT 60'),
  trim: db.prepare('DELETE FROM automation_log WHERE project = :project AND id <= (SELECT id FROM automation_log WHERE project = :project ORDER BY id DESC LIMIT 1 OFFSET :keep)'),
  batch: db.prepare('SELECT stages, stage FROM batches WHERE id = ? AND project = ? AND finished IS NULL'),
};

const loaded = new Map(); // projectId -> everything about its automation, as saved plus what only matters now

/** What is saved about a project, or an error if any of it cannot be relied on. */
function read(project) {
  const r = q.load.get(project.id);
  if (!r) return { doc: structuredClone(EMPTY), state: newState() };
  const { doc, state } = checkSaved(r, project.channels);
  // Cut off hard, the hub does not know how long an output went on after the last save: count the most it can have been.
  if (!state.closed) for (const o of Object.values(state.outs)) if (o.running) for (const k of ['run', 'daily']) o[k] += SAVE_MS;
  delete state.closed;
  return { doc, state, enabled: r.enabled, offReason: r.off_reason, stop: !!r.stop, previewed: r.previewed, setPrint: r.set_print, revision: r.revision };
}

function of(project) {
  let a = loaded.get(project.id);
  if (!a) {
    let saved;
    try {
      saved = read(project);
    } catch (e) {
      // Without its limits nothing may run. The damaged row stays as it is until the owner decides.
      log.error('automation_unreadable', `The automation settings of project ${project.id} cannot be read, so it is stopped.`, { error: e });
      saved = { doc: structuredClone(EMPTY), state: newState(), stop: true, broken: true };
    }
    a = {
      project: project.id, enabled: null, offReason: null, stop: false, previewed: null, setPrint: '', revision: 0, broken: false, ...saved,
      clock: wallClock(saved.doc.timeZone), last: uptime(), outputs: {}, faults: {}, usable: {}, asked: {}, acked: {}, rests: {}, near: {}, against: {}, gaveUp: {}, unheard: {}, told: {}, quiet: {}, savedAt: 0, rows: 0, unsaved: false, offs: [], failed: null,
    };
    loaded.set(project.id, a);
    // Saved before anything runs: cut off again within seconds, the next start must not take this for an ordinary stop.
    try {
      if (!a.broken) q.saveState.run(JSON.stringify(a.state), a.project);
    } catch (e) {
      dirty(a);
      log.warn('automation_not_saved', `The running times of project ${a.project} could not be saved.`, { error: e });
    }
    if (project.sim?.enabled) {
      const { live } = a.state.held;
      if (live) describeOwed(a.state.parked, live, Object.values(live.channels).filter((c) => !a.state.parked[c.key]?.rest)); // saved by a version that did not write that down
      toRest(project, a); // in case the hub stopped in the middle of a switch
    }
  }
  return a;
}

const unreadable = () => new HttpError(409, 'automation_unreadable', 'The saved automation settings of this project cannot be read. Start over with empty settings on the Automation page.');

function save(a) {
  if (a.broken) throw unreadable();
  q.save.run({ project: a.project, doc: JSON.stringify(a.doc), state: JSON.stringify(a.state), enabled: a.enabled, offReason: a.offReason, stop: a.stop ? 1 : 0, previewed: a.previewed, setPrint: a.setPrint, revision: a.revision });
  a.savedAt = uptime();
  a.unsaved = false;
}

/** Save a change to the settings, or leave everything as it was. */
function change(a, next, note) {
  const before = { unsaved: a.unsaved, ...Object.fromEntries(Object.keys(next).map((k) => [k, a[k]])) };
  Object.assign(a, next);
  try {
    transaction(() => {
      save(a);
      note?.();
    });
  } catch (e) {
    Object.assign(a, before);
    throw e;
  }
}

const print = (project, doc) => S.sha256(JSON.stringify([doc, channelPrint(doc, project.channels)]));
const docPrint = (doc) => S.sha256(JSON.stringify(doc));

/* ---------- what the controller gets ---------- */

/**
 * The settings that hold for real hardware. In Simulation those are the ones from when the project left
 * Live hardware, because a controller works out its safe values from them. Null if it was never Live.
 */
function forHardware(project, a) {
  if (!project.sim?.enabled) return hardwareView(a.doc, project.channels);
  return a.state.held.live || null;
}

/** Nobody has said yet what is safe for real hardware. So 0 is, and nothing in Simulation can change that. */
function neverLive(project, a) {
  const outputs = project.channels.filter((c) => c.kind === 'actuator');
  return {
    timeZone: a.doc.timeZone, sensors: {}, limits: Object.fromEntries(outputs.map((c) => [c.key, { safe: 0 }])),
    channels: Object.fromEntries(outputs.map((c) => [c.key, { ...shape(c), min: Math.min(0, c.min), max: Math.max(0, c.max) }])),
  };
}

/** The limits as one complete set. Its revision goes up whenever anything in it changes. */
export function limitSet(project) {
  const a = of(project);
  const { timeZone, sensors, limits, channels } = structuredClone(forHardware(project, a) || neverLive(project, a));
  // An output that still has to go back to rest, and is no longer in the design, must be known to its controller until then.
  for (const { key, rest } of Object.values(a.state.real)) {
    if (!rest || channels[key]) continue;
    channels[key] = { key, kind: 'actuator', type: rest.type, min: rest.min, max: rest.max };
    limits[key] = { safe: rest.value };
  }
  // A controller never has to work out what "off" is: every output has its safe value in the set.
  for (const c of Object.values(channels)) if (c.kind === 'actuator') limits[c.key] = { ...limits[c.key], safe: safeOf({ limits }, c) };
  const set = { version: 1, project: project.id, stop: a.stop, timeZone, channels: Object.values(channels), sensors, limits };
  const setPrint = S.sha256(JSON.stringify(set));
  if (setPrint !== a.setPrint) renumber(a, { setPrint, revision: Math.max(a.revision + 1, now()) });
  return { ...set, revision: a.revision };
}

/** A set has to reach its controller also when its number cannot be saved now, or a full disk would hold up a stop. */
function renumber(a, next) {
  try {
    change(a, next);
  } catch (e) {
    Object.assign(a, next, { unsaved: true }); // numbers follow the clock, so a restart does not give this one again
    warn('could not save the number of a set of limits', e);
  }
}

/** For a controller that has revision `held`: the set if it needs one, and the local day, for daily limits. */
function limitsFor(project, held) {
  const a = of(project);
  if (a.broken) return null; // it keeps the last good set
  let set = limitSet(project);
  // The hub was restored from an older backup: what it has now must count as newer than what it sent then.
  // Outputs that wait for a controller to follow wait for this number then, or one from before the backup would pass for it.
  if (held > set.revision && held < now() + MAX_AHEAD) {
    const revision = Math.max(held + 1, now()), follow = Object.fromEntries(Object.keys(a.state.follow).map((key) => [key, { revision }]));
    renumber(a, { revision, state: { ...a.state, follow } });
    set = { ...set, revision: a.revision };
  }
  const t = now();
  return { set: held < set.revision ? set : null, day: { date: a.clock(t).date, left: Math.min(LONGEST_DAY, Math.ceil(a.clock.day(t).left / 1000)) } };
}

/* ---------- running ---------- */

/** Target ranges of the batches that rules follow, for the stage each is in now. */
function targetsOf(project, doc) {
  const out = {};
  for (const p of doc.programs) {
    if (!p.target || out[p.target.batch]) continue;
    const b = q.batch.get(p.target.batch, project.id);
    if (b) out[p.target.batch] = JSON.parse(b.stages).find((s) => s.id === b.stage)?.targets || {};
  }
  return out;
}

/**
 * A valve that confirmed it has closed may go on to report 2 %. That counts as closed if it does so again after
 * a second "off", and not much more than that (`settled`), or a motor that starts again slowly would be missed.
 * Never during a stop.
 */
function settledAt(a, c, v, x = a.acked[c.key]) {
  if (!x?.safe || a.stop || c.type === 'boolean' || x.value !== safeOf(a.doc, c)) return false; // or the safe value was changed since
  const off = Math.abs(v - x.value), range = c.max - c.min;
  return off <= range / 20 && off <= Math.abs((x.settled ?? x.value) - x.value) + range / 100;
}

/**
 * Outputs that were told to run almost at "off", until their controller confirms "off": meanwhile a report close to it means
 * that they run. Not if another controller reports the output now, because its reports say nothing about the one from before.
 */
const slowOnes = (project, a) => (project.sim?.enabled ? [] : realOf(a).filter((x) => {
  if (!x.slow) return false;
  const now = nodesOf(project).filter((n) => n.channels?.includes(x.key));
  return !now.length || now.some((n) => n.id === x.node);
}).map((x) => x.key));

/** How the controller that reports this output now confirmed "off", while another one still has to. */
function ownRest(project, a, key) {
  const x = a.rests[key];
  return x && col.nodes.get(x.node)?.channels?.includes(key) && !realOf(a, key).some((y) => y.node === x.node) ? x : undefined;
}
/** What it reports is "off", or the place where it comes to rest. */
const isOff = (a, c, v, x) => same(c, v, safeOf(a.doc, c)) || settledAt(a, c, v, x);
/** The controller that reports this output now has run it, and has not confirmed since that it is off. One that only has to answer an "off" says nothing about that. */
function ranBy(project, a, key) {
  const node = nodesOf(project).find((n) => n.channels?.includes(key));
  return !project.sim?.enabled && realOf(a, key).some((x) => !(x.open && x.unsure) && (!node || x.node === node.id));
}

/**
 * What is known now: { key: { v, age, heard, old, runs } }, in ms. age: since it was measured, or Infinity if nobody knows. heard: since
 * it last arrived. A program at the equipment repeats a reading for as long as it holds, so an old one that still arrives still counts.
 * An output must never pass for stopped while it runs. So one that was on some time ago is on until somebody knows better, and an
 * "off" from before (`old`) does not end that: `runs` as long as the controller it comes from was the one to run it. See reported().
 */
function readingsOf(project) {
  const t = now(), a = of(project), out = {};
  for (const [k, r] of Object.entries(arrivals(project.id))) {
    const x = a.acked[k], mine = x ?? ownRest(project, a, k), c = project.channels.find((y) => y.key === k), heard = t - r.heard, old = r.t !== r.heard, v = c?.kind === 'actuator' ? r.says ?? r.v : r.v;
    out[k] = { v, age: r.t === null ? Infinity : t - r.t, heard, old, came: uptime() - r.up };
    if (c?.kind === 'actuator' && old) {
      if (!isOff(a, c, v, mine)) out[k].age = heard;
      else if (ranBy(project, a, k)) Object.assign(out[k], { age: Infinity, runs: true });
    }
    // A controller that confirmed "off" knows better than its last report from before that.
    if (!x && c?.kind === 'actuator' && !out[k].runs && settledAt(a, c, v, mine)) out[k].v = mine.value;
    if (!x?.safe || out[k].runs) continue;
    const setBack = x.t > t && heard >= 0; // the clock was, after that and before the last report
    if (setBack) x.t = -Infinity; // nor once the clock is there again
    if (!setBack && t - x.t < out[k].age) Object.assign(out[k], { v: x.value, age: t - x.t, came: uptime() - x.up });
    else if (c && settledAt(a, c, v) && !slowOnes(project, a).includes(k)) out[k].v = x.value;
  }
  return out;
}

/** Automation only runs what was previewed, against the simulator. */
/**
 * Controllers that have not confirmed the limits as they are now, by name. Older ones, and small boards, cannot
 * keep the hub's limits at all: they do not send a revision. Without the hub, nothing would hold them there.
 */
function unprotected(project, a) {
  if (a.broken) return [];
  limitSet(project);
  return col.nodes.all().filter((n) => n.projectId === project.id && n.limits !== a.revision).map(({ id, name }) => ({ id, name }));
}

/**
 * How a project stands now, for alerts and health checks. It switches nothing.
 * limited: outputs a limit holds back or has just stopped. unprotected: controllers that do not confirm the limits, as { id, name }.
 * stopReason: why the hub itself pressed the emergency stop. press: a number for each time that it was pressed. waiting: what is off or stopped until the owner has looked, see dosing.waitsForOwner().
 */
export function automationState(project) {
  const a = of(project), sim = !!project.sim?.enabled;
  return {
    stop: a.stop, unsaved: a.unsaved, unreadable: a.broken, on: !!a.enabled, simulation: sim, offReason: a.enabled ? null : a.offReason,
    limited: project.channels.filter((c) => a.outputs[c.key]?.by === 'limit').map((c) => ({ key: c.key, label: c.label, reason: a.outputs[c.key].reason || '' })),
    unprotected: sim || !Object.keys(a.doc.limits).length ? [] : unprotected(project, a),
    stopReason: a.stop ? stopReason(a.offReason) : null, press: a.stop ? a.state.press ?? null : null,
    waiting: [...(sim && !a.enabled && isHubsReason(a.offReason) && a.doc.programs.some((p) => p.on) ? [{ kind: 'off', subject: 'schedules', label: 'Schedules and rules', detail: `${a.offReason} Look at them, then preview them and switch them on again on the Automation tab.` }] : []), ...dosing.waitsForOwner(project)],
  };
}

function whyNot(project, a) {
  if (project.archived) return OFF.byOwner; // switched on by an older version of the hub, which knows no archive
  if (!project.sim?.enabled) return OFF.live;
  if (a.enabled !== print(project, a.doc)) return 'A sensor or output that it uses was changed or removed.';
  return null;
}

const warn = (what, e) => log.warn('automation_problem', `automation: ${what}: ${e.message}`);
const isActive = (project, a) => a.stop || dosing.isPresent(project) || a.enabled || Object.keys(a.doc.limits).length > 0 || Object.values(a.state.outs).some((o) => o.ending || o.by) || Object.keys(a.state.real).length > 0;

/** Bring counters, timers and decisions up to this moment. */
function look(project, a) {
  const t = uptime(), elapsed = t - a.last;
  a.last = t;
  const on = !!a.enabled && !whyNot(project, a);
  const readings = readingsOf(project), date = now(), at = a.clock(date);
  let wishes = {};
  try {
    wishes = dosing.run(project, { elapsed, stop: a.stop, byHub: a.broken || !!stopReason(a.offReason), readings, usable: a.usable, outs: a.state.outs, manual: a.state.manual, doc: a.doc }) || {};
  } catch (e) {
    log.error('dosing_failed', `Dosing of project ${project.id} failed, so nothing is dosed.`, { error: e }); // limits and the stop go on
  }
  const r = step(a.doc, project.channels, a.state, { elapsed, at, today: a.clock.day(date).since, readings, stop: a.stop, programsOn: on, targets: on ? targetsOf(project, a.doc) : {}, wishes, slow: slowOnes(project, a) });
  a.usable = r.usable;
  return { t, readings, r };
}

const runningOf = (state) => Object.keys(state.outs).filter((k) => state.outs[k].running).join();

/** Commands first: a slow or full disk must not hold up an "off". */
function tick(project) {
  const news = { project, a: of(project), notes: [] };
  try {
    act(news);
  } finally {
    writeAll([news], project.id);
  }
}

/** Saved after the commands. A dose begins only once it is written down, so its pump runs after that. */
function writeAll(list, only) {
  write(list);
  const { started } = dosing.flush({ only, starts: true });
  if (!started.size) return;
  const again = list.filter((x) => started.has(x.project.id)).map(({ project, a }) => ({ project, a, notes: [] }));
  for (const news of again) {
    try {
      act(news);
    } catch (e) {
      warn('could not begin a dose', e);
    }
  }
  write(again);
}

/** Switches what has to be switched, and leaves in `news` what is to be written down: { due, t, notes }. */
function act(news) {
  const { project, a, notes } = news;
  const why = a.enabled ? whyNot(project, a) : null;
  if (why) {
    Object.assign(a, { enabled: null, offReason: why, unsaved: true });
    a.offs.push(why);
    broadcast(project.id, 'automation', { stop: a.stop });
  }
  if (!a.enabled) endManual(a.state, (key) => programmed(project, a, key)); // dosing ran it and is off now, so nobody would mind its timer
  if (!isActive(project, a)) {
    a.last = uptime();
    a.outputs = {};
    if (a.savedAt === -Infinity) Object.assign(news, { due: true, t: a.last }); // which outputs have stopped
    return;
  }
  const were = runningOf(a.state), { t, readings, r } = look(project, a);
  a.outputs = r.outputs;
  const turned = runningOf(a.state) !== were;
  let changed = JSON.stringify(a.faults) !== JSON.stringify(r.faults);
  a.faults = r.faults;

  for (const c of project.channels) {
    const o = r.outputs[c.key];
    if (!o) {
      if (a.told[c.key]) changed = true;
      delete a.told[c.key];
      continue;
    }
    const seen = readings[c.key], fresh = seen && !seen.runs && seen.age >= 0 && Math.min(seen.age, seen.heard) <= 60_000;
    const asked = t - (a.asked[c.key] ?? -Infinity);
    const sent = a.state.outs[c.key].sent;
    const first = sent !== o.value;
    // Said again until the hardware reports it. An output that is never reported needs a confirmation instead.
    const since = seen && Math.max(seen.age, seen.came) <= a.state.outs[c.key].sentAge + 50; // reported after it was told
    // The last report may come from one of two controllers, while the other one still runs the output.
    const elsewhere = !project.sim?.enabled && o.value === safeOf(a.doc, c) && realOf(a, c.key).length > 0;
    // What the owner switched off is confirmed once every controller that was told has said so.
    // Nobody reports what an AI connection switched off, perhaps: then each controller has to say so as well.
    const confirmed = a.acked[c.key]?.value === o.value && !a.state.outs[c.key].owed && !(o.by === 'idle' && a.state.outs[c.key].once && !project.sim?.enabled && commandWaits(project.id, c.key));
    // During a stop, a value close to "off" may be an output that somebody runs slowly, unless its controller has confirmed "off".
    // Nor does an "off" from before show that nobody has started it since.
    const there = fresh && (a.stop && !confirmed ? !seen.old && exactly(c, seen.v, o.value) : same(c, seen.v, o.value));
    const done = fresh ? there && (since || a.stop) && !elsewhere : confirmed && !a.stop && !elsewhere;
    // A limit or a stop that steps in asks everybody anew, and then whoever runs it again, or seems to: a confirmation from before says nothing about that.
    const told = `${o.value} ${o.by}`, before = a.told[c.key], isNew = told !== before && ['limit', 'stop'].includes(o.by);
    // During a stop, whoever could run it is asked again: the one that reports it, or everybody if nobody does.
    const could = (node) => !!col.nodes.get(node)?.channels?.includes(c.key) || !nodesOf(project).some((n) => n.channels?.includes(c.key));
    const again = ['limit', 'stop'].includes(o.by) && !project.sim?.enabled ? (node) => isNew || !!a.state.real[nameOf(c.key, node)] || (a.stop && !there && could(node)) : null;
    // An "off" from a person ends with a confirmation, whatever is reported after it. One from a limit goes by the reports.
    const enough = done || (o.by === 'idle' && ((a.state.outs[c.key].once && confirmed) || a.gaveUp[c.key]));
    if (enough && !first && o.by === 'idle' && !programmed(project, a, c.key)) {
      takeOver(a.state, c.key); // nothing left to do
      offConfirmed(a, c.key);
    }
    // What is owed is said at least once: a report from before does not show that the controller has heard it.
    if (first ? a.state.outs[c.key].owed || !(there && sent === null) : (isNew || asked >= RESEND_MS) && !enough) {
      a.asked[c.key] = t;
      try {
        queueCommand(project, c.key, o.value, 'automation', '', null, { again });
      } catch (e) {
        warn(c.key, e); // and on to the next output, whatever it was
      }
    }
    // Note every change of value, and every time a limit or the emergency stop steps in.
    if (told !== before) {
      a.told[c.key] = told;
      changed = true;
      if (first || o.by === 'limit' || o.by === 'stop') {
        notes.push([c.key, o.value, o.by, o.reason || o.name || '']);
      }
    }
  }
  if (changed) broadcast(project.id, 'automation', { stop: a.stop });
  Object.assign(news, { due: changed || turned || t - a.savedAt >= SAVE_MS, t });
}

/**
 * Write down what happened in these projects, with one wait for the disk. If that fails, each of them is tried
 * by itself, so that one cannot hold up the others.
 */
function write(list) {
  const all = list.filter(({ a, due, notes }) => notes.length || a.offs.length || ((due || a.unsaved) && !a.broken));
  if (!all.length) return;
  const before = new Map(all.map(({ a }) => [a, { unsaved: a.unsaved, savedAt: a.savedAt }]));
  const put = ({ project, a, due, t, notes }, stateOnly) => {
    if (a.unsaved && !a.broken) save(a);
    else if (due && !a.broken) {
      if (q.saveState.run(JSON.stringify(a.state), project.id).changes === 0) save(a);
      a.savedAt = t;
    }
    if (stateOnly) return;
    for (const reason of a.offs) audit('hub', 'automation_off', `${project.name}: ${reason}`);
    for (const n of notes) q.log.run(project.id, now(), ...n);
    if (notes.length && a.rows++ % 50 === 0) q.trim.run({ project: project.id, keep: LOG_ROWS });
  };
  const attempt = (some, stateOnly = false) => {
    try {
      transaction(() => some.forEach((x) => put(x, stateOnly)));
    } catch (e) {
      for (const { a } of some) Object.assign(a, before.get(a)); // nothing of it is saved
      if (some.length > 1) return some.forEach((x) => attempt([x]));
      const [{ a, notes }] = some;
      if (!a.failed) warn('could not save', e); // once, until it works again
      a.failed = e;
      if (!stateOnly && (notes.length || a.offs.length)) return attempt(some, true); // a stop matters more than its line in the log
      if (!a.broken) a.unsaved = true; // tried again next time
      return;
    }
    for (const { project, a } of some) {
      if (!stateOnly) Object.assign(a, { offs: [], failed: null });
      if (before.get(a).unsaved && !a.unsaved) broadcast(project.id, 'automation', { stop: a.stop });
    }
  };
  attempt(all);
}

/** One of the last things the hub does, so that an ordinary restart forgets no running time. */
export function saveRunningTimes() {
  const list = [];
  for (const a of loaded.values()) {
    const project = col.projects.get(a.project);
    if (a.broken || !project) continue; // broken: stays as it is until the owner decides
    try {
      if (isActive(project, a)) look(project, a); // the time since the last look, which can have been a long sleep
      a.state.closed = true; // nothing is missing
    } catch (e) {
      warn('could not count the last seconds', e); // the others are saved all the same
    }
    list.push({ project, a, due: true, t: uptime(), notes: [] });
  }
  write(list);
  const { error } = dosing.flush(), lost = list.find(({ a }) => a.unsaved);
  if (lost || error) throw lost?.a.failed ?? error;
}

function switchOff(project, a, reason, actor, ip = '') {
  change(a, { enabled: null, offReason: reason }, () => audit(actor, 'automation_off', `${project.name}: ${reason}`, ip));
  endManual(a.state, (key) => programmed(project, a, key));
  broadcast(project.id, 'automation', { stop: a.stop });
}

/** For a project that goes to the archive: everything that runs by itself is off, as if its owner had switched it off. */
export function endAll(project, ip) {
  const a = of(project);
  dosing.leaveOff(project, ip);
  if (a.enabled) switchOff(project, a, OFF.byOwner, 'owner', ip);
  else if (isHubsReason(a.offReason)) change(a, { offReason: leftOff(a.offReason, a.stop) });
  tick(project);
}

/**
 * The limits, schedules and rules of a project for its copy: each one switched off, without a preview, and no batch to follow.
 * What the outputs did, who stopped them and what a controller still has to do stay behind.
 */
export function copySettings(from, to) {
  const { doc, broken } = of(from);
  if (broken) throw unreadable();
  dosing.copyPlan(from, to);
  if (docPrint(doc) === docPrint(EMPTY)) return;
  const programs = doc.programs.map((p) => ({ ...p, on: false, ...(p.target && { target: { ...p.target, batch: NO_BATCH } }) }));
  change(of(to), { doc: structuredClone({ ...doc, programs }), clock: wallClock(doc.timeZone) });
}

const programmed = (project, a, key) => dosing.runsOutput(project, key) || !!a.enabled && !!project.sim?.enabled && a.doc.programs.some((p) => p.on && p.output === key);
let manualMs = MANUAL_MS; // set for the length of one call by the route below

/**
 * Real outputs that run, as far as the hub knows: one entry for each controller and output, saved.
 *   { key, node, unsure, on, first, slow, offs, zeros, zero, rest, open }
 * first: the command that it is here for, if nothing was known to run before. unsure: it was told to run, but never confirmed it. offs: how often it was told to stop since.
 * rest: what it has to go back to, with the shape the output had, when the project is no longer Live or the design no longer has it.
 * open: it is not known to run. It is only here because it has to answer an "off" that somebody gave, see askToRest().
 */
const nameOf = (key, node) => `${node} ${key}`;
/**
 * It was given a command to run, and `on` is that command. A report close to "off" does not show that it stopped then, because
 * it may have been told to run that slowly. Only a confirmed "off" does, or a report of exactly "off" after it was told so:
 * before that, it may only be slow to start.
 */
const wasTold = (x) => !!x && x.on !== undefined;
const dirty = (a) => (a.savedAt = -Infinity); // save at the next look, not some time later
function realOf(a, key) {
  for (const [name, x] of Object.entries(a.state.real)) if (!col.nodes.get(x.node)) stopped(a, name); // its controller was deleted
  return Object.values(a.state.real).filter((x) => key === undefined || x.key === key);
}
/** Whether anything is still kept about a sensor or output with this key, which is not in the design now. Also what waits for the other data source. */
export function remembersOutput(project, key) {
  const a = of(project), { outs, parked, real, held, kept } = a.state;
  if (a.doc.programs.some((p) => p.output === key || p.sensor === key) || dosing.remembers(project, key)) return true;
  return Object.hasOwn(outs, key) || Object.hasOwn(parked, key) || Object.hasOwn(kept, key) || Object.values(real).some((x) => x.key === key) || !!held.live?.channels?.[key] || Object.hasOwn(a.doc.limits, key) || Object.hasOwn(a.doc.sensors, key);
}

const nodesOf = (project) => col.nodes.all().filter((n) => n.projectId === project.id);
/** Has a controller ever been connected to it? Then hardware may know its outputs, and what "off" means has to hold. */
const wasConnected = (project) => !!project.hadController || nodesOf(project).some((n) => n.lastSeen);
const FRESH_MS = 20_000;
/**
 * Why nobody can be sure that this output is off, or null. Asked before it is removed, or before its range, its step or
 * its safe value changes: afterwards the hub might be unable to switch it off, or mean something else by "off".
 * @param next the new safe value. What its only controller reports to be there already does not have to go to the old one first.
 */
export function whyNotOff(project, c, next = null) {
  const a = of(project);
  if (a.broken) throw unreadable();
  if (a.stop) return 'Release the emergency stop first.';
  if (project.sim?.enabled && simulatedValue(project, c.key) !== safeOf(a.doc, c)) return `${c.label} is on. Switch it off first.`;
  return hardwareNotOff(project, a, c, next);
}
/** The same for the real output alone, whatever is simulated or stopped. */
function hardwareNotOff(project, a, c, next = null) {
  const nodes = nodesOf(project).filter((n) => n.lastSeen), live = !project.sim?.enabled, safe = safeOf(a.doc, c);
  const gone = 'If its controller no longer exists, delete it on the Hardware tab.', seen = arrivals(project.id)[c.key], age = seen && seen.t === seen.heard ? now() - seen.t : -1; // one that was measured before does not say how it is now
  const reports = (value) => live && age >= 0 && age < FRESH_MS && same(c, seen.v, value), open = a.state.outs[c.key]?.owed || commandWaits(project.id, c.key);
  const x = a.acked[c.key];
  if (next !== null && !open && reports(next) && (!x || x.value === next || x.t < seen.t) && realOf(a, c.key).every((x) => col.nodes.get(x.node).channels?.includes(c.key))) return null;
  if (realOf(a, c.key).length) return `The controller has not confirmed “off” for ${c.label}. Switch it off first, also if it shows that already. ${gone}`;
  if (!nodes.length) return null; // no controller was ever connected, so none was told to run it
  if (!live && (a.state.parked[c.key]?.owed || open)) return `The real ${c.label} was switched off, and its controller has not confirmed that yet. If this stays, switch to live hardware and switch it off there. ${gone}`;
  if (open) return `The controller has not confirmed “off” for ${c.label} yet. Wait for it. ${gone}`;
  if (!live) return null;
  if (x?.safe && x.value === safe) return null;
  // A report close to "off" is enough only if it was not told to do just that.
  const last = x ? x.value : a.state.outs[c.key]?.sent ?? null;
  if (reports(safe) && (last === null || last === safe || seen.v === safe)) return null;
  if (a.gaveUp[c.key] && !nodes.some((n) => n.channels?.includes(c.key))) return null; // every controller was asked, and none has it
  return `No controller has confirmed that ${c.label} is off. Switch it off${project.channels.some((y) => y.sim?.model === 'machine') ? '' : ', which the gear on its dashboard tile can do as well,'} and wait until it is applied. ${gone}`;
}
/** So often a controller that answers was told "off" without confirming it, until its owner may go on without that. */
const ENOUGH_OFFS = 6; // about a minute
/** It confirmed "off" and has gone on to report "on" for a minute, without a break. Another "off" may not change that, so it does not hold up its owner. */
function againstItsWord(a, key, node) {
  const x = a.acked[key], y = a.against[nameOf(key, node)];
  return !!x?.safe && y?.word === x && y.soon && uptime() - x.up >= 60_000;
}
/**
 * The real outputs that may still run at these controllers: nobody could switch them off any more once the controllers are gone.
 * `reachable`: its controller is there and may still confirm "off", so that has to come first.
 */
function mayStillRun(project, nodes) {
  const a = of(project), real = realOf(a), list = [], ids = new Set(nodes.map((n) => n.id));
  const holds = (n, key) => n.channels?.includes(key) || real.some((x) => x.key === key && x.node === n.id);
  const gone = real.filter((x) => ids.has(x.node) && !outputsOf(project).some((c) => c.key === x.key)); // taken out of the design meanwhile
  for (const c of [...outputsOf(project), ...new Map(gone.map((x) => [x.key, { key: x.key, label: x.key, gone: true }])).values()]) {
    const mine = nodes.filter((n) => n.lastSeen && holds(n, c.key)), running = real.filter((x) => x.key === c.key);
    if (!mine.length || (running.length && !running.some((x) => ids.has(x.node)))) continue; // another controller runs it
    if (!a.broken && !c.gone && !hardwareNotOff(project, a, c)) continue;
    // In Simulation, and once it is out of the design, the hub says "off" by itself until it is confirmed.
    const owed = !!project.sim?.enabled || !!c.gone || !!a.state.outs[c.key]?.owed;
    const deaf = (n) => againstItsWord(a, c.key, n.id) || (owed && (a.state.real[nameOf(c.key, n.id)]?.offs ?? a.unheard[c.key]?.[n.id] ?? 0) >= ENOUGH_OFFS);
    // Only one that ran it can confirm that it stopped, whoever else has the output.
    const ran = mine.filter((n) => running.some((x) => x.node === n.id));
    list.push({ key: c.key, label: c.label, reachable: !a.broken && (ran.length ? ran : mine).some((n) => nodeView(n).online && !deaf(n)) });
  }
  return list;
}
/** Why a range that the owner sets by hand cannot be taken, or null: it would move "off", which keepOffs() does not allow. */
export function offWouldMove(project, old, c) {
  const { doc } = of(project), was = safeOf(doc, old), will = safeOf(doc, c);
  if (!wasConnected(project) || (was >= c.min && was <= c.max)) return null;
  const how = will >= old.min && will <= old.max ? `set ${will} as its safe value on the Automation tab first.` : `first use a range that contains both. Then set ${will} as its safe value on the Automation tab, and then this range.`;
  return `With this range, “off” for ${old.label} would be ${will} instead of ${was}. If you want that, ${how}`;
}
/**
 * On live hardware its controller must have the new settings before this output may run again: until then, it would go by the
 * old range or the old safe value. Call it in the transaction that saves the change.
 */
export function followNewSettings(project, key) {
  const a = of(project), before = a.state.follow[key];
  if (!project.sim?.enabled) {
    try {
      a.state.follow[key] = { revision: limitSet(project).revision };
      save(a);
    } catch (e) {
      if (before) a.state.follow[key] = before;
      else delete a.state.follow[key];
      throw e;
    }
  }
  delete a.acked[key];
  delete a.rests[key];
  delete a.near[key];
}
function waitsForController(project, a, key) {
  const f = a.state.follow[key];
  if (!f || project.sim?.enabled) return false;
  const nodes = nodesOf(project), mine = nodes.filter((n) => n.channels?.includes(key));
  // One that never keeps limits cannot follow. The hub alone checks its commands, as it always did.
  return (mine.length ? mine : nodes).some((n) => Number.isSafeInteger(n.limits) && n.limits < f.revision);
}
/** The schedules and rules that use this sensor or output. */
export const programsWith = (project, key) => of(project).doc.programs.filter((p) => p.output === key || p.sensor === key).map((p) => p.name);

function runs(a, key, node, unsure = false) {
  const x = a.state.real[nameOf(key, node)];
  if (x && (!x.unsure || unsure)) return;
  a.state.real[nameOf(key, node)] = { ...x, key, node, unsure };
  dirty(a);
}
function stopped(a, name) {
  if (!a.state.real[name]) return;
  delete a.state.real[name];
  dirty(a);
}
/** Told to stop once more. A controller that never says anything about an output does not have it. */
const MAX_OFFS = 60;
function toldOff(a, key, node) {
  const x = a.state.real[nameOf(key, node)];
  if (!x) {
    // Not known to run anywhere, so every controller was asked. If none of them has ever said anything about it, nobody has it.
    // One that has carried it out is not asked again, also after a restart.
    // One that never connected was never told to run anything either.
    const asked = (a.unheard[key] ||= {});
    asked[node] = (asked[node] || 0) + 1;
    if (!realOf(a, key).length && col.nodes.all().every((n) => n.projectId !== a.project || !n.lastSeen || ((asked[n.id] >= MAX_OFFS || a.state.outs[key]?.to?.[n.id] === 'off') && !n.channels?.includes(key)))) a.gaveUp[key] = true;
    return;
  }
  x.offs = (x.offs || 0) + 1;
  // `zero`: it said by itself that the output is off, and nothing about it since. Another controller may have it now.
  if ((!x.unsure && !x.zero) || x.offs < MAX_OFFS || col.nodes.get(node)?.channels?.includes(key)) return;
  stopped(a, nameOf(key, node));
  (a.unheard[key] ||= {})[node] = x.offs;
  // It only had to answer once more, so nobody knows who has the output: that is over once everybody was asked as often.
  if (x.open && x.unsure) return;
  // Only this one is given up. Another that runs or reports the output is asked on.
  if (!realOf(a, key).length && !col.nodes.all().some((n) => n.projectId === a.project && n.channels?.includes(key))) a.gaveUp[key] = true;
}
/** Decide what outputs that run go back to, by the settings that hold now. Nothing tried out in Simulation later changes it. */
function toRest(project, a) {
  for (const x of realOf(a)) {
    const c = project.channels.find((y) => y.key === x.key && y.kind === 'actuator');
    if (c) x.rest ||= { value: safeOf(a.doc, c), type: c.type, min: c.min, max: c.max, given: now() };
  }
}
function offConfirmed(a, key) {
  const o = a.state.outs[key];
  if (o) askAll(o);
  if (!o?.owed) return;
  o.owed = false;
  delete o.given;
  dirty(a);
}
/** The real output is where it has to be, so an "off" that was still open is done. */
function restConfirmed(project, a, key) {
  const sim = !!project.sim?.enabled, o = (sim ? a.state.parked : a.state.outs)[key];
  if (realOf(a, key).length || (!sim && !o?.rest)) return;
  if (o?.owed) {
    o.owed = false;
    delete o.given;
    forgetRest(o);
  }
  if (o) askAll(o);
  dirty(a);
  if (sim) dropOff(project.id, key);
}
/**
 * Every "off" of real hardware that is still open and that the design does not see to: all of them in Simulation, and on live
 * hardware those of outputs that were taken out of the design meanwhile. { key: what limits.js keeps about the output }, where
 *   rest: what "off" was, and the shape of the output (describeOwed).
 *   to: { node: 'told' or 'off' }, the controllers that were asked, and what came of it. One that is 'told' and no longer among
 *     the outputs that run was given up. In the design of live hardware only 'off' counts: an "off" is not said again to those,
 *     unless somebody asks them anew. sure: one that has the output has confirmed it, so the others need not.
 */
const openOffs = (project, a) => new Map(Object.entries(project.sim?.enabled ? a.state.parked : a.state.outs).filter(([, o]) => o.owed && o.rest));
const reportedElsewhere = (project, key, node) => nodesOf(project).some((n) => n.id !== node && n.channels?.includes(key));
/**
 * This controller has to answer an open "off", if it may have the output: it reports it, or nobody is known to have it. From
 * then on it counts like one that runs it, until it confirms "off" or is given up by itself. One that is new is asked, too.
 */
function askToRest(project, a, key, o, node, reports) {
  const name = nameOf(key, node), was = o.to?.[node];
  if (reports && a.state.real[name]?.open) a.state.real[name].unsure = false; // so it has it, and is never given up
  if (a.state.real[name] || was === 'off' || (was && !reports)) return;
  if (!reports && !col.nodes.get(node)?.channels?.includes(key) && (reportedElsewhere(project, key, node) || realOf(a, key).some((x) => !x.open))) return;
  a.state.real[name] = { key, node, unsure: !reports, open: true, rest: { ...o.rest, given: o.given ?? now() } };
  o.to = { ...o.to, [node]: 'told' };
  dirty(a);
}
/** Has everybody who may have this output switched it off? Not if all were given up: then a new controller may be the one. */
function allRest(project, a, key, o) {
  if (realOf(a, key).length || !Object.values(o.to || {}).includes('off')) return false;
  return o.sure || nodesOf(project).every((n) => !n.lastSeen || o.to[n.id] || reportedElsewhere(project, key, n.id));
}
/** The output is in the design of live hardware again, so its "off" goes on in the ordinary way. */
function backInDesign(a, key, o) {
  const asked = o.to || {}; // those that were asked only because of the design, see askToRest()
  forgetRest(o);
  delete o.given; // it is given again now
  delete a.gaveUp[key]; // nor has everybody been asked about this one
  delete a.unheard[key];
  for (const x of realOf(a, key)) if (x.open && x.unsure && asked[x.node] === 'told') stopped(a, nameOf(key, x.node));
  oweOff(a.state, key);
  dirty(a);
}
/** These have the output, whoever reports it now, so an "off" is only over once they have carried it out. */
function hasToAnswer(a, key, nodes) {
  for (const node of nodes) if (!a.state.real[nameOf(key, node)]) {
    a.state.real[nameOf(key, node)] = { key, node, unsure: true, open: true };
    dirty(a);
  }
}
/** Ask once more, because a report leaves a doubt. Nobody wants this "off" for itself, see dropCheck(). */
function sayOff(project, c, node) {
  delete of(project).rests[c.key]; // only an answer to this one counts now
  try {
    queueCommand(project, c.key, safeOf(of(project).doc, c), 'automation', '', null, { check: true, again: (n) => n === node });
  } catch (e) {
    warn(c.key, e);
  }
}
const outputsOf = (project) => project.channels.filter((c) => c.kind === 'actuator');
const isReading = (v) => typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));

const guard = {
  mayStillRun,
  limitsFor,
  isSafe: (project, c, value) => value === safeOf(of(project).doc, c),
  safeOf: (project, c) => safeOf(of(project).doc, c),
  /** Why this output may not be set to this value now, or null. */
  refuse(project, c, value) {
    const a = of(project);
    // Of an output whose safe value is "on", such as an air pump, plain off is allowed as well.
    if (project.archived && value !== safeOf(a.doc, c) && value !== restValue(c)) return ARCHIVED;
    return refusal(a.doc, c, a.state, value, a.stop) ?? (value !== safeOf(a.doc, c) && waitsForController(project, a, c.key) ? 'its controller has not taken over the new settings yet' : null);
  },
  /** @param forOwner the owner gave it, or it takes the place of something the owner gave */
  sent(project, c, value, actor, forOwner = actor === 'owner') {
    const a = of(project), open = a.state.outs[c.key];
    if (!project.sim?.enabled && open?.owed && open.rest) backInDesign(a, c.key, open); // or a controller that was only asked would count as the one that runs it
    delete a.acked[c.key];
    const o = outOf(a.state, c.key);
    if (actor !== 'automation' || (o.sent !== null && o.sent !== value)) { // another command, so nobody has carried it out
      // An "off" anew is for those, too, that carried out the one before: somebody may have started it there since.
      if (!project.sim?.enabled && value === safeOf(a.doc, c)) hasToAnswer(a, c.key, Object.keys(onlyOff(o, value)));
      askAll(o);
      delete a.rests[c.key];
    }
    if (actor === 'automation') return noteSent(a.state, c.key, value);
    delete a.near[c.key];
    delete a.gaveUp[c.key];
    delete a.unheard[c.key];
    // Count up to this moment and again from it, so that short pulses between two rounds count too.
    const count = isActive(project, a);
    if (count) look(project, a);
    else a.last = uptime(); // or a report from just before this counts as one from after it
    noteSent(a.state, c.key, value);
    if (programmed(project, a, c.key)) {
      const held = a.state.manual[c.key], isAgent = actor !== 'owner';
      // An agent that says the same as the owner must not shorten what the owner asked for.
      if (!isAgent || held?.value !== value || !(held.left >= manualMs)) setManual(a.state, c.key, value, manualMs, isAgent && (held?.value !== value || held.by) ? 'agent' : undefined);
      broadcast(project.id, 'automation', { stop: a.stop });
    } else {
      const wasEnding = a.state.outs[c.key]?.ending, live = !project.sim?.enabled, off = value === safeOf(a.doc, c);
      takeOver(a.state, c.key);
      if (!off && actor === 'owner') offConfirmed(a, c.key); // taken back
      if (live) for (const x of realOf(a, c.key)) {
        delete x.rest; // set since it came back into the design
        if (!off && x.open && x.unsure) stopped(a, nameOf(c.key, x.node)); // it was only asked to be off
      }
      // Said again until it is done: the one reply that carries it can get lost.
      if (live && off) {
        Object.assign(a.state.outs[c.key], { ending: true, once: true, ...(forOwner && { owed: true, given: now(), sentAge: 0 }) }); // a report from before this press does not end it
        a.asked[c.key] = uptime();
      }
      // One that runs almost at "off" is known by its command alone, so that has to outlast a power cut.
      const slow = !off && same(c, value, safeOf(a.doc, c));
      if (live && (off || slow || wasEnding || a.savedAt === -Infinity)) {
        try {
          if (!a.broken) save(a); // a restart right after the press must neither forget an "off" nor undo an "on"
        } catch {
          a.unsaved = true;
        }
      }
    }
    if (count) look(project, a);
    if (value !== safeOf(a.doc, c)) dosing.byHand(project, c.key);
  },
  /** A controller was given this command. */
  delivered(project, c, value, node, id) {
    const a = of(project);
    if (value === safeOf(a.doc, c)) return toldOff(a, c.key, node);
    const x = a.state.real[nameOf(c.key, node)], slow = same(c, value, safeOf(a.doc, c));
    if (x) Object.assign(x, { offs: 0, zeros: 0, rest: undefined, open: undefined });
    if (x) delete x.zero;
    if (!wasTold(x) || !!x.slow !== slow) { // that it runs almost at "off" shows in no report after a power cut
      dirty(a);
      a.newlyOn = true;
    }
    runs(a, c.key, node, true);
    Object.assign(a.state.real[nameOf(c.key, node)], { on: id, slow: slow || undefined, first: x ? undefined : id });
  },
  /**
   * After the commands of one reply, before it leaves. What was just told to run is written down once for all of them: after a
   * power cut, a report alone may not show that it runs. An "off" in the same reply does not wait for the disk; the next look saves.
   */
  replying(project, hasOff) {
    const a = of(project), due = a.newlyOn && !hasOff && !a.broken;
    a.newlyOn = false;
    if (!due) return;
    try {
      save(a);
    } catch (e) {
      a.unsaved = true;
      warn('could not save which outputs run', e);
    }
  },
  /** A controller says it carried out a command. False while another one may still run the output. */
  acked(project, key, value, node) {
    const a = of(project), c = project.channels.find((x) => x.key === key), safe = !!c && value === safeOf(a.doc, c);
    if (safe) {
      stopped(a, nameOf(key, node));
      const o = outOf(a.state, key);
      carriedOut(o, node, value);
      dirty(a);
      (a.unheard[key] ||= {})[node] = Infinity; // it has answered, so only the others are asked on
    } else {
      runs(a, key, node);
      const x = a.state.real[nameOf(key, node)];
      x.on ??= 'confirmed';
      if (c) x.slow = same(c, value, safeOf(a.doc, c)) || undefined;
      delete x.zero; // what it reported in the same reply is from before
    }
    if (safe) a.rests[key] = { node, value, safe };
    else delete a.rests[key];
    if (realOf(a, key).some((x) => x.node !== node)) return false;
    a.acked[key] = { value, safe, t: now(), up: uptime() };
    return true;
  },
  /** Every controller that was told to switch this output off has confirmed it. */
  offConfirmed(project, key) {
    const a = of(project);
    if (a.state.outs[key]?.once) takeOver(a.state, key); // what somebody asked for is done, whatever is reported from now on
    offConfirmed(a, key);
  },
  /** The owner switched it off, and that is not confirmed yet. Only the owner may switch it on now. */
  owed: (project, key) => !project.sim?.enabled && !!of(project).state.outs[key]?.owed,
  /** The settings are lost, and with them what is safe. A controller that knows better goes by its own safe values. */
  unreadable: (project) => of(project).broken,
  /**
   * Readings of live hardware that were just accepted, before this sync's commands.
   * @param old those that are not from now: { key: { v, t } }. An "on" among them counts like one from now. An "off" shows nothing,
   *   because the output may have been switched on since: it only ends once it is confirmed, so the hub asks for that.
   */
  reported(project, values, node, old = {}) {
    const a = of(project);
    for (const c of project.channels) {
      const v = values[c.key] ?? old[c.key]?.v;
      if (c.kind !== 'actuator' || v === undefined) continue;
      const safe = safeOf(a.doc, c), own = a.rests[c.key], x = a.acked[c.key] ?? (own?.node === node ? own : undefined);
      // It clearly runs now, so there is no doubt left. Perhaps somebody has just started it at the device.
      if (values[c.key] !== undefined && (c.type === 'boolean' ? v !== safe : Math.abs(v - safe) > (c.max - c.min) / 20)) dropCheck(project.id, c.key);
      if (x?.safe && x.settled === undefined && x.value === safe && c.type !== 'boolean') {
        const range = c.max - c.min, before = a.near[c.key];
        if (same(c, v, safe)) {
          x.settled = v;
          delete a.near[c.key];
        } else if (before !== undefined && Math.abs(v - before) <= range / 100) x.settled = v;
        else if (Math.abs(v - safe) <= range / 20) {
          // Did it stop there, or did somebody start it again? A second "off" tells them apart.
          a.near[c.key] = v;
          if (before !== undefined) x.settled = x.value; // asked twice already: it counts as running
          else sayOff(project, c, node);
        } else delete a.near[c.key]; // it runs, so what it did before says nothing about the next time
      }
      const name = nameOf(c.key, node), known = a.state.real[name], sent = a.state.outs[c.key]?.sent ?? null;
      if (values[c.key] === undefined && isOff(a, c, v, x)) {
        // Never while somebody wants it to run: it may still have to start.
        if (known && (sent === null || sent === safe) && isOff(a, c, arrivals(project.id)[c.key].v, x)) sayOff(project, c, node);
        continue;
      }
      // Without an entry, its last command counts: the hub may have been cut off before it wrote the entry down.
      const told = c.type !== 'boolean' && (wasTold(known) || (!known && sent !== null && sent !== safe && !realOf(a, c.key).length));
      if (known) known.zeros = v === safe && known.offs > 0 ? (known.zeros || 0) + 1 : 0;
      // One that runs so slowly would not be noticed again after an old report of "off", so it takes two in a row.
      if (told ? v === safe && (!known || known.zeros > (known.slow ? 1 : 0)) : same(c, v, safe) || settledAt(a, c, v, x)) {
        stopped(a, name);
        delete a.against[name];
      } else {
        // `soon`: right after it confirmed "off". Later, somebody has started it at the device.
        const word = a.acked[c.key];
        if (word?.safe && a.against[name]?.word !== word) a.against[name] = { word, soon: uptime() - word.up < 60_000 };
        runs(a, c.key, node);
        if (told) Object.assign(a.state.real[name], { on: a.state.real[name].on ?? 'reported', zero: v === safe || undefined, ...(!known && { slow: same(c, sent, safe) || undefined }) });
      }
    }
  },
  /** The controllers that last ran this output, if they still belong to the project. For an "off", also those that only have to answer it. */
  holders: (project, key, off = true) => realOf(of(project), key).filter((x) => off || !x.open || !x.unsure).map((x) => x.node),
  /** Those that have carried out the "off" that is open now. */
  done: (project, key) => Object.keys(onlyOff(of(project).state.outs[key] || {}, safeOf(of(project).doc, project.channels.find((c) => c.key === key)))),
  /** An "off" is asked anew: of those that carried it out, whoever `which` names has to do so again. @param have those that have to answer, whoever reports it now */
  askAnew(project, key, which, have = new Set()) {
    const a = of(project), o = a.state.outs[key];
    const anew = Object.keys(o?.to || {}).filter((node) => which(node));
    for (const node of anew) { delete o.to[node]; dirty(a); }
    hasToAnswer(a, key, [...anew, ...have]);
    if (!have.size || a.broken) return;
    try {
      save(a); // like any "off" that somebody gives: a power cut right after it must not forget it
    } catch {
      a.unsaved = true;
    }
  },
  /** It says that it did not carry out this "on". So it runs only if it did before. */
  refused(project, key, node, id) {
    const a = of(project), name = nameOf(key, node), x = a.state.real[name], c = project.channels.find((y) => y.key === key);
    if (!c || !x?.unsure || x.first !== id) return;
    stopped(a, name);
    if (!realOf(a, key).length) noteSent(a.state, key, safeOf(a.doc, c));
  },
  /**
   * The project went to its other source. Timers, programs and readings of one mean nothing to the other,
   * and running times are kept apart, so that neither uses up or refreshes the limits of the other.
   */
  switched(project) {
    const a = of(project), sim = !!project.sim?.enabled;
    if (a.enabled) {
      try {
        switchOff(project, a, OFF.live, 'hub');
      } catch (e) {
        warn('could not save that it is off', e);
      }
    }
    dosing.settle(project);
    const { real, parked, outs, follow, kept, held, press } = a.state;
    // What an AI connection switched off is owed, too, or nobody would see to it in Simulation.
    if (sim) for (const [key, o] of Object.entries(outs)) if (o.ending && o.once && !o.owed) o.owed = true;
    if (sim) describeOwed(outs, a.doc, project.channels);
    if (sim) for (const o of Object.values(outs)) if (o.owed) o.given ??= now() - (o.sent === null ? 0 : o.sentAge); // when the "off" that is still open was given
    for (const o of Object.values(outs)) Object.assign(o, { sent: null, sentAge: 0, running: false, off: 0, by: null, ending: false, blocked: null });
    a.state = { ...newState(), real, follow, kept, outs: parked, parked: outs, press };
    if (sim) {
      a.state.held = { live: hardwareView(a.doc, project.channels) };
      toRest(project, a);
    } else {
      // Those that are no longer in the design go on by their `rest`.
      for (const c of outputsOf(project)) if (a.state.outs[c.key]?.owed) backInDesign(a, c.key, a.state.outs[c.key]);
      for (const x of realOf(a)) {
        const c = project.channels.find((y) => y.key === x.key && y.kind === 'actuator');
        if (!c) continue; // not in the design any more: it goes on by `rest`
        if (!x.open || !x.unsure) delete a.state.outs[c.key]?.to?.[x.node]; // it runs, whatever it has carried out before
        delete x.rest;
        if (!x.unsure) delete x.open; // or it still has to answer
        oweRest(a.state, c.key); // from here on the design counts again, and nobody has set this output since
      }
    }
    Object.assign(a, { asked: {}, acked: {}, rests: {}, near: {}, gaveUp: {}, unheard: {}, told: {}, quiet: {}, outputs: {}, faults: {}, usable: {}, last: uptime() });
    look(project, a); // a limit that was used up holds from the first command on
    try {
      // What was changed in Simulation has to reach the controllers before it runs.
      if (!sim) {
        const before = held.live || neverLive(project, a);
        const facts = (view, c) => c && [c.type, c.min, c.max, safeOf(view, c)].join(' ');
        const other = outputsOf(project).filter((c) => facts(a.doc, c) !== facts(before, before.channels[c.key]));
        const revision = other.length && limitSet(project).revision;
        for (const c of other) a.state.follow[c.key] = { revision };
      }
      if (!a.broken) save(a);
    } catch (e) {
      a.unsaved = true;
      warn('could not save the switch of source', e);
    }
    dosing.flush();
  },
  /**
   * What real outputs are told outside the normal commands: to go back to rest, on every sync until their
   * controller reports or confirms it. In Simulation this is the only thing hardware is ever told.
   */
  rest(project, values, acks, node, old = {}) {
    const a = of(project), sim = !!project.sim?.enabled, out = [], id = (key, given) => `rest:${node}:${key}${given ? `:${given}` : ''}`; // `given`, so that a late answer to an earlier "off" does not end this one
    // As with any "off", only a controller that keeps the limits is told the real age.
    const aged = Number.isFinite(col.nodes.get(node)?.limits);
    const tell = (key, value, given) => out.push({ id: id(key, given), channel: key, value, issued: aged ? Math.min(given ?? now(), now()) : now(), ...(a.broken && { safe: true }) });
    const inDesign = (key) => project.channels.some((c) => c.key === key && c.kind === 'actuator');
    const open = openOffs(project, a);
    for (const [key, o] of open) {
      if (!sim && inDesign(key)) backInDesign(a, key, o);
      else askToRest(project, a, key, o, node, isReading(values[key]) || old[key] !== undefined);
    }
    // During a stop, what the design has no longer goes back to rest as well. Only what hardware can know: an AI connection may make up others in Simulation.
    if (a.stop) for (const [key, { safe, type, known }] of Object.entries(a.state.kept)) {
      const v = values[key] ?? old[key]?.v, name = nameOf(key, node);
      if (!known || typeof safe !== 'number' || !isReading(v) || a.state.real[name] || inDesign(key) || a.state.held.live?.channels[key]) continue;
      if (values[key] !== undefined && exactly({ type }, v, safe)) continue;
      const about = type === 'boolean' ? [0, 1] : [0, safe, Number(v)]; // its range went with it, and its controller must be able to take this one
      a.state.real[name] = { key, node, unsure: false, rest: { value: safe, type, min: Math.min(...about), max: Math.max(...about), given: now() } };
      dirty(a);
    }
    for (const x of realOf(a)) {
      const { key, rest } = x;
      if (x.node !== node || !rest) continue;
      if (!sim && inDesign(key)) {
        delete x.rest; // it is back in the design, perhaps with another range
        delete x.open;
        endLater(a.state, key);
        continue;
      }
      if (acks.includes(x.on)) x.unsure = false; // it did switch on, just before the project left Live
      const v = values[key];
      if (isReading(v) && Number(v) !== rest.value) delete x.zero;
      // A report counts once it was told to rest: one from before may be older than an "on" that is still on its way.
      // The reply that told it can have got lost, so a dial that was commanded has to say it twice in a row. So does whatever
      // somebody has asked to be off: its first report may be from before the last command.
      x.zeros = (x.offs > 0 || x.open) && isReading(v) && Number(v) === rest.value ? (x.zeros || 0) + 1 : isReading(v) ? 0 : x.zeros;
      if (acks.includes(id(key, rest.given)) || (isReading(v) && (x.open ? x.zeros > 1 : x.offs > 0 && (wasTold(x) && rest.type !== 'boolean' ? x.zeros > 1 : same(rest, Number(v), rest.value))))) {
        stopped(a, nameOf(key, node));
        const o = open.get(key);
        if (!o) restConfirmed(project, a, key);
        else {
          carriedOut(o, node, rest.value);
          if (!x.open || !x.unsure || col.nodes.get(node)?.channels?.includes(key)) o.sure = true;
        }
      } else {
        tell(key, rest.value, rest.given);
        toldOff(a, key, node);
      }
    }
    for (const [key, o] of open) if (o.rest && allRest(project, a, key, o)) restConfirmed(project, a, key);
    // The emergency stop also reaches what somebody switched on at the device itself, and what is no longer in the design.
    if (!a.stop) a.quiet = {};
    if (a.stop && project.sim?.enabled) {
      const live = forHardware(project, a);
      for (const c of live ? Object.values(live.channels) : project.channels) {
        const v = values[c.key] ?? old[c.key]?.v, safe = live ? safeOf(live, c) : 0; // never Live: nobody has said yet what is safe, but off
        if (c.kind !== 'actuator' || !isReading(v)) continue;
        // Close to "off" may be an output that somebody runs slowly. Once "off" is confirmed, it is what the device reads at rest.
        // An "off" from before has to be confirmed, too.
        const near = same(c, Number(v), safe), name = nameOf(c.key, node);
        if (!near) delete a.quiet[name];
        else if (acks.includes(id(c.key))) a.quiet[name] = true;
        if (!(a.quiet[name] ? near : values[c.key] !== undefined && exactly(c, v, safe)) && !out.some((x) => x.channel === c.key)) tell(c.key, safe);
      }
    }
    return out;
  },
  stopped: (project) => of(project).stop,
  /** AI connections never run a dosing pump. */
  forPeople: (project, key) => dosing.usesOutput(project, key),
  overDay: (project, c) => dosing.overDay(project, c, Math.min(of(project).doc.limits[c.key]?.maxOnSec ?? Infinity, manualMs / 1000)),
  simulated: dosing.simulateTank,
};
setOutputGuard(guard);

/** Written down by the hub, not by the owner: nothing but the safe value that a design had to keep. */
const isKept = (a, key) => {
  const L = a.doc.limits[key], k = a.state.kept[key];
  return !!L && !!k && k.safe === L.safe && Object.keys(L).length === 1;
};
/** Did the owner set limits for this output? */
export const hasLimits = (project, key) => !!of(project).doc.limits[key] && !isKept(of(project), key);
const MAX_UNKNOWN = 300;
/** Can hardware know this output? One that only ever was in Simulation, it cannot. */
const isKnown = (project, a, kept, key) =>
  !!kept[key]?.known || !project.sim?.enabled || !!a.state.held.live?.channels[key] || col.nodes.all().some((n) => n.projectId === project.id && n.channels?.includes(key));
/** Remembers the "off" of an output that goes. One that hardware can know is never forgotten: only the owner's own designs
 *  make more of them. Of the others, which an AI connection can make up without end, the oldest goes when there are too many. */
function remember(project, a, kept, c, after) {
  const known = isKnown(project, a, kept, c.key);
  delete kept[c.key]; // it is the newest now
  kept[c.key] = { safe: safeOf(a.doc, c), type: c.type, known };
  const others = Object.keys(kept).filter((k) => !kept[k].known && !isKept(a, k) && !after.has(k));
  for (const k of others.slice(0, Math.max(0, others.length - MAX_UNKNOWN))) delete kept[k];
}
/** Why this output cannot keep its "off", and what helps. */
function wouldMove(c, was) {
  const off = was.type !== 'boolean' ? was.safe : was.safe ? 'on' : 'off', owner = 'the owner sets another safe value on the Automation tab';
  const help = was.type === c.type ? `Use a range that contains ${off}. To move it, first use a range that contains both ${off} and the new value; then ${owner}; then send this design again.`
    : was.type === 'boolean' && was.safe ? `An on/off output and a range have only "off" and 0 in common, so first ${owner}: "off".`
      : was.type === 'boolean' || was.safe === 0 ? 'Use a range that contains 0.'
        : `An on/off output and a range have only "off" and 0 in common. First use a range that contains both ${off} and 0; then ${owner}: 0; then send this design again.`;
  return new HttpError(409, 'off_would_move', `Nothing was changed. The safe value of ${c.label} (${c.key}) is ${off}, and a design cannot move it, because a controller has been connected to this project. ${help}`);
}
/**
 * What "off" is after this design. Once a controller has ever connected, a design does not move it: a controller may go to a
 * new "off" by itself, and the hardware would run. So an "off" that went without saying is written down where the new range
 * would mean another one. Only the owner moves it, on the Automation tab. An output that is removed keeps it for its return.
 * @returns { limits, kept, stays } or null if there is nothing to keep. Throws if an output cannot keep it
 */
function keepOffs(project, a, channels, limits) {
  if (!wasConnected(project)) return null;
  const isOutput = (c) => c?.kind === 'actuator', kept = { ...a.state.kept }, stays = [], live = a.state.held.live;
  const before = new Map(project.channels.filter(isOutput).map((c) => [c.key, c])), after = new Set(channels.filter(isOutput).map((c) => c.key));
  limits = { ...limits };
  for (const c of before.values()) if (!after.has(c.key)) remember(project, a, kept, c, after);
  for (const c of channels.filter(isOutput)) {
    const old = before.get(c.key), then = live?.channels[c.key], gone = isOutput(then) ? { safe: safeOf(live, then), type: then.type } : null;
    const was = old ? { safe: safeOf(a.doc, old), type: old.type } : kept[c.key] || gone;
    if (!was) continue; // a new one
    // On/off and a range have only 0 in common.
    const fits = was.type === c.type ? c.type === 'boolean' || (was.safe >= c.min && was.safe <= c.max) : was.safe === 0 && (c.type === 'boolean' || (c.min <= 0 && c.max >= 0));
    if (!fits) throw wouldMove(c, was);
    if (safeOf({ limits }, c) === was.safe) continue;
    const { safe: _, ...rest } = limits[c.key] || {};
    limits[c.key] = { safe: was.safe, ...rest }; // in the order of validateAutomation()
    kept[c.key] = { safe: was.safe, type: c.type, known: isKnown(project, a, kept, c.key) };
    if (a.doc.limits[c.key]?.safe !== was.safe) stays.push(`${c.label} (${was.safe})`);
  }
  // In the order from before: automation goes on only with exactly the settings that were previewed.
  const order = [...new Set([...Object.keys(a.doc.limits), ...Object.keys(limits)])].filter((k) => limits[k]);
  return { limits: Object.fromEntries(order.map((k) => [k, limits[k]])), kept, stays };
}
/** Saves a design, with what checkDesign() returned for it. The controllers have to follow before a changed output runs again. */
export function saveDesign(project, { offs, follow } = { offs: null, follow: [] }, write) {
  const a = of(project), same_ = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  const all = () => {
    write();
    for (const key of follow) followNewSettings(project, key);
  };
  if (!offs || (same_(offs.limits, a.doc.limits) && same_(offs.kept, a.state.kept))) return transaction(all);
  change(a, { doc: { ...a.doc, limits: offs.limits }, state: { ...a.state, kept: offs.kept } }, all);
}

/** During an emergency stop nothing may start, and the design made in Simulation may have other safe values. */
export function checkSource(project, live) {
  if (live && of(project).stop) throw new HttpError(409, 'stopped', 'Release the emergency stop before you switch to live hardware. Automation stays off.');
}

/** Called before the channels of a project change. Throws if that would get around a limit or a stop. Give what it returns to saveDesign(). */
export function checkDesign(project, channels, actor) {
  const a = of(project), agent = actor !== 'owner', live = !project.sim?.enabled;
  const limits = Object.fromEntries(Object.entries(a.doc.limits).filter(([key]) => !isKept(a, key)));
  const why = designConflict({ ...a.doc, limits }, project.channels, channels, { agent, stop: a.stop, live });
  if (why) throw new HttpError(agent ? 403 : 409, 'design_conflict', why);
  if (!live) return { offs: keepOffs(project, a, channels, limits), follow: [] }; // real outputs that still run are remembered with what they need, whatever the design says now
  const next = new Map(channels.map((c) => [c.key, c])), isOpen = nodesOf(project).some((n) => n.lastSeen); // without a controller, nobody can confirm an "off"
  const on = project.channels.filter((c) => {
    const b = next.get(c.key);
    return c.kind === 'actuator' && ((isOpen && a.state.outs[c.key]?.owed && (b?.kind !== c.kind || b.type !== c.type)) || (realOf(a, c.key).length && (b?.kind !== c.kind || b.type !== c.type || b.min !== c.min || b.max !== c.max)));
  });
  if (on.length) throw new HttpError(409, 'output_running', `Switch these off first, and wait until that is confirmed, because the hub could not do it afterwards: ${on.map((c) => c.label).join(', ')}. If their controller no longer exists, delete it on the Hardware tab. An output that is not connected to any controller can be changed or removed in Simulation.`);
  const was = new Map(project.channels.map((c) => [c.key, c]));
  const follow = channels.filter((c) => {
    const b = was.get(c.key);
    if (b?.kind !== 'actuator') return c.kind === 'actuator' && remembersOutput(project, c.key); // back again, perhaps with another range
    return c.kind === 'actuator' && ['type', 'min', 'max', 'step'].some((k) => b[k] !== c[k]);
  }).map((c) => c.key);
  return { offs: keepOffs(project, a, channels, limits), follow };
}

function runAll() {
  const all = col.projects.all();
  const list = [];
  for (const p of all) {
    try {
      const news = { project: p, a: of(p), notes: [] };
      list.push(news);
      act(news);
    } catch (e) {
      log.error('automation_failed', 'automation error.', { error: e });
    }
  }
  writeAll(list); // after the commands of every project, not only of its own
  if (loaded.size > all.length) for (const id of loaded.keys()) if (!col.projects.get(id)) loaded.delete(id);
  dosing.forgetDeleted();
}

export function startAutomation() {
  try {
    transaction(() => col.projects.all().forEach(of)); // one wait for the disk, for what of() saves
  } catch (e) {
    for (const a of loaded.values()) dirty(a);
    warn('could not save the running times', e);
  }
  runAll(); // before the first command can arrive, so that limits hold from the start
  setInterval(runAll, 1000).unref();
}

/* ---------- preview ---------- */

const breathe = () => new Promise((r) => setImmediate(r));

/** The same chances every time, so that a preview can be repeated. */
function dice(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let x = Math.imul(a ^ (a >>> 15), 1 | a);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** Whether a schedule begins a run within the next 5 seconds. */
function startsSoon(p, clock, t) {
  for (let k = 0; k <= 5; k++) if (scheduled(p, clock(t + k * 1000))) return true;
  return false;
}

/**
 * Play the document against the simulator, starting now: a day, or a week if a schedule skips days.
 * @param what { set: {sensor: value} to start with, silent: a sensor that fails half way }
 */
async function preview(project, doc, { set = {}, silent = null } = {}) {
  const { channels } = project;
  const days = doc.programs.some((p) => p.on && p.type === 'schedule' && p.days.length < 7) ? 7 : 1;
  // Steps of 5 seconds, or of 1 second while an output with short times runs, rests or is about to start.
  const short = (n) => n > 0 && n < 20;
  const pulses = doc.programs.filter((p) => p.on && short(p.forSec));
  const quick = new Set([...pulses.map((p) => p.output), ...Object.entries(doc.limits).filter(([, L]) => short(L.maxOnSec) || short(L.minOnSec) || short(L.minOffSec) || short(L.maxDailySec)).map(([k]) => k)]);
  const total = days * 86_400, from = now();
  const current = latest(project.id);
  const vals = {}, machines = {}, silentFrom = total / 2;
  for (const c of channels) vals[c.key] = set[c.key] ?? current[c.key]?.v ?? c.initial ?? (c.type === 'boolean' ? 0 : (c.min + c.max) / 2);
  const targets = targetsOf(project, doc), clock = wallClock(doc.timeZone), random = dice(1), state = newState();
  const outputs = {}, traces = {}, faults = {};
  const events = [];
  for (const c of channels) {
    if (c.kind === 'actuator') outputs[c.key] = { runSec: 0, starts: 0, spans: [] };
    else if (doc.sensors[c.key]) traces[c.key] = [];
  }
  const traceEvery = total / 288;
  let missed = 0, nextTrace = 0, dt = 1, passed = 0;
  let pause = performance.now();
  for (let i = 0; i < total; i += dt) {
    const t = from + i * 1000;
    simulate(channels, vals, { t: i, dt, random, machines }); // the time since the last look
    const trace = i >= nextTrace;
    if (trace) nextTrace += traceEvery;
    const readings = {};
    for (const c of channels) if (vals[c.key] !== undefined) readings[c.key] = { v: vals[c.key], age: c.key === silent && i >= silentFrom ? (i - silentFrom) * 1000 : 0 };
    const r = step(doc, channels, state, { elapsed: (i - passed) * 1000, at: clock(t), readings, programsOn: true, targets });
    passed = i;
    for (const [id, why] of Object.entries(r.faults)) faults[id] ||= { t, why };
    for (const c of channels) {
      const o = r.outputs[c.key];
      if (!o || c.kind !== 'actuator') continue;
      noteSent(state, c.key, o.value);
      vals[c.key] = o.value;
    }
    // How long this moment lasts, now that it is known what runs.
    dt = 5;
    for (const c of channels) if (quick.has(c.key) && (!same(c, vals[c.key], safeOf(doc, c)) || state.outs[c.key].running || (state.outs[c.key].off ?? Infinity) < 20_000)) dt = 1;
    if (dt === 5) for (const p of pulses) if (startsSoon(p, clock, t)) dt = 1;
    for (const c of channels) {
      const out = outputs[c.key];
      if (!out) {
        if (trace && vals[c.key] !== undefined) traces[c.key]?.push([t, Math.round(vals[c.key] * 1e3) / 1e3]);
        continue;
      }
      const o = r.outputs[c.key];
      const running = !same(c, vals[c.key], safeOf(doc, c)), { last } = out;
      if (running) out.runSec += dt;
      if (running && last?.to === t && last.value === vals[c.key]) last.to = t + dt * 1000;
      else if (running) {
        if (!last || last.to !== t) out.starts++;
        out.last = { from: t, to: t + dt * 1000, value: vals[c.key] };
        if (out.spans.length < 2000) out.spans.push(out.last);
      }
      if (o?.by === 'limit' && out.limit !== o.reason) {
        if (events.length < 100) events.push({ t, output: c.key, reason: o.reason });
        else missed++;
      }
      out.limit = o?.by === 'limit' ? o.reason : null;
    }
    if (performance.now() - pause > 12) {
      await breathe();
      pause = performance.now();
    }
  }
  for (const o of Object.values(outputs)) {
    delete o.limit;
    delete o.last;
    o.spans = o.spans.map((s) => [s.from, s.to, s.value]);
  }
  return { from, to: from + days * 86_400_000, days, stepSec: 5, outputs, traces, events, moreEvents: missed, faults };
}

/* ---------- routes ---------- */

/** Everything about the automation of a project, for its tab and for what an AI connection may read. */
export function automationView(project) {
  const a = of(project);
  const outs = project.channels.filter((c) => c.kind === 'actuator').map((c) => {
    const o = a.state.outs[c.key], now_ = a.outputs[c.key], L = a.doc.limits[c.key];
    return [c.key, {
      safe: safeOf(a.doc, c), by: now_?.by ?? null, reason: now_?.reason || null, name: now_?.name || null,
      automatic: programmed(project, a, c.key), manualLeftMs: a.state.manual[c.key]?.left ?? null, manualBy: a.state.manual[c.key]?.by ?? null,
      todayMs: L && o ? Math.round(o.daily) : 0, refused: guard.refuse(project, c, c.type === 'boolean' ? 1 - safeOf(a.doc, c) : safeOf(a.doc, c) === c.max ? c.min : c.max),
    }];
  });
  return {
    doc: a.doc, base: docPrint(a.doc), enabled: !!a.enabled, offReason: a.enabled ? null : a.offReason, stop: a.stop, unsaved: a.unsaved, broken: a.broken, previewed: a.previewed === print(project, a.doc),
    simulation: !!project.sim?.enabled, unprotected: project.sim?.enabled ? [] : unprotected(project, a).map((n) => n.name), outputs: Object.fromEntries(outs), faults: a.enabled ? a.faults : {}, log: q.recent.all(project.id),
    proposals: proposalsOf(project, a.doc),
  };
}

export function registerAutomation(route) {
  dosing.registerDosing(route, {
    docOf: (project) => of(project).doc,
    stopped: (project) => of(project).stop,
    look(project) {
      tick(project);
      broadcast(project.id, 'automation', { stop: of(project).stop });
    },
  });
  const get = (ctx) => col.projects.get(ctx.params.id) || (() => { throw new HttpError(404, 'not_found'); })();
  const checked = (project, input) => {
    try {
      return validateAutomation(input, project.channels, of(project).doc);
    } catch (e) {
      if (e instanceof Refused) throw new HttpError(400, 'bad_automation', e.message);
      throw e;
    }
  };
  const view = automationView;

  route('GET', '/api/projects/:id/automation', { auth: 'session' }, (ctx) => view(get(ctx)));

  route('PUT', '/api/projects/:id/automation', { auth: 'session', limit: 128 * 1024 }, (ctx) => {
    const project = get(ctx), a = of(project);
    if (a.broken) throw unreadable();
    if (ctx.body.base !== docPrint(a.doc)) throw new HttpError(409, 'automation_changed', 'The automation was changed in another window. Load it again, then make your change.');
    const doc = checked(project, ctx.body.doc);
    if (ctx.body.proposal !== undefined) mustBeAsShown(project, doc, Object(ctx.body.proposal));
    const taken = doc.programs.find((p) => dosing.usesOutput(project, p.output));
    if (taken) throw new HttpError(400, 'bad_automation', `"${taken.name}" uses "${taken.output}", which is a dosing pump. Only the dosing plan may run it.`);
    if (a.stop && otherSafe(a.doc, doc, project.channels).length) throw new HttpError(409, 'stopped', 'Release the emergency stop before you change a safe value.');
    const moved = otherSafe(a.doc, doc, project.channels);
    if (!project.sim?.enabled) for (const key of moved) {
      const c = project.channels.find((x) => x.key === key), why = whyNotOff(project, c, safeOf(doc, c));
      if (why) throw new HttpError(409, 'output_not_off', `Its safe value cannot change now. ${why}`);
    }
    const weaker = loosened(a.doc, doc, project.channels);
    if (weaker.length && ctx.session.sudoUntil < lived()) throw new HttpError(403, 'step_up_required', 'Confirm with your authenticator code.');
    const same_ = docPrint(doc) === docPrint(a.doc);
    if (same_) return view(project);
    const newSafe = moved.length > 0;
    // What the owner sets here is the owner's, also if the hub wrote the same value down once. That hardware can know the output stays true.
    const setHere = (k) => doc.limits[k] && JSON.stringify(doc.limits[k]) !== JSON.stringify(a.doc.limits[k]);
    const kept = Object.fromEntries(Object.entries(a.state.kept).filter(([k, x]) => !setHere(k) || x.known).map(([k, x]) => [k, setHere(k) ? { ...x, safe: null } : x]));
    const next = { doc, clock: wallClock(doc.timeZone), state: { ...a.state, kept } }, wasOn = !!a.enabled;
    if (a.enabled && !whyNot(project, a) && onlyLess(a.doc, doc)) next.enabled = next.previewed = print(project, doc);
    else if (a.enabled) Object.assign(next, { enabled: null, offReason: OFF.changed });
    else if (isHubsReason(a.offReason) && !doc.programs.some((p) => p.on)) next.offReason = leftOff(a.offReason, a.stop); // nothing waits any more, nor for schedules that are made later
    change(a, next, () => {
      audit('owner', 'automation_changed', `${project.name}: ${counted(doc.programs.length, 'schedule or rule', 'schedules and rules')}, limits for ${counted(Object.keys(doc.limits).length, 'output', 'outputs')}${weaker.length ? `, weaker limits for ${weaker.join(', ')}` : ''}`, ctx.ip);
      if (ctx.body.proposal !== undefined) dropProposal(project, Object(ctx.body.proposal).id, ctx.ip); // it is one of the owner's own now
      if (wasOn && next.offReason) audit('owner', 'automation_off', `${project.name}: ${next.offReason}`, ctx.ip);
      for (const key of moved) followNewSettings(project, key);
    });
    a.state.locks = {}; // numbered by place in the list, so they start over
    if (!a.enabled) endManual(a.state, (key) => programmed(project, a, key));
    for (const id of Object.keys(a.state.rules)) if (!doc.programs.some((p) => p.id === id)) delete a.state.rules[id];
    tick(project);
    broadcast(project.id, 'automation', { stop: of(project).stop });
    if (newSafe) broadcast(project.id, 'design', { revision: project.revision, by: 'owner' }); // open pages have to know what "off" is now
    return view(project);
  });

  route('DELETE', '/api/projects/:id/automation/proposals/:proposal', { auth: 'session' }, (ctx) => {
    const project = get(ctx);
    if (dropProposal(project, ctx.params.proposal, ctx.ip, true)) broadcast(project.id, 'automation', { stop: of(project).stop });
    return view(project);
  });

  let busy = false;
  route('POST', '/api/projects/:id/automation/preview', { auth: 'session', limit: 128 * 1024 }, async (ctx) => {
    const project = get(ctx), a = of(project);
    if (busy) throw new HttpError(429, 'busy', 'Another preview is running. Try again in a moment.');
    if (!S.rateLimit('preview', 20, 60_000)) throw new HttpError(429, 'rate_limited', 'Too many previews. Wait a minute.');
    const doc = ctx.body.doc === undefined ? a.doc : checked(project, ctx.body.doc);
    const sensors = new Map(project.channels.filter((c) => c.kind === 'sensor').map((c) => [c.key, c]));
    const { set = {}, silent = null } = ctx.body;
    if (!set || typeof set !== 'object' || Array.isArray(set)) throw new HttpError(400, 'bad_preview');
    for (const [k, v] of Object.entries(set)) {
      const c = sensors.get(k);
      if (!c || typeof v !== 'number' || !(v >= c.min && v <= c.max)) throw new HttpError(400, 'bad_preview', 'Start values must be within the range of their sensor.');
    }
    if (silent !== null && !sensors.has(silent)) throw new HttpError(400, 'bad_preview', 'Choose a sensor of this project.');
    const seen = print(project, doc);
    busy = true;
    try {
      const result = await preview(project, doc, { set, silent });
      const p = col.projects.get(project.id);
      if (p && print(p, of(p).doc) === seen) change(of(p), { previewed: seen });
      return { preview: result, automation: view(p || project) };
    } finally {
      busy = false;
    }
  });

  route('POST', '/api/projects/:id/automation/on', { auth: 'sudo', emptyOk: true }, (ctx) => {
    const project = get(ctx), a = of(project);
    mustBeActive(project);
    if (a.stop) throw new HttpError(409, 'stopped', 'Release the emergency stop first.');
    const open = project.sim?.enabled ? [] : unprotected(project, a).map((n) => n.name); // stays when Live is opened up one day
    if (open.length) throw new HttpError(409, 'limits_not_enforced', `These controllers do not confirm that they enforce the hub's limits by themselves: ${open.join(', ')}.`);
    if (!project.sim?.enabled) throw new HttpError(409, 'simulation_only', 'Schedules and rules only run in Simulation for now. Live hardware follows once the controller enforces the limits itself.');
    if (!a.doc.programs.some((p) => p.on)) throw new HttpError(409, 'nothing_to_run', 'Switch on at least one schedule or rule first.');
    const p = print(project, a.doc);
    if (a.previewed !== p) throw new HttpError(409, 'preview_first', 'Run a preview of exactly these settings first.');
    if (!a.enabled) change(a, { enabled: p, offReason: null }, () => audit('owner', 'automation_on', project.name, ctx.ip));
    tick(project);
    broadcast(project.id, 'automation', { stop: of(project).stop });
    return view(project);
  });

  route('POST', '/api/projects/:id/automation/off', { auth: 'session', emptyOk: true }, (ctx) => {
    const project = get(ctx), a = of(project);
    if (a.enabled) switchOff(project, a, OFF.byOwner, 'owner', ctx.ip);
    else if (isHubsReason(a.offReason)) change(a, { offReason: leftOff(a.offReason, a.stop) }, () => audit('owner', 'automation_off', `${project.name}: ${OFF.byOwner}`, ctx.ip)); // it is to stay off
    tick(project);
    return view(project);
  });

  /** Set an output by hand for a while, or give it back to automatic. */
  route('POST', '/api/projects/:id/automation/manual', { auth: 'session' }, (ctx) => {
    const project = get(ctx), a = of(project);
    const { channel, value, minutes } = ctx.body;
    if (typeof channel !== 'string' || !programmed(project, a, channel)) throw new HttpError(409, 'not_automatic', 'No schedule, rule or dosing plan is running this output.');
    if (value === undefined) delete a.state.manual[channel];
    else {
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new HttpError(400, 'bad_minutes', 'Choose from 1 minute to 24 hours.');
      manualMs = minutes * 60_000;
      try {
        queueCommand(project, channel, value, 'owner', ctx.ip, null, { pressed: ctx.body.pressed, source: ctx.body.source, overDay: ctx.body.overDay });
      } finally {
        manualMs = MANUAL_MS;
      }
    }
    tick(project);
    broadcast(project.id, 'automation', { stop: of(project).stop });
    return view(project);
  });

  route('POST', '/api/projects/:id/stop', { auth: 'session', emptyOk: true, urgent: true }, (ctx) => {
    const project = get(ctx), a = of(project);
    // Stop first and write it down second: a full disk must not keep the pumps running.
    const news = !a.stop;
    a.asked = {}; // now, not when the next repeat of an earlier "off" is due
    if (news) a.state.press = crypto.randomInt(1, 2 ** 47); // tells this press from others, also after a restart
    if (news) Object.assign(a, { stop: true, enabled: null, offReason: a.enabled ? OFF.stop : pressedAfter(a.offReason), unsaved: !a.broken });
    noPressBefore(project); // whatever was pressed before it and is still on its way
    if (!project.sim?.enabled) for (const c of outputsOf(project)) oweOff(a.state, c.key);
    try {
      tick(project); // also saves it, or tries again
    } catch (e) {
      warn('emergency stop', e);
    }
    if (news) {
      broadcast(project.id, 'automation', { stop: true });
      try {
        audit('owner', 'emergency_stop', project.name, ctx.ip);
      } catch (e) {
        warn('could not log the emergency stop', e);
      }
      setImmediate(markDatabase); // a copy of the data from before does not know of this stop
    }
    return view(project);
  });

  /** Give up settings that cannot be read. The emergency stop stays on until the owner releases it. */
  route('POST', '/api/projects/:id/automation/reset', { auth: 'sudo', emptyOk: true }, (ctx) => {
    const project = get(ctx), a = of(project);
    if (!a.broken) throw new HttpError(409, 'not_broken', 'The settings can be read, so there is nothing to start over.');
    change(a, { broken: false, offReason: OFF.startedOver }, () => audit('owner', 'automation_reset', project.name, ctx.ip));
    broadcast(project.id, 'design', { revision: project.revision, by: 'owner' }); // the hub knows again what "off" is
    broadcast(project.id, 'automation', { stop: a.stop });
    return view(project);
  });

  route('POST', '/api/projects/:id/stop/release', { auth: 'sudo', emptyOk: true }, (ctx) => {
    const project = get(ctx), a = of(project);
    if (a.broken) throw unreadable();
    if (a.stop) {
      if (!project.sim?.enabled) {
        for (const { key } of outputsOf(project)) {
          askAll(oweOff(a.state, key)); // the stop is over, but who knows whether this one has heard it
          delete a.acked[key];
          delete a.rests[key];
          delete a.asked[key];
          delete a.gaveUp[key];
          delete a.unheard[key];
        }
      }
      change(a, { stop: false }, () => audit('owner', 'emergency_stop_released', project.name, ctx.ip));
      noPressBefore(project);
    }
    tick(project);
    broadcast(project.id, 'automation', { stop: of(project).stop });
    return view(project);
  });
}

/** Nothing new and nothing different, only programs that were switched off or removed. */
function onlyLess(before, after) {
  const plain = (d) => JSON.stringify([d.timeZone, d.limits]);
  if (plain(before) !== plain(after)) return false;
  if (Object.entries(after.sensors).some(([k, s]) => JSON.stringify(s) !== JSON.stringify(before.sensors[k]))) return false;
  const old = new Map(before.programs.map((p) => [p.id, p]));
  return after.programs.every((p) => {
    const b = old.get(p.id);
    return b && (b.on || !p.on) && JSON.stringify({ ...p, on: 0, name: 0 }) === JSON.stringify({ ...b, on: 0, name: 0 });
  });
}
