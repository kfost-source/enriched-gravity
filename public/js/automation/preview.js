// SPDX-License-Identifier: AGPL-3.0-or-later
// Shows what a preview found: when each output would run, and where a limit would step in.
import { h, s, clear } from '../dom.js';
import { trendChart } from '../plants/trend.js';
import { amount, duration, projectClock } from './words.js';

/** One bar for one output over the whole time. Drawn in per cent, so it fits any width. */
function lane(c, o, r, clock) {
  const span = r.to - r.from, W = 1000;
  const values = o.spans.map((x) => Math.abs(x[2]));
  const most = Math.max(...values, 1e-9);
  const list = o.starts ? `${o.starts === 1 ? 'one run' : `${o.starts} runs`}, ${duration(o.runSec)} in all` : 'does not run';
  const read = h('span.small.muted.num', list);
  const svg = s('svg', { viewBox: `0 0 ${W} 26`, preserveAspectRatio: 'none', 'aria-hidden': 'true' },
    o.spans.map(([a, b, v]) => s('rect', { class: 'lane-run', x: ((a - r.from) / span) * W, width: Math.max(1.5, ((b - a) / span) * W), y: 0, height: 26, opacity: c.type === 'boolean' ? 1 : 0.35 + (0.65 * Math.abs(v)) / most })));
  const bar = h('div.lane', { tabindex: 0, role: 'img', 'aria-label': `${c.label}: ${list}.${o.spans.length ? ` First: ${clock(o.spans[0][0])}, for ${duration((o.spans[0][1] - o.spans[0][0]) / 1000)}.` : ''}` }, svg);
  const mark = h('i.lane-mark.hidden');
  bar.append(mark);
  const show = (t) => {
    const x = o.spans.find(([a, b]) => t >= a && t < b);
    mark.style.left = `${((t - r.from) / span) * 100}%`;
    mark.classList.remove('hidden');
    read.textContent = `${clock(t)}: ${x ? `${amount(c, x[2])}, ${duration((x[1] - x[0]) / 1000)} from ${clock(x[0])}` : 'not running'}`;
  };
  const leave = () => {
    read.textContent = list;
    mark.classList.add('hidden');
    at = -1;
  };
  let at = -1;
  bar.addEventListener('pointermove', (e) => {
    const b = bar.getBoundingClientRect();
    show(r.from + Math.min(0.9999, Math.max(0, (e.clientX - b.left) / b.width)) * span);
  });
  bar.addEventListener('pointerleave', leave);
  bar.addEventListener('blur', leave);
  bar.addEventListener('keydown', (e) => {
    const go = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!go || !o.spans.length) return;
    e.preventDefault();
    at = Math.min(o.spans.length - 1, Math.max(0, at + go));
    show(o.spans[at][0]);
  });
  return h('div.lane-row', h('div.row.between.wrap', h('b.small', c.label), read), bar);
}

/** @returns {{destroy}} */
export function drawPreview(host, r, { channel, programs, timeZone }) {
  const zone = projectClock(timeZone, [r.from, r.to]), clock = zone.text;
  const charts = [];
  const outs = Object.entries(r.outputs).map(([k, o]) => [channel(k), o]).filter(([c]) => c);
  const involved = outs.filter(([c, o]) => o.starts || programs.some((p) => p.output === c.key));
  const faults = Object.entries(r.faults).map(([id, f]) => [programs.find((p) => p.id === id), f]).filter(([p]) => p);
  for (const [k, points] of Object.entries(r.traces)) {
    const c = channel(k);
    if (c && c.type !== 'boolean' && points.length > 1) charts.push(trendChart({ title: `${c.label}, simulated`, points, format: (v) => amount(c, v), when: clock, label: `${c.label} during the preview, simulated.` }));
  }
  clear(host).append(h('div',
    h('p.muted', `Simulated ${r.days === 1 ? 'day' : 'week'} from ${clock(r.from)}. Nothing real was switched.${zone.name ? ` Times are in the time zone of the project, ${zone.name}.` : ''}`),
    h('div.lanes.mt', involved.map(([c, o]) => lane(c, o, r, clock)), h('div.row.between.small.faint', h('span', clock(r.from)), h('span', clock(r.to)))),
    charts.length ? h('div.trends.mt', charts.map((c) => c.el)) : null,
    faults.length ? h('div.notice.warn.mt', h('div', h('b', 'Some rules could not run'), faults.map(([p, f]) => h('div', `${p.name}: ${f.why} (${clock(f.t)}).`)))) : null,
    h('h3.mt', 'Where a limit steps in'),
    r.events.length
      ? h('ul.plain', r.events.slice(0, 12).map((e) => h('li', h('span.num.muted', clock(e.t)), ` ${channel(e.output)?.label ?? e.output}: ${e.reason}`)), r.events.length + r.moreEvents > 12 ? h('li.muted', `and ${r.events.length + r.moreEvents - 12}${r.moreEvents ? ' or more' : ''} times later`) : null)
      : h('p.muted', 'Nowhere in this time.'),
    r.stepSec > 1 ? h('p.hint', `Times can be off by up to ${r.stepSec} seconds.`) : null));
  return { destroy: () => charts.forEach((c) => c.destroy()) };
}
