// SPDX-License-Identifier: AGPL-3.0-or-later
// Overview: every project at a glance, the "+" widget, and the AI connection card.
import { h, clear, icon, ago, busy, toast, dateTime } from '../dom.js';
import { api, session, remembered, hubLost } from '../api.js';
import { connected } from '../connected.js';
import { needsAttention } from './alerts.js';
import { isQuiet, waits } from '../alert-words.js';
import { TAGLINE, MACHINE } from '../catalog.js';

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const MANY = 7; // from so many projects on, there is a field to find one
/** "Cafe" finds "Café", too. */
const plain = (text) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** What is open in a project, as on the Alerts page: { fresh: what counts in the menu, seen: acknowledged or snoozed }. */
const openIn = (p, open) => {
  const mine = open.filter((a) => a.project === p.id && !isQuiet(a) && (!a.simulated || waits(a))), fresh = mine.filter(needsAttention).length;
  return { fresh, seen: mine.length - fresh };
};

function projectCard(p, alerts) {
  const { all, online } = connected(p);
  const source = p.archived ? h('span.chip', 'Archived') : p.sim
    ? online ? h('span.chip.warn', h('span.dot'), 'Simulation, real readings ignored') : h('span.chip.aqua', h('span.dot'), 'Simulation')
    : hubLost()
      ? h('span.chip.warn', h('span.dot'), 'Hardware not known')
    : online
      ? h('span.chip.ok', h('span.dot.pulse'), `Live · ${online} of ${all} online`)
      : h('span.chip.warn', h('span.dot'), !all ? 'No hardware yet' : p.heard ? h('span', { title: dateTime(p.heard) }, `Offline, last heard ${ago(p.heard)}`) : 'Hardware never heard from');
  const pct = p.guideSteps ? Math.round((p.guideDone / p.guideSteps) * 100) : 0;
  return h('a.card.pcard', { href: `#/p/${p.id}` },
    h('div.row.between', h('span.eyebrow', p.tierName), icon('arrow', 16)),
    h('div', h('h2', p.name), p.description ? h('p.desc', { style: { 'margin-top': '6px' } }, p.description) : null),
    h('div.row.wrap', source, alerts.fresh ? h('span.chip.bad', icon('alarm', 13), count(alerts.fresh, 'alert')) : null, alerts.seen ? h('span.chip', icon('alarm', 13), `${count(alerts.seen, 'alert')} seen`) : null, h('span.chip', count(p.channels, 'channel')), h('span.chip', `${count(p.objects, 'part')} in twin`)),
    h('div', { style: { 'margin-top': 'auto' } },
      h('div.row.between.small.muted', h('span', p.guideSteps ? `Build guide: ${p.guideDone} of ${p.guideSteps} steps` : 'No build guide yet'), h('span', `Design changed ${ago(p.updated)}`)),
      h('div.progress', { style: { 'margin-top': '7px' } }, h('i', { style: { width: `${pct}%` } }))));
}

