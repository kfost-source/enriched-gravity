// SPDX-License-Identifier: AGPL-3.0-or-later
// Live data: signed ingest from hardware nodes, the built-in simulator, command
// queueing with hard limits and expiry, history, and the browser event stream.
import { mustBeActive } from './archive.js';
import { simulateNdm3 } from './machines/ndm3.js';
import { restValue } from './limits.js';
import { simFor } from './sim-values.js';
import { cfg } from './config.js';
import { log } from './log.js';
import { col, db, audit, dispensable, transaction } from './store.js';
import * as S from './security.js';
import { HttpError } from './security.js';
import { hubClock, STARTED, uptime } from './clock.js';
import { timed } from './link-format.js';
import { hearController, isUnsaved, save, wordsOf } from './last-words.js';

const now = S.now;
/** What a project's readings come from and its commands go to. Commands name it too. */
export const sourceName = (project) => (project.sim?.enabled ? 'simulation' : 'live hardware');
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/* ---------- live state ---------- */

// projectId -> { values: { key: { v, t, heard, since, says, repeated } }, saved: { key: t } }. t is when it was measured, or null if nobody knows;
// heard is when it last arrived, and since when it arrived for the first time. up: the uptime() at heard, for whoever must not go by a clock that is set. says: what arrived then, if it was not from now. That can be older than v. repeated: it comes from a program that sends it again and again while it holds.
const live = new Map();
// What each controller last said about a sensor that is a number: projectId -> { key: { controller: { v, known: whether its age is } } }. For firstWords().
const numbers = new Map();
const liveOf = (pid) => live.get(pid) || live.set(pid, { values: {}, saved: {} }).get(pid);
/** For everyone who shows or uses readings. One whose age nobody knows has t: null and must not decide anything. */
export const latest = (pid) => Object.fromEntries(Object.entries(liveOf(pid).values).map(([k, x]) => [k, { v: x.v, t: x.t, ...(x.t === null && { since: x.since }) }]));
/** When each reading last arrived, whatever its age: { key: { heard, repeated } }. */
export const arrivals = (pid) => liveOf(pid).values;

const ROUNDING = 2000; // an age comes in whole seconds, and takes a moment to arrive
const insertSample = db.prepare('INSERT INTO samples (project, channel, ts, value) VALUES (?, ?, ?, ?)');
const hasSample = db.prepare('SELECT 1 FROM samples WHERE project = ? AND channel = ? AND ts = ?');
const lastSample = db.prepare('SELECT MAX(ts) AS ts FROM samples WHERE project = ? AND channel = ?');

/** The value as this channel keeps it, or undefined if it is none. */
function fitted(c, v) {
  if (typeof v === 'boolean') v = v ? 1 : 0;
  if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 1e9) return undefined;
  if (c.type === 'boolean') v = v ? 1 : 0;
  return c.labels ? Math.round(v) : Math.round(v * 1e4) / 1e4; // names belong to whole numbers
}

function keep(project, L, c, v, t, repeated) {
  const prev = L.values[c.key], heard = t ?? now();
  L.values[c.key] = { v, t, heard, up: uptime(), since: heard, repeated };
  // An old reading from before the switch to this source would count for the other one.
  if (t === null || (now() - t > ROUNDING && t <= project.sourceLog?.at(-1)?.[0])) return;
  if (!prev && t !== now() && hasSample.get(project.id, c.key, t)) return; // shown again, for example after a start of the hub
  // History: every change of a switch or setpoint, otherwise one sample per 10 s.
  const discrete = c.kind === 'actuator' || c.type === 'boolean' || !!c.labels;
  // (A clock that was set back must not stop the saving until it has caught up again.)
  if (!prev || (discrete && prev.v !== v) || t < L.saved[c.key] || t - (L.saved[c.key] || 0) >= 10_000) {
    L.saved[c.key] = t;
    tryWrite(() => dispensable(() => insertSample.run(project.id, c.key, t, v))); // a full disk must not hold up readings or commands
  }
}

/**
 * @param t when they were measured, if that was not just now
 * @param repeated they come from a program that sends all of its readings each time
 */
export function ingest(project, values, out = {}, t = now(), repeated = false) {
  const L = liveOf(project.id);
  for (const c of project.channels) {
    const v = fitted(c, values[c.key]);
    if (v === undefined) continue;
    keep(project, L, c, v, t, repeated);
    out[c.key] = v;
  }
  if (Object.keys(out).length) broadcast(project.id, 'telemetry', { t, clock: hubClock(), sim: !!project.sim?.enabled, v: out });
  return Object.keys(out).length;
}

/** Is this another reading than `prev`, or the same one again? Both are { v, t }. */
export function isNews(prev, { v, t }) {
  if (!prev || prev.t > now()) return true; // the first, or the one before is from before the clock was set back
  if (t === null) return prev.v !== v; // the same value again: then what is known about its age still holds
  if (prev.t === null) return true;
  return prev.v === v ? t > prev.t + ROUNDING : t >= prev.t - ROUNDING;
}

/**
 * Readings that are not from now: { key: { v, t } }, with t null if nobody knows how old one is. Their program repeats them for as
 * long as they hold, so most of them are no news. Returns how many the project has a sensor or output for, and puts those into `out`.
 */
export function ingestOld(project, old, out = {}) {
  const L = liveOf(project.id), heard = now();
  let count = 0;
  for (const c of project.channels) {
    const v = fitted(c, old[c.key]?.v);
    if (v === undefined) continue;
    count++;
    out[c.key] = { v, t: old[c.key].t };
    const known = L.values[c.key], prev = known?.heard > heard ? null : known; // the clock was set back since: its time means nothing now
    let { t } = old[c.key];
    if (isNews(prev, { v, t })) {
      // Two readings within the same two seconds: the one that arrives later is the later one.
      if (t !== null && prev?.t < heard) t = Math.max(t, prev.t + 1);
      // After a start of the hub, it may be in the history already.
      const { ts } = !known && t !== null ? lastSample.get(project.id, c.key) : {};
      if (ts && t <= ts + ROUNDING) L.values[c.key] = { v, t, heard, since: heard, repeated: true };
      else keep(project, L, c, v, t, true);
      broadcast(project.id, 'telemetry', { t, clock: hubClock(), sim: !!project.sim?.enabled, v: { [c.key]: v }, old: true });
    }
    Object.assign(L.values[c.key], { heard, up: uptime(), says: v, repeated: true });
  }
  return count;
}

/**
 * Whether a sample of this project was simulated (true) or came from live hardware (false).
 * project.sourceLog lists the switches as [time, simulated]; before the first one, the other
 * source was in use. A sample from the very moment of a switch could be either: null.
 * Known limit: this goes by the clock, so setting the clock back across a switch mixes the two.
 */
function wasSimulated(project, ts) {
  const log = project.sourceLog || [];
  if (!log.length) return !!project.sim?.enabled;
  let simulated = !log[0][1];
  for (const [at, sim] of log) {
    if (ts === at) return null;
    if (ts < at) break;
    simulated = sim;
  }
  return simulated;
}
/** Picks the samples of the source in use at the time of this call, even if it is switched later on. */
export function fromCurrentSource(project) {
  const current = !!project.sim?.enabled;
  return (ts) => wasSimulated(project, ts) === current;
}
// The same rule for SQL: 1, 0 or NULL.
db.function('was_simulated', (pid, ts) => {
  const simulated = wasSimulated(col.projects.get(pid) || {}, ts);
  return simulated === null ? null : Number(simulated);
});

const SLICE = 6 * 3_600_000;
const readingsBetween = db.prepare('SELECT ts, value FROM samples WHERE project = ? AND channel = ? AND ts >= ? AND ts <= ? ORDER BY ts');

/**
 * Readings as [time, value]. More than `most` of them are thinned out: the lowest and the highest
 * of each stretch of time stay, so a short peak is never lost. What is left cannot give a fair
 * average, so `means` then has one [time, average, number of readings] for each stretch.
 */
