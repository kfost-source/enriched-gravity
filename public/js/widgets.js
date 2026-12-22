// SPDX-License-Identifier: AGPL-3.0-or-later
// Dashboard widgets: one card per channel. Sensors show a value with a trend;
// actuators add a control that sends a bounded command to the hub.
import { h, s, toggle, fmtValue } from './dom.js';

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

function sparkline() {
  const line = s('polyline', { fill: 'none', stroke: '#3ddc97', 'stroke-width': 1.6, 'stroke-linejoin': 'round', 'vector-effect': 'non-scaling-stroke' });
  const area = s('polygon', { fill: '#3ddc97', 'fill-opacity': 0.09 });
  const el = s('svg', { class: 'sparkline', viewBox: '0 0 100 30', preserveAspectRatio: 'none', 'aria-hidden': 'true' }, area, line);
  return {
    el,
    draw(points) {
      if (points.length < 2) return;
      const vs = points.map((p) => p[1]), lo = Math.min(...vs), hi = Math.max(...vs), span = hi - lo || 1;
      const t0 = points[0][0], dt = points.at(-1)[0] - t0 || 1;
      const pts = points.map(([t, v]) => `${(((t - t0) / dt) * 100).toFixed(1)},${(27 - ((v - lo) / span) * 24).toFixed(1)}`).join(' ');
      line.setAttribute('points', pts);
      area.setAttribute('points', `0,30 ${pts} 100,30`);
    },
  };
}

function gauge(ch) {
  // 240° arc, r = 40, centred at (50, 50).
  const R = 40, START = 150, SWEEP = 240;
  const pt = (deg) => [50 + R * Math.cos((deg * Math.PI) / 180), 50 + R * Math.sin((deg * Math.PI) / 180)];
  const arc = (f) => {
    const [x0, y0] = pt(START), [x1, y1] = pt(START + SWEEP * f);
    return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${R} ${R} 0 ${SWEEP * f > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
  };
  const fg = s('path', { fill: 'none', stroke: '#3ddc97', 'stroke-width': 7, 'stroke-linecap': 'round' });
  const el = s('svg', { viewBox: '0 0 100 84', width: 104, height: 87, 'aria-hidden': 'true' }, s('path', { d: arc(1), fill: 'none', stroke: '#2a3f38', 'stroke-width': 7, 'stroke-linecap': 'round' }), fg);
  return { el, set: (v) => fg.setAttribute('d', arc(clamp((v - ch.min) / (ch.max - ch.min), 0.001, 1))) };
}

/**
 * @param ch       channel definition
 * @param command  (key, value) => Promise<{status}>  sends a command (actuators only)
 */
export function createWidget(ch, command) {
  const valueEl = h('span', '–'), unit = h('small', ch.type === 'boolean' ? '' : ch.unit);
  const state = h('div.state');
  const dot = h('span.dot', { style: { color: 'var(--faint)' } });
  const card = h('div.card.flat.widget', { 'data-key': ch.key }, h('div.head', h('span', { title: ch.key }, ch.label), dot));
  const points = [];
  let last = null, spark = null, viz = null, level = null, control = null, pendingUntil = 0;

  if (ch.kind === 'sensor') {
    if (ch.widget === 'gauge' && ch.type === 'number') {
      viz = gauge(ch);
      card.append(h('div.body', viz.el, h('div.val', valueEl, unit)));
    } else if (ch.widget === 'level' && ch.type === 'number') {
      level = h('i');
      card.append(h('div.body', h('div.levelbar', level), h('div.val', valueEl, unit)));
    } else card.append(h('div.val', valueEl, unit));
    if (ch.type === 'number') {
      spark = sparkline();
      card.append(spark.el);
    }
    card.append(state);
  } else {
    const send = async (value) => {
      state.textContent = 'Sending…';
      pendingUntil = Date.now() + 4000;
      try {
        const r = await command(ch.key, value);
        state.textContent = r.status === 'acked' ? 'Applied' : 'Sent, waiting for the controller…';
      } catch (e) {
        state.textContent = e.message;
        pendingUntil = 0;
        if (last !== null) show(last);
      }
    };
    if (ch.type === 'boolean') {
      control = toggle(false, (on, btn) => { btn.setAttribute('aria-checked', String(on)); send(on ? 1 : 0); }, ch.label);
      card.append(h('div.body', control, h('div.val', valueEl)));
    } else {
      const range = h('input.range.plain', { type: 'range', min: ch.min, max: ch.max, step: ch.step, 'aria-label': ch.label });
      const apply = h('button.btn.sm.primary', { type: 'button', disabled: true }, 'Apply');
      const target = h('span.num.small.muted');
      range.addEventListener('input', () => { target.textContent = `→ ${fmtValue(ch, Number(range.value))} ${ch.unit}`; apply.disabled = false; pendingUntil = Date.now() + 15000; });
      apply.addEventListener('click', () => { apply.disabled = true; target.textContent = ''; send(Number(range.value)); });
      control = range;
      card.append(h('div.val', valueEl, unit), range, h('div.row.between', target, apply));
    }
    card.append(state);
  }

  function show(v) {
    valueEl.textContent = fmtValue(ch, v);
    viz?.set(v);
    if (level) level.style.setProperty('height', `${clamp(((v - ch.min) / (ch.max - ch.min)) * 100, 0, 100)}%`);
    // Do not fight the owner's hand while they are adjusting a control.
    if (control && Date.now() > pendingUntil) {
      if (ch.type === 'boolean') control.setAttribute('aria-checked', String(!!v));
      else control.value = v;
    }
    const warn = (ch.warnLow !== undefined && v < ch.warnLow) || (ch.warnHigh !== undefined && v > ch.warnHigh);
    card.classList.toggle('warn', warn);
    if (ch.kind === 'sensor') state.textContent = warn ? (v < ch.warnLow ? `Below ${ch.warnLow} ${ch.unit}` : `Above ${ch.warnHigh} ${ch.unit}`) : '';
  }

  return {
    el: card,
    key: ch.key,
    update(v, t) {
      last = v;
      this.t = t;
      show(v);
      card.classList.remove('stale');
      dot.style.setProperty('color', '#3ddc97');
      if (spark) {
        points.push([t, v]);
        if (points.length > 240) points.shift();
        spark.draw(points);
      }
    },
    history(hist) {
      if (!spark) return;
      points.unshift(...hist.filter(([t]) => !points.length || t < points[0][0]));
      spark.draw(points);
    },
    /** Called on a timer: grey out values that have stopped arriving. */
    tick(now) {
      const stale = !this.t || now - this.t > 20000;
      card.classList.toggle('stale', stale);
      if (stale) dot.style.setProperty('color', 'var(--faint)');
    },
    note(text) {
      if (ch.kind === 'actuator') state.textContent = text;
    },
  };
}
