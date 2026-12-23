// SPDX-License-Identifier: AGPL-3.0-or-later
// Live charts. Each one is drawn once; new readings only change the attributes of the
// existing SVG shapes, at most once per frame, so nothing else on the page is redrawn.
import { h, s, blank, errorState, segmented, fmtValue, withUnit, hubNow, ago } from './dom.js';
import { api } from './api.js';

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const MIN = 60_000;

/** Readings in time order. New ones inside the same `step` replace the last, so memory stays bounded. */
export class Series {
  constructor(keepMs, step) {
    this.keepMs = keepMs;
    this.step = step;
    this.points = [];
  }
  add(t, v) {
    const p = this.points, last = p.at(-1);
    if (last && t < last[0]) return;
    if (p.length > 1 && t - p.at(-2)[0] < this.step) p[p.length - 1] = [t, v];
    else p.push([t, v]);
    let old = 0;
    while (old < p.length - 2 && p[old + 1][0] < t - this.keepMs) old++;
    if (old) p.splice(0, old);
  }
  /** Fill in stored history around the readings that already arrived live. */
  merge(history) {
    const all = [...history, ...this.points].sort((a, b) => a[0] - b[0]);
    this.points = all.filter((p, i) => i === all.length - 1 || all[i + 1][0] - p[0] >= Math.min(1000, this.step));
  }
  /** Pieces with no long silence inside: a gap is several times longer than the usual wait between readings. */
  pieces(from) {
    const waits = this.points.slice(1).map((p, i) => p[0] - this.points[i][0]).sort((a, b) => a - b);
    const out = [], gap = Math.max(2.5 * MIN, this.step * 5, (waits[waits.length >> 1] || 0) * 3);
    let cur = null, prev = 0;
    for (const p of this.points) {
      if (p[0] < from) continue;
      if (!cur || p[0] - prev > gap) out.push((cur = []));
      cur.push(p);
      prev = p[0];
    }
    return out;
  }
}

/** A value range that shows real change without blowing sensor noise up into mountains. */
function domain(points, ch) {
  let lo = Infinity, hi = -Infinity;
  for (const [, v] of points) { if (v < lo) lo = v; if (v > hi) hi = v; }
  if (lo > hi) return null;
  const least = Math.max((ch.max - ch.min) * 0.04, 10 ** -(ch.precision ?? 1) * 4) || 1;
  const pad = Math.max((hi - lo) * 0.12, (least - (hi - lo)) / 2);
  return [lo - pad, hi + pad];
}

function shapes(pieces, x, y, floor) {
  let line = '', area = '';
  for (const piece of pieces) {
    const pts = piece.map(([t, v]) => `${x(t).toFixed(1)} ${y(v).toFixed(1)}`);
    line += `M${pts.join('L')}${pts.length > 1 ? '' : 'h0.01'}`; // a lone reading shows as a dot
    if (pts.length > 1) area += `M${x(piece[0][0]).toFixed(1)} ${floor}L${pts.join('L')}L${x(piece.at(-1)[0]).toFixed(1)} ${floor}Z`;
  }
  return [line, area];
}

/** Draw at most once per frame, and only while the element is on the page. */
function perFrame(el, draw) {
  let due = 0;
  return () => { due ||= requestAnimationFrame(() => { due = 0; if (el.isConnected) draw(); }); };
}

/* ---------- small chart on a dashboard card: the last 30 minutes ---------- */

export const SPARK_MINUTES = 30;