async function readings(project, channel, from, to, most) {
  const mine = fromCurrentSource(project), rows = [], end = Math.min(to, now()); // before the first pause: the source may be switched meanwhile
  // A month is a quarter of a million readings. They are fetched in short turns, so that a command never waits for a chart.
  for (let at = from; ; at += SLICE) {
    const last = at + SLICE > end;
    for (const r of readingsBetween.all(project.id, channel, at, last ? to : at + SLICE - 1)) if (mine(r.ts)) rows.push(r);
    if (last) break;
    await new Promise((r) => setImmediate(r));
  }
  if (rows.length <= most) return { points: rows.map((r) => [r.ts, r.value]) };
  const first = rows[0].ts, width = (rows.at(-1).ts - first + 1) / (most / 2 - 1);
  const keep = new Set([0, rows.length - 1]), means = [];
  for (let i = 0; i < rows.length; ) {
    const n = Math.floor((rows[i].ts - first) / width), begin = i;
    let lo = i, hi = i, sum = 0;
    for (; i < rows.length && Math.floor((rows[i].ts - first) / width) === n; i++) {
      if (rows[i].value < rows[lo].value) lo = i;
      if (rows[i].value > rows[hi].value) hi = i;
      sum += rows[i].value;
    }
    keep.add(lo).add(hi);
    means.push([rows[(begin + i - 1) >> 1].ts, sum / (i - begin), i - begin]);
  }
  return { points: [...keep].sort((a, b) => a - b).map((i) => [rows[i].ts, rows[i].value]), means };
}

// Finished hours are summed up, so single readings have to be looked at only for the last day.
const olderThan = db.prepare(`SELECT EXISTS (SELECT 1 FROM hourly WHERE project = :project AND channel = :channel AND simulated = :simulated AND hour <= :before - 3600000)
  OR EXISTS (SELECT 1 FROM samples WHERE project = :project AND channel = :channel AND ts < :before AND ts >= :before - 86400000 AND was_simulated(:project, ts) = :simulated) AS yes`);
/** Whether the source in use has readings from before this time. */
export const hasOlder = (project, channel, before) => !!olderThan.get({ project: project.id, channel, before, simulated: Number(!!project.sim?.enabled) }).yes;

const MAX_MINUTES = 60 * 24 * 30;
const since = (minutes) => now() - clamp(minutes, 1, MAX_MINUTES) * 60_000;
export const history = (project, channel, minutes) => readings(project, channel, since(minutes), Number.MAX_SAFE_INTEGER, 600);

/** The `from` and `to` of a zoomed chart, or null when the request has none. */
export function windowOf(query, longest) {
  if (!query.has('from') && !query.has('to')) return null;
  const from = Number(query.get('from') || NaN), to = Number(query.get('to') || NaN);
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from) throw new HttpError(400, 'bad_window', 'That stretch of time is not valid.');
  if (to - from > longest) throw new HttpError(400, 'too_long', 'That stretch of time is too long.');
  return [from, to];
}

/** Saved data of a project. Call inside a transaction, then forgetProject() once it has succeeded. */
export function deleteProjectData(pid) {
  byAgents.delete(pid);
  db.prepare('DELETE FROM samples WHERE project = ?').run(pid);
  for (const n of col.nodes.all()) if (n.projectId === pid) col.nodes.del(n.id);
  for (const l of col.links.all()) if (l.projectId === pid) col.links.del(l.id);
}

export function forgetProject(pid) {
  live.delete(pid);
  numbers.delete(pid);
  sim.delete(pid);
  lastOffs.delete(pid);
  lastPresses.delete(pid);
  newestOff.delete(pid);
  for (const res of streams.get(pid) || []) closeStream(res);
}

/* ---------- browser event stream (SSE) ---------- */

const streams = new Map(); // projectId -> Set<res>
const viewers = new Map(); // res -> { hash of the session that opened it, project, heartbeat }
const MAX_UNREAD = 1024 * 1024;

/** Forget a live view first, then end it: writing to an ended response would stop the hub. */
function closeStream(res) {
  const v = viewers.get(res);
  if (!v) return;
  viewers.delete(res);
  streams.get(v.pid)?.delete(res);
  clearInterval(v.beat);
  // A stalled browser would hold up a polite end, and could still get what is buffered.
  if (res.writableNeedDrain) res.destroy();
  else res.end();
}

function send(res, frame) {
  if (res.writableLength > MAX_UNREAD) res.destroy();
  if (res.destroyed) return closeStream(res);
  res.write(frame);
}

export function broadcast(pid, event, data) {
  const set = streams.get(pid);
  if (!set?.size) return;
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of set) send(res, frame);
}

/** A live view must not outlive its sign-in. Call this whenever sessions have ended. */
export function closeEndedStreams() {
  for (const [res, v] of viewers) if (!col.sessions.get(v.hash)) closeStream(res);
}

/** Write something the hub can do without for now. A full disk is reported once a minute, not on every reading. */
let complained = -Infinity;
function tryWrite(fn) {
  try {
    fn();
  } catch (e) {
    if (performance.now() - complained < 60_000) return;
    complained = performance.now();
    log.error('save_failed', `Could not save (is the disk full?): ${e.message}`);
  }
}

/* ---------- commands: bounded, attributable, and short-lived ---------- */

/** automation.js checks every command here, and once more just before it is delivered. */
let guard = { mayStillRun: () => [], isSafe: (_project, c, value) => value === restValue(c), refuse: () => null, sent: () => {}, delivered: () => {}, replying: () => {}, acked: () => true, reported: () => {}, holders: () => [], done: () => [], askAnew: () => {}, refused: () => {}, rest: () => [], switched: () => {}, limitsFor: () => null, offConfirmed: () => {}, owed: () => false, unreadable: () => false, safeOf: (_project, c) => restValue(c), stopped: () => false, forPeople: () => false, overDay: () => null, simulated: () => {} };
export const setOutputGuard = (g) => (guard = g);

/** The outputs that may still run at one controller, or at all of the project. */
export const mayStillRun = (project, node) => guard.mayStillRun(project, node ? [node] : col.nodes.all().filter((n) => n.projectId === project.id));
/**
 * Before controllers go: what they can still switch off comes first. Of the others nobody can tell, so the owner names them.
 * @param accepted the keys of the outputs that the owner was told may still be on
 */
export function checkAllOff(project, node, accepted) {
  const list = mayStillRun(project, node), names = (some) => some.map((o) => o.label).join(', ');
  const first = list.filter((o) => o.reachable), rest = list.filter((o) => !Array.isArray(accepted) || !accepted.includes(o.key));
  if (first.length) throw new HttpError(409, 'outputs_not_off', `Switch these off first, and wait until that is confirmed: ${names(first)}.`);
  if (rest.length) throw new HttpError(409, 'outputs_unknown', `Nobody can say whether these are off: ${names(rest)}. The hub cannot switch them any more afterwards.`);
}
/** The settings cannot be read, so only the controllers know what is safe for real hardware. */
export const safeUnknown = (project) => !project.sim?.enabled && guard.unreadable(project);
/** What "off" means for each output: { channel: value }. */
export const safeValues = (project) => Object.fromEntries(project.channels.filter((c) => c.kind === 'actuator').map((c) => [c.key, guard.safeOf(project, c)]));

const COMMAND_TTL = 30_000; // a command that cannot be delivered promptly must never fire later
// Except for an "off": it waits for the controller however long that takes, and is then sent with
// every sync until the controller confirms it. This is when to give up on one that never does.
const CONFIRM_TTL = 5 * 60_000;
const commands = new Map(); // projectId -> [cmd]

/** What a controller gets as the number of a command. Asked anew, it is another one, so that an answer from before does not count. */
const numberOf = (c, node) => (c.times.has(node) ? `${c.id}.${c.times.get(node)}` : c.id);

