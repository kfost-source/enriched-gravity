// SPDX-License-Identifier: AGPL-3.0-or-later
// Opening without the hub: starts the worker that keeps the app's files (sw.js), and keeps the
// last known readings on this device. What may be saved is listed in `pick`; nothing else is.
// The copy belongs to one sign-in and is erased with it.
import { api, session, remembered, answeredAt } from './api.js';
import { hubNow, setHubTime } from './dom.js';

/* ---------- the worker ---------- */

// The page's security policy allows one Trusted Types policy, this one, and its name can be used
// only once. It ignores what it is given, so it can never be made to load any other file.
const worker = window.trustedTypes?.createPolicy('eg-offline', { createScriptURL: () => '/sw.js' });
const mine = document.documentElement.dataset.shell; // the version of the app this page runs
let ready = false;

async function startWorker() {
  if (ready || !mine || !navigator.serviceWorker) return; // a page without a version keeps no copy
  try {
    await navigator.serviceWorker.register(worker ? worker.createScriptURL('') : '/sw.js');
    ready = !!(await navigator.serviceWorker.ready);
  } catch {
    /* this browser or address does not allow it: the app works as before, but only with the hub */
  }
}

/** Open the page again by itself, which must not count as someone using it. */
function reopen() {
  sessionStorage.setItem('eg-unattended', '1');
  location.reload();
}

// Another tab can switch the browser to a new version of the app. This page would then load the rest
// of its files from that version, so it opens again too: at once, or if something has been typed
// here, when the owner moves on to another screen.
let typed = false, outdated = false;
document.addEventListener('input', () => (typed = true), true);
window.addEventListener('hashchange', () => { typed = false; if (outdated) reopen(); }, true);
navigator.serviceWorker?.addEventListener('controllerchange', async () => {
  const kept = await caches.keys().catch(() => []);
  // (The files of this version may still be there: the browser says this before they are removed.)
  if (!mine || !kept.some((k) => k.startsWith('eg-app-') && k !== `eg-app-${mine}`)) return;
  outdated = true;
  if (!typed) reopen();
});
/** True if the hub has another version of the app and this page is about to reload into it. */
export async function updateApp(version) {
  const sw = navigator.serviceWorker;
  if (version === mine) sessionStorage.removeItem('eg-updated');
  const tried = sessionStorage.getItem('eg-updated');
  if (!version || !mine || version === mine || tried === version) return false;
  if (!sw?.controller) {
    // No worker behind this page (after a hard reload, or where none is allowed): simply open it again, once.
    if (tried === `${version} plain`) return false;
    sessionStorage.setItem('eg-updated', `${version} plain`);
    reopen();
    return true;
  }
  sessionStorage.setItem('eg-updated', version); // try once, so a failed update cannot reload for ever
  const changed = new Promise((r) => sw.addEventListener('controllerchange', () => r(true), { once: true }));
  let late = false;
  const swap = async () => {
    const reg = await sw.getRegistration();
    await reg.update();
    const next = reg.waiting || reg.installing;
    if (!next) return true; // another tab has already switched
    if (next.state === 'installing') await new Promise((r) => next.addEventListener('statechange', r, { once: true }));
    if (next.state === 'redundant') return false; // it could not be installed
    if (late) return false; // this page is in use by now; the new version waits for the next start
    next.postMessage('use-now');
    return changed;
  };
  const done = await Promise.race([swap().catch(() => false), new Promise((r) => { setTimeout(() => { late = true; r(false); }, 10_000); })]);
  if (done) reopen();
  else sessionStorage.removeItem('eg-updated'); // nothing was reloaded, so the next start may try again
  return done;
}

/* ---------- the last known readings ---------- */

const KEEP = 'eg-keep-readings'; // 'no' when the owner switched this off on this device
const PROJECT = ['id', 'name', 'tier', 'tierName', 'sim', 'nodes', 'nodesOnline', 'links', 'linksOnline'];
const CHANNEL = ['key', 'label', 'kind', 'type', 'unit', 'min', 'max', 'step', 'precision', 'widget', 'group', 'warnLow', 'warnHigh', 'warnAfterSec', 'labels'];
const some = (from, keys) => Object.fromEntries(keys.filter((k) => from[k] !== undefined).map((k) => [k, from[k]]));
/** Everything that is ever saved about a project. Not here: description, brief, settings, guide, controllers, plants. */
const pick = (p) => ({ ...some(p, PROJECT), scene: p.scene, channelDefs: p.channelDefs.map((c) => some(c, CHANNEL)), values: some(p.values, p.channelDefs.map((c) => c.key)) });

let signIn = null, idleMs = 0, endsAt = 0, lastUse = 0, timer = 0;
const live = new Map(); // project id -> { sim, values: { key: { v, t } } }, newer than the last full answer