export function sparkline(ch, onOpen) {
  const line = s('path', { class: 'line' }), area = s('path', { class: 'area' }), low = s('path', { class: 'limit' }), high = s('path', { class: 'limit' });
  const svg = s('svg', { class: 'sparkline', viewBox: '0 0 100 30', preserveAspectRatio: 'none', 'aria-hidden': 'true' }, area, low, high, line);
  const text = h('span', 'Collecting readings…');
  const el = h('button.spark-btn', { type: 'button', 'aria-label': `Open the ${ch.label} chart`, on: { click: onOpen } }, svg, h('span.range-text', h('span', `Last ${SPARK_MINUTES} min`), text));
  const series = new Series(SPARK_MINUTES * MIN, 10_000);
  const redraw = perFrame(el, () => {
    const p = series.points;
    if (!p.length) return;
    const end = p.at(-1)[0], from = end - SPARK_MINUTES * MIN, d = domain(p, ch);
    const y = (v) => 28 - ((v - d[0]) / (d[1] - d[0])) * 26;
    const [l, a] = shapes(series.pieces(from), (t) => ((t - from) / (SPARK_MINUTES * MIN)) * 100, y, 30);
    line.setAttribute('d', l);
    area.setAttribute('d', a);
    for (const [node, v] of [[low, ch.warnLow], [high, ch.warnHigh]]) node.setAttribute('d', v > d[0] && v < d[1] ? `M0 ${y(v).toFixed(1)}H100` : '');
    const vs = p.map((q) => q[1]), lo = fmtValue(ch, Math.min(...vs)), hi = fmtValue(ch, Math.max(...vs));
    text.textContent = p.length === 1 ? 'One reading so far' : lo === hi ? `Steady at ${lo} ${ch.unit}` : `${lo} to ${hi} ${ch.unit}`;
  });
  return { el, add(t, v) { series.add(t, v); redraw(); }, history(points) { series.merge(points); redraw(); } };
}

/* ---------- full chart ---------- */

const RANGES = [[60, '1 hour'], [360, '6 hours'], [1440, '24 hours'], [10080, '7 days'], [43200, '30 days']];
const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 7200].map((m) => m * MIN);

function niceTicks(lo, hi, n) {
  const raw = (hi - lo) / n, mag = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((k) => k >= raw);
  const out = [];
  for (let i = Math.ceil(lo / step); i * step <= hi + step * 1e-6; i++) out.push(i * step || 0); // never "-0"
  return { ticks: out, digits: Math.max(0, Math.ceil(-Math.log10(step) - 1e-9) + (step / mag === 2.5 ? 1 : 0)) };
}
const timeText = (t, minutes) => new Date(t).toLocaleString(undefined, minutes > 1440 ? { month: 'short', day: 'numeric' } : { hour: 'numeric', minute: '2-digit' });
const fullTime = (t) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });

