// SPDX-License-Identifier: AGPL-3.0-or-later
// Overview: every project at a glance, the "+" widget, and the AI connection card.
import { h, icon, ago } from '../dom.js';
import { api, session } from '../api.js';
import { TAGLINE } from '../catalog.js';

function tierBar(tier) {
  return h('span.tierbar', { title: `Scale ${tier} of 6` }, [1, 2, 3, 4, 5, 6].map((i) => h('i', { class: i <= tier ? 'on' : '' })));
}

function projectCard(p) {
  const source = p.sim
    ? h('span.chip.aqua', h('span.dot'), 'Simulation')
    : p.nodesOnline
      ? h('span.chip.ok', h('span.dot.pulse'), `Live · ${p.nodesOnline}/${p.nodes} online`)
      : h('span.chip.warn', h('span.dot'), p.nodes ? 'Hardware offline' : 'No hardware yet');
  const pct = p.guideSteps ? Math.round((p.guideDone / p.guideSteps) * 100) : 0;
  return h('a.card.pcard', { href: `#/p/${p.id}` },
    h('div.row.between', h('span.eyebrow', p.tierName), tierBar(p.tier)),
    h('div', h('h2', p.name), p.description ? h('p.desc.mt', { style: { 'margin-top': '6px' } }, p.description) : null),
    h('div.row.wrap', source, h('span.chip', `${p.channels} channels`), h('span.chip', `${p.objects} parts in twin`)),
    h('div', { style: { 'margin-top': 'auto' } },
      h('div.row.between.small.muted', h('span', `Build guide ${p.guideDone}/${p.guideSteps}`), h('span', `Updated ${ago(p.updated)}`)),
      h('div.progress.mt', { style: { 'margin-top': '7px' } }, h('i', { style: { width: `${pct}%` } }))));
}

export async function homeView(main, projects) {
  const conn = await api.get('/api/ai/connections');
  const online = projects.reduce((n, p) => n + p.nodesOnline, 0);
  const nodes = projects.reduce((n, p) => n + p.nodes, 0);
  const stat = (label, value, unit) => h('div.card.flat.stat', h('span.eyebrow', label), h('div.value', String(value), unit ? h('small', unit) : null));

  main.append(
    h('header.page-head', h('div', h('span.eyebrow', `Welcome back, ${session.state.username}`), h('h1', { style: { 'margin-top': '6px' } }, 'Overview'), h('p', TAGLINE)),
      h('a.btn.primary', { href: '#/new' }, icon('plus', 16), 'New project')),
    h('section.stats',
      stat('Projects', projects.length),
      stat('Hardware nodes online', online, nodes ? `of ${nodes}` : ''),
      stat('Running in simulation', projects.filter((p) => p.sim).length),
      stat('AI connections', conn.tokens.length)),
    h('h2.mt-lg', 'Projects'),
    h('section.grid.mt',
      projects.map(projectCard),
      h('a.card.pcard.add', { href: '#/new', 'aria-label': 'Create a new project' },
        h('span.plus', icon('plus', 26)),
        h('div', h('h3', projects.length ? 'New project' : 'Create your first project'), h('p.small.mt', { style: { 'margin-top': '4px' } }, 'From one valve on a tank to an off-grid tiny house.')))),
    h('section.card.mt-lg',
      h('div.row.between.wrap.top',
        h('div.grow', h('span.eyebrow', 'AI connection'), h('h2', { style: { 'margin-top': '6px' } }, 'Use this hub as a connector for Claude'),
          h('p.muted.mt', { style: { 'margin-top': '6px', 'max-width': '62em' } },
            conn.tokens.length
              ? `${conn.tokens.length} connection${conn.tokens.length === 1 ? '' : 's'} can reach your projects. Claude reads your brief, models the digital twin and writes the build guide. Everything it sends is validated data, never code.`
              : 'Connect Claude (or Claude Duet) to brainstorm, model your system as a live digital twin and get a step-by-step hardware guide. You choose exactly what it may read, design or control.')),
        h('a.btn', { href: '#/ai' }, icon('spark', 16), conn.tokens.length ? 'Manage connections' : 'Connect Claude'))));
  return {};
}