export function homeView(main, projects) {
  let alive = true;
  const stat = (label, ic) => {
    const value = h('span', '–'), unit = h('small');
    return { el: h('div.card.flat.stat', h('span.round', icon(ic, 20)), h('div.grow', h('span.label', label), h('div.value', value, unit))), set(v, u = '') { value.textContent = String(v); unit.textContent = u; } };
  };
  const st = { projects: stat('Projects', 'cube'), nodes: stat('Equipment online', 'chip'), sim: stat('In simulation', 'wave'), ai: stat('AI connections', 'spark') };
  const figures = h('section.stats', Object.values(st).map((x) => x.el)), title = h('h2', 'Projects');
  const grid = h('section.grid.mt'), kept = h('section.grid.mt');
  const find = h('input.input.page-find', { type: 'search', placeholder: 'Find a project', 'aria-label': 'Find a project', on: { input: () => draw(all) } }), none = h('p.muted.mt.hidden', { role: 'status' }, 'No project has this in its name or description.');
  const archiveTitle = h('summary'), archive = h('details.data.mt.hidden', archiveTitle, kept);
  let alerts = [], all = projects;
  const addTitle = h('h3'), addText = h('p.small', { style: { 'margin-top': '4px' } });
  const add = h('a.card.pcard.add', { href: '#/new' },
    h('span.plus', icon('plus', 26)), h('div', addTitle, addText));
  const machine = h('button.card.pcard.ready', { type: 'button', on: { click: busy(openMachine) } },
    h('span.eyebrow', 'Ready to open'), h('div', h('h2', MACHINE.name), h('p.desc', { style: { 'margin-top': '6px' } }, `${MACHINE.description} Detailed 3D model, live flow and build guide.`)), h('span.open', 'Open', icon('arrow', 16)));
  async function openMachine() {
    try {
      const { project } = await api.post('/api/projects', { ...MACHINE, tier: 3, start: 'ndm-v3' });
      window.dispatchEvent(new Event('eg:projects-changed'));
      location.hash = `#/p/${project.id}/dashboard`;
    } catch (e) {
      toast(e.message, 'bad');
    }
  }
  // Once a month at most, and not an alert: nothing is wrong yet.
  const remind = h('div.notice.wraps.hidden', { role: 'status' });
  const askBackup = ({ last, due }) => {
    remind.classList.toggle('hidden', !due);
    if (due) clear(remind).append(icon('save'), h('div.grow', h('b', last ? `The last backup was made ${ago(last)}. ` : 'There is no backup of this hub yet. '), 'If its disk fails, everything on it is lost.'),
      h('div.row', h('a.btn.sm', { href: '#/security/backups' }, 'Make a backup'), h('button.btn.sm', { type: 'button', on: { click: busy(later) } }, 'Ask again in a month')));
  };
  async function later() {
    try {
      await api.post('/api/backups/later');
      remind.classList.add('hidden');
    } catch (e) {
      toast(e.message, 'bad');
    }
  }
  const cards = new Map(); // id -> { sig, el }

  /** Only cards whose content changed are replaced; the rest stay as they are. */
  function draw(every) {
    all = every;
    const list = every.filter((p) => !p.archived), old = every.filter((p) => p.archived), words = plain(find.value.trim());
    const fits = (p) => !words || plain(`${p.name} ${p.description ?? ''}`).includes(words);
    const nodes = list.reduce((n, p) => n + connected(p).all, 0);
    figures.classList.toggle('hidden', !list.length); // four zeros tell nothing
    st.projects.set(list.length);
    if (hubLost() && nodes) st.nodes.set('–', 'not known');
    else st.nodes.set(list.reduce((n, p) => n + connected(p).online, 0), nodes ? `of ${nodes}` : '');
    st.sim.set(list.filter((p) => p.sim).length);
    machine.classList.toggle('hidden', list.some((p) => p.name === MACHINE.name));
    addTitle.textContent = list.length ? 'New project' : 'Start here: create a project';
    addText.textContent = list.length ? 'From one valve on a tank to an off-grid home.' : 'Give it a name, then connect your equipment to it. Equipment, dashboards and schedules each belong to a project.';
    const cardOf = (p) => {
      const mine = openIn(p, hubLost() || p.archived ? [] : alerts), sig = JSON.stringify([p, ago(p.updated), p.heard && ago(p.heard), hubLost(), mine]), old = cards.get(p.id);
      if (old?.sig === sig) return old.el;
      const el = projectCard(p, mine);
      if (old) {
        const had = document.activeElement === old.el;
        old.el.replaceWith(el);
        if (had) el.focus();
      }
      cards.set(p.id, { sig, el });
      return el;
    };
    for (const id of [...cards.keys()]) if (!every.some((p) => p.id === id)) { cards.get(id).el.remove(); cards.delete(id); }
    /** In this order, and nothing else. What stays is not touched, so that it keeps the focus. */
    const place = (into, order) => {
      for (const el of [...into.children]) if (!order.includes(el)) el.remove();
      order.forEach((el, i) => { if (into.children[i] !== el) into.insertBefore(el, into.children[i] || null); });
    };
    const found = list.filter(fits).map(cardOf), foundOld = old.filter(fits).map(cardOf);
    place(grid, words ? found : [...found, ...(list.length ? [machine, add] : [add, machine])]);
    place(kept, foundOld);
    find.classList.toggle('hidden', every.length < MANY && !words);
    none.classList.toggle('hidden', !words || found.length + foundOld.length > 0);
    archive.classList.toggle('hidden', !foundOld.length);
    archiveTitle.textContent = `Archived (${foundOld.length})`;
    if (words && foundOld.length) archive.open = true;
  }

  const aiText = h('p.muted', { style: { 'margin-top': '6px', 'max-width': '62em' } });
  const aiLink = h('a.btn', { href: '#/ai' });
  function drawAi(conn) {
    const n = conn?.tokens.length;
    st.ai.set(conn ? n : '–');
    aiText.textContent = n
      ? `${count(n, 'connection')} can reach your projects. Your AI reads the brief, models the digital twin and writes the build guide. Everything it sends is checked data, never code.`
      : 'Connect the AI you already use to brainstorm, model your system as a live digital twin and get a step-by-step hardware guide. You choose exactly what it may read, design or control.';
    clear(aiLink).append(icon('spark', 16), n ? 'Manage connections' : 'Connect your AI');
  }

  main.append(
    h('header.page-head', h('div', h('span.crumb', `Signed in as ${session.state.username}`), h('h1', 'Overview'), h('p', TAGLINE)),
      h('a.btn.primary', { href: '#/new' }, icon('plus', 16), 'New project')),
    remind,
    figures,
    h('div.row.between.wrap.mt-lg', title, find),
    none,
    grid,
    archive,
    h('section.card.mt-lg',
      h('div.row.between.wrap.top',
        h('div.grow', h('span.eyebrow', 'AI connection'), h('h2', { style: { 'margin-top': '6px' } }, 'Work with Claude or ChatGPT'), aiText), aiLink)));
  draw(projects);
  drawAi(remembered('/api/ai/connections'));
  api.get('/api/backups', { background: true }).then((b) => alive && askBackup(b)).catch(() => {});
  api.get('/api/ai/connections').then((c) => alive && drawAi(c)).catch(() => {});
  return { key: 'home', onProjects: draw, onAlerts: (open) => { if (open) { alerts = open; draw(all); } }, destroy: () => (alive = false) };
}
