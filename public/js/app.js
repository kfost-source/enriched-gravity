// SPDX-License-Identifier: AGPL-3.0-or-later
// Application shell and router.
import { h, clear, icon, toast, errorState, busy } from './dom.js';
import { api, session, forgetAll, setUnattended } from './api.js';
import { updateApp, savedCopy, eraseCopy, keepCopy } from './offline.js';
import { homeView } from './views/home.js';
import { alertsView, needsAttention, words } from './views/alerts.js';
import { projectView } from './views/project.js';

// Screens that are not needed for the first view are loaded when opened, or once the app is idle.
const later = {
  auth: () => import('./views/auth.js'),
  offline: () => import('./views/offline.js'),
  newproject: () => import('./views/newproject.js'),
  security: () => import('./views/security.js'),
  ai: () => import('./views/ai.js'),
  twin3d: () => import('./twin3d.js'),
};

const root = document.getElementById('app');
let current = null; // { key, destroy?, setTab?, onProjects? }
let visit = 0; // counts navigations, so a slow screen cannot appear over a newer one
let run = 0; // counts (re)starts, for the same reason
let projects = [];

async function refreshProjects(background = false) {
  const mine = run;
  const list = (await api.get('/api/projects', { background })).projects;
  if (mine !== run) return projects;
  projects = list;
  drawProjectNav();
  current?.onProjects?.(projects);
  return projects;
}

/* ---------- alerts: the mark on every page, and a notice when a new one arrives ---------- */

let alerts = null, told = new Set();
const flagText = h('span'), flagEl = h('a.alert-flag.hidden', { href: '#/alerts' }, icon('alert', 15), flagText);
async function refreshAlerts(background = false) {
  const mine = run;
  let open;
  try {
    open = (await api.get('/api/alerts', { background })).open;
  } catch (e) {
    if (mine === run) current?.onAlerts?.(alerts, e.code === 'offline');
    throw e;
  }
  if (mine !== run) return;
  const waiting = open.filter(needsAttention);
  flagText.textContent = `${waiting.length} alert${waiting.length === 1 ? '' : 's'}`;
  flagEl.classList.toggle('hidden', !waiting.length);
  // Those that were already there when the app opened are in the mark; only new ones speak up.
  if (alerts) for (const a of waiting) if (!told.has(a.id) && current?.key !== 'alerts') toast(`${a.projectName}: ${words(a)[0]}`, 'bad');
  told = new Set(open.map((a) => a.id));
  alerts = open;
  current?.onAlerts?.(open);
}

const NAV = [
  ['#/', 'grid', 'Overview'],
  ['#/alerts', 'alert', 'Alerts'],
  ['#/new', 'plus', 'New project'],
  ['#/ai', 'spark', ['AI', h('span.wide', ' connection')]], // short on a phone
  ['#/security', 'shield', 'Security'],
];
let navEl, projectNavEl, mainEl;

function drawProjectNav() {
  if (!projectNavEl) return;
  const here = location.hash.split('?')[0] || '#/';
  const mark = (a, on) => { a.classList.toggle('active', on); if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); };
  const sig = JSON.stringify(projects.map((p) => [p.id, p.name, p.sim, !!p.nodesOnline]));
  if (projectNavEl.dataset.sig !== sig) {
    projectNavEl.dataset.sig = sig;
    clear(projectNavEl).append(...projects.map((p) => h('a', { href: `#/p/${p.id}` },
      h('span.dot', { style: { color: p.sim ? 'var(--aqua)' : p.nodesOnline ? 'var(--accent)' : 'var(--faint)' } }), h('span.name', p.name))));
  }
  for (const a of projectNavEl.children) mark(a, here === a.hash || here.startsWith(`${a.hash}/`));
  for (const a of navEl.children) mark(a, a.getAttribute('href') === here);
}

const THEMES = { auto: ['auto', 'Colours: same as this device'], light: ['sun', 'Colours: light'], dark: ['moon', 'Colours: dark'] };
function themeButton() {
  const b = h('button.btn.sm.ghost', { type: 'button', on: { click: () => { const k = Object.keys(THEMES); window.egTheme.set(k[(k.indexOf(window.egTheme.get()) + 1) % k.length]); draw(); } } });
  const draw = () => {
    const [ic, label] = THEMES[window.egTheme.get()] || THEMES.auto;
    clear(b).append(icon(ic, 16));
    b.setAttribute('aria-label', `${label}. Press to change.`);
    b.title = label;
  };
  draw();
  return b;
}

function shell() {
  const st = session.state;
  navEl = h('nav.nav.primary', { 'aria-label': 'Main' }, NAV.map(([href, ic, label]) => h('a', { href }, icon(ic), h('span.lbl', label))));
  projectNavEl = h('nav.nav.projects', { 'aria-label': 'Projects' });
  mainEl = h('main.main');
  const signOut = busy(async () => {
    await eraseCopy(); // first, so the readings leave this device even if the hub cannot be told
    try {
      await api.post('/api/auth/logout');
    } catch (e) {
      // Saying "signed out" while the hub still holds the sign-in would be wrong.
      if (e.code !== 'unauthenticated') return toast(e.code === 'offline' ? 'The readings saved on this device were removed, but the hub cannot be reached, so it still counts you as signed in. Sign out again when it is back.' : e.message, 'bad');
    }
    history.replaceState(null, '', '#/');
    await start();
  });
  return h('div.shell',
    h('aside.side',
      h('a.brand', { href: '#/' }, 'Enriched Gravity'),
      flagEl,
      navEl,
      h('div.eyebrow', 'Projects'),
      projectNavEl,
      h('div.side-foot',
        h('div.who.col', { style: { gap: '4px' } },
          h('span.chip', { class: st.secure ? 'ok' : 'warn', title: st.secure ? 'Encrypted connection' : 'Only reachable from this computer. Not encrypted.' }, icon('lock', 13), st.secure ? 'Encrypted (HTTPS)' : 'This computer only (HTTP)'),
          h('span.muted', `${st.username} · ${st.device.name}`)),
        h('div.row', themeButton(), h('button.btn.sm.ghost', { type: 'button', on: { click: signOut } }, icon('out', 15), 'Sign out')))),
    mainEl);
}

