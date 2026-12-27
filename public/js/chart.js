// SPDX-License-Identifier: AGPL-3.0-or-later
// Live charts. Each one is drawn once; new readings only change the attributes of the
// existing SVG shapes, at most once per frame, so nothing else on the page is redrawn.
import { h, s, icon, blank, errorState, segmented, select, fmtValue, withUnit, hubNow, ago } from './dom.js';
import { api } from './api.js';
import { gestures, panBy, timeMarks, zoomBy } from './zoom.js';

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
  /**
   * Pieces with no long silence inside: a gap is several times longer than the usual wait between
   * readings. The nearest reading on either side comes along, so that the line runs to the edge.
   */
  pieces(from, to = Infinity) {
    const waits = this.points.slice(1).map((p, i) => p[0] - this.points[i][0]).sort((a, b) => a - b);
    const out = [], gap = this.gap ?? Math.max(2.5 * MIN, (this.sent ?? this.step) * 5, (waits[waits.length >> 1] || 0) * 3);
    let cur = null, prev = 0;
    for (const [i, p] of this.points.entries()) {
      if (this.points[i + 1]?.[0] < from || this.points[i - 1]?.[0] > to) continue;
      if (!cur || p[0] - prev > gap) out.push((cur = []));
      cur.push(p);
      prev = p[0];
    }
    return out;
  }
}

/**
 * A value range that shows real change without blowing sensor noise up into mountains. `also` stays in sight too.
 * It follows the readings: a scale that goes far beyond them does not press them flat.
 */
function domain(points, ch, also) {
  let lo = Infinity, hi = -Infinity;
  for (const [, v, low = v, high = v] of also ? [...points, [0, also[0]], [0, also[1]]] : points) { if (low < lo) lo = low; if (high > hi) hi = high; }
  if (lo > hi) return null;
  const size = ch.min < 0 ? Infinity : Math.abs(hi) * 0.2; // (from zero up; near 0 °C, a small number is no small amount)
  const least = Math.max(Math.min((ch.max - ch.min) * 0.04, size), 10 ** -(ch.precision ?? 1) * 4) || 1;
  const pad = Math.max((hi - lo) * 0.12, (least - (hi - lo)) / 2);
  return [lo - pad, hi + pad];
}

function shapes(pieces, x, y, floor, alone = 'h0.01') {
  let line = '', area = '';
  for (const piece of pieces) {
    const pts = piece.map(([t, v]) => `${x(t).toFixed(1)} ${y(v).toFixed(1)}`);
    line += `M${pts.join('L')}${pts.length > 1 ? '' : alone}`; // a lone reading shows as a dot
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
  const el = h('button.spark-btn.none', { type: 'button', on: { click: onOpen } }, svg, h('span.sr-only', `Open the ${ch.label} chart. `), h('span.range-text', h('span.for', `Last ${SPARK_MINUTES} min`), ' ', text));
  const series = new Series(SPARK_MINUTES * MIN, 10_000);
  const redraw = perFrame(el, () => {
    const p = series.points;
    if (!p.length) return;
    el.classList.remove('none');
    const end = p.at(-1)[0], from = end - SPARK_MINUTES * MIN, d = domain(p, ch);
    const y = (v) => 28 - ((v - d[0]) / (d[1] - d[0])) * 26;
    const [l, a] = shapes(series.pieces(from), (t) => ((t - from) / (SPARK_MINUTES * MIN)) * 100, y, 30);
    line.setAttribute('d', l);
    area.setAttribute('d', a);
    for (const [node, v] of [[low, ch.warnLow], [high, ch.warnHigh]]) if (ch.type !== 'boolean') node.setAttribute('d', v > d[0] && v < d[1] ? `M0 ${y(v).toFixed(1)}H100` : '');
    const vs = p.map((q) => q[1]), lo = fmtValue(ch, Math.min(...vs)), hi = fmtValue(ch, Math.max(...vs));
    text.textContent = p.length === 1 ? 'One reading so far' : lo === hi ? `Steady at ${lo} ${ch.unit}` : `${lo} to ${hi} ${ch.unit}`;
  });
  return { el, add(t, v) { series.add(t, v); redraw(); }, history(points) { series.merge(points); redraw(); }, timeless() { if (!series.points.length) text.textContent = 'No chart without their times'; } };
}

/* ---------- full chart ---------- */

const HOUR = 60 * MIN, DAY = 24 * HOUR;
const RANGES = [[60, '1 hour'], [360, '6 hours'], [1440, '24 hours'], [10080, '7 days'], [43200, '30 days']];
const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 7200, 20160, 43200, 86400, 262800, 525600].map((m) => m * MIN);
const LANE = 26; // room above the readings for the marks of log entries