function db() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('eg-offline', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kept');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
/** Run `fn(store, get)` in one transaction, so another tab can never act between its steps. */
async function inStore(fn) {
  const d = await db();
  try {
    return await new Promise((resolve, reject) => {
      const tx = d.transaction('kept', 'readwrite'), store = tx.objectStore('kept');
      let out;
      const get = (key, then) => { store.get(key).onsuccess = (e) => then(e.target.result); };
      tx.oncomplete = () => resolve(out);
      tx.onerror = tx.onabort = () => reject(tx.error);
      fn(store, get, (v) => (out = v));
    });
  } finally {
    d.close();
  }
}

export const keeping = () => localStorage.getItem(KEEP) !== 'no';
export async function setKeeping(on) {
  if (on) localStorage.removeItem(KEEP);
  else localStorage.setItem(KEEP, 'no');
  await (on ? save() : inStore((store) => store.delete('last')));
}

/** Newer readings than the last full answer, from the live stream. */
export function noteReadings(id, sim, values, times) {
  if (signIn) live.set(id, { sim, values: Object.fromEntries(Object.keys(values).map((k) => [k, { v: values[k], t: times[k] }])) });
}

export async function save() {
  if (!ready || !signIn || !keeping()) return;
  const id = signIn, now = Date.now(), list = remembered('/api/projects')?.projects || [];
  const projects = list.map((s) => {
    const p = remembered(`/api/projects/${s.id}`)?.project;
    if (!p) return null;
    const newer = live.get(s.id);
    // Readings of a simulation and of real hardware are never mixed, and the newest one of each counts.
    const values = {};
    for (const from of [p, newer]) if (from?.sim === s.sim) for (const [k, x] of Object.entries(from.values)) if (!(values[k]?.t > x.t)) values[k] = x;
    return pick({ ...p, ...some(s, PROJECT), values });
  }).filter(Boolean);
  const until = Math.min(lastUse + idleMs, endsAt);
  if (id !== signIn || until <= now) return;
  await inStore((store, get) => get('ended', (ended = []) => get('removed', (removed = 0) => {
    // Another tab may have ended this sign-in, or removed the copy since this one last heard from the hub.
    if (!ended.includes(id) && answeredAt() > removed) store.put({ signIn: id, saved: now, until, gap: hubNow() - now, projects }, 'last');
  }))).catch(() => {});
}

/** The saved copy, or null. One that has outlived its sign-in is erased, not shown. */
export async function savedCopy() {
  const now = Date.now();
  const last = await inStore((store, get, done) => get('last', (x) => {
    if (x && now < x.until && now > x.saved - 120_000) done(x);
    else store.delete('last');
  })).catch(() => null);
  if (!last) return null;
  setHubTime(now + last.gap);
  return last;
}

/** Remove the copy at the owner's wish. It is made again once the hub is back, unless keeping is off. */
export const removeCopy = () => inStore((store) => { store.delete('last'); store.put(Date.now(), 'removed'); }).catch(() => {});

const markEnded = (store, get, ...ids) => get('ended', (ended = []) => store.put([...new Set([...ended, ...ids.filter(Boolean)])].slice(-20), 'ended'));
/** Erase the copy, and stop any other tab from writing it back for a sign-in that has ended. */
export async function eraseCopy() {
  const id = signIn;
  signIn = null;
  clearInterval(timer);
  live.clear();
  await inStore((store, get) => {
    store.delete('last');
    get('owner', (owner) => markEnded(store, get, id, owner));
  }).catch(() => {});
}

/** The owner is signed in: keep a copy from now on. */
export async function keepCopy(st) {
  signIn = st.signIn;
  idleMs = st.idleMs;
  endsAt = Date.now() + (st.endsAt - hubNow());
  lastUse = Date.now() + (st.lastUse - hubNow());
  live.clear();
  // A browser has one sign-in at a time, so this one ends any other, also in tabs that do not know yet.
  await inStore((store, get) => get('owner', (owner) => get('last', (x) => {
    markEnded(store, get, ...[owner, x?.signIn].filter((other) => other !== st.signIn));
    store.put(st.signIn, 'owner');
    if (x && x.signIn !== st.signIn) store.delete('last');
  }))).catch(() => {});
  await startWorker();
  if (signIn !== st.signIn) return;
  clearInterval(timer);
  let turn = 0;
  const refresh = async () => {
    if (!ready || !keeping() || document.hidden) return;
    // Every few minutes, also ask for the projects that are not open.
    if (turn++ % 10 === 0) for (const p of remembered('/api/projects')?.projects || []) await api.get(`/api/projects/${p.id}`, { background: true }).catch(() => {});
    await save();
  };
  timer = setInterval(refresh, 30_000);
  refresh();
}
window.addEventListener('eg:used', () => (lastUse = Date.now()));
document.addEventListener('visibilitychange', () => { if (document.hidden && session.state?.authenticated) save(); });