/** This controller is asked again, and an answer to what it was told before is none to this. */
function askAnew(c, node) {
  c.confirmed.delete(node);
  c.nodes.delete(node);
  c.times.set(node, (c.times.get(node) || 0) + 1); // so it gets another number
}

/** Real hardware has done it already, as it said while the project was in Simulation. */
export function dropOff(pid, key) {
  for (const c of commands.get(pid) || []) if (c.channel === key && c.off && waiting(c)) c.status = 'superseded';
}
/** An "off" that the hub gave only to be sure is not wanted any more. */
export function dropCheck(pid, key) {
  for (const c of commands.get(pid) || []) if (c.channel === key && c.check && waiting(c)) c.status = 'superseded';
}

/**
 * When a button was pressed, in hubClock() time. The browser works it out from the last time the hub
 * told it (`clock` in the live stream and with the project) plus what its own stopwatch measured since, so a wrong
 * clock on the phone does not matter. Any delay in between makes a press look older, never newer.
 * The safe value is accepted however late it is, and nothing pressed before it arrived can undo it.
 * Any other press only counts if the owner has not made a newer one that was accepted already.
 * too_late: the page may have the time wrong, and asks for it again. overtaken: its time is right, something else came first.
 */
function pressTime(pressed, lastOff, lastPress) {
  if (pressed === undefined) return hubClock();
  if (!Number.isFinite(pressed)) throw new HttpError(400, 'bad_value', 'The time of the press must be a number.');
  const age = hubClock() - pressed;
  const refuse = (why, code = 'overtaken') => { throw new HttpError(409, code, why); };
  // Nor from before the start: an "off" since then may be forgotten.
  if (age > COMMAND_TTL || age < -250 || pressed <= STARTED) refuse('This press reached the hub too late, so nothing was changed. Try again.', 'too_late');
  if (pressed <= lastOff) refuse('An "off" reached the hub after this was pressed, so it stays off. Press again to change it.');
  if (pressed < lastPress) refuse('A newer press reached the hub before this one, so this one changed nothing.');
  return Math.min(pressed, hubClock());
}

const lastOffs = new Map(); // projectId -> { channel: when its safe value was last commanded }
const lastPresses = new Map(); // projectId -> { channel: when the owner made the newest press that was accepted }
const timesOf = (map, pid) => map.get(pid) || map.set(pid, Object.create(null)).get(pid);
/** After an emergency stop, or its end, or when outputs came back into the design: a press from before it changes nothing any more. */
export function noPressBefore(project, channels = project.channels) {
  const offs = timesOf(lastOffs, project.id);
  for (const c of channels) if (c.kind === 'actuator') offs[c.key] = hubClock();
}
const waiting = (x) => x.status === 'pending' || x.status === 'sent';
/** Nor do those that were accepted already and still wait for their controller. */
export function endPresses(project) {
  noPressBefore(project);
  for (const c of commands.get(project.id) || []) if (waiting(c) && !c.off) c.status = 'superseded';
}
/** Does a controller still run this output, as far as the hub knows? Also for one that is not in the design now. */
export const stillRuns = (project, key) => guard.holders(project, key).length > 0;
/** Does a command that is not an "off" still wait? It could switch the output on as soon as a controller asks. */
export const runWaits = (pid, key) => (commands.get(pid) || []).some((c) => c.channel === key && waiting(c) && !c.off);
export const commandWaits = (pid, key) => (commands.get(pid) || []).some((c) => c.channel === key && waiting(c));

/**
 * @param check automation only: the hub just wants to be sure that it is off
 * @param again automation only: (node) => whether it has to confirm this "off" once more, although it has done so
 */
export function queueCommand(project, channelKey, value, actor, ip = '', tokenId = null, { pressed, source, overDay, check = false, again = null } = {}) {
  const c = project.channels.find((x) => x.key === channelKey);
  if (!c) throw new HttpError(404, 'unknown_channel', `No channel called "${channelKey}". The outputs are: ${project.channels.filter((x) => x.kind === 'actuator').map((x) => x.key).join(', ') || 'none yet'}.`);
  if (c.kind !== 'actuator') throw new HttpError(400, 'not_an_actuator', `"${channelKey}" is a sensor and cannot be commanded.`);
  if (typeof value === 'boolean') value = value ? 1 : 0;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new HttpError(400, 'bad_value', 'Value must be a number or true/false.');
  if (c.type === 'boolean' && value !== 0 && value !== 1) throw new HttpError(400, 'bad_value', 'This channel is on/off.');
  if (value < c.min || value > c.max) throw new HttpError(400, 'out_of_range', `${c.label} accepts ${c.min} to ${c.max} ${c.unit}.`.trim());
  const isOff = guard.isSafe(project, c, value);
  // Whoever still believes this is the simulation must not move real hardware. Only "off" always may.
  if (actor !== 'automation' && !isOff && source !== sourceName(project)) {
    if (source !== undefined) throw new HttpError(409, 'source_changed', `This project now uses ${sourceName(project)}, so nothing was changed. Check the current values, then try again.`);
    if (!project.sim?.enabled) throw new HttpError(409, 'source_missing', `This project uses live hardware, and the command did not say that it is meant for it (source: "live hardware"). ${actor.startsWith('ai:') ? 'Call get_telemetry, look at the values, then send the command with its "source".' : 'In a browser, reload the page.'}`);
  }
  const blocked = guard.refuse(project, c, value);
  if (blocked) throw new HttpError(409, 'output_blocked', `${c.label} may not run now: ${blocked}.`);
  const offs = timesOf(lastOffs, project.id), presses = timesOf(lastPresses, project.id);
  const created = isOff ? hubClock() : pressTime(pressed, offs[c.key], presses[c.key]);
  // Not a refusal: the page asks, and sends it again if the owner still wants it, with the time of the press that it asked about.
  const over = actor === 'owner' && !isOff && guard.overDay(project, c);
  if (over && !Number.isFinite(overDay)) throw new HttpError(409, 'over_day_amount', over);
  if (over && overDay <= Math.max(offs[c.key] ?? 0, STARTED)) throw new HttpError(409, 'overtaken', 'An "off" reached the hub while the page asked, so it stays off. Press again to change it.');
  const byAgent = actor.startsWith('ai:');
  sweepCommands();
  const ofOwner = project.sim?.enabled ? null : commands.get(project.id)?.find((x) => x.channel === c.key && waiting(x) && x.forOwner);
  if (byAgent && !isOff) {
    if (guard.forPeople(project, c.key)) throw new HttpError(403, 'dosing_pump', `${c.label} is a dosing pump. Only the dosing plan and the owner can run it.`);
    if (ofOwner || guard.owed(project, c.key)) {
      throw new HttpError(409, 'owner_command_waiting', 'The owner has just set this output, and the controller has not confirmed it yet. Look at the new value before you change it.');
    }
  }
  // Nothing may hold up a command that makes an output safe.
  if (actor !== 'automation' && !isOff && !S.rateLimit(`cmd:${project.id}:${byAgent ? 'ai' : 'owner'}`, 120, 60_000)) throw new HttpError(429, 'rate_limited', 'Too many commands. Slow down.');

  const cmd = { id: S.rid(9), channel: c.key, value, by: actor, tokenId, created, wall: now(), status: 'pending', off: isOff, check, forOwner: actor === 'owner', nodes: new Set(), to: new Set(), confirmed: new Set(), times: new Map() };
  // Any number of "offs" is carried out, but one that only repeats another does not push older entries out of the log.
  // Of an output that anybody else has set since, it is always written down.
  const newest = timesOf(newestOff, project.id), many = byAgent && isOff && !S.rateLimit(`offs:${project.id}`, 60, 60_000), repeats = many && newest[c.key] === tokenId;
  newest[c.key] = byAgent && isOff ? tokenId : null;
  const note = () => audit(actor, 'command', `${project.name}: ${c.key} = ${value}`, ip);
  if (actor !== 'automation' && !isOff) note(); // automation keeps its own log
  guard.sent(project, c, value, actor, actor === 'owner' || !!ofOwner);
  // An "off" that waits is sent with every sync already. Automation only has to begin one.
  const same = actor === 'automation' && isOff && !project.sim?.enabled && commands.get(project.id)?.find((x) => x.channel === c.key && waiting(x) && x.off);
  if (isOff && !same) offs[c.key] = created;
  else if (!isOff && actor === 'owner') presses[c.key] = created;
  if (same) {
    if (!check) same.check = false; // now it is wanted
    if (again) for (const node of [...same.confirmed]) if (again(node)) askAnew(same, node);
    guard.askAnew(project, c.key, (node) => !same.confirmed.has(node));
  } else if (actor === 'automation' && isOff) {
    // Whoever has carried it out is not asked again: somebody may have started it there since.
    if (again) guard.askAnew(project, c.key, again);
    for (const node of guard.done(project, c.key)) cmd.confirmed.add(node);
  }
  if (same) return { id: same.id, status: same.status, source: sourceName(project) };
  if (ofOwner && isOff && actor !== 'owner') {
    if (ofOwner.off) { // on its way already. But one that has carried it out may run again, whether its answer has arrived or not
      guard.askAnew(project, c.key, () => true, ofOwner.confirmed);
      for (const node of new Set([...ofOwner.confirmed, ...ofOwner.nodes])) askAnew(ofOwner, node);
      if (byAgent) remember(project.id, tokenId, ofOwner);
      return { id: ofOwner.id, status: ofOwner.status, source: sourceName(project) };
    }
    cmd.forOwner = true; // switched off instead: still not for an agent to undo before it is confirmed
  }

  if (byAgent) remember(project.id, tokenId, cmd);
  if (project.sim?.enabled) {
    simOf(project).vals[c.key] = value;
    cmd.status = 'acked';
    ingest(project, { [c.key]: value });
  } else {
    const q = commands.get(project.id) || commands.set(project.id, []).get(project.id);
    // A newer command for the same channel supersedes an undelivered older one.
    for (const old of q) if (old.channel === c.key && old.status !== 'acked') old.status = 'superseded';
    q.push(cmd);
  }
  if (actor !== 'automation' && isOff && !repeats) tryWrite(note); // off first, written down second
  broadcast(project.id, 'command', { id: cmd.id, channel: cmd.channel, value, status: cmd.status, by: actor });
  return { id: cmd.id, status: cmd.status, source: sourceName(project) };
}

