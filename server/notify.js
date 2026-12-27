// SPDX-License-Identifier: AGPL-3.0-or-later
// Tells the owner about alerts outside the app: through ntfy, a webhook or e-mail. Off until the owner sets it up.
// Where to send is in the database, with its secrets sealed. What was told is in the file data/notified instead: that
// way it is still known after an update that was undone, or when somebody puts an older database in place, and nothing
// is sent twice. It is not part of a backup.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LINES, isQuiet, message, waits } from '../public/js/alert-words.js';
import { alsoShow, howEnded, openAlerts } from './alerts.js';
import { cfg } from './config.js';
import { uptime } from './clock.js';
import { log } from './log.js';
import { isAddress, isHost, isLogin, isPassword, mail, urlOf } from './notify-mail.js';
import { NotSent, checkAddress, confirmAddress, post } from './notify-send.js';
import { replaceFile } from './older-copy.js';
import * as S from './security.js';
import { HttpError } from './security.js';
import { audit, col, transaction } from './store.js';

const now = S.now;
const MINUTE = 60_000, HOUR = 3_600_000;
const MOST = 3; // destinations
const BUNDLE = MINUTE; // what comes within a minute is one message
const PER_HOUR = 20, RESERVE = 10; // not for stops. The reserve is for what was not said in the last hour, and half of it for a running pump
const UNANSWERED = 5, UNANSWERED_FOR = HOUR; // tries that a server took, and said nothing, and how long. It has most likely passed them on. Not for stops
const RETRY = [MINUTE, 5 * MINUTE, 30 * MINUTE, HOUR]; // the last one again and again, for as long as the alert is open
const RETRY_STOP = [MINUTE, 5 * MINUTE], RETRY_STOP_TAKEN = [MINUTE, 5 * MINUTE, 15 * MINUTE]; // the second if the server takes it and says nothing: it can have arrived
const RETRY_STOP_LOGIN = [MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE]; // a mail provider can lock the mailbox after many wrong passwords
const OVER_TRIES = 24, OVER_FOR = 24 * HOUR; // both, as a computer can sleep. After that, nobody needs to hear any more that something is over
const SAVE_AGAIN = 10_000;
const FAILING = 3; // tries in a row, then there is an alert in the app
const SETTLE = 10 * MINUTE; // after a start, until everything that is still wrong has been noticed again
const REMIND = [0, 60, 360, 1440]; // minutes
const FILE = 'notified';

/* ---------- what was told ---------- */

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
function read() {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(cfg.dataDir, FILE), 'utf8'));
    if (isObject(d) && isObject(d.told) && Array.isArray(d.off) && Object.values(d.told).every((x) => isObject(x) && Object.values(x).every((y) => isObject(y) && Number.isFinite(y.at)))) return { ...d, on: isObject(d.on) ? d.on : {}, sent: isObject(d.sent) ? d.sent : {} };
    log.warn('notified_unreadable', 'The hub cannot tell which alerts it has sent, so some may be sent again.');
  } catch (error) {
    if (error.code !== 'ENOENT') log.warn('notified_unreadable', 'The hub cannot tell which alerts it has sent, so some may be sent again.', { error });
  }
  return { told: {}, off: [], on: {}, sent: {} };
}
/** told: { destination: { key of an alert: { at, detail, opened, quiet } } }. off: destinations that the owner switched off or removed.
 * on: { destination: its host }, those switched on, so that the owner hears about it if the database does not know that.
 * sent: { destination: [[time, 'stop' or 'rest', keys]] }, what its server got in the last hour, so that a restart does not start the count anew */