function leave() {
  current?.destroy?.();
  current = null;
}

async function route() {
  if (!session.state?.authenticated || !mainEl?.isConnected) return;
  const [, a, b, c, d] = (location.hash || '#/').replace(/\?.*$/, '').split('/');
  if (a === 'p' && c === 'plants' && d === 'history') return location.replace(`#/p/${b}/history`); // its address until it got a tab of its own
  drawProjectNav();
  // Another tab of the open project: swap the tab, keep the live connection.
  if (a === 'p' && b && current?.key === `p/${b}`) return current.setTab(c || 'twin');

  const mine = ++visit;
  leave();
  const page = h('div');
  clear(mainEl).append(page);
  window.scrollTo(0, 0);
  const open = async (load, name) => {
    const view = await load();
    return mine === visit ? view[name](page) : null;
  };
  try {
    let next = null;
    if (!a) next = homeView(page, projects);
    else if (a === 'p' && b) next = projectView(page, b, c || 'twin', projects.find((p) => p.id === b));
    else if (a === 'alerts') { next = alertsView(page, refreshAlerts); next.onAlerts(alerts); refreshAlerts().catch(() => {}); }
    else if (a === 'new') next = await open(later.newproject, 'newProjectView');
    else if (a === 'ai') next = await open(later.ai, 'aiView');
    else if (a === 'security') next = await open(later.security, 'securityView');
    else location.hash = '#/';
    if (mine !== visit) return next?.destroy?.();
    current = next;
  } catch (e) {
    if (mine !== visit || e.code === 'unauthenticated') return;
    clear(page).append(h('div.card', errorState(e, route)));
  }
}

let away = null; // the screen shown while the hub cannot be reached

/** The hub did not answer when the app opened: show what was last known, if anything is saved. */
async function openOffline(mine, e) {
  const copy = e.code === 'offline' && location.pathname === '/' ? await savedCopy() : null;
  const { offlineView } = copy ? await later.offline() : {};
  if (mine !== run) return;
  if (!copy) return clear(root).append(h('div.boot-error', errorState(e, () => start())));
  away = offlineView(root, copy, async (byHand) => {
    try {
      await api.get('/api/state', { background: !byHand });
    } catch (err) {
      if (err.code === 'offline') return false;
    }
    if (mine === run) start(!byHand);
    return true;
  });
}

/** `background`: nobody asked for this, so it must not count as use of the sign-in. */
export async function start(background = false) {
  if (background) setUnattended();
  const mine = ++run;
  visit++;
  leave();
  away?.destroy();
  away = null;
  let st;
  try {
    st = await api.get('/api/state', { background });
  } catch (e) {
    if (mine === run) await openOffline(mine, e);
    return;
  }
  if (mine !== run) return;
  session.state = st;
  if (!st.authenticated) await eraseCopy();
  if (await updateApp(st.shell)) return; // reloading into the hub's version of the app
  if (mine !== run) return;
  forgetAll();
  projects = [];
  alerts = null;
  flagEl.classList.add('hidden');
  try {
    if (!st.authenticated) {
      const { gateView } = await later.auth();
      if (mine === run) clear(root).append(gateView(st, () => start()));
      return;
    }
    // Claude or ChatGPT sends the owner here to approve access.
    if (location.pathname === '/oauth/authorize') {
      const { consentView } = await later.ai();
      const view = await consentView();
      if (mine === run) clear(root).append(view);
      return;
    }
  } catch (e) {
    if (mine === run) clear(root).append(h('div.boot-error', errorState(e, () => start())));
    return;
  }
  clear(root).append(shell());
  // The project list and the open screen load side by side.
  const listed = refreshProjects();
  refreshAlerts(true).catch(() => {});
  if (/^#\/p\//.test(location.hash)) {
    route();
    listed.catch(() => {});
  } else {
    clear(mainEl).append(h('div.boot', { role: 'status' }, 'Loading'));
    try {
      await listed;
    } catch (e) {
      if (mine === run && e.code !== 'unauthenticated') clear(mainEl).append(h('div.card', errorState(e, () => start())));
      return;
    }
    if (mine === run) route();
  }
  const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 1500));
  idle(() => {
    if (mine === run) listed.then(() => keepCopy(st)).catch(() => {});
    for (const k of ['twin3d', 'newproject', 'ai', 'security']) later[k]().catch(() => {});
  });
}

window.addEventListener('hashchange', route);
window.addEventListener('eg:projects-changed', () => refreshProjects().catch(() => {}));
window.addEventListener('eg:alerts', () => refreshAlerts(true).catch(() => {}));
window.addEventListener('eg:signed-out', async () => {
  toast('You were signed out.', 'bad');
  await eraseCopy();
  start();
});
// Keep project status (online, offline, updated) current without a reload.
setInterval(() => { if (session.state?.authenticated && !document.hidden && projectNavEl?.isConnected) { refreshProjects(true).catch(() => {}); refreshAlerts(true).catch(() => {}); } }, 15_000);
start();