/** The newest commands of AI connections, so that each can ask what became of its own. Only in memory, as the commands are. */
const newestOff = new Map(); // project -> { output: the connection whose "off" was the newest command, or null }
const byAgents = new Map(); // project -> [connection, command]. The command can be one of the owner that did the same already
function remember(pid, tokenId, cmd) {
  byAgents.set(pid, [...(byAgents.get(pid) ?? []).filter(([t, c]) => t !== tokenId || c !== cmd), [tokenId, cmd]].slice(-60));
}
export function agentCommands(pid, tokenId) {
  sweepCommands(); // those that nobody confirmed in time
  return (byAgents.get(pid) ?? []).filter(([t]) => t === tokenId).slice(-10).map(([, c]) => c);
}

/** The owner may have changed the limits, switched AI control off or removed the agent since. */
function stillAllowed(project, cmd) {
  const c = project.channels.find((x) => x.key === cmd.channel);
  if (c?.kind !== 'actuator') return false;
  if (cmd.off) return true;
  if (cmd.value < c.min || cmd.value > c.max) return false;
  if (c.type === 'boolean' && cmd.value !== 0 && cmd.value !== 1) return false;
  if (cmd.tokenId && !col.tokens.get(cmd.tokenId)?.scopes.includes('control')) return false;
  if (guard.refuse(project, c, cmd.value)) return false;
  if (cmd.by.startsWith('ai:') && guard.forPeople(project, cmd.channel)) return false;
  return project.aiControl || !cmd.by.startsWith('ai:');
}

/** @param why what the controller said, when it refused */
function expire(pid, c, why) {
  c.status = 'expired';
  broadcast(pid, 'command', { id: c.id, channel: c.channel, value: c.value, status: 'expired', by: c.by, ...(why && { why }) });
}

/**
 * A number that is an on/off sensor from now on: what its controller said last is its first word, or a leak would only be noticed
 * once the controller is back. Call this after a change of the design, before saveWords(). In Simulation too: words are always those
 * of real equipment.
 */
export function firstWords(project) {
  for (const c of project.channels) if (c.kind === 'sensor' && c.type === 'boolean') for (const [id, x] of Object.entries(numbers.get(project.id)?.[c.key] ?? {})) {
    const node = col.nodes.get(id);
    if (node?.projectId === project.id && node.channels?.includes(c.key) && !Object.hasOwn(node.words || {}, c.key)) hearController(node, c, fitted(c, x.v), x.known);
  }
}

/** Shows the last words about on/off sensors that have no reading: after a start, after Simulation, or when a sensor is in the design again. */
export function recall(project) {
  if (project.sim?.enabled) return;
  const { values } = liveOf(project.id), words = wordsOf(project), t = now();
  for (const l of col.links.all()) if (l.projectId === project.id) for (const f of l.fields) {
    const all = !values[f.channel] && words[f.channel], c = all && project.channels.find((x) => x.key === f.channel), v = c ? fitted(c, f.value) : undefined;
    if (v === undefined || all.some((w) => (v ? w.off : w.on))) continue; // not if another source says something else
    const at = f.t > t ? null : f.t ?? null, heard = Math.min(at ?? l.lastSeen ?? t, t); // a time from before the clock was set back means nothing
    values[f.channel] = { v, t: at, heard, since: heard };
  }
}

/** The project now uses its other data source: nothing from the old one may carry over, except an "off" on its way to real hardware. */
export function switchSource(project) {
  const pid = project.id;
  resetSim(pid);
  live.delete(pid);
  // Nor may an "off" whose value is not the safe one any more: a design made in Simulation could have turned it into an "on".
  const safe = (c) => {
    const def = project.channels.find((x) => x.key === c.channel);
    return !!def && guard.isSafe(project, def, c.value);
  };
  for (const c of commands.get(pid) || []) if (waiting(c) && !(c.off && (project.sim?.enabled || safe(c)))) expire(pid, c);
  commands.set(pid, (commands.get(pid) || []).filter(waiting));
  guard.switched(project);
  // What runs on the way back has to go off again, whatever it answered before.
  if (!project.sim?.enabled) for (const c of commands.get(pid)) for (const node of guard.holders(project, c.channel)) if (c.confirmed.has(node)) askAnew(c, node);
  if (project.sim?.enabled) trySimStep(project, 0.1); // show simulated values at once
  recall(project);
}

function sweepCommands() {
  // The ordinary clock has a say, too, in case a sleep of the computer went unnoticed.
  const t = hubClock();
  for (const [pid, q] of commands) {
    if (!col.projects.get(pid)) {
      commands.delete(pid);
      continue;
    }
    const late = (x) => (x.off ? t - (x.sentAt ?? t) > CONFIRM_TTL : t - x.created > COMMAND_TTL || now() - x.wall > COMMAND_TTL);
    const again = [];
    for (const c of q) {
      if (!waiting(c) || !late(c)) continue;
      expire(pid, c);
      if (c.off && guard.owed(col.projects.get(pid), c.channel)) again.push(c);
    }
    commands.set(pid, q.filter(waiting));
    // What the owner switched off goes on without a gap: a controller may ask at this very moment.
    for (const c of again) {
      try {
        const project = col.projects.get(pid);
        queueCommand(project, c.channel, guard.safeOf(project, project.channels.find((x) => x.key === c.channel)), 'automation');
      } catch {
        /* the automation tries again within a second */
      }
    }
  }
}

