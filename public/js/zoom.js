// SPDX-License-Identifier: AGPL-3.0-or-later
// Zooming and moving along the time line of a chart. A window is [from, to] in milliseconds;
// null stands for the whole period, which is also the one step back from any zoom.

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/** Make a window `factor` times as long and keep the moment `at` where it is on the screen. */
export function zoomBy([a, b], [from, to], factor, least, at = (a + b) / 2) {
  const span = Math.max(least, (b - a) * factor);
  if (span >= (to - from) * 0.99) return null;
  const start = clamp(at - (at - a) * (span / (b - a)), from, to - span);
  return [start, start + span];
}

/**
 * Where a time line has its marks: [[time, whether a day begins there], ...]. They follow the clock on the wall, also
 * in a period in which the clocks change.
 * @param every how far apart, in milliseconds
 */
export function timeMarks(from, to, every) {
  const HOUR = 3_600_000, DAY = 24 * HOUR, wall = (t) => t - new Date(t).getTimezoneOffset() * 60_000, out = [];
  const starts = (t) => { const d = new Date(t); return !d.getHours() && !d.getMinutes(); };
  if (every <= HOUR) {
    const zone = wall(to) - to; // every zone changes its clocks by a multiple of such a step, or nearly
    for (let t = Math.ceil((from + zone) / every) * every - zone; t <= to; t += every) out.push([t, starts(t)]);
    return out;
  }
  for (let w = Math.floor(wall(from) / every) * every; ; w += every) {
    const d = new Date(w), t = new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes()).getTime();
    if (t > to) return out;
    // An hour that the clocks leave out is shown as the next one. Two marks must not end up on each other.
    if (t >= from && !(t - out.at(-1)?.[0] < every * 0.75)) out.push([t, w % DAY === 0]);
  }
}

/** Move a window without changing its length or leaving the period. */
export function panBy([a, b], [from, to], ms) {
  if (b - a >= to - from) return null;
  const start = clamp(a + ms, from, to - (b - a));
  return [start, start + b - a];
}

/** The window that puts two moments back under the two fingers holding them. */
export function pinch([t1, t2], [x1, x2], [left, right], whole, least) {
  const wide = Math.max(24, Math.abs(x2 - x1)), apart = Math.abs(t2 - t1);
  const span = Math.max(least, (apart / wide) * (right - left));
  if (span >= (whole[1] - whole[0]) * 0.99) return null;
  const start = clamp((t1 + t2) / 2 - (((x1 + x2) / 2 - left) / (right - left)) * span, whole[0], whole[1] - span);
  return [start, start + span];
}

/**
 * Drag, pinch, wheel and double-click on `el`.
 * @param now  () => { win, whole, left, right }, the last two in pixels from the left edge of `el`, or null while nothing is drawn
 * @param set  called with the new window
 * @returns () => whether a gesture is under way, so that the pointer is not also used for reading values
 */
export function gestures(el, { now, set, least }) {
  const down = new Map(); // pointer id => x
  let held = null, moved = false, startX = 0;
  const xOf = (e) => e.clientX - el.getBoundingClientRect().left;
  const timeAt = (v, x) => v.win[0] + ((clamp(x, v.left, v.right) - v.left) / (v.right - v.left)) * (v.win[1] - v.win[0]);
  const zoomed = (v) => v.win[1] - v.win[0] < (v.whole[1] - v.whole[0]) * 0.99;
  /** Remember which moments the pointers are holding. Also after a finger is added or lifted. */
  const hold = () => {
    const v = now();
    held = v && down.size ? [...down.values()].slice(0, 2).map((x) => timeAt(v, x)) : null;
    startX = [...down.values()][0];
    moved = moved && down.size > 0;
  };
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (e.isPrimary) { // the first finger: any other is left over from a gesture whose end was missed
      down.clear();
      moved = false;
    }
    if (e.pointerType !== 'mouse') el.setPointerCapture(e.pointerId);
    down.set(e.pointerId, xOf(e));
    hold();
  });
  el.addEventListener('pointermove', (e) => {
    if (!down.has(e.pointerId)) return;
    down.set(e.pointerId, xOf(e));
    const v = now(), xs = [...down.values()];
    if (!v || !held) return;
    if (xs.length > 1) {
      moved = true;
      set(pinch(held, xs, [v.left, v.right], v.whole, least));
    } else if (zoomed(v) && (moved || Math.abs(xs[0] - startX) > 4)) {
      if (!moved) el.setPointerCapture(e.pointerId);
      moved = true;
      set(panBy(v.win, v.whole, held[0] - timeAt(v, xs[0])));
    }
  });
  const up = (e) => { if (down.delete(e.pointerId)) hold(); };
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) el.addEventListener(type, up);
  // A mouse button released outside the chart.
  el.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse' && !moved) up(e); });
  // Two fingers zoom the chart; one finger up or down still scrolls the page.
  el.addEventListener('touchstart', (e) => { if (e.touches.length > 1 && e.cancelable) e.preventDefault(); }, { passive: false });
  el.addEventListener('touchmove', (e) => { if (e.touches.length > 1 && e.cancelable) e.preventDefault(); }, { passive: false });
  el.addEventListener('wheel', (e) => {
    const v = now(), px = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1; // lines, pages or pixels
    if (!v) return;
    // Touchpads report a pinch as Ctrl + wheel. The wheel alone scrolls the page, as everywhere else.
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      set(zoomBy(v.win, v.whole, Math.exp(clamp(e.deltaY * px, -60, 60) * 0.005), least, timeAt(v, xOf(e))));
    } else {
      const sideways = (e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX) * px;
      if (!zoomed(v) || Math.abs(sideways) <= (e.shiftKey ? 0 : Math.abs(e.deltaY * px))) return;
      e.preventDefault();
      set(panBy(v.win, v.whole, (sideways / (v.right - v.left)) * (v.win[1] - v.win[0])));
    }
  }, { passive: false });
  el.addEventListener('dblclick', (e) => { const v = now(); if (v) set(zoomBy(v.win, v.whole, 0.5, least, timeAt(v, xOf(e)))); });
  return () => moved;
}
