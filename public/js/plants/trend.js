// SPDX-License-Identifier: AGPL-3.0-or-later
// A small line chart of logged readings with the target range shaded behind it.
// Hover, touch or use the arrow keys to read single points.
import { h, s, clear, dateTime } from '../dom.js';

const shortDay = (ts) => new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
const TOP = 10, BOTTOM = 10;

/**
 * @param title   what is measured, with its unit
 * @param points  [[ts, value], ...] oldest first, in display units
 * @param range   [low, high] in display units, or null
 * @param rangeText the same range in words
 * @param format  value => text with unit
 * @param spread  [[low, high], ...] for each point, shaded around the line
 * @param gap     a longer time without points breaks the line
 * @param when    time => text
 * @param label   description for screen readers
 */
export function trendChart({ title, points, range, rangeText, format, spread, gap = Infinity, when = dateTime, tall, label }) {
  const H = tall ? 220 : 120;
  const read = h('span.num.small');
  const plot = h('div.trend-plot', { tabindex: 0, role: 'img', style: { height: `${H}px` }, 'aria-label': label ?? `${title}: ${points.length} readings, latest ${format(points.at(-1)[1])}. The same numbers are in the log below.` });
  const showLatest = () => (read.textContent = `Latest ${format(points.at(-1)[1])}`);
  showLatest();

  const values = points.map((p) => p[1]).concat(range || [], ...(spread || []));
  let lo = Math.min(...values), hi = Math.max(...values);
  const room = (hi - lo || 1) * 0.12;
  lo -= room;
  hi += room;
  const t0 = points[0][0], span = points.at(-1)[0] - t0 || 1;
  let width = 0, picked = -1, marker, guide;
  const y = (v) => TOP + (1 - (v - lo) / (hi - lo)) * (H - TOP - BOTTOM);
  const x = (t) => 6 + ((t - t0) / span) * (width - 12);

  function draw() {
    const xy = points.map(([t, v]) => [x(t).toFixed(1), y(v).toFixed(1)]);
    const runs = []; // stretches without a gap
    points.forEach(([t], i) => (i && t - points[i - 1][0] <= gap ? runs.at(-1).push(i) : runs.push([i])));
    guide = s('line', { class: 'trend-guide', y1: 0, y2: H, visibility: 'hidden' });
    marker = s('circle', { class: 'trend-marker', r: 5, visibility: 'hidden' });
    clear(plot).append(s('svg', { width, height: H, 'aria-hidden': 'true' },
      range ? s('rect', { class: 'trend-band', x: 0, width, y: y(range[1]), height: Math.max(1, y(range[0]) - y(range[1])) }) : null,
      guide,
      spread ? runs.map((r) => s('polygon', { class: 'trend-spread', points: [...r.map((i) => `${xy[i][0]},${y(spread[i][1]).toFixed(1)}`), ...[...r].reverse().map((i) => `${xy[i][0]},${y(spread[i][0]).toFixed(1)}`)].join(' ') })) : null,
      runs.map((r) => (r.length > 1 ? s('polyline', { class: 'trend-line', points: r.map((i) => xy[i].join()).join(' ') }) : s('circle', { class: 'trend-dot', cx: xy[r[0]][0], cy: xy[r[0]][1], r: 3 }))),
      points.length <= 40 ? xy.map(([cx, cy]) => s('circle', { class: 'trend-dot', cx, cy, r: 3 })) : null,
      marker));
    if (picked >= 0) pick(picked);
  }
  function pick(i) {
    picked = i;
    const [t, v] = points[i];
    for (const [k, val] of [['x1', x(t)], ['x2', x(t)]]) guide.setAttribute(k, val);
    marker.setAttribute('cx', x(t));
    marker.setAttribute('cy', y(v));
    guide.setAttribute('visibility', 'visible');
    marker.setAttribute('visibility', 'visible');
    read.textContent = `${format(v)}${spread ? ` (${format(spread[i][0])} to ${format(spread[i][1])})` : ''} · ${when(t)}`;
  }
  function leave() {
    picked = -1;
    guide?.setAttribute('visibility', 'hidden');
    marker?.setAttribute('visibility', 'hidden');
    showLatest();
  }
  plot.addEventListener('pointermove', (e) => {
    const at = e.clientX - plot.getBoundingClientRect().left;
    let best = 0;
    points.forEach((p, i) => Math.abs(x(p[0]) - at) < Math.abs(x(points[best][0]) - at) && (best = i));
    pick(best);
  });
  plot.addEventListener('pointerleave', leave);
  plot.addEventListener('blur', leave);
  plot.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!step) return;
    e.preventDefault();
    pick(Math.min(points.length - 1, Math.max(0, (picked < 0 ? points.length : picked) + step)));
  });
  const watch = new ResizeObserver(() => {
    if (plot.clientWidth && plot.clientWidth !== width) {
      width = plot.clientWidth;
      draw();
    }
  });
  watch.observe(plot);

  const el = h('figure.trend', h('figcaption.row.between', h('span.small.muted', title), read), plot,
    h('div.row.between.small.faint', h('span', shortDay(t0)), range ? h('span.trend-key', h('i'), `Target now ${rangeText}`) : null, h('span', shortDay(points.at(-1)[0]))));
  return { el, destroy: () => watch.disconnect() };
}
