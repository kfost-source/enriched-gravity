// SPDX-License-Identifier: AGPL-3.0-or-later
// Application shell and router.
import { h, clear, icon, toast, errorState, busy, skipTo } from './dom.js';
import { api, session, forgetAll, setUnattended, hubLost } from './api.js';
import { tellRecovery, tellRestored } from './restored.js';
import { updateApp, savedCopy, eraseCopy, keepCopy } from './offline.js';
import { connected } from './connected.js';
import { homeView } from './views/home.js';
import { alertsView, needsAttention, words } from './views/alerts.js';
import { projectView, tabName } from './views/project.js';
import { brand, menuButton } from './popup.js';

// Screens that are not needed for the first view are loaded when opened, or once the app is idle.
const later = {
  auth: () => import('./views/auth.js'),
  offline: () => import('./views/offline.js'),
  newproject: () => import('./views/newproject.js'),
  security: () => import('./views/security.js'),
  ai: () => import('./views/ai.js'),
  settings: () => import('./views/settings.js'),
  online: () => import('./views/online.js'),
  twin3d: () => import('./twin3d.js'),
};

const root = document.getElementById('app');
let current = null; // { key, destroy?, setTab?, onProjects? }
let visit = 0; // counts navigations, so a slow screen cannot appear over a newer one
let run = 0; // counts (re)starts, for the same reason
let projects = [];

// Open projects and the Alerts page say this themselves, with the time of what they show.
const linkBar = h('div.notice.warn.hub-lost.hidden', { role: 'status', style: { 'margin-bottom': '14px' } });
function drawLink() {
  const say = hubLost() && !/^#\/(p\/|alerts)/.test(location.hash);
  if (say === linkBar.classList.contains('hidden')) clear(linkBar).append(...(say ? [icon('offline'), h('div', h('b', 'Connection to the hub lost. '), 'This page may be out of date. Reconnecting automatically.')] : []));
  linkBar.classList.toggle('hidden', !say);
}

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
// Always in the menu, also on a phone. While something needs attention it says how much, and stands out.
const flagText = h('span.lbl', 'Alerts'), flagCount = h('span.count', { 'aria-hidden': 'true' });
const flagEl = h('a.alert-flag', { href: '#/alerts', 'data-tip': 'What needs attention now, and what did before.' }, icon('alarm', 20), flagText, flagCount);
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
  flagText.textContent = waiting.length ? `${waiting.length} alert${waiting.length === 1 ? '' : 's'}` : 'Alerts';
  flagCount.textContent = waiting.length || '';
  flagEl.classList.toggle('on', !!waiting.length);
  // Those that were already there when the app opened are in the mark; only new ones speak up.
  if (alerts) for (const a of waiting) if (!told.has(a.id) && current?.key !== 'alerts') toast(`${a.projectName}: ${words(a)[0]}`, 'bad');
  told = new Set(open.map((a) => a.id));
  alerts = open;
  current?.onAlerts?.(open);
}

const NAV = [
  ['#/', 'home', 'Overview', 'All your projects and how they are doing.'],
  ['#/new', 'add', 'New project', 'Describe a new system and set it up.'],
  ['#/ai', 'agent', 'AI connection', 'Connect Claude or ChatGPT, and choose what each may do.'],
  ['#/security', 'guard', 'Security', 'Trusted devices, sign-ins, backups and the log of changes.'],
  ['#/settings', 'gear', 'Settings', 'Dark or light colors, and where this menu is.'],
];
const projectsTitle = h('div.eyebrow', 'Projects'); // only over a list
let navEl, projectNavEl, mainEl, shownTab = null;