function niceTicks(lo, hi, n) {
  const raw = (hi - lo) / n, mag = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((k) => k >= raw);
  const out = [];
  for (let i = Math.ceil(lo / step); i * step <= hi + step * 1e-6; i++) out.push(i * step || 0); // never "-0"
  return { ticks: out, digits: Math.max(0, Math.ceil(-Math.log10(step) - 1e-9) + (step / mag === 2.5 ? 1 : 0)) };
}
/** Hours, and a date where a day begins. */
const timeText = (t, day, years) => format(years ? { month: 'short', year: 'numeric' } : day ? DATE : { hour: 'numeric', minute: '2-digit' }).format(t);
const TIME = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };
// Making a formatter takes far longer than using it, and a chart that moves needs several in each picture.
const made = new Map();
const format = (kind) => { const k = JSON.stringify(kind); return made.get(k) || made.set(k, new Intl.DateTimeFormat(undefined, kind)).get(k); };
const DATE = { month: 'short', day: 'numeric' };
const timeOf = { day: (t) => format({ dateStyle: 'medium' }).format(t), hour: (t) => format(TIME).format(t) };
const fullTime = (t) => format({ ...TIME, second: '2-digit' }).format(t);
const spanText = (a, b) => format(b - a > 3 * DAY ? { ...DATE, year: 'numeric' } : TIME).formatRange(a, b);

/** Each reading counts once; a sum over an hour or a day counts for the time it covers. */
function average(list) {
  let sum = 0, all = 0;
  for (const p of list) { const w = p[4] ?? 1; sum += p[1] * w; all += w; }
  return all ? sum / all : null;
}

/**
 * One sensor over time, with a range picker, zoom, readings under the pointer, a summary and a table.
 * A point is [time, value], or [time, average, lowest, highest, milliseconds covered] from the long-term history.
 * @param ranges  [[minutes, name], ...]; the first is shown unless `start` says otherwise
 * @param summary use the long-term history (hours and days) in place of single readings
 * @param fit     open on the time that has readings, if that is only a small part of the period
 * @param onFirst called with the time of the first reading of the period, and whether there are older ones
 * @param onRange called with the minutes of a newly chosen range
 * @param units   'metric' or 'imperial', for the log entries
 */
