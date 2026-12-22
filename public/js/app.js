// SPDX-License-Identifier: AGPL-3.0-or-later
// Application shell and router.
import { h, clear, icon, logo, toast } from './dom.js';
import { api, session } from './api.js';
import { gateView } from './views/auth.js';
import { homeView } from './views/home.js';
import { newProjectView } from './views/newproject.js';
import { projectView } from './views/project.js';
import { securityView } from './views/security.js';
import { aiView, consentView } from './views/ai.js';

const root = document.getElementById('app');
let current = null; // { destroy? }
let projects = [];

async function loadState() {
  session.state = await api.get('/api/state');
  return session.state;
}

async function refreshProjects() {
  projects = (await api.get('/api/projects')).projects;
  drawProjectNav();
  return projects;
}

const NAV = [
  ['#/', 'grid', 'Overview'],
  ['#/new', 'plus', 'New project'],
  ['#/ai', 'spark', 'AI connection'],
  ['#/security', 'shield', 'Security'],
];
let navEl, projectNavEl, mainEl;

function drawProjectNav() {
  if (!projectNavEl) return;
  const here = location.hash;
  clear(projectNavEl).append(...projects.map((p) =>
    h('a', { href: `#/p/${p.id}`, class: here.startsWith(`#/p/${p.id}`) ? 'active' : '' },
      h('span.dot', { style: { color: p.sim ? 'var(--aqua)' : p.nodesOnline ? 'var(--accent)' : 'var(--faint)' } }), h('span.name', p.name))));
  for (const a of navEl.children) a.classList.toggle('active', a.getAttribute('href') === (here.split('?')[0] || '#/'));
}

function shell() {
  const st = session.state;
  navEl = h('nav.nav', { 'aria-label': 'Main' }, NAV.map(([href, ic, label]) => h('a', { href }, icon(ic), h('span.lbl', label))));
  projectNavEl = h('nav.nav.projects', { 'aria-label': 'Projects' });
  mainEl = h('main.main');
  const signOut = async () => {
    try {
      await api.post('/api/auth/logout');
    } catch {
      /* already signed out */
    }
    location.hash = '#/';
    await start();
  };
  return h('div.shell',
    h('aside.side',
      h('a.brand', { href: '#/', style: { color: 'inherit', 'text-decoration': 'none' } }, logo(), h('span', 'Enriched Gravity')),
      navEl,
      h('div.eyebrow', 'Projects'),
      projectNavEl,
      h('div.side-foot',
        h('div.who.col', { style: { gap: '4px' } },
          h('span.chip', { class: st.secure ? 'ok' : 'warn', title: st.secure ? 'Encrypted connection' : 'Loopback development mode: not encrypted' }, icon('lock', 13), st.secure ? 'HTTPS' : 'Local dev (HTTP)'),
          h('span.muted', `${st.username} · ${st.device.name}`)),
        h('button.btn.sm.ghost', { type: 'button', on: { click: signOut } }, icon('out', 15), 'Sign out'))),
    mainEl);
}

async function route() {
  if (!session.state?.authenticated) return;
  current?.destroy?.();
  current = null;
  const [, a, b, c] = (location.hash || '#/').replace(/\?.*$/, '').split('/');
  drawProjectNav();
  clear(mainEl);
  window.scrollTo(0, 0);
  try {
    if (!a) current = await homeView(mainEl, projects);
    else if (a === 'new') current = await newProjectView(mainEl);
    else if (a === 'p' && b) current = await projectView(mainEl, b, c || 'twin');
    else if (a === 'ai') current = await aiView(mainEl);
    else if (a === 'security') current = await securityView(mainEl);
    else location.hash = '#/';
  } catch (e) {
    if (e.code === 'unauthenticated') return;
    clear(mainEl).append(h('div.card', h('h2', 'Something went wrong'), h('p.muted.mt', e.status === 404 ? 'That page does not exist (it may have been deleted).' : e.message), h('a.btn.mt', { href: '#/' }, 'Back to overview')));
  }
}

export async function start() {
  current?.destroy?.();
  current = null;
  let st;
  try {
    st = await loadState();
  } catch (e) {
    clear(root).append(h('p.boot', e.message));
    return;
  }
  clear(root);
  if (!st.authenticated) {
    root.append(gateView(st, start));
    return;
  }
  // A Claude connector sends the owner here to approve access.
  if (location.pathname === '/oauth/authorize') {
    root.append(await consentView());
    return;
  }
  root.append(shell());
  await refreshProjects();
  await route();
}

window.addEventListener('hashchange', route);
window.addEventListener('eg:projects-changed', () => refreshProjects().catch(() => {}));
window.addEventListener('eg:signed-out', () => {
  toast('You were signed out.', 'bad');
  start();
});
start();