const known = read();
let unsaved = false, savedAt = 0;
/** @returns whether it is on the disk. If not, tick() tries again. */
function save() {
  savedAt = uptime();
  try {
    replaceFile(cfg.dataDir, FILE, JSON.stringify(known));
    unsaved = false;
  } catch (error) {
    if (!unsaved) log.warn('notified_not_saved', 'The hub could not write down which alerts it has sent, and what was switched off. It tries again.', { error });
    unsaved = true;
  }
  return !unsaved;
}
/** What the owner switched off is off, whatever the database says. */
const isOn = (d) => d.enabled && !known.off.includes(d.id);
/** The same problem has the same key, also in another copy of the database. */
const keyOf = (a) => `${a.project ?? ''} ${a.kind} ${a.subject} ${Number(a.simulated)}`;
/** These say with their detail what stopped. If that changes, it is news. A new name for an output in it is not: `raw` has its key instead. */
const reasonOf = (a) => (['stop', 'dosing', 'off', 'pump', 'wait'].includes(a.kind) ? (a.raw ?? a.detail) || null : a.joined ? String(a.joined) : null); // joined: one more device reports the same leak
/** What makes an open alert another one than before. For a stop, that is also when it began. */
const markOf = (a) => (a.kind === 'stop' ? `${a.opened} ${reasonOf(a) ?? ''}` : reasonOf(a));
const isNews = (d, a, t) => (d.quiet || !isQuiet(a)) && (!a.simulated || waits(a)) && !a.acked && !(a.snoozed > t);
/** The hub itself pressed the emergency stop, or a dosing pump runs that nobody stops. That does not wait for others. */
const isUrgent = (a) => a.kind === 'pump' || (a.kind === 'stop' && !!a.detail);

/* ---------- when to send ---------- */

const working = new Map(); // destination -> what only matters now
const BOOT = uptime(), STARTED = now();
const BOX_KEY = crypto.randomBytes(32).toString('hex');
/**
 * An emergency stop has a queue of its own, which shares nothing with that of all other alerts: whatever they do, and
 * whatever the server answers, an open stop is tried again soon, until it arrives. Tries are at least a minute
 * apart, except the first one for a stop that the hub pressed, so its queue needs no other limit.
 */
const QUEUES = ['stop', 'rest'];
const queueOf = (key) => (key.split(' ')[1] === 'stop' ? 'stop' : 'rest');
/** For `sent`: also after a restart, a stop is not taken for one before it. */
const nameOf = ([key, a]) => (a.kind === 'stop' ? `${key} ${markOf(a)}` : key);
function of(d) {
  let o = working.get(d.id);
  if (o) return o;
  const up = uptime(), t = now(), sent = Array.isArray(known.sent[d.id]) ? known.sent[d.id].filter((x) => Array.isArray(x) && Number.isFinite(x[0]) && Array.isArray(x[2])) : [];
  for (const x of sent) if (x[0] > t) { // the clock was set back. Written down, or each start would begin that hour again
    x[0] = t;
    unsaved = true;
  }
  const queue = (name) => {
    const before = sent.filter((x) => x[1] === name).map(([at, , keys]) => ({ up: up - (t - at), keys }));
    return { name, first: new Map(), tried: new Map(), marks: new Map(), unanswered: new Map(), seen: new Map(), over: new Map(), sent: before, busy: false, fails: 0, next: 0, tryAt: Math.max(-Infinity, ...before.map((x) => x.up)) };
  };
  working.set(d.id, (o = { last: null, mailbox: mailboxOf(d), arrived: -Infinity, queues: QUEUES.map(queue) }));
  return o;
}
/**
 * What places with the same mailbox share for all but emergency stops: its provider counts the wrong passwords for all of them
 * together. With another password, a place is on its own, so that a wrong one never holds up a right one. A stop never waits
 * because of another place, so its queue has no part in this.
 */
const mailboxes = new Map(); // -> { busy: whether one of them is trying the password now, refused: how many rounds in a row, at: when the last one was, next: when to try again }
function mailboxOf(d) {
  if (d.type !== 'email') return null;
  try {
    const { login, password } = secretOf(d), key = S.hmacHex(BOX_KEY, JSON.stringify([d.host, login, password]));
    return mailboxes.get(key) || mailboxes.set(key, { busy: false, refused: 0, at: -Infinity, next: 0 }).get(key);
  } catch {
    return null; // sealed with another key: nothing can be sent, and that is said there
  }
}
const sameMailbox = (o) => (o.mailbox ? [...working.values()].filter((x) => x !== o && x.mailbox === o.mailbox) : []);
const worksAgain = (w) => Object.assign(w, { fails: 0, next: 0, noLogin: false });
const secretOf = (d) => JSON.parse(S.unseal(d.secret, `notify:${d.id}`));

