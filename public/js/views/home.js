// SPDX-License-Identifier: AGPL-3.0-or-later
// Overview: every project at a glance, the "+" widget, and the AI connection card.
import { h, clear, icon, ago } from '../dom.js';
import { api, session, remembered } from '../api.js';
import { TAGLINE } from '../catalog.js';

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function tierBar(tier) {
  return h('span.tierbar', { title: `Scale ${tier} of 6` }, [1, 2, 3, 4, 5, 6].map((i) => h('i', { class: i <= tier ? 'on' : '' })));
}

function projectCard(p) {
  const source = p.sim
    ? h('span.chip.aqua', h('span.dot'), 'Simulation')
    : p.nodesOnline
      ? h('span.chip.ok', h('span.dot.pulse'), `Live · ${p.nodesOnline} of ${p.nodes} controllers online`)
      : h('span.chip.warn', h('span.dot'), p.nodes ? 'Hardware offline' : 'No hardware yet');
  const pct = p.guideSteps ? Math.round((p.guideDone / p.guideSteps) * 100) : 0;
  return h('a.card.pcard', { href: `#/p/${p.id}` },
    h('div.row.between', h('span.eyebrow', p.tierName), tierBar(p.tier)),
    h('div', h('h2', p.name), p.description ? h('p.desc', { style: { 'margin-top': '6px' } }, p.description) : null),
    h('div.row.wrap', source, h('span.chip', count(p.channels, 'channel')), h('span.chip', `${count(p.objects, 'part')} in twin`)),
    h('div', { style: { 'margin-top': 'auto' } },
      h('div.row.between.small.muted', h('span', p.guideSteps ? `Build guide: ${p.guideDone} of ${p.guideSteps} steps` : 'No build guide yet'), h('span', `Updated ${ago(p.updated)}`)),
      h('div.progress', { style: { 'margin-top': '7px' } }, h('i', { style: { width: `${pct}%` } }))));
}

export function homeView(main, projects) {
  let alive = true;
  const stat = (label) => {
    const value = h('span', '–'), unit = h('small');
    return { el: h('div.card.flat.stat', h('span.eyebrow', label), h('div.value', value, unit)), set(v, u = '') { value.textContent = String(v); unit.textContent = u; } };
  };
  const st = { projects: stat('Projects'), nodes: stat('Controllers online'), sim: stat('In simulation'), ai: stat('AI connections') };
  const grid = h('section.grid.mt');
  const addTitle = h('h3');
  const add = h('a.card.pcard.add', { href: '#/new' },
    h('span.plus', icon('plus', 26)), h('div', addTitle, h('p.small', { style: { 'margin-top': '4px' } }, 'From one valve on a tank to an off-grid tiny house.')));
  const cards = new Map(); // id -> { sig, el }

  /** Only cards whose content changed are replaced; the rest stay as they are. */
  function draw(list) {
    const nodes = list.reduce((n, p) => n + p.nodes, 0);
    st.projects.set(list.length);
    st.nodes.set(list.reduce((n, p) => n + p.nodesOnline, 0), nodes ? `of ${nodes}` : '');
    st.sim.set(list.filter((p) => p.sim).length);
    addTitle.textContent = list.length ? 'New project' : 'Create your first project';
    const order = list.map((p) => {
      const sig = JSON.stringify([p, ago(p.updated)]), old = cards.get(p.id);
      if (old?.sig === sig) return old.el;
      const el = projectCard(p);
      if (old) {
        const had = document.activeElement === old.el;
        old.el.replaceWith(el);
        if (had) el.focus();
      }
      cards.set(p.id, { sig, el });
      return el;
    });
    for (const id of [...cards.keys()]) if (!list.some((p) => p.id === id)) { cards.get(id).el.remove(); cards.delete(id); }
    order.push(add);
    order.forEach((el, i) => { if (grid.children[i] !== el) grid.insertBefore(el, grid.children[i] || null); });
  }

  const aiText = h('p.muted', { style: { 'margin-top': '6px', 'max-width': '62em' } });
  const aiLink = h('a.btn', { href: '#/ai' });
  function drawAi(conn) {
    const n = conn?.tokens.length;
    st.ai.set(conn ? n : '–');
    aiText.textContent = n
      ? `${count(n, 'connection')} can reach your projects. Claude reads your brief, models the digital twin and writes the build guide. Everything it sends is checked data, never code.`
      : 'Connect Claude (or Claude Duet) to brainstorm, model your system as a live digital twin and get a step-by-step hardware guide. You choose exactly what it may read, design or control.';
    clear(aiLink).append(icon('spark', 16), n ? 'Manage connections' : 'Connect Claude');
  }

  main.append(
    h('header.page-head', h('div', h('span.eyebrow', `Welcome back, ${session.state.username}`), h('h1', { style: { 'margin-top': '6px' } }, 'Overview'), h('p', TAGLINE)),
      h('a.btn.primary', { href: '#/new' }, icon('plus', 16), 'New project')),
    h('section.stats', Object.values(st).map((x) => x.el)),
    h('h2.mt-lg', 'Projects'),
    grid,
    h('section.card.mt-lg',
      h('div.row.between.wrap.top',
        h('div.grow', h('span.eyebrow', 'AI connection'), h('h2', { style: { 'margin-top': '6px' } }, 'Use this hub as a connector for Claude'), aiText), aiLink)));
  draw(projects);
  drawAi(remembered('/api/ai/connections'));
  api.get('/api/ai/connections').then((c) => alive && drawAi(c)).catch(() => {});
  return { key: 'home', onProjects: draw, destroy: () => (alive = false) };
}
