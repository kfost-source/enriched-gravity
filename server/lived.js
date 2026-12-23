// SPDX-License-Identifier: AGPL-3.0-or-later
// What a wrong date must not do: let a sign-in live longer than intended, or delete history for good.
// The calendar (Date.now) can be set to anything. The stopwatch (uptime) cannot, but it starts
// again with the hub. Both are used together here.
import { log } from './log.js';
import { audit, col, db } from './store.js';
import { HttpError } from './security.js';
import { uptime } from './clock.js';

const MINUTE = 60_000, DAY = 86_400_000;
const SLACK = 1000; // small corrections by a time server are left alone
const DATE_JUMP = DAY; // a date this much later than expected is not used for deleting...
const SETTLED = 3 * DAY; // ...until the hub has run with it for this long
const ASK_FROM = 14 * DAY; // after a single jump of this much, only the owner can say whether it is right

const kept = col.meta.get('clock') || {};
const finite = (x, otherwise) => (Number.isFinite(x) ? x : otherwise);

/* ---------- a time that never goes back ---------- */

let wall = Date.now(), watch = uptime(); // the two clocks, read together
let lead = Math.max(0, finite(kept.lead, 0)); // how much of the time that has passed the calendar does not show
let guessed = Math.max(0, finite(kept.guessed, 0)); // the part of it that is only a guess
if (finite(kept.seen, 0) > wall + lead) {
  lead = kept.seen - wall + MINUTE; // set back while the hub was off, nobody knows for how long
  guessed += MINUTE;
} else if (lead && wall >= finite(kept.seen, Infinity) - guessed - 2 * MINUTE) lead = Math.max(0, kept.seen - wall); // or set right meanwhile
if (!lead) guessed = 0;

/**
 * The time to use for anything that expires. It never goes back, and moves on at least as fast as the stopwatch,
 * whatever the clock is set to. Once a clock that was set back is right again, it is the same as the calendar's.
 * Never show it to anybody.
 */
export function lived() {
  const c = Date.now(), t = uptime(), missing = t - watch - (c - wall);
  const jumped = Math.abs(missing) > SLACK;
  if (jumped) lead = Math.max(0, lead + Math.round(missing));
  if (!lead) guessed = 0;
  if (jumped || missing < 0) [wall, watch] = [c, t];
  if (jumped) keepSoon();
  return c + lead;
}

/** A time from lived(), as a date to show. */
export const dateOf = (t) => t - lived() + Date.now();

/* ---------- is the date good enough to delete by? ---------- */

/**
 * Version 0.1.0 and others saved no date, so the first start goes by the last reading. A reading that comes weeks after all
 * others, with no day of readings before it, may be from a wrong date: the one before counts, and at worst the owner is asked once.
 * Without any readings, summaries and alerts are all that could be deleted, so the newest of them counts.
 */
function lastReading() {
  const next = db.prepare('SELECT project, channel FROM samples WHERE (project, channel) > (?, ?) ORDER BY project, channel LIMIT 1');
  const newest = db.prepare('SELECT MAX(ts) AS ts FROM samples WHERE project = ? AND channel = ? AND ts < ?');
  const all = [];
  for (let s = next.get('', ''); s; s = next.get(s.project, s.channel)) all.push(s);
  const before = (t) => all.reduce((max, s) => Math.max(max, newest.get(s.project, s.channel, t).ts ?? 0), 0);
  let last = before(Number.MAX_SAFE_INTEGER);
  if (!last) return db.prepare('SELECT MAX(t) AS t FROM (SELECT MAX(hour) AS t FROM hourly UNION ALL SELECT MAX(opened) FROM alerts)').get().t || Date.now();
  for (;;) {
    const older = before(last - DAY);
    if (!older || last - older <= ASK_FROM) return last;
    last = older;
  }
}