/* ---------- built-in simulator ---------- */

const sim = new Map(); // projectId -> { vals, t0, machines }
const MACHINES = { 'ndm-v3': simulateNdm3 };

function simOf(project) {
  let st = sim.get(project.id);
  if (!st) {
    st = { vals: {}, t0: now() };
    sim.set(project.id, st);
  }
  for (const c of project.channels) {
    if (st.vals[c.key] !== undefined || c.sim?.model === 'machine') continue; // only the machine knows its values
    const s = c.kind === 'sensor' ? simFor(c) : {};
    if (c.kind === 'actuator' && (guard.stopped(project) || guard.forPeople(project, c.key))) st.vals[c.key] = guard.safeOf(project, c);
    else st.vals[c.key] = c.initial ?? s.initial ?? s.value ?? s.base ?? s.offset ?? (c.type === 'boolean' ? 0 : (c.min + c.max) / 2);
  }
  return st;
}

/** The simulated machine of a project in Simulation, or null. It is the one that the project's readings come from. */
export function simulatedMachine(project, name) {
  if (!project.sim?.enabled || !project.channels.some((c) => c.sim?.machine === name)) return null;
  return ((simOf(project).machines ||= {})[name] ||= MACHINES[name]());
}

/** What an output is set to in Simulation. */
export const simulatedValue = (project, key) => simOf(project).vals[key];
/** After its range changed, an output that was off is off again, at its new safe value. */
export function restSimulated(project, c) {
  simOf(project).vals[c.key] = guard.safeOf(project, c);
  ingest(project, { [c.key]: simOf(project).vals[c.key] });
}
/** Its last reading, once a sensor or output is no longer in the design. */
export function forgetReading(pid, key) {
  const L = live.get(pid);
  delete numbers.get(pid)?.[key];
  if (!L) return;
  delete L.values[key];
  delete L.saved[key];
}

function simStep(project, dt) {
  const st = simOf(project);
  for (const k of Object.keys(st.vals)) if (!project.channels.some((c) => c.key === k)) delete st.vals[k];
  simulate(project.channels, st.vals, { t: (now() - st.t0) / 1000, dt, machines: (st.machines ||= {}) });
  guard.simulated(project, st.vals, dt);
  ingest(project, st.vals);
}

/** Move simulated values on by `dt` seconds. Changes `vals` and `machines` (the simulated machines, kept from step to step) and nothing else, so a preview can use it too. */
export function simulate(channels, vals, { t, dt, random = Math.random, machines = {} }) {
  const by = new Map(channels.map((c) => [c.key, c]));
  const frac = (key) => {
    const c = by.get(key);
    if (!c || vals[key] === undefined) return 0;
    return c.type === 'boolean' ? (vals[key] ? 1 : 0) : clamp((vals[key] - c.min) / (c.max - c.min), 0, 1);
  };
  const rnd = () => random() - 0.5;
  const read = {}; // a machine is stepped once and then read by every channel that shows one of its signals
  const signals = (name) => { const m = (machines[name] ||= MACHINES[name]()); m.step(dt); return m.read(); };
  // The machines first, so that what follows them does not lag one step behind or find nothing.
  for (const c of [...channels].sort((a, b) => (b.sim?.model === 'machine') - (a.sim?.model === 'machine'))) {
    if (c.kind === 'actuator') continue;
    const s = simFor(c);
    let v = vals[c.key];
    if (s.model === 'machine') {
      v = (read[s.machine] ??= signals(s.machine))[s.signal];
      if (v === undefined) { // the machine doesn't say, and nobody makes a value up
        delete vals[c.key];
        continue;
      }
    }
    if (s.model === 'constant') v = s.value ?? v;
    else if (s.model === 'noise') {
      const a = s.amplitude ?? 1;
      v += ((s.base ?? v) - v) * Math.min(1, 0.08 * dt) + rnd() * a * 0.35 * Math.sqrt(dt);
    } else if (s.model === 'sine') {
      v = (s.base ?? 0) + (s.amplitude ?? 1) * Math.sin((2 * Math.PI * t) / (s.periodSec ?? 120)) + rnd() * (s.amplitude ?? 1) * 0.02;
    } else if (s.model === 'tank') {
      v += dt * ((s.inflow || 0) - (s.leak || 0) + (s.fillBy ? (s.fillRate || 0) * frac(s.fillBy) : 0) - (s.drainBy ? (s.drainRate || 0) * frac(s.drainBy) : 0));
    } else if (s.model === 'follow') {
      const src = vals[s.source] ?? 0;
      const target = (s.offset || 0) + (s.requires && frac(s.requires) <= 0.001 ? 0 : (s.gain ?? 1) * src);
      v += (target - v) * (s.lag ? 1 - Math.exp(-dt / s.lag) : 1) + rnd() * (s.noise || 0);
    }
    vals[c.key] = c.type === 'boolean' ? (v ? 1 : 0) : clamp(v, c.min, c.max);
  }
}

function trySimStep(project, dt) {
  try {
    simStep(project, dt);
  } catch (e) {
    log.error('simulator_failed', 'simulator error.', { error: e });
  }
}

function resetSim(pid) {
  sim.delete(pid);
}
/**
 * Another list of channels: sensors begin again. Machines and outputs stay as they are, because a new design is no
 * command. Otherwise an agent could switch an output with `initial`, past every limit.
 */
export function redesignSim(project, before) {
  const was = sim.get(project.id);
  if (!was) return;
  const st = { vals: {}, t0: now(), machines: was.machines };
  for (const c of project.channels) {
    const old = c.kind === 'actuator' && before.find((x) => x.key === c.key && x.kind === c.kind && x.type === c.type && x.min === c.min && x.max === c.max);
    if (old && was.vals[c.key] !== undefined) st.vals[c.key] = was.vals[c.key];
  }
  sim.set(project.id, st);
}

/* ---------- hardware nodes ---------- */

const nonces = new Map(); // `${nodeId}:${nonce}` -> expiry
const SKEW = 90_000;

/** Everything about the sender that shows before the body has arrived. */
function claimedNode({ req: { headers: h } }) {
  const node = col.nodes.get(String(h['x-eg-node'] || ''));
  const nonce = String(h['x-eg-nonce'] || '');
  const sig = String(h['x-eg-signature'] || '');
  if (!node || node.revoked || !/^[A-Za-z0-9_-]{8,64}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(sig)) throw new HttpError(401, 'node_unauthorized');
  return { node, nonce, sig };
}

function authenticateNode(ctx) {
  const h = ctx.req.headers;
  const { node, nonce, sig } = claimedNode(ctx);
  const ts = Number(h['x-eg-timestamp']);
  const deny = (code, extra, sign) => {
    const e = new HttpError(401, code);
    if (extra) e.extra = extra;
    e.sign = sign;
    throw e;
  };
  const key = S.unseal(node.key, `node:${node.id}`);
  const expected = S.hmacHex(key, `v1:${node.id}:${h['x-eg-timestamp']}:${nonce}:${S.sha256(ctx.raw)}`);
  if (!S.safeEqual(sig, expected)) deny('node_unauthorized');
  // Only an authenticated node learns the server clock (to correct its own).
  if (!Number.isFinite(ts) || Math.abs(now() - ts) > SKEW) deny('clock_skew', { serverTime: now() }, { key, nonce });
  const nk = `${node.id}:${nonce}`;
  if (nonces.has(nk)) deny('replayed');
  // Only what the controller itself signed counts.
  if (!S.rateLimit(`node:${node.id}`, 300, 60_000)) throw new HttpError(429, 'rate_limited');
  nonces.set(nk, now() + 2 * SKEW);
  ctx.req.signed?.();
  return { node, key, nonce };
}