const APP = document.title;
const spoken = h('p.sr-only', { role: 'status' });
let spokenFor = null; // the address whose page was named last
/** The window is named after the page, and a screen reader is told when another page has opened. */
function nameWindow() {
  const [, a, b, c] = (location.hash || '#/').replace(/\?.*$/, '').split('/');
  const project = a === 'p' && projects.find((p) => p.id === b);
  const page = project ? `${tabName(c || (project.objects ? 'twin' : 'dashboard'))}, ${project.name}` : a === 'p' ? 'Project' : a === 'online' ? 'Going online' : a === 'alerts' ? 'Alerts' : (NAV.find(([href]) => href === `#/${a ?? ''}`) ?? NAV[0])[2];
  const title = `${page} · ${APP}`;
  if (document.title !== title) spoken.textContent = ''; // never an old name
  document.title = title;
  if (a === 'p' && !project) return; // its name is on the way
  if (spokenFor !== null && spokenFor !== location.hash) spoken.textContent = page; // not for the first one, nor for a new name
  spokenFor = location.hash;
}

function drawProjectNav() {
  if (!projectNavEl) return;
  const active = projects.filter((p) => !p.archived);
  projectsTitle.classList.toggle('hidden', !active.length);
  const here = location.hash.split('?')[0] || '#/';
  const mark = (a, on) => { a.classList.toggle('active', on); if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); };
  const sig = JSON.stringify(active.map((p) => [p.id, p.name, p.sim, !!connected(p).online]).concat(hubLost()));
  if (projectNavEl.dataset.sig !== sig) {
    projectNavEl.dataset.sig = sig;
    clear(projectNavEl).append(...active.map((p) => h('a', { href: `#/p/${p.id}`, 'data-tip': `Open ${p.name}. ${p.sim ? 'It runs in simulation.' : hubLost() ? 'The hub cannot be reached, so the state of its hardware is not known.' : connected(p).online ? 'Its hardware is online.' : 'Its hardware is offline.'}` },
      icon('cube', 18), h('span.dot', { style: { color: p.sim ? 'var(--muted)' : connected(p).online && !hubLost() ? 'var(--good)' : 'var(--faint)' } }), h('span.name', p.name))));
  }
  document.documentElement.style.setProperty('--tabs', NAV.length + active.length); // for tabs of equal width
  for (const a of projectNavEl.children) mark(a, here === a.hash || here.startsWith(`${a.hash}/`));
  mark(flagEl, here === '#/alerts');
  for (const a of navEl.children) mark(a, a.getAttribute('href') === (here.startsWith('#/online') ? '#/ai' : here.split('/', 2).join('/'))); // going online is opened from there
  // With tabs on top, many projects do not fit: keep the open one in sight.
  const open = projectNavEl.querySelector('.active');
  if (open && projectNavEl.scrollWidth > projectNavEl.clientWidth && open !== shownTab) projectNavEl.scrollLeft = open.offsetLeft - projectNavEl.offsetLeft - Math.min(40, (projectNavEl.clientWidth - open.offsetWidth) / 2);
  shownTab = open;
  nameWindow();
}