let trusted = finite(kept.trusted, null) ?? lastReading(); // the latest date that is not in doubt
let before = finite(kept.date, trusted), checked = uptime(); // the date at the last check, also before a restart
let behind = finite(kept.behind, 0); // how long the hub has run with a date well before that
// The date has jumped ahead. since: how long the hub has run in all since then. lived: how long with nothing new to doubt.
// gap: the longest single jump, and last: the date just before it.
// A first jump within an hour of the start is taken for the time the hub was off: many small computers begin with the
// date they last had, until a time server tells them the right one.
const START = 60 * MINUTE, started = uptime();
let first = true;
let doubt = kept.doubt && ['since', 'lived', 'gap', 'last'].every((k) => Number.isFinite(kept.doubt[k])) ? { ...kept.doubt } : null;

function check() {
  const c = Date.now(), t = uptime(), passed = t - checked, jump = c - before - passed, last = before;
  checked = t;
  before = c;
  if (c < trusted - DATE_JUMP && col.meta.get('owner')) {
    // Much earlier: a small computer without a battery for its clock starts like this, until it has asked a time server.
    // So all else waits. A date that stays earlier for days is the right one, and the one from before was wrong.
    before = last;
    behind += passed;
    if (behind >= SETTLED) [trusted, before, behind, doubt] = [c, c, 0, null];
    return;
  }
  const pause = first || behind > 0; // the hub may just have been off
  if (jump > DATE_JUMP || t - started > START) first = false;
  behind = 0;
  const expected = trusted + (doubt ? doubt.since : 0) + passed;
  if (c <= expected + DATE_JUMP || !col.meta.get('owner')) {
    doubt = null;
    trusted = col.meta.get('owner') ? Math.max(trusted, c) : c;
    return;
  }
  if (!doubt) doubt = { since: 0, lived: 0, gap: c - expected, last: trusted };
  else {
    doubt.since += passed;
    doubt.lived += passed;
    if (jump < -DATE_JUMP) Object.assign(doubt, { lived: 0, gap: c - expected, last: trusted }); // another date altogether
    else if (jump > DATE_JUMP && !pause) Object.assign(doubt, { lived: 0, gap: doubt.gap + jump }); // somebody changed it again
    else if (jump > doubt.gap) Object.assign(doubt, { gap: jump, last });
    if (jump >= ASK_FROM) doubt.lived = 0;
  }
  // A hub that is only on at weekends has a short gap every week. That is no reason to ask.
  if (doubt.lived >= SETTLED && doubt.gap < ASK_FROM) [trusted, doubt] = [c, null];
}

/** Ask this before deleting anything because it is old. */
export function mayClean() {
  check();
  return !doubt;
}

/** For the alerts: the owner has to say whether this date is right. */
export function doubtfulDate() {
  check();
  return doubt && !behind && doubt.gap >= ASK_FROM ? { last: doubt.last } : null;
}

/* ---------- saving ---------- */

let failing = false;
function keep() {
  try {
    col.meta.put('clock', { lead, guessed, seen: Date.now() + lead, date: before, trusted, behind, doubt });
    failing = false;
  } catch (error) {
    if (!failing) log.warn('clock_not_saved', 'The hub could not save what time it is.', { error }); // it holds in memory, and the next minute tries again
    failing = true;
  }
}
let soon = null;
/** Not at once: lived() is also asked in the middle of somebody else's transaction. */
function keepSoon() {
  soon ??= setImmediate(() => {
    soon = null;
    keep();
  });
}
/** Once a minute, and last of all when the hub stops. */
export const saveClock = () => {
  lived();
  check();
  keep();
};
saveClock();
setInterval(saveClock, MINUTE).unref();

export function registerClock(route) {
  route('POST', '/api/clock/confirm', { auth: 'sudo' }, (ctx) => {
    // The date the owner saw. A page left open since yesterday, or since before another change, does not count.
    if (typeof ctx.body.now !== 'number' || !(Math.abs(Date.now() - ctx.body.now) < 10 * MINUTE)) throw new HttpError(409, 'date_changed', 'The date of the hub has changed. Look at it again.');
    check();
    if (doubt) {
      [trusted, doubt] = [Date.now(), null];
      audit('owner', 'date_confirmed', new Date(trusted).toISOString().slice(0, 16).replace('T', ' '), ctx.ip);
      keep();
    }
    return { ok: true };
  });
}