export function createChart(projectId, ch, { ranges = RANGES, start = ranges[0][0], summary = false, fit = false, units, onRange, onFirst } = {}) {
  // An on/off channel is summed up as the share of time it was on.
  const share = summary && ch.type === 'boolean';
  if (share) ch = { ...ch, type: 'number', unit: '% of the time', min: 0, max: 100, precision: 1, warnLow: undefined, warnHigh: undefined };
  const least = summary ? 12 * HOUR : 5 * MIN;
  let minutes = start, load = 0, asked = 0, timer = 0, alive = true, focus = null, view = null, state = 'loading', filled = 0;
  let whole = null, part = null; // the readings of the whole period, and finer ones around the window
  let win = null; // the window while zoomed in, or null for the whole period
  let extra = { marks: [], more: false, targets: [] }, newest = extra; // newest: what was found for the whole period
  let batch = null, clusters = [], failed = false, loading = false;
  let untouched = fit; // nobody has chosen a period yet
  let since = null; // single readings that began a short time ago: the chart begins with the first and grows with them
  let stale = true, here = [0, 0]; // stale: the tables show another period than the chart

  const grid = s('g'), line = s('path', { class: 'line' }), area = s('path', { class: 'area' }), spread = s('path', { class: 'spread' });
  const band = s('rect', { class: 'band' }), edges = s('path', { class: 'band-edge' });
  const inside = s('svg', {}, band, edges, area, spread, line); // cuts off what lies outside the window
  const limits = [['warnLow', 'Low limit'], ['warnHigh', 'High limit']].map(([k, name]) => ({ v: ch.type === 'boolean' ? undefined : ch[k], name, path: s('path', { class: 'limit' }), text: s('text', { class: 'limit-text', 'text-anchor': 'end' }) }));
  const cross = s('path', { class: 'cross' }), mark = s('circle', { class: 'mark', r: 5 }), entries = s('g'), none = s('text', { 'text-anchor': 'middle' });
  const svg = s('svg', { role: 'img', 'aria-label': `${ch.label} chart`, tabindex: 0 }, grid, inside, limits.map((l) => [l.path, l.text]), cross, mark, entries, none);
  const tipValue = h('b'), tipTime = h('span'), tipMarks = h('div'), tip = h('div.tip.hidden', { role: 'status' }, tipValue, tipTime, tipMarks);
  const cover = h('div.skel', { 'aria-hidden': 'true' });
  const plot = h('div.chart', svg, tip, cover);
  const stat = (label) => { const dd = h('dd', '–'), dt = h('dt', label); return { dd, dt, el: h('div', dt, dd) }; };
  const st = { now: stat('Now'), lo: stat('Lowest'), avg: stat(share ? 'On' : 'Average'), hi: stat('Highest') };
  const stats = share ? [st.avg] : summary ? [st.lo, st.avg, st.hi] : Object.values(st);
  const rows = h('tbody'), headings = h('tr');
  const table = h('details.data', { on: { toggle: () => fillTable() } }, h('summary', 'Show the readings as a table'), h('div.table-wrap.chart-table.mt', h('table.table', h('thead', headings), rows)));
  const logRows = h('tbody'), logTitle = h('summary', 'Show the log entries of this time');
  const log = h('details.data', { on: { toggle: () => fillLog() } }, logTitle, h('div.table-wrap.chart-table.mt', h('table.table', h('thead', h('tr', h('th', 'Time'), h('th', 'Entry'), h('th', 'Details'))), logRows)));
  const key = h('div.chart-key');

  const act = (fn) => () => { if (view) setWindow(fn(view.win, view.whole)); };
  const button = (ic, label, fn) => h('button.btn.sm.ghost', { type: 'button', title: label, 'aria-label': label, on: { click: act(fn) } }, icon(ic, 16));
  const step = (dir) => (w, all) => panBy(w, all, dir * (w[1] - w[0]) * 0.5);
  const [back, on, out, closer] = [button('back', 'Earlier', step(-1)), button('arrow', 'Later', step(1)), button('minus', 'Zoom out', (w, all) => zoomBy(w, all, 2, least)), button('plus', 'Zoom in', (w, all) => zoomBy(w, all, 0.5, least, focus ?? undefined))];
  const full = h('button.btn.sm', { type: 'button', on: { click: act(() => null) } }, 'Full view');
  const where = h('span.small.muted', { role: 'status' });
  const picker = segmented(ranges.map(([m, l]) => [String(m), l]), String(start), (v) => { minutes = Number(v); untouched = false; onRange?.(minutes); open(); });
  const el = h('div', h('div.row.wrap.between', picker, h('div.row.chart-tools', { role: 'group', 'aria-label': 'Zoom' }, back, on, out, closer, full)),
    h('div.chart-where', where), plot, key, h('dl.chart-stats', { class: `n${stats.length}` }, stats.map((x) => x.el)), table, log);

  const nameOf = (m) => ranges.find(([x]) => x === m)[1];
  const noFigures = () => { for (const x of Object.values(st)) x.dd.textContent = '–'; st.now.dt.textContent = 'Now'; };
  const show = (node) => { plot.querySelectorAll('.blank').forEach((n) => n.remove()); cover.classList.toggle('hidden', node !== cover); if (node && node !== cover) plot.append(node); svg.classList.toggle('hidden', !!node && node !== cover); };

  /* ---------- loading ---------- */

  /** Readings of the whole period, or of a window. `finest`: asking for less time would show nothing new. */
  async function read(from, to) {
    const base = `/api/projects/${projectId}`, q = `channel=${encodeURIComponent(ch.key)}`, some = from === undefined ? '' : `&from=${from}&to=${to}`;
    const tz = encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
    const r = await api.get(summary ? `${base}/summary?${q}&tz=${tz}${some || `&days=${minutes / 1440}&by=${minutes <= 10080 ? 'hour' : 'day'}`}` : `${base}/history?${q}${some || `&minutes=${minutes}`}`);
    const long = some ? to - from : minutes * MIN;
    const series = new Series(some ? Infinity : minutes * MIN, Math.max(10_000, long / (some ? 1200 : 600)));
    if (summary) series.gap = 1.6 * (r.by === 'day' ? DAY : HOUR);
    series.merge(share ? r.points.map(([t, v, , , ms]) => [t, v * 100, v * 100, v * 100, ms]) : r.points);
    return { series, means: r.means?.map(([t, v, n]) => [t, v, , , n]), by: r.by, first: r.first, older: r.older, from: some ? from : -Infinity, to: some ? to : Infinity, piece: r.means ? long / (some ? 600 : 300) : 0, finest: summary ? r.by === 'hour' : !r.means };
  }
  const covers = (set, [a, b]) => !!set && set.from <= a && set.to >= b;
  const enough = (set, w) => covers(set, w) && (set.finest || (summary ? w[1] - w[0] > 30 * DAY : set.piece <= (w[1] - w[0]) / 200));

  async function open() {
    const mine = ++load;
    asked++;
    failed = loading = false;
    rows.replaceChildren();
    logRows.replaceChildren();
    clearTimeout(timer);
    state = 'loading';
    focus = win = part = view = since = null;
    extra = newest = { ...extra, marks: [], more: false };
    noFigures();
    whole = { series: new Series(minutes * MIN, Math.max(10_000, (minutes * MIN) / 600)), from: -Infinity, to: Infinity, finest: true };
    drawTools();
    show(cover);
    loadExtra(hubNow() - minutes * MIN, hubNow() + 5 * MIN);
    try {
      const got = await read();
      if (!alive || mine !== load) return;
      if (!summary) got.series.merge(whole.series.points); // what arrived live meanwhile
      whole = got;
      state = 'ready';
      stale = true;
      const first = whole.first ?? whole.series.points.find((q) => q[0] >= hubNow() - minutes * MIN)?.[0] ?? null;
      if (untouched && first !== null) showReadings(first);
      if (summary) untouched = false;
      redraw();
      if (first !== null) onFirst?.(first, whole.older);
    } catch (e) {
      if (!alive || mine !== load) return;
      state = 'error';
      show(errorState(e, open));
    }
  }
  /** A few hours in the corner of a month look like an empty chart. */
  function showReadings(first) {
    const end = hubNow();
    if (!summary) {
      if (whole.older) return; // not the beginning but the end of a silence, and that has to be seen
      since = first;
      // Only a short time is shown, so each reading that the hub keeps counts here too. Those it sent may lie further apart.
      whole.series.sent = whole.series.step;
      whole.series.step = 10_000;
      return drawTools();
    }
    if (end - first > (minutes * MIN) / 10) return;
    win = [end - Math.max(least, (end - first) * 1.1), end];
    settle();
  }
  /** Marks and targets are an extra: without them the chart still shows its readings. */
  async function loadExtra(from, to, part) {
    const mine = load, window = asked;
    try {
      const { loadMarks } = await import('./plants/marks.js');
      const got = await loadMarks(projectId, ch, units, from, to);
      if (!alive || mine !== load || (part && window !== asked)) return;
      if (!part) newest = got;
      extra = got;
      stale = true;
      drawKey();
      redraw();
    } catch { /* stays as it was */ }
  }

  /* ---------- zoom ---------- */

  function setWindow(next) {
    win = next;
    loading ||= !!win && !enough(whole, win) && !enough(part, win); // it will be asked for once the window stops
    if (view) view.win = win ?? view.whole; // the next step may come before the next frame
    drawTools();
    redraw();
    clearTimeout(timer);
    timer = setTimeout(settle, 180);
  }
  /** The window has stopped moving: say where it is, and get finer readings if there are any. */
  async function settle() {
    const mine = ++asked;
    failed = loading = false;
    stale = true;
    drawTools(true);
    redraw();
    if (newest.more && win) loadExtra(...win.map(Math.round), true);
    else if (extra !== newest) {
      extra = newest;
      drawKey();
    }
    if (!win) return;
    if (enough(whole, win) || enough(part, win)) return;
    const half = (win[1] - win[0]) / 2;
    loading = true;
    try {
      const got = await read(Math.round(win[0] - half), Math.round(win[1] + half));
      if (!alive || mine !== asked) return;
      if (!summary) for (const p of whole.series.points) if (p[0] > (got.series.points.at(-1)?.[0] ?? got.to)) got.series.add(...p); // arrived live meanwhile
      part = got;
    } catch {
      if (!alive || mine !== asked) return;
      failed = true;
    }
    loading = false;
    stale = true;
    drawTools(true);
    redraw();
  }
  function drawTools(settled) {
    for (const b of [back, on, out, full]) b.setAttribute('aria-disabled', String(!win));
    picker.set(win || since !== null ? '' : String(minutes)); // mark no period that is not shown
    if (settled || !win) where.textContent = !win && since !== null ? `Readings since ${format(TIME).format(since)}. Choose a period to see all of it.` : !win ? 'Zoom with a pinch, a double-click or Ctrl + scroll. Drag to move.' : `${spanText(...win)}${failed ? '. Finer readings could not be loaded.' : ''}`;
    svg.classList.toggle('zoomed', !!win);
  }

  /* ---------- drawing ---------- */

  const target = () => extra.targets.find((t) => t.id === batch) ?? extra.targets[0];
  function drawKey() {
    const t = target(), unit = ch.unit && ch.unit !== 'pH' ? ` ${ch.unit}` : '';
    const from = (x) => `${x.name}, ${x.stage}`;
    key.replaceChildren(...[
      summary && !share && h('span', h('i.spread'), 'Lowest to highest'),
      t && h('span', h('i.band'), `Target ${t.range[0]} to ${t.range[1]}${unit}`, extra.targets.length > 1 ? select(extra.targets.map((x) => [x.id, from(x)]), t.id, (v) => { batch = v; redraw(); drawKey(); key.querySelector('select').focus(); }) : h('span.faint', from(t))),
      extra.more && h('span', 'Only the newest 500 log entries are marked. Zoom in to see older ones.'),
    ].filter(Boolean));
    key.querySelector('select')?.setAttribute('aria-label', 'Whose target to show');
  }

  const redraw = perFrame(plot, () => {
    if (state !== 'ready') return;
    const W = plot.clientWidth, H = plot.clientHeight, all = whole.series.points;
    const end = Math.max(all.at(-1)?.[0] ?? 0, hubNow() - 15_000), young = Math.max(least, (end - since) * 1.05);
    if (since !== null && young > minutes * MIN * 0.5) { since = null; drawTools(); }
    const period = [end - (since === null ? minutes * MIN : young), end];
    if (!all.some((q) => q[0] >= period[0])) {
      view = null;
      here = period;
      drawTables();
      noFigures();
      return show(blank({ ic: 'chart', title: 'No readings in this period', text: 'Readings appear here as soon as they arrive. Try a longer period to see older ones.' }));
    }
    show(null);
    const [from, to] = win ?? period, set = win && covers(part, win) ? part : whole;
    const shown = set.series.points.filter((q) => q[0] >= from && q[0] <= to);
    const t = target(), aim = t && t.since < to ? t.range : null;
    const d = domain(shown.length ? shown : all, ch, aim), { ticks, digits } = niceTicks(d[0], d[1], H < 260 ? 4 : 5);
    const labels = ticks.map((v) => v.toFixed(digits));
    const L = Math.max(...labels.map((x) => x.length)) * 7 + 12, R = W - 10, T = extra.marks.length ? LANE + 6 : 12, B = H - 26;
    const x = (at) => L + ((at - from) / (to - from)) * (R - L), y = (v) => B - ((v - d[0]) / (d[1] - d[0])) * (B - T);
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    for (const [k, v] of Object.entries({ x: L, y: 0, width: R - L, height: H, viewBox: `${L} 0 ${R - L} ${H}` })) inside.setAttribute(k, v);

    const every = STEPS.find((k) => ((R - L) * k) / (to - from) >= 74) || STEPS.at(-1);
    grid.replaceChildren(
      ...ticks.flatMap((v, i) => [s('path', { class: 'gridline', d: `M${L} ${y(v).toFixed(1)}H${R}` }), s('text', { x: L - 8, y: y(v) + 4, 'text-anchor': 'end' }, labels[i])]),
      ...timeMarks(from, to, every).filter(([at]) => x(at) > L + 14 && x(at) < R - 14).map(([at, day]) => s('text', { x: x(at), y: H - 6, 'text-anchor': 'middle' }, timeText(at, day, to - from > 500 * DAY))));

    if (aim) {
      const x0 = Math.max(L, x(t.since)), [low, high] = aim.map(y);
      for (const [k, v] of Object.entries({ x: x0, y: high, width: R - x0, height: Math.max(1, low - high) })) band.setAttribute(k, v.toFixed(1));
      edges.setAttribute('d', `M${x0.toFixed(1)} ${high.toFixed(1)}H${R}M${x0.toFixed(1)} ${low.toFixed(1)}H${R}`);
    }
    band.classList.toggle('hidden', !aim);
    edges.classList.toggle('hidden', !aim);
    const pieces = set.series.pieces(from, to), [l, a] = shapes(pieces, x, y, B, 'm-2 0a2 2 0 1 0 4 0a2 2 0 1 0 -4 0');
    line.setAttribute('d', l);
    area.setAttribute('d', aim || summary ? '' : a);
    spread.setAttribute('d', summary && !share ? pieces.filter((p) => p.length > 1).map((p) => `M${p.map((q) => `${x(q[0]).toFixed(1)} ${y(q[3]).toFixed(1)}`).join('L')}L${[...p].reverse().map((q) => `${x(q[0]).toFixed(1)} ${y(q[2]).toFixed(1)}`).join('L')}Z`).join('') : '');
    for (const m of limits) {
      const seen = m.v !== undefined && m.v > d[0] && m.v < d[1];
      m.path.setAttribute('d', seen ? `M${L} ${y(m.v).toFixed(1)}H${R}` : '');
      m.text.textContent = seen ? `${m.name} ${fmtValue(ch, m.v)}` : '';
      if (seen) { m.text.setAttribute('x', R - 4); m.text.setAttribute('y', y(m.v) + (y(m.v) < T + 16 ? 14 : -5)); }
    }
    none.textContent = shown.length ? '' : loading ? 'Loading…' : 'No readings here';
    none.setAttribute('x', (L + R) / 2);
    none.setAttribute('y', (T + B) / 2);
    here = [from, to];
    view = { x, y, win: here, whole: period, left: L, right: R, T, B, W, shown, by: set.by };
    drawMarks();
    drawTables();
    if (shown.length) {
      let lo = Infinity, hi = -Infinity;
      for (const p of shown) { lo = Math.min(lo, p[2] ?? p[1]); hi = Math.max(hi, p[3] ?? p[1]); }
      const last = all.at(-1);
      st.now.dt.textContent = hubNow() - last[0] < MIN ? 'Now' : `Latest, ${ago(last[0])}`;
      st.now.dd.textContent = withUnit(ch, last[1]);
      st.lo.dd.textContent = withUnit(ch, lo);
      st.avg.dd.textContent = withUnit(ch, average(set.means?.filter((q) => q[0] >= from && q[0] <= to) ?? []) ?? average(shown));
      st.hi.dd.textContent = withUnit(ch, hi);
      svg.setAttribute('aria-label', `${ch.label}, ${win ? spanText(from, to) : since === null ? `last ${nameOf(minutes)}` : spanText(from, to)}: ${share ? `on ${st.avg.dd.textContent}` : `from ${withUnit(ch, lo)} to ${withUnit(ch, hi)}`}. Use the left and right arrow keys to read values, plus and minus to zoom, Page Up and Page Down to move, and 0 for the full view.`);
    } else {
      noFigures();
      svg.setAttribute('aria-label', `${ch.label}, ${spanText(from, to)}: no readings. Press 0 for the full view.`);
    }
    drawFocus();
    if (table.open && Date.now() - filled > 10_000 && getSelection().isCollapsed) fillTable();
  });

  const marksHere = () => extra.marks.filter((m) => m.t >= here[0] && m.t <= here[1]);
  function drawTables() {
    logTitle.textContent = `Show the log entries of this time (${marksHere().length})`;
    if (!stale) return;
    stale = false;
    fillTable();
    fillLog();
  }
  /** Log entries as small signs above the readings. Those too close together share one, with their number. */
  function drawMarks() {
    const { x } = view;
    clusters = [];
    for (const m of marksHere()) {
      const at = x(m.t), last = clusters.at(-1);
      if (last && at - last.x < 22) last.list.push(m);
      else clusters.push({ x: at, list: [m] });
    }
    entries.replaceChildren(...clusters.map((c) => {
      const one = c.list.length === 1 && icon(c.list[0].icon, 12);
      if (one) { one.setAttribute('x', -6); one.setAttribute('y', -6); }
      return s('g', { class: 'entry', transform: `translate(${c.x.toFixed(1)} ${LANE / 2})` }, s('circle', { r: 10 }), one || s('text', { y: 4, 'text-anchor': 'middle' }, c.list.length > 99 ? '99+' : c.list.length));
    }));
  }

  /** `focus` is a moment in time, so the reading stays put while the chart moves on. */
  function drawFocus() {
    const inView = focus !== null && view && focus >= view.win[0] && focus <= view.win[1];
    const p = inView && view.shown.length ? view.shown.reduce((a, b) => (Math.abs(b[0] - focus) < Math.abs(a[0] - focus) ? b : a)) : null;
    const fx = inView ? view.x(focus) : 0, off = (c) => Math.abs(c.x - fx);
    const near = inView && clusters.length ? clusters.reduce((a, b) => (off(b) < off(a) ? b : a)) : null, c = near && off(near) <= 12 ? near : null;
    entries.childNodes.forEach((n, i) => n.classList.toggle('on', clusters[i] === c));
    tip.classList.toggle('hidden', !p && !c);
    mark.classList.toggle('hidden', !p);
    cross.setAttribute('d', p || c ? `M${(p ? view.x(p[0]) : c.x).toFixed(1)} ${view.T}V${view.B}` : '');
    if (!p && !c) return;
    const px = p ? view.x(p[0]) : c.x, py = p ? view.y(p[1]) : view.T;
    if (p) {
      mark.setAttribute('cx', px);
      mark.setAttribute('cy', py);
    }
    tipValue.textContent = p ? `${withUnit(ch, p[1])}${p.length > 2 && !share ? ` (${fmtValue(ch, p[2])} to ${fmtValue(ch, p[3])})` : ''}` : '';
    tipTime.textContent = p ? (timeOf[view.by] ?? fullTime)(p[0]) : '';
    tipMarks.replaceChildren(...(c ? [...c.list.slice(0, 3).map((m) => h('div', h('b', m.name), `${timeOf.hour(m.t)}${m.text ? ` · ${m.text.length > 120 ? `${m.text.slice(0, 118)}…` : m.text}` : ''}`)), c.list.length > 3 ? h('div', `and ${c.list.length - 3} more`) : ''] : []));
    const w = tip.offsetWidth, left = px + w + 16 > view.W ? px - w - 12 : px + 12;
    tip.style.setProperty('transform', `translate(${Math.round(clamp(left, 0, Math.max(0, view.W - w)))}px, ${Math.round(clamp(py - 54, c ? LANE : 0, Math.max(c ? LANE : 0, view.B - tip.offsetHeight)))}px)`);
  }
  const busy = gestures(svg, { now: () => view, set: setWindow, least });
  const pointAt = (e) => {
    if (!view) return;
    focus = busy() ? null : view.win[0] + clamp((e.clientX - svg.getBoundingClientRect().left - view.left) / (view.right - view.left), 0, 1) * (view.win[1] - view.win[0]);
    drawFocus();
  };
  svg.addEventListener('pointermove', pointAt);
  svg.addEventListener('pointerdown', pointAt);
  svg.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') { focus = null; drawFocus(); } });
  svg.addEventListener('blur', () => { focus = null; drawFocus(); });
  svg.addEventListener('keydown', (e) => {
    if (!view || e.ctrlKey || e.metaKey || e.altKey) return;
    const { win: w, whole: all, shown: p } = view;
    const zoom = { '+': 0.5, '=': 0.5, '-': 2 }[e.key], page = { PageUp: -1, PageDown: 1 }[e.key], dir = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (zoom) setWindow(zoomBy(w, all, zoom, least, focus ?? undefined));
    else if (e.key === '0' && win) setWindow(null);
    else if (page && win) setWindow(step(page)(w, all));
    else if (dir && p.length) {
      const at = focus === null ? (dir < 0 ? p.length : -1) : p.reduce((b, q, i) => (Math.abs(q[0] - focus) < Math.abs(p[b][0] - focus) ? i : b), 0);
      const to = at + dir * (e.shiftKey ? 10 : 1);
      if (win && (to < 0 || to >= p.length)) setWindow(panBy(w, all, dir * (w[1] - w[0]) * 0.25)); // reading on past the edge
      focus = p[clamp(to, 0, p.length - 1)][0];
      drawFocus();
    } else if (dir && win) setWindow(panBy(w, all, dir * (w[1] - w[0]) * 0.25));
    else return;
    e.preventDefault();
  });

  function fillTable() {
    if (!view) return rows.replaceChildren();
    if (!table.open || state !== 'ready') return;
    filled = Date.now();
    const many = summary && !share, unit = ch.unit ? ` (${ch.unit})` : '';
    headings.replaceChildren(...['Time', ...(many ? [`Average${unit}`, 'Lowest', 'Highest'] : [`${ch.label}${unit}`])].map((t) => h('th', { scope: 'col' }, t)));
    const p = view.shown, every = summary ? 1 : Math.ceil(p.length / 100);
    rows.replaceChildren(...p.filter((_, i) => (p.length - 1 - i) % every === 0).reverse().map((q) => h('tr', h('td', (timeOf[view.by] ?? fullTime)(q[0])), (many ? q.slice(1, 4) : [q[1]]).map((v) => h('td.num', fmtValue(ch, v))))));
  }
  function fillLog() {
    if (log.open) logRows.replaceChildren(...marksHere().reverse().map((m) => h('tr', h('td', timeOf.hour(m.t)), h('td', m.name), h('td', m.text))));
  }

  const ro = new ResizeObserver(() => redraw());
  ro.observe(plot);
  open();
  return {
    el,
    key: ch.key,
    add(t, v) {
      if (!t) return; // nobody knows when that was
      for (const set of [whole, part]) {
        if (!set || t > set.to) continue;
        set.series.add(t, v);
        // The hub keeps one reading in 10 seconds, so more of them must not count for more here.
        const m = set.means;
        if (!m || t - (m.at(-1)?.[0] ?? 0) < 10_000) continue;
        m.push([t, v]);
        while (m[0][0] < t - minutes * MIN) m.shift();
      }
      redraw();
    },
    restart: open,
    destroy() { alive = false; clearTimeout(timer); ro.disconnect(); },
  };
}