const LATELY = 20_000;
const reports = new Map(); // node id -> { channel: uptime() of its last report }. Two controllers can report the same output
const reportedLately = (node, key) => uptime() - (reports.get(node.id)?.[key] ?? -Infinity) < LATELY;
const heard = new Map(); // node id -> uptime() of its last sync. By the date, one that is gone could seem to be back
/** Until its first sync after a start of the hub, the saved date has to do. */
function online(n) {
  const age = heard.has(n.id) ? uptime() - heard.get(n.id) : now() - (n.lastSeen || -Infinity);
  return age >= 0 && age < 20_000;
}
export function nodeView(n) {
  return { id: n.id, name: n.name, created: n.created, lastSeen: n.lastSeen || null, online: online(n), channels: n.channels || [], refusedLimits: n.refusedLimits ?? null, unused: unusedOf(n) };
}

/** What a controller sends although the project has no such sensor or output, so that the owner can add it: node id -> key -> { type, kind, since, at }. */
const unused = new Map();
const MOST_UNUSED = 40, UNUSED_MS = 60_000;
function unusedOf(n) {
  const mine = unused.get(n.id);
  if (!mine) return [];
  const has = new Set(col.projects.get(n.projectId)?.channels.map((c) => c.key));
  return [...mine].filter(([key, x]) => !has.has(key) && uptime() - x.at < UNUSED_MS).map(([key, { type, kind }]) => ({ key, type, kind })).sort((a, b) => (a.key < b.key ? -1 : 1));
}
/** @param said {key: value}. `outputs`: the keys of what it can switch, if it says so. Returns whether there is something new. */
function hearUnused(node, project, said, outputs) {
  const mine = unused.get(node.id) ?? new Map(), before = JSON.stringify(unusedOf(node)), at = uptime();
  for (const [key, x] of mine) if (at - x.at >= UNUSED_MS || project.channels.some((c) => c.key === key)) mine.delete(key); // these make room for others
  for (const [key, value] of Object.entries(said)) {
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(key) || !['number', 'boolean'].includes(typeof value) || project.channels.some((c) => c.key === key)) continue;
    const old = mine.get(key);
    // One that keeps changing its mind is shown as it was at first, or every message would draw the open pages again.
    if (old && at - old.since < 10_000) old.at = at;
    else if (old || mine.size < MOST_UNUSED) mine.set(key, { type: typeof value, kind: Array.isArray(outputs) ? (outputs.includes(key) ? 'actuator' : 'sensor') : null, since: at, at });
  }
  if (mine.size) unused.set(node.id, mine);
  return JSON.stringify(unusedOf(node)) !== before;
}

let links = { quietAfter: () => 0, fromNode: () => ({}), sourceGone: () => {} }; // how long a reading may stay away, what a controller has found (links.js), and that nothing brings some sensors any more
export const setLinks = (l) => (links = l);
const quietAfter = (field) => links.quietAfter(field);
/** Equipment that sends readings to a link (links.js), in the same form as a controller. `quiet` is how long it may say nothing. */
export function linkView(l) {
  const project = col.projects.get(l.projectId), used = l.fields.filter((f) => project?.channels.some((c) => c.key === f.channel && c.kind === 'sensor'));
  const quiet = Math.min(...(used.length ? used : l.fields).map(quietAfter), 26 * 3_600_000);
  const age = l.lastSeen ? now() - l.lastSeen : Infinity, node = l.node && col.nodes.get(l.node);
  // What a controller has found is there as long as the controller is.
  return { id: l.id, node: l.node ?? null, address: !!l.hash, name: node?.name ?? l.name, created: l.created, lastSeen: (node ? node.lastSeen : l.lastSeen) || null, online: node ? online(node) : age >= 0 && age < quiet, quiet, channels: used.map((f) => f.channel) };
}
export const linksOf = (pid) => col.links.all().filter((l) => l.projectId === pid).map(linkView);
/** Sensors that a link brings may be quiet for longer than those of a controller: { channel: ms }. */
export function quietOf(pid) {
  const out = {};
  for (const l of col.links.all()) if (l.projectId === pid) for (const f of l.fields) if (f.channel) out[f.channel] = quietAfter(f);
  return out;
}

/** What an open page has to notice at once. Sent when its live stream begins, because it may have missed the message about a change. */
const facts = (p) => [p.revision, p.updated, safeValues(p), safeUnknown(p), col.nodes.all().filter((n) => n.projectId === p.id).map(nodeView).map((n) => [n.id, n.name, n.online, n.refusedLimits]), linksOf(p.id).map((l) => [l.id, l.name, l.online])];

/** What a controller may name as the reason why it cannot keep the limits. */
const REFUSED_LIMITS = new Set(['too_large', 'not_understood']);

const PAIR_TTL = 10 * 60_000;
const MAX_WRONG = 100;
let wrong = 0; // guesses since the last code was made, from everywhere
const pairings = new Map(); // code -> { project, until }. Only in memory: a restart ends them

/* ---------- routes ---------- */