const SUBJECT = { test: 'test', alert: 'needs attention', reminder: 'reminder', ended: 'an alert ended', over: 'an alert is over' };
/** @param still is asked again just before it goes out: looking up the name takes a while */
async function deliver(d, groups, { id, last, later, still, begins }) {
  const { href, topic, token, from, to, login, password } = secretOf(d), when = (t) => ago(t);
  const { title, text } = groups ? message(groups, { detail: d.detail, named: d.named, when, last, later }) : { title: 'Enriched Gravity', text: 'This is a test. Messages from your hub arrive here.' };
  const type = !groups ? 'test' : groups.due.length ? 'alert' : groups.open.length ? 'reminder' : groups.gone.length ? 'ended' : 'over', urgent = !!groups?.due.some(isUrgent);
  // The subject has no names. With the same id, a mailbox can tell that it has a message already.
  if (d.type === 'email') return mail({ host: d.host, lan: d.lan, login, password, still, begins }, { from, to, subject: `${title}: ${SUBJECT[type]}`, text, id, urgent });
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const body = d.type === 'ntfy' ? { topic, title, message: text, ...(urgent ? { priority: 4 } : {}) }
    : { app: 'Enriched Gravity', id, type, title, text };
  return post({ href, lan: d.lan, headers, still, begins }, body);
}
function ago(t) {
  const min = Math.round((now() - t) / MINUTE);
  if (min < 0 || min > 2880) return `on ${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  return min < 1 ? 'less than a minute ago' : min < 90 ? `${min} min ago` : `${Math.round(min / 60)} hours ago`;
}

/** The alert is not there any more. That is only good news if the problem is over. */
function ended(d, w, key, a) {
  const why = d.over ? howEnded(a.id) : null;
  if (why) w.over.set(key, { a: { ...a, why }, up: uptime(), tries: 0, unanswered: 0, id: S.rid(9) });
}
/** The same for each try of the same message, so that a program that gets it twice can tell. */
const idOf = (d, w, due, again, over, told) => crypto.createHash('sha256').update(JSON.stringify([d.id, due.map(([k]) => w.marks.get(k).id), again.map(([k, a]) => [k, a.id, told[k].at]), [...over.values()].map((x) => x.id)])).digest('hex').slice(0, 24);

/** One of the two queues of a destination. @param open the alerts that belong into it */
function consider(d, o, w, open, t, up) {
  const told = (known.told[d.id] ??= {}), there = new Map(open.map((a) => [keyOf(a), a]));
  let changed = false;
  for (const [key, x] of Object.entries(told)) {
    if (queueOf(key) !== w.name) continue;
    if (x.at > t) x.at = t; // the clock was set back
    if (there.has(key)) continue;
    const seen = w.seen.get(key);
    if (!seen && up - BOOT < SETTLE) continue; // not noticed again yet
    if (seen && !x.quiet) ended(d, w, key, seen);
    delete told[key];
    changed = true;
  }
  for (const [key, a] of there) {
    w.seen.set(key, a);
    w.over.delete(key); // it is back
  }
  for (const key of w.seen.keys()) if (!there.has(key)) w.seen.delete(key);
  const news = [...there].filter(([, a]) => isNews(d, a, t));
  // A stop is known by when it began, too: after a start, `told` can still have one that is over.
  const due = news.filter(([key, a]) => !told[key] || (a.kind === 'stop' && told[key].opened !== a.opened) || (reasonOf(a) && reasonOf(a) !== told[key].detail));
  const again = d.remind ? news.filter(([key, a]) => !due.some(([k]) => k === key) && t - told[key].at >= d.remind * MINUTE) : [];
  // What ended, or was seen by the owner, is new if it comes back.
  for (const m of [w.first, w.tried, w.marks]) for (const key of m.keys()) if (!due.some(([k]) => k === key)) m.delete(key);
  for (const [key] of due) if (!w.first.has(key)) w.first.set(key, up);
  for (const [key, a] of due) if (w.marks.get(key)?.mark !== markOf(a)) w.marks.set(key, { mark: markOf(a), id: S.rid(9) });
  for (const key of w.unanswered.keys()) if (![...due, ...again].some(([k]) => k === key)) w.unanswered.delete(key);
  if (changed) save();
  if (w.busy) return;
  if (!(due.length || again.length || w.over.size)) {
    if (w.fails && o.arrived > w.tryAt) worksAgain(w); // nothing is left to try, and other messages have arrived since
    return;
  }

  const untried = ([key, a]) => !w.tried.has(key) || w.tried.get(key) !== markOf(a);
  const urgent = due.some((x) => isUrgent(x[1]) && untried(x));
  const waited = again.length > 0 || due.some(([key]) => up - w.first.get(key) >= BUNDLE) || [...w.over.values()].some((x) => up - x.up >= BUNDLE);
  if (!urgent && !waited) return;
  // While it fails, only something new is tried before the time.
  const isNew = due.some(untried) && up - w.tryAt >= MINUTE;
  w.sent = w.sent.filter((x) => up - x.up < HOUR);
  if (w.name === 'stop') {
    // One that the hub pressed, and that the server never got, waits for no other. Each has to be released by the owner before there can be another.
    const got = new Set(w.sent.flatMap((x) => x.keys)), atOnce = due.some((x) => isUrgent(x[1]) && untried(x) && !got.has(nameOf(x)));
    if (!atOnce && (up - w.tryAt < MINUTE || (up < w.next && !isNew))) return;
  } else {
    if (up < w.next && !urgent && !(isNew && !w.noLogin)) return; // with a wrong password, another alert is no reason to sign in more often
    // One alert that comes and goes must not keep the others back. Also not a pump, although it is urgent each time that it runs.
    const said = new Set(w.sent.flatMap((x) => x.keys));
    const room = due.some(([key]) => !said.has(key)) ? RESERVE : due.some((x) => isUrgent(x[1])) ? RESERVE / 2 : 0;
    if (w.sent.length >= PER_HOUR + room) return;
  }

  let tries = w.name === 'rest' && w.noLogin && o.mailbox;
  if (tries?.busy) { // another place is trying the same password right now, and its answer counts for this one too
    if (!urgent) return;
    tries = null;
  }
  if (tries) tries.busy = true;

  const count = due.length;
  let turns = due; // who goes to the end of the line first
  if (w.name === 'stop') { // each stop is named, so there are only so many in a message. Those that waited longest go first
    const before = [...w.tried.keys()], turn = (x) => {
      if (w.tried.has(x[0])) return untried(x) ? -1 : before.indexOf(x[0]);
      const at = Math.max(-Infinity, ...w.sent.filter((y) => y.keys.includes(nameOf(x))).map((y) => y.up)); // before a restart
      return at > -Infinity ? at - up - 1 : isUrgent(x[1]) ? -Infinity : -Number.MAX_VALUE;
    };
    turns = [...due].sort((a, b) => Math.sign(turn(a) - turn(b)) || 0).slice(0, LINES);
    due.splice(0, Infinity, ...due.filter((x) => turns.includes(x)));
    again.splice(LINES - due.length);
  }
  const over = new Map(w.over), ends = (which) => [...over.values()].map((x) => x.a).filter((a) => which(a.why));
  for (const [key, a] of turns) {
    w.tried.delete(key);
    w.tried.set(key, markOf(a));
  }
  for (const x of over.values()) x.tries++;
  w.busy = true;
  w.tryAt = up;
  const begins = () => { // from here on, the server can have it. Written down first, or a hub that starts again and again would send it each time
    w.sent.push({ up, keys: due.map(nameOf) });
    const at = (x) => now() - (uptime() - x.up);
    known.sent[d.id] = o.queues.flatMap((q) => q.sent.filter((x) => up - x.up < HOUR).map((x) => [Math.round(at(x)), q.name, x.keys]));
    save();
  };
  deliver(d, { due: due.map((x) => x[1]), open: again.map((x) => x[1]), over: ends((why) => why === 'over'), gone: ends((why) => why !== 'over') }, {
    id: idOf(d, w, due, again, over, told), later: count - due.length, last: w.name === 'rest' && !w.fails && [PER_HOUR, PER_HOUR + RESERVE / 2, PER_HOUR + RESERVE].includes(w.sent.length + 1), still: () => working.get(d.id) === o && isOn(d), begins,
  }).then(() => {
    if (working.get(d.id) !== o) return; // switched off meanwhile
    result(d, o, w, null);
    settle(d, w, [...due, ...again], over);
    save();
  }, (e) => {
    if (working.get(d.id) !== o) return;
    result(d, o, w, e);
    const taken = e instanceof NotSent && e.code === 'unanswered', enough = [];
    if (taken && w.name === 'rest') for (const x of [...due, ...again]) {
      const n = (w.unanswered.get(x[0]) ?? 0) + 1;
      w.unanswered.set(x[0], n);
      if (n >= UNANSWERED && uptime() - (w.first.get(x[0]) ?? -Infinity) >= UNANSWERED_FOR) enough.push(x);
    }
    for (const x of over.values()) if (taken) x.unanswered++;
    settle(d, w, enough, new Map([...over].filter(([, x]) => (x.tries >= OVER_TRIES && uptime() - x.up >= OVER_FOR) || x.unanswered >= UNANSWERED)));
    if (enough.length) save();
  }).catch((error) => log.error('messages_failed', 'Messages outside the app could not be worked out.', { error })).finally(() => {
    w.busy = false;
    if (tries) tries.busy = false;
  });
}
/** These arrived, or are not tried any more. */
function settle(d, w, alerts, over) {
  const told = (known.told[d.id] ??= {});
  for (const [key, a] of alerts) {
    const seen = w.seen.get(key); // a stop that could only be saved now has got another id
    if (seen?.id !== a.id && !(a.kind === 'stop' && seen?.opened === a.opened)) { // it ended while the message was on its way. If there is one again, that is another
      if (!w.over.has(key)) ended(d, w, key, a);
      continue;
    }
    told[key] = { at: now(), detail: reasonOf(a), opened: a.opened };
    w.tried.delete(key);
  }
  for (const [key, x] of over) if (w.over.get(key) === x) w.over.delete(key);
}
const restOf = (o) => o.queues.find((w) => w.name === 'rest');
/** What waited at the other places with this mailbox goes on, except stops, which go their own way. */
function passwordWorks(o) {
  if (o.mailbox) o.mailbox.refused = 0;
  for (const w of sameMailbox(o).map(restOf)) if (w.noLogin) worksAgain(w);
}
function result(d, o, w, error) {
  const code = error ? (error instanceof NotSent ? error.code : 'failed') : null;
  o.last = { at: now(), code };
  if (!error) {
    o.arrived = uptime();
    for (const x of o.queues) if (x !== w && x.noLogin) worksAgain(x); // the password is right
    passwordWorks(o);
    return worksAgain(w); // the other queue can still fail: the server may not take those, or not as many
  }
  // Until a sign-in works again, whatever else goes wrong in between.
  if (code === 'login' || code === 'login-later') w.noLogin = true;
  else if (['sender', 'recipient', 'unanswered'].includes(code)) w.noLogin = false;
  if (['sender', 'recipient', 'unanswered'].includes(code)) passwordWorks(o); // this place itself still has a problem
  const shared = w.name === 'rest' && w.noLogin && o.mailbox;
  if (shared && code.startsWith('login') && w.tryAt <= shared.at) { // several tried at the same time: that counts once
    w.fails ||= 1;
    w.next = Math.max(w.next, shared.next);
    return;
  }
  const after = w.name === 'rest' ? RETRY : w.noLogin ? RETRY_STOP_LOGIN : code === 'unanswered' ? RETRY_STOP_TAKEN : RETRY_STOP;
  w.next = uptime() + (after[Math.max(w.fails, shared ? shared.refused : 0)] ?? after.at(-1));
  w.fails++;
  if (shared && code.startsWith('login')) {
    Object.assign(shared, { refused: shared.refused + 1, at: uptime(), next: w.next });
    for (const other of sameMailbox(o)) { // it need not find out for itself
      const x = restOf(other);
      Object.assign(x, { noLogin: true, next: Math.max(x.next, w.next) });
      if (!x.first.size) continue; // it has nothing to say now
      x.fails = Math.max(x.fails, w.fails);
      other.last = o.last;
    }
  }
  // Only where to, never the whole address: it can be a secret.
  if (w.fails === 1) log.warn('message_not_sent', `A message to ${d.host} could not be sent (${code}). It is tried again.`, code === 'failed' ? { error } : undefined);
}

export function tick() {
  if (unsaved && Math.abs(uptime() - savedAt) >= SAVE_AGAIN) save();
  const on = col.notify.all().filter(isOn);
  if (!on.length) return;
  let open = null;
  for (const d of on) for (const name of QUEUES) {
    try {
      open ??= openAlerts();
      const o = of(d);
      consider(d, o, o.queues.find((w) => w.name === name), open.filter((a) => queueOf(keyOf(a)) === name), now(), uptime());
    } catch (error) {
      log.error('messages_failed', 'Messages outside the app could not be worked out.', { error });
    }
  }
}

/** Switched on by the owner, and off or gone in this database. */
const lostOn = () => Object.entries(known.on).filter(([id]) => !col.notify.get(id)?.enabled);

export function startNotify() {
  // The owner switched it off in a database that is not used any more, or while this one could not be written. That still counts.
  for (const d of col.notify.all()) {
    if (!d.enabled || isOn(d)) continue;
    log.info('messages_stay_off', `Messages to ${d.host} stay off: the owner had switched them off.`);
    try {
      col.notify.update(d.id, { enabled: false, why: 'earlier' });
    } catch (error) {
      log.warn('messages_off_not_saved', 'That could not be written into the database. It holds all the same.', { error });
    }
  }
  let news = false;
  for (const d of col.notify.all()) if (isOn(d) && !Object.hasOwn(known.on, d.id)) { known.on[d.id] = d.host; news = true; } // the file was lost
  if (news) save();
  for (const [id, host] of lostOn()) log.warn('messages_off', `Messages to ${host} had been switched on, but this database does not know that: it is an older copy, or a restored backup. They are off until the owner switches them on again.`);
  setInterval(tick, 1000).unref();
}

/* ---------- routes ---------- */

/** Whose mailbox gets it. Only the page of the owner shows that. */
function mailbox(d) {
  if (d.type !== 'email') return undefined;
  try {
    return secretOf(d).to;
  } catch {
    return null; // with another key, nothing can be sent either, and that is said there
  }
}
const view = (d) => {
  const o = working.get(d.id);
  return {
    id: d.id, type: d.type, host: d.host, to: mailbox(d), lan: !!d.lan, plain: d.plain, token: d.token, detail: d.detail, named: d.named, over: d.over, quiet: !!d.quiet, remind: d.remind,
    enabled: isOn(d), why: isOn(d) ? null : d.why, last: o?.last ?? null, failing: isOn(d) && !!o?.queues.some((w) => w.fails >= FAILING),
  };
};
function options(b) {
  const { quiet = false } = b; // a page from before an update does not send it
  if (typeof quiet !== 'boolean' || ![0, 1, 2].includes(b.detail) || typeof b.named !== 'boolean' || typeof b.over !== 'boolean' || !REMIND.includes(b.remind)) throw new HttpError(400, 'bad_value');
  return { detail: b.detail, named: b.named, over: b.over, quiet, remind: b.remind };
}
/** Where an e-mail comes from and goes to. None of it can hold a line break, which would be a command of its own to the mail server. */
function mailOptions({ host, from, to = from, login = from, password }) {
  if (!isHost(host)) throw new HttpError(400, 'bad_host', 'Enter the name of the mail server, such as smtp.example.org.');
  if (!isAddress(from) || !isAddress(to)) throw new HttpError(400, 'bad_mailbox', 'Enter one plain e-mail address, such as name@example.org.');
  if (!isLogin(login)) throw new HttpError(400, 'bad_login', 'A user name can only have letters, digits and signs, without spaces.');
  if (!isPassword(password)) throw new HttpError(400, 'bad_password', 'Enter the password for the mail server, in one line.');
  return { host: host.toLowerCase(), from, to, login, password };
}
const SAY = {
  blocked: 'The hub never sends messages to this address. It leads to this computer itself, to the hub, or to a range that is not for servers.',
  plain: 'On the internet, messages only go to addresses that begin with https://',
  mixed: 'This name leads into your own network and to the internet at the same time. Enter the address of the server itself, or a name that leads to one of the two.',
  unreached: 'This name leads nowhere. Check the address, and that the hub is online.',
};

export function registerNotify(route) {
  alsoShow(() => col.notify.all().filter((d) => view(d).failing).map((d) => ({
    id: `notify-${d.id}`, project: null, projectName: 'Hub', kind: 'notify', subject: d.id, label: d.host, simulated: false, value: null, bound: null, unit: '',
    opened: of(d).last.at, acked: null, snoozed: null, detail: null, recovering: false,
  })));
  alsoShow(() => lostOn().map(([id, host]) => ({
    id: `notify-off-${id}`, project: null, projectName: 'Hub', kind: 'notify-off', subject: id, label: String(host), simulated: false, value: null, bound: null, unit: '',
    opened: STARTED, acked: null, snoozed: null, detail: null, recovering: false,
  })));
  const get = (ctx) => col.notify.get(ctx.params.id) || (() => { throw new HttpError(404, 'not_found'); })();
  const say = (d) => `${{ ntfy: 'ntfy', email: 'e-mail' }[d.type] ?? 'webhook'} ${d.host}`;
  /** Off for good, also if an older database comes back. */
  const remember = (id) => {
    delete known.told[id];
    delete known.on[id];
    delete known.sent[id];
    known.off = [...known.off.filter((x) => x !== id), id].slice(-50);
    working.delete(id);
    return save();
  };
  /** After waiting for something outside: the owner may have signed out meanwhile. */
  const stillIn = (ctx) => !!col.sessions.get(ctx.session.hash);
  const mustBeIn = (ctx) => {
    if (!stillIn(ctx)) throw new HttpError(401, 'unauthenticated');
  };

  route('GET', '/api/notify', { auth: 'session' }, () => ({ destinations: col.notify.all().sort((a, b) => a.created - b.created).map(view), most: MOST }));

  route('POST', '/api/notify', { auth: 'sudo' }, async (ctx) => {
    const { type, token } = ctx.body, chosen = options(ctx.body);
    if (!['ntfy', 'webhook', 'email'].includes(type)) throw new HttpError(400, 'bad_value');
    if (token !== undefined && (typeof token !== 'string' || !/^[\x21-\x7e]{1,300}$/.test(token))) throw new HttpError(400, 'bad_token', 'The token can only have letters, digits and signs, without spaces.');
    const letter = type === 'email' ? mailOptions(ctx.body) : null;
    const href = letter ? urlOf(letter.host) : checkAddress(ctx.body.address, type), url = new URL(href);
    let { topic } = ctx.body;
    if (type === 'ntfy') {
      if (topic !== undefined && (typeof topic !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(topic))) throw new HttpError(400, 'bad_topic', 'A topic can have up to 64 letters, digits, - and _.');
      topic ??= `eg-${Array.from(crypto.randomBytes(24), (x) => 'abcdefghijkmnpqrstuvwxyz23456789'[x % 32]).join('')}`; // on a server that anybody can use, this is all that keeps others from reading along
    }
    // The addresses that the owner was shown and said yes to. A name could lead elsewhere by the time of the answer.
    const confirmed = ctx.body.lan ?? [];
    if (!Array.isArray(confirmed) || confirmed.length > 32 || !confirmed.every((x) => typeof x === 'string' && x.length < 60)) throw new HttpError(400, 'bad_value');
    const full = () => {
      if (col.notify.all().length >= MOST) throw new HttpError(409, 'too_many', `There can be ${MOST} at most. Remove one first.`);
    };
    full();
    if (!S.rateLimit('notify-address', 10, MINUTE)) throw new HttpError(429, 'rate_limited', 'Too many tries. Wait a minute.');
    let lan;
    try {
      lan = await confirmAddress(href, confirmed);
    } catch (e) {
      if (!(e instanceof NotSent)) throw e;
      if (e.code === 'private') return { __status: 409, body: { error: 'private_address', message: `This address is in your own network (${e.addresses.join(', ')}).`, addresses: e.addresses } };
      throw new HttpError(400, 'bad_address', SAY[e.code] || SAY.unreached);
    }
    mustBeIn(ctx);
    full(); // again: another window may have added one meanwhile
    const id = S.rid(9), d = {
      id, type, host: letter?.host ?? url.host, plain: url.protocol === 'http:', lan, token: !letter && !!token, ...chosen, enabled: false, why: null, created: now(),
      secret: S.seal(JSON.stringify(letter ? { from: letter.from, to: letter.to, login: letter.login, password: letter.password } : { href, topic: type === 'ntfy' ? topic : undefined, token }), `notify:${id}`),
    };
    transaction(() => {
      col.notify.put(id, d);
      audit('owner', 'messages_added', say(d) + (lan ? ` (in the own network: ${lan.join(', ')})` : ''), ctx.ip);
    });
    return { destination: view(d), topic: type === 'ntfy' ? topic : undefined }; // the topic is shown once
  });

  route('PUT', '/api/notify/:id', { auth: 'sudo' }, (ctx) => {
    const d = get(ctx), chosen = options(ctx.body);
    transaction(() => {
      col.notify.update(d.id, chosen);
      audit('owner', 'messages_changed', `${say(d)}: ${['no details', 'what it is', 'with readings'][d.detail]}`, ctx.ip);
    });
    return { destination: view(d) };
  });

  route('POST', '/api/notify/:id/test', { auth: 'sudo', emptyOk: true }, async (ctx) => {
    const d = get(ctx);
    if (!S.rateLimit('notify-test', 5, MINUTE)) throw new HttpError(429, 'rate_limited', 'Five tests a minute at most. Wait a little.');
    audit('owner', 'messages_test', say(d), ctx.ip);
    let error = null;
    try {
      await deliver(d, null, { id: S.rid(9), still: () => !!col.notify.get(d.id) && stillIn(ctx) });
    } catch (e) {
      error = e;
    }
    mustBeIn(ctx);
    get(ctx);
    const o = of(d);
    if (error && !(error instanceof NotSent)) log.error('message_test_failed', 'A test message could not be made.', { error });
    o.last = { at: now(), code: error ? (error instanceof NotSent ? error.code : 'failed') : null };
    if (!error) {
      o.queues.forEach(worksAgain);
      passwordWorks(o);
    }
    return { destination: view(d) };
  });

  route('POST', '/api/notify/:id/on', { auth: 'sudo', emptyOk: true }, (ctx) => {
    const d = get(ctx);
    if (!isOn(d)) {
      const before = { ...known, told: { ...known.told }, on: { ...known.on } };
      // What is open already is on the page in front of the owner.
      known.told[d.id] = Object.fromEntries(openAlerts().filter((a) => !(a.snoozed > now())).map((a) => [keyOf(a), { at: now(), detail: reasonOf(a), opened: a.opened, quiet: true }]));
      known.off = known.off.filter((x) => x !== d.id);
      for (const [id, host] of Object.entries(known.on)) if (host === d.host && !col.notify.get(id)) delete known.on[id]; // this one takes its place
      known.on[d.id] = d.host;
      try {
        // First the file: with an old one, the next start would switch it off again.
        if (!save()) throw new HttpError(500, 'not_saved', 'Not switched on: the hub cannot write into its data folder. Its log says why.');
        transaction(() => {
          col.notify.update(d.id, { enabled: true, why: null });
          audit('owner', 'messages_on', say(d), ctx.ip);
        });
      } catch (e) {
        Object.assign(known, before);
        save();
        throw e;
      }
      const last = working.get(d.id)?.last;
      working.delete(d.id);
      const o = of(d);
      o.last = last ?? null;
      if (o.mailbox) o.mailbox.refused = 0; // the owner wants it to try anew
    }
    return { destination: view(d) };
  });

  route('POST', '/api/notify/:id/off', { auth: 'session', emptyOk: true }, (ctx) => {
    const { id } = ctx.params;
    if (Object.hasOwn(known.on, id) && !col.notify.get(id)?.enabled) { // the owner leaves it off, after an older copy or a restore
      if (!remember(id)) throw new HttpError(500, 'not_saved', 'The hub cannot write into its data folder. Its log says why.');
      if (!col.notify.get(id)) return { destination: null };
    }
    const d = get(ctx);
    if (d.enabled) {
      const kept = remember(d.id); // first, so that it is off whatever happens next
      try {
        transaction(() => {
          col.notify.update(d.id, { enabled: false, why: null });
          audit('owner', 'messages_off', say(d), ctx.ip);
        });
      } catch (error) {
        log.error('messages_off_not_saved', 'Messages were switched off, but the database could not be written.', { error });
        if (!kept) throw new HttpError(500, 'not_saved', 'It is off now, but the hub cannot write that down, so it could be on again after a restart. The log of the hub says why.');
      }
    }
    return { destination: view(d) };
  });

  route('DELETE', '/api/notify/:id', { auth: 'sudo', emptyOk: true }, (ctx) => {
    const d = get(ctx);
    remember(d.id);
    transaction(() => {
      col.notify.del(d.id);
      audit('owner', 'messages_removed', say(d), ctx.ip);
    });
    return { ok: true };
  });
}