function shell() {
  const st = session.state;
  navEl = h('nav.nav.primary', { 'aria-label': 'Main' }, NAV.map(([href, ic, label, tip]) => h('a', { href, 'data-tip': tip, 'data-name': label }, icon(ic, 20), h('span.lbl', label))));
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
  return h('div.shell', skipTo(mainEl),
    h('aside.side',
      brand(),
      navEl,
      h('nav.nav.alerts', { 'aria-label': 'Alerts' }, flagEl),
      projectsTitle,
      projectNavEl,
      h('div.side-foot',
        h('div.who.col', { style: { gap: '4px' } },
          h('span.chip', { class: st.secure ? 'ok' : '', 'data-tip': `${st.secure ? 'The connection to the hub is encrypted.' : 'This page goes to the hub on the same computer, over no network, so it needs no encryption.'} Signed in as ${st.username} on ${st.device.name}.` }, icon('lock', 13), h('span.lbl', st.secure ? 'Encrypted (HTTPS)' : 'On this computer (HTTP)')),
          h('span.muted.lbl', `${st.username} · ${st.device.name}`)),
        h('div.row', menuButton(), h('button.btn.sm.ghost', { type: 'button', 'aria-label': 'Sign out', 'data-tip': 'Sign out on this device.', on: { click: signOut } }, icon('out', 15), h('span.lbl', 'Sign out'))))),
    mainEl, spoken);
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
  if (a === 'p' && b && current?.key === `p/${b}`) return current.setTab(c);

  const mine = ++visit;
  leave();
  const page = h('div');
  clear(mainEl).append(linkBar, page);
  drawLink();
  window.scrollTo(0, 0);
  const open = async (load, name, ...more) => {
    const view = await load();
    return mine === visit ? view[name](page, ...more) : null;
  };
  try {
    let next = null;
    if (!a) { next = homeView(page, projects); next.onAlerts(alerts); }
    else if (a === 'p' && b) next = projectView(page, b, c, projects.find((p) => p.id === b));
    else if (a === 'alerts') { next = alertsView(page, refreshAlerts); next.onAlerts(alerts); refreshAlerts().catch(() => {}); }
    else if (a === 'new') next = await open(later.newproject, 'newProjectView');
    else if (a === 'ai') next = await open(later.ai, 'aiView');
    else if (a === 'online') next = await open(later.online, 'onlineView', b);
    else if (a === 'security') next = await open(later.security, 'securityView');
    else if (a === 'settings') next = await open(later.settings, 'settingsView');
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
  document.title = `Not connected · ${APP}`;
  if (!copy) return clear(root).append(h('main.boot-error', errorState(e, () => start())));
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
  document.title = APP;
  spoken.textContent = '';
  spokenFor = null;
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
  flagEl.classList.remove('on');
  flagText.textContent = 'Alerts';
  try {
    if (!st.authenticated) {
      const { gateView } = await later.auth();
      if (mine !== run) return;
      document.title = `Sign in · ${APP}`;
      clear(root).append(gateView(st, (r) => start().then(() => tellRecovery(r))));
      return;
    }
    // Claude or ChatGPT sends the owner here to approve access.
    if (location.pathname === '/oauth/authorize') {
      const { consentView } = await later.ai();
      const view = await consentView();
      if (mine !== run) return;
      document.title = `Approve access · ${APP}`;
      clear(root).append(view);
      return;
    }
  } catch (e) {
    if (mine === run) clear(root).append(h('main.boot-error', errorState(e, () => start())));
    return;
  }
  clear(root).append(shell());
  // The project list and the open screen load side by side.
  const listed = refreshProjects();
  refreshAlerts(true).catch(() => {});
  tellRestored().catch(() => {});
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
    for (const k of ['twin3d', 'newproject', 'ai', 'security', 'settings']) later[k]().catch(() => {});
  });
}

window.addEventListener('hashchange', route);
window.addEventListener('eg:projects-changed', () => refreshProjects().catch(() => {}));
window.addEventListener('eg:menu', () => { shownTab = null; if (projectNavEl?.isConnected) drawProjectNav(); });
window.addEventListener('eg:alerts', () => refreshAlerts(true).catch(() => {}));
window.addEventListener('eg:link', () => {
  if (!projectNavEl?.isConnected) return;
  drawLink();
  drawProjectNav();
  current?.onProjects?.(projects);
  if (hubLost()) again();
  else refreshProjects(true).catch(() => {});
});
/** Ask a hub that went away more often, until it answers. */
let asking = 0;
function again() {
  clearTimeout(asking);
  asking = setTimeout(() => { if (hubLost() && projectNavEl?.isConnected) refreshProjects(true).catch(() => {}).finally(again); }, 3000);
}
let leaving = false;
window.addEventListener('eg:signed-out', async () => {
  if (leaving) return; // several requests may find out at once
  leaving = true;
  toast('You were signed out.', 'bad');
  try {
    await eraseCopy();
  } finally {
    leaving = false;
    start();
  }
});
// Keep project status (online, offline, updated) current without a reload.
setInterval(() => { if (session.state?.authenticated && !document.hidden && projectNavEl?.isConnected) { refreshProjects(true).catch(() => {}); refreshAlerts(true).catch(() => {}); } }, 15_000);
start();