export function registerTelemetry(route) {
  const projectOf = (ctx) => {
    const p = col.projects.get(ctx.params.id);
    if (!p) throw new HttpError(404, 'not_found');
    return p;
  };

  route('GET', '/api/projects/:id/stream', { auth: 'session', shows: true }, (ctx) => {
    const p = projectOf(ctx);
    if (viewers.size >= 16) throw new HttpError(503, 'too_many_streams', 'Too many live views are open.');
    const { res } = ctx;
    ctx.streaming = true;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.write(`retry: 3000\nevent: hello\ndata: ${JSON.stringify({ clock: hubClock(), sim: !!p.sim?.enabled, facts: facts(p), values: latest(p.id) })}\n\n`);
    const set = streams.get(p.id) || streams.set(p.id, new Set()).get(p.id);
    set.add(res);
    // An event, not a comment, so that the page notices when a connection has silently died.
    const beat = setInterval(() => send(res, `event: beat\ndata: {"clock":${hubClock()}}\n\n`), 10_000);
    beat.unref();
    viewers.set(res, { hash: ctx.session.hash, pid: p.id, beat });
    res.on('close', () => closeStream(res));
    res.on('error', () => closeStream(res));
  });

  route('GET', '/api/projects/:id/history', { auth: 'session' }, async (ctx) => {
    const p = projectOf(ctx);
    const channel = String(ctx.query.get('channel') || '');
    if (!p.channels.some((c) => c.key === channel) && !hasOlder(p, channel, now() + 1)) throw new HttpError(404, 'unknown_channel'); // one that was removed still has its readings
    const part = windowOf(ctx.query, 2 * MAX_MINUTES * 60_000);
    if (part) return { channel, source: sourceName(p), ...(await readings(p, channel, ...part, 1200)) };
    const minutes = Number(ctx.query.get('minutes')) || 30, older = hasOlder(p, channel, since(minutes));
    return { channel, source: sourceName(p), older, ...(await history(p, channel, minutes)) };
  });

  route('POST', '/api/projects/:id/commands', { auth: 'session', urgent: true }, (ctx) => {
    const p = projectOf(ctx);
    if (ctx.crowded) {
      const c = p.channels.find((x) => x.key === ctx.body.channel && x.kind === 'actuator');
      if (!c || !guard.isSafe(p, c, Number(ctx.body.value))) throw new HttpError(429, 'rate_limited', 'Too many requests.');
    }
    return queueCommand(p, S.plain(ctx.body.channel), ctx.body.value, 'owner', ctx.ip, null, { pressed: ctx.body.pressed, source: ctx.body.source, overDay: ctx.body.overDay });
  });

  const addNode = (p, name, ip) => {
    if (col.nodes.all().filter((n) => n.projectId === p.id).length >= 20) throw new HttpError(400, 'too_many_nodes', 'A project can have up to 20 nodes.');
    const id = `n_${S.rid(9)}`;
    const key = S.rid(32);
    const node = { id, projectId: p.id, name: S.cleanText(name, 60, 'Controller'), key: S.seal(key, `node:${id}`), created: now(), lastSeen: null, channels: [] };
    transaction(() => {
      col.nodes.put(id, node);
      audit('owner', 'node_created', `${p.name}: "${node.name}"`, ip);
    });
    broadcast(p.id, 'nodes', {});
    return { node: nodeView(node), key }; // the key is shown once and stored only in sealed form
  };
  route('POST', '/api/projects/:id/nodes', { auth: 'sudo' }, (ctx) => {
    mustBeActive(projectOf(ctx));
    return addNode(projectOf(ctx), ctx.body.name, ctx.ip);
  });

  // The short way to the same: the owner gets a code, and the program at the equipment trades it for a key of its own.
  route('POST', '/api/projects/:id/pairing', { auth: 'sudo', emptyOk: true }, (ctx) => {
    const p = projectOf(ctx);
    mustBeActive(p);
    for (const [code, x] of pairings) if (x.until < uptime() || x.pid === p.id) pairings.delete(code); // one at a time
    const code = S.recoveryCode();
    wrong = 0;
    pairings.set(S.normalizeRecovery(code), { pid: p.id, until: uptime() + PAIR_TTL });
    audit('owner', 'pairing_opened', p.name, ctx.ip);
    return { code, seconds: PAIR_TTL / 1000 };
  });
  route('POST', '/api/node/v1/pair', { auth: 'open', away: true, limit: 1024 }, (ctx) => {
    if (!S.rateLimit(`pair:${S.placeOf(ctx.ip)}`, 10, PAIR_TTL)) throw new HttpError(429, 'rate_limited', 'Too many tries. Wait 10 minutes.');
    const code = S.normalizeRecovery(S.plain(ctx.body.code)), open = pairings.get(code), p = open && col.projects.get(open.pid);
    // Each address has few tries, and somebody with many addresses only gets the codes closed. In a home network that would
    // help only whoever wants to be a nuisance: with all of its addresses nobody comes near a code there.
    if (!p && !ctx.req.home && pairings.size && ++wrong >= MAX_WRONG) pairings.clear();
    if (!p || open.until < uptime()) throw new HttpError(403, 'bad_code', 'This code is wrong, used or too old. Make a new one in the hub, on the Hardware tab.');
    mustBeActive(p); // the code can be from before
    const { node, key } = addNode(p, ctx.body.name, ctx.ip);
    pairings.delete(code); // works once
    return { node: node.id, key, url: cfg.origin };
  });

  route('GET', '/api/nodes/:id/running', { auth: 'session' }, (ctx) => {
    const n = col.nodes.get(ctx.params.id), project = n && col.projects.get(n.projectId);
    if (!project) throw new HttpError(404, 'not_found');
    return { outputs: mayStillRun(project, n) };
  });

  route('DELETE', '/api/nodes/:id', { auth: 'sudo', emptyOk: true }, (ctx) => {
    const n = col.nodes.get(ctx.params.id);
    if (!n) throw new HttpError(404, 'not_found');
    const project = col.projects.get(n.projectId);
    if (project) checkAllOff(project, n, ctx.body.accepted);
    const brought = [...(n.channels || []), ...Object.keys(n.words || {}), ...col.links.all().filter((l) => l.node === n.id).flatMap((l) => l.fields.map((f) => f.channel))];
    transaction(() => {
      col.nodes.del(n.id);
      reports.delete(n.id);
      unused.delete(n.id);
      for (const l of col.links.all()) if (l.node === n.id) col.links.del(l.id);
      if (n.lastSeen && col.projects.get(n.projectId)) col.projects.update(n.projectId, { hadController: true }); // what "off" means still holds for its hardware
      audit('owner', 'node_removed', `"${n.name}"`, ctx.ip);
    });
    links.sourceGone(n.projectId, brought);
    broadcast(n.projectId, 'nodes', {});
    return { ok: true };
  });

  // Hardware -> hub. Outbound-only for the node: it posts readings and receives
  // pending commands in the reply. Request and reply are both HMAC-signed.
  // Anybody can send something here, so the body is taken in only for a controller that exists, and
  // understood only once its signature is right.
  route('POST', '/api/node/v1/sync', { auth: 'open', away: true, limit: 32 * 1024, before: claimedNode, unparsed: true }, (ctx) => {
    let auth;
    try {
      auth = authenticateNode(ctx);
    } catch (e) {
      if (!(e instanceof HttpError && e.extra)) throw e;
      // Signed like a normal reply, so a node can trust the clock correction it carries.
      const body = { error: e.code, ...e.extra };
      return { __status: e.status, body, __headers: { 'X-EG-Signature': S.hmacHex(e.sign.key, `v1:reply:${e.sign.nonce}:${S.sha256(JSON.stringify(body))}`) } };
    }
    const { node, key, nonce } = auth;
    const project = col.projects.get(node.projectId);
    if (!project) throw new HttpError(404, 'not_found');
    const body = S.parseJson(ctx.raw);
    const t = now();
    const firstContact = !online(node);
    node.lastSeen = t;
    heard.set(node.id, uptime());

    node.limits = Number.isSafeInteger(body.limits) && body.limits >= 0 ? body.limits : null; // the revision it keeps, if it can
    // Why it cannot keep them. The owner must hear of it: until that is solved, it lets nothing be switched on.
    const refused = REFUSED_LIMITS.has(body.refusedLimits) ? body.refusedLimits : null;
    if (refused !== (node.refusedLimits ?? null)) {
      node.refusedLimits = refused;
      broadcast(project.id, 'nodes', {});
    }
    let accepted = 0;
    let commandsOut = [];
    const taken = {}, takenOld = {}; // the readings that were accepted
    const said = Object.create(null), old = Object.create(null); // those from now, and those from before: { v, t }
    if (body.values && typeof body.values === 'object' && !Array.isArray(body.values)) for (const [k, v] of Object.entries(body.values)) {
      const x = timed(v, t);
      if (x?.t === t) said[k] = x.value;
      else if (x) old[k] = { v: x.value, t: x.t };
    }
    if (hearUnused(node, project, { ...Object.fromEntries(Object.entries(old).map(([k, x]) => [k, x.v])), ...said }, body.outputs)) broadcast(project.id, 'nodes', {});
    // What it says about an on/off sensor holds until it says something else, in Simulation too.
    let news = false, must = isUnsaved(node);
    for (const c of project.channels) {
      const v = c.kind === 'sensor' && c.type === 'boolean' ? fitted(c, c.key in said ? said[c.key] : old[c.key]?.v) : undefined;
      if (v === undefined) continue;
      const x = hearController(node, c, v, c.key in said || old[c.key].t !== null);
      news ||= x.news;
      must ||= x.must;
    }
    for (const c of project.channels) {
      const v = c.kind === 'sensor' && c.type !== 'boolean' ? fitted(c, c.key in said ? said[c.key] : old[c.key]?.v) : undefined;
      if (v === undefined) continue;
      if (!numbers.has(project.id)) numbers.set(project.id, Object.create(null));
      (numbers.get(project.id)[c.key] ??= {})[node.id] = { v, known: c.key in said || old[c.key].t !== null };
    }
    // Also about a sensor that is not in the design now, or a number for a while: it can come back, and then its last word counts.
    for (const key of Object.keys(node.words || {})) {
      if (project.channels.some((c) => c.key === key && c.kind === 'sensor' && c.type === 'boolean')) continue;
      const v = fitted({ type: 'boolean' }, key in said ? said[key] : old[key]?.v);
      if (v !== undefined && hearController(node, { key }, v, key in said || old[key].t !== null).news) must = true;
    }
    const acks = Array.isArray(body.acks) ? body.acks.slice(0, 50) : [];
    if (project.sim?.enabled) {
      // Simulation and live hardware never mix: readings are ignored and nothing is switched on.
      commandsOut = guard.rest(project, said, acks, node.id, old);
    } else {
      if (body.values && typeof body.values === 'object' && !Array.isArray(body.values)) {
        accepted = ingest(project, said, taken, t, true) + ingestOld(project, old, takenOld);
        const keys = Object.keys(body.values).filter((k) => project.channels.some((c) => c.key === k)).sort();
        reports.set(node.id, { ...reports.get(node.id), ...Object.fromEntries(keys.map((k) => [k, uptime()])) });
        // A reading that is missing for once does not mean that the channel moved to another controller.
        for (const n of col.nodes.all()) if (n.projectId === project.id && n.id !== node.id) n.channels = (n.channels || []).filter((k) => !keys.includes(k));
        node.channels = [...new Set([...(node.channels || []), ...keys])].filter((k) => project.channels.some((c) => c.key === k)).sort();
      }
      // It has just said why it did not. An "off" goes on until it is confirmed. Before its reports are looked at, or an "off" among them would seem to come after a run.
      const declined = body.refused && typeof body.refused === 'object' && !Array.isArray(body.refused) ? Object.entries(body.refused).slice(0, 50) : [];
      for (const [id, why] of declined) {
        const c = (commands.get(project.id) || []).find((x) => x.id === id && x.status === 'sent' && !x.off && x.nodes.has(node.id));
        if (!c) continue;
        guard.refused(project, c.channel, node.id, c.id);
        expire(project.id, c, S.cleanText(why, 160, 'no reason given'));
      }
      guard.reported(project, taken, node.id, takenOld);
      commandsOut = guard.rest(project, said, acks, node.id, old);
      const q = commands.get(project.id) || [];
      const siblings = col.nodes.all().filter((n) => n.projectId === project.id);
      // Who gets a command: the controller that reports the output, or the only one. An "off" also goes to every
      // controller that is known to run the output, and to all of them if nobody knows which one has it.
      const targetsOf = (c) => {
        const owner = siblings.find((n) => (n.channels || []).includes(c.channel)), holders = guard.holders(project, c.channel, c.off);
        if (!c.off) return siblings.filter((n) => (owner ? n === owner : holders.length ? n.id === holders[0] : siblings.length === 1));
        for (const id of guard.holders(project, c.channel, false)) c.to.add(id);
        // That one has to answer again doesn't tell who else may have it.
        if (!owner && !c.to.size && !siblings.some((n) => reportedLately(n, c.channel))) return siblings;
        for (const id of holders) c.to.add(id);
        const known = siblings.filter((n) => n === owner || c.to.has(n.id) || reportedLately(n, c.channel));
        return known.length ? known : siblings;
      };
      // The safe value may have changed since an "off" was given. What counts is the one that holds now.
      const valueOf = (c) => {
        const def = c.off && project.channels.find((x) => x.key === c.channel);
        return def ? guard.safeOf(project, def) : c.value;
      };
      const confirm = (c) => {
        if (c.off && !targetsOf(c).every((n) => c.confirmed.has(n.id))) return;
        c.status = 'acked';
        if (c.off) guard.offConfirmed(project, c.channel);
        broadcast(project.id, 'command', { id: c.id, channel: c.channel, value: c.value, status: 'acked', by: c.by });
      };
      if (Array.isArray(body.acks)) {
        for (const id of body.acks.slice(0, 50)) {
          const c = q.find((x) => numberOf(x, node.id) === id && x.status === 'sent' && x.nodes.has(node.id));
          if (c) {
            guard.acked(project, c.channel, valueOf(c), node.id);
            c.confirmed.add(node.id);
            confirm(c);
          }
        }
      }
      sweepCommands();
      // Deliver each command to the node that reports that channel (or to the only node). If nobody
      // knows which one that is, an "off" goes to all of them.
      for (const c of commands.get(project.id) || []) {
        if (c.status !== 'pending' && !(c.off && c.status === 'sent')) continue;
        if (!targetsOf(c).includes(node)) continue;
        if (c.confirmed.has(node.id)) {
          confirm(c); // the others may be gone, or it is known by now that this is the one
          continue;
        }
        if (!stillAllowed(project, c)) {
          expire(project.id, c);
          continue;
        }
        const first = c.status === 'pending';
        c.status = 'sent';
        c.sentAt ??= hubClock();
        c.nodes.add(node.id);
        const value = valueOf(c);
        const def = project.channels.find((x) => x.key === c.channel);
        guard.delivered(project, def, value, node.id, c.id);
        // The range may have changed since an "off" was given. Of the values from the old "off" to the new one, send the
        // one closest to 0: any other could mean "run" to the controller. One that keeps the limits gets the safe value
        // that holds now, because it refuses what is outside the range in its set.
        const closest = c.off && value === restValue(def) && node.limits === null;
        const sent = closest ? clamp(0, Math.min(c.value, value), Math.max(c.value, value)) : value;
        // Older programs drop whatever is over 30 seconds old, so an "off" always looks new to them. One that keeps the limits
        // takes its safe value at any age. It gets the real one: by its own limits, an air pump may be safe when it is on.
        // The ordinary clock has a say, too, in case a sleep of the computer went unnoticed. The controller must not take an old command for a new one.
        const age = Math.max(hubClock() - c.created, t - c.wall);
        commandsOut.push({ id: numberOf(c, node.id), channel: c.channel, value: sent, issued: c.off && node.limits === null ? t : t - age, ...(c.off && guard.unreadable(project) && { safe: true }) });
        if (first) broadcast(project.id, 'command', { id: c.id, channel: c.channel, value: c.value, status: 'sent', by: c.by });
      }
      guard.replying(project, commandsOut.some((x) => {
        const c = project.channels.find((y) => y.key === x.channel);
        return !c || guard.isSafe(project, c, x.value);
      }));
    }
    if (news || must || firstContact || t - (node.saved || 0) > 60_000) {
      save(col.nodes, node, must); // also when it was last seen
      if (firstContact) broadcast(project.id, 'nodes', {});
    }

    const reply = { ok: true, serverTime: t, mode: project.sim?.enabled ? 'simulation' : 'live', ages: true, accepted, commands: commandsOut };
    try {
      Object.assign(reply, links.fromNode(node, project, body));
    } catch (e) {
      log.error('found_failed', 'What a controller has found could not be taken in.', { error: e }); // must never cost the commands in this reply
    }
    // On request, tell the node which channels its project defines (used by the client's --simulate link test).
    if (body.describe === true) reply.channels = project.channels.map((c) => ({ key: c.key, kind: c.kind, type: c.type, min: c.min, max: c.max, initial: c.initial, warnLow: c.warnLow, warnHigh: c.warnHigh }));
    // A controller that keeps the limits itself says which revision it has. The set has a signature of
    // its own, over the exact text, so that the controller can still check it after a restart.
    if (Number.isSafeInteger(body.limits) && body.limits >= 0) {
      let news = null;
      try {
        news = guard.limitsFor(project, body.limits);
      } catch (e) {
        log.error('limits_failed', 'Could not prepare the limits for a controller.', { error: e }); // must never cost the commands in this reply
      }
      const { set, day } = news || {};
      if (day) reply.day = day;
      if (set) {
        const text = JSON.stringify(set);
        reply.limits = { set: text, signature: S.hmacHex(key, `v1:limits:${node.id}:${S.sha256(text)}`) };
      }
    }
    const payload = JSON.stringify(reply);
    ctx.res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-EG-Signature': S.hmacHex(key, `v1:reply:${nonce}:${S.sha256(payload)}`),
    });
    ctx.res.end(payload);
  });
}

export function startTelemetry() {
  let last = now();
  setInterval(() => {
    const t = now();
    const dt = clamp((t - last) / 1000, 0.1, 5);
    last = t;
    for (const p of col.projects.all()) {
      if (p.sim?.enabled && !p.archived) trySimStep(p, dt);
    }
    sweepCommands();
    for (const [k, exp] of nonces) if (exp < t) nonces.delete(k);
  }, 1000).unref();
  // Old samples are dropped by history.js, after it has summed them up.
}