/** One sensor over time, with a range picker, readings under the pointer, a summary and a table. */
export function createChart(projectId, ch) {
  let minutes = 60, series = null, load = 0, alive = true, focus = null, view = null, state = 'loading', filled = 0;
  const grid = s('g'), line = s('path', { class: 'line' }), area = s('path', { class: 'area' });
  const limits = [['warnLow', 'Low limit'], ['warnHigh', 'High limit']].map(([k, name]) => ({ v: ch[k], name, path: s('path', { class: 'limit' }), text: s('text', { class: 'limit-text', 'text-anchor': 'end' }) }));
  const cross = s('path', { class: 'cross' }), mark = s('circle', { class: 'mark', r: 5 });
  const svg = s('svg', { role: 'img', tabindex: 0 }, grid, area, limits.map((l) => [l.path, l.text]), line, cross, mark);
  const tipValue = h('b'), tipTime = h('span'), tip = h('div.tip.hidden', { role: 'status' }, tipValue, tipTime);
  const cover = h('div.skel', { 'aria-hidden': 'true' });
  const plot = h('div.chart', svg, tip, cover);
  const stat = (label) => { const dd = h('dd', '–'), dt = h('dt', label); return { dd, dt, el: h('div', dt, dd) }; };
  const st = { now: stat('Now'), lo: stat('Lowest'), avg: stat('Average'), hi: stat('Highest') };
  const rows = h('tbody');
  const table = h('details.data', { on: { toggle: () => fillTable() } }, h('summary', 'Show the readings as a table'), h('div.table-wrap.chart-table.mt', h('table.table', h('thead', h('tr', h('th', 'Time'), h('th', ch.unit ? `${ch.label} (${ch.unit})` : ch.label))), rows)));
  const el = h('div', h('div.row.wrap', segmented(RANGES.map(([m, l]) => [String(m), l]), '60', (v) => { minutes = Number(v); open(); })), h('div.mt', plot), h('dl.chart-stats', Object.values(st).map((x) => x.el)), table);

  const noFigures = () => { for (const x of Object.values(st)) x.dd.textContent = '–'; st.now.dt.textContent = 'Now'; };
  const show = (node) => { plot.querySelectorAll('.blank').forEach((n) => n.remove()); cover.classList.toggle('hidden', node !== cover); if (node && node !== cover) plot.append(node); svg.classList.toggle('hidden', !!node && node !== cover); };

  async function open() {
    const mine = ++load;
    state = 'loading';
    focus = null;
    view = null;
    noFigures();
    series = new Series(minutes * MIN, Math.max(10_000, (minutes * MIN) / 600));
    show(cover);
    try {
      const { points } = await api.get(`/api/projects/${projectId}/history?channel=${encodeURIComponent(ch.key)}&minutes=${minutes}`);
      if (!alive || mine !== load) return;
      series.merge(points);
      state = 'ready';
      redraw();
      fillTable();
    } catch (e) {
      if (!alive || mine !== load) return;
      state = 'error';
      show(errorState(e, open));
    }
  }

  const redraw = perFrame(plot, () => {
    if (state !== 'ready') return;
    const W = plot.clientWidth, H = plot.clientHeight, p = series.points;
    const end = Math.max(p.at(-1)?.[0] ?? 0, hubNow() - 15_000), from = end - minutes * MIN;
    const shown = p.filter((q) => q[0] >= from);
    if (!shown.length) view = null, noFigures();
    if (!shown.length) return show(blank({ ic: 'chart', title: 'No readings in this period', text: 'Readings appear here as soon as they arrive. Try a longer period to see older ones.' }));
    show(null);
    const d = domain(shown, ch), { ticks, digits } = niceTicks(d[0], d[1], H < 260 ? 4 : 5);
    const labels = ticks.map((v) => v.toFixed(digits));
    const L = Math.max(...labels.map((x) => x.length)) * 7 + 12, R = W - 10, T = 12, B = H - 26;
    const x = (t) => L + ((t - from) / (end - from)) * (R - L), y = (v) => B - ((v - d[0]) / (d[1] - d[0])) * (B - T);
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);

    const step = STEPS.find((k) => ((R - L) * k) / (minutes * MIN) >= 74) || STEPS.at(-1);
    const zone = new Date(end).getTimezoneOffset() * MIN, times = [];
    for (let t = Math.ceil((from - zone) / step) * step + zone; t <= end; t += step) times.push(t);
    grid.replaceChildren(
      ...ticks.flatMap((v, i) => [s('path', { class: 'gridline', d: `M${L} ${y(v).toFixed(1)}H${R}` }), s('text', { x: L - 8, y: y(v) + 4, 'text-anchor': 'end' }, labels[i])]),
      ...times.filter((t) => x(t) > L + 14 && x(t) < R - 14).map((t) => s('text', { x: x(t), y: H - 6, 'text-anchor': 'middle' }, timeText(t, minutes))));
    const [l, a] = shapes(series.pieces(from), x, y, B);
    line.setAttribute('d', l);
    area.setAttribute('d', a);
    for (const m of limits) {
      const on = m.v !== undefined && m.v > d[0] && m.v < d[1];
      m.path.setAttribute('d', on ? `M${L} ${y(m.v).toFixed(1)}H${R}` : '');
      m.text.textContent = on ? `${m.name} ${fmtValue(ch, m.v)}` : '';
      if (on) { m.text.setAttribute('x', R - 4); m.text.setAttribute('y', y(m.v) + (y(m.v) < T + 16 ? 14 : -5)); }
    }
    view = { x, y, from, end, L, R, T, B, W, shown };
    const vs = shown.map((q) => q[1]);
    {
      const lo = Math.min(...vs), hi = Math.max(...vs);
      const last = shown.at(-1)[0];
      st.now.dt.textContent = hubNow() - last < MIN ? 'Now' : `Latest, ${ago(last)}`;
      st.now.dd.textContent = withUnit(ch, vs.at(-1));
      st.lo.dd.textContent = withUnit(ch, lo);
      st.avg.dd.textContent = withUnit(ch, vs.reduce((n, v) => n + v, 0) / vs.length);
      st.hi.dd.textContent = withUnit(ch, hi);
      svg.setAttribute('aria-label', `${ch.label}, last ${RANGES.find(([m]) => m === minutes)[1]}: from ${withUnit(ch, lo)} to ${withUnit(ch, hi)}. Use the left and right arrow keys to read values.`);
    }
    drawFocus();
    if (table.open && Date.now() - filled > 10_000 && getSelection().isCollapsed) fillTable();
  });

  /** `focus` is a moment in time, so the reading stays put while the chart moves on. */
  function drawFocus() {
    const p = focus !== null && view?.shown.length ? view.shown.reduce((a, b) => (Math.abs(b[0] - focus) < Math.abs(a[0] - focus) ? b : a)) : null;
    tip.classList.toggle('hidden', !p);
    mark.classList.toggle('hidden', !p);
    cross.setAttribute('d', p ? `M${view.x(p[0]).toFixed(1)} ${view.T}V${view.B}` : '');
    if (!p) return;
    const px = view.x(p[0]), py = view.y(p[1]);
    mark.setAttribute('cx', px);
    mark.setAttribute('cy', py);
    tipValue.textContent = withUnit(ch, p[1]);
    tipTime.textContent = fullTime(p[0]);
    const w = tip.offsetWidth, left = px + w + 16 > view.W ? px - w - 12 : px + 12;
    tip.style.setProperty('transform', `translate(${Math.round(clamp(left, 0, view.W - w))}px, ${Math.round(clamp(py - 54, 0, view.B - 50))}px)`);
  }
  const pointAt = (e) => { if (!view) return; const r = svg.getBoundingClientRect(); focus = view.from + clamp((e.clientX - r.left - view.L) / (view.R - view.L), 0, 1) * (view.end - view.from); drawFocus(); };
  svg.addEventListener('pointermove', pointAt);
  svg.addEventListener('pointerdown', pointAt);
  svg.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') { focus = null; drawFocus(); } });
  svg.addEventListener('blur', () => { focus = null; drawFocus(); });
  svg.addEventListener('keydown', (e) => {
    const dir = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!dir || !view?.shown.length) return;
    e.preventDefault();
    const p = view.shown, at = focus === null ? (dir < 0 ? p.length : -1) : p.reduce((b, q, i) => (Math.abs(q[0] - focus) < Math.abs(p[b][0] - focus) ? i : b), 0);
    focus = p[clamp(at + dir * (e.shiftKey ? 10 : 1), 0, p.length - 1)][0];
    drawFocus();
  });

  function fillTable() {
    if (!table.open || state !== 'ready') return;
    filled = Date.now();
    const p = series.points, every = Math.ceil(p.length / 100);
    rows.replaceChildren(...p.filter((_, i) => (p.length - 1 - i) % every === 0).reverse().map(([t, v]) => h('tr', h('td', fullTime(t)), h('td.num', fmtValue(ch, v)))));
  }

  const ro = new ResizeObserver(() => redraw());
  ro.observe(plot);
  open();
  return {
    el,
    key: ch.key,
    add(t, v) { series.add(t, v); redraw(); },
    restart: open,
    destroy() { alive = false; ro.disconnect(); },
  };
}
