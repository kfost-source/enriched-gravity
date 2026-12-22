// SPDX-License-Identifier: AGPL-3.0-or-later
// 2D digital twin: a front elevation or top plan of the same scene, drawn as SVG.
// Lighter than WebGL (useful on small or battery-powered devices) and readable as a schematic.
import { s } from './dom.js';

const U = 100; // SVG units per metre
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const COLORS = {
  box: '#5f7d73', cylinder: '#5f7d73', sphere: '#5f7d73', frame: '#8b9a95', tank: '#36c5d6', reservoir: '#36c5d6', valve: '#f2b84b',
  pump: '#3ddc97', grow_tray: '#3fae5a', grow_light: '#ffe2a0', solar_panel: '#4f8fe6', battery: '#3ddc97', sensor: '#36c5d6',
  controller: '#9fb3ac', fan: '#36c5d6', pipe: '#3d8fa0', wire: '#f2b84b', duct: '#6d7f79',
};
const ROUND = new Set(['cylinder', 'sphere', 'tank', 'sensor']);
const LEVEL = new Set(['tank', 'reservoir', 'battery']);

export class Twin2D {
  constructor(host, { onSelect } = {}) {
    this.host = host;
    this.onSelect = onSelect;
    this.plane = 'front';
    this.showLabels = true;
    this.scene = { objects: [], links: [] };
    this.channels = new Map();
    this.values = {};
    this.selected = null;
    this.svg = s('svg', { class: 'plan', role: 'img', 'aria-label': '2D schematic of the system' });
    host.append(this.svg);
    this.bind();
  }

  setScene(scene, channels, keepView = false) {
    this.scene = scene;
    this.channels = new Map(channels.map((c) => [c.key, c]));
    this.build(keepView);
  }
  setPlane(plane) {
    this.plane = plane;
    this.build(false);
  }
  setValues(values) {
    this.values = values;
    this.update();
  }
  setLabels(on) {
    this.showLabels = on;
    this.labelLayer?.setAttribute('visibility', on ? 'visible' : 'hidden');
  }
  select(id) {
    this.selected = id;
    for (const [oid, r] of this.refs) r.g.classList.toggle('sel', oid === id);
  }
  resetView() {
    this.view = { ...this.homeView };
    this.applyView();
  }

  frac(key) {
    const c = this.channels.get(key), v = this.values[key];
    if (!c || v === undefined) return 0;
    return c.type === 'boolean' ? (v ? 1 : 0) : clamp((v - c.min) / (c.max - c.min), 0, 1);
  }

  /** Project a scene point onto the drawing plane. */
  pt(p) {
    return this.plane === 'top' ? [p[0] * U, p[2] * U] : [p[0] * U, -p[1] * U];
  }

  build(keepView) {
    const svg = this.svg, top = this.plane === 'top';
    svg.replaceChildren();
    this.refs = new Map();
    this.flows = [];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const grow = (x, y) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); };

    const shapes = this.scene.objects.map((o) => {
      const yaw = typeof o.rotation === 'number' ? o.rotation : Array.isArray(o.rotation) ? o.rotation[1] : 0;
      const c = Math.abs(Math.cos((yaw * Math.PI) / 180)), sn = Math.abs(Math.sin((yaw * Math.PI) / 180));
      const [w, hh, d] = o.size;
      // Footprint on the plane: the top view rotates the true rectangle, the front view uses its silhouette width.
      const rw = (top ? w : c * w + sn * d) * U, rh = (top ? d : hh) * U;
      const [cx, by] = this.pt(o.position);
      const cy = top ? by : by - rh / 2;
      grow(cx - rw / 2 - (top ? rh / 2 : 0), cy - rh / 2 - (top ? rw / 2 : 0));
      grow(cx + rw / 2 + (top ? rh / 2 : 0), cy + rh / 2 + (top ? rw / 2 : 0));
      return { o, cx, cy, rw, rh, yaw, area: rw * rh, depth: top ? o.position[1] : -o.position[2] };
    });
    for (const l of this.scene.links) for (const p of l.path) grow(...this.pt(p));
    if (!Number.isFinite(x0)) { x0 = -100; y0 = -100; x1 = 100; y1 = 100; }
    const pad = Math.max(30, (x1 - x0) * 0.08);
    this.homeView = { x: x0 - pad, y: y0 - pad * 1.2, w: x1 - x0 + pad * 2, h: y1 - y0 + pad * 2.6 };
    if (!keepView || !this.view) this.view = { ...this.homeView };
    const fs = clamp(Math.max(this.homeView.w, this.homeView.h * 1.6) / 70, 5, 60);
    this.fs = fs;

    // Background grid (1 m squares) and, in the front view, the floor line.
    const defs = s('defs', null, s('pattern', { id: 'eg-grid', width: U, height: U, patternUnits: 'userSpaceOnUse' }, s('path', { d: `M${U} 0H0V${U}`, fill: 'none', stroke: '#16241f', 'stroke-width': fs * 0.06 })));
    svg.append(defs, s('rect', { x: -1e5, y: -1e5, width: 2e5, height: 2e5, fill: 'url(#eg-grid)' }));
    if (!top) svg.append(s('line', { x1: -1e5, x2: 1e5, y1: 0, y2: 0, stroke: '#2a3f38', 'stroke-width': fs * 0.12 }));

    const body = s('g'), linkLayer = s('g', { fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
    this.labelLayer = s('g', { 'font-size': fs, 'text-anchor': 'middle', 'paint-order': 'stroke', stroke: '#070b0a', 'stroke-width': fs * 0.28, 'stroke-linejoin': 'round', visibility: this.showLabels ? 'visible' : 'hidden' });

    // Large things first so small parts stay clickable on top of the structures that contain them.
    shapes.sort((a, b) => (b.o.type === 'frame') - (a.o.type === 'frame') || b.area - a.area || a.depth - b.depth);
    for (const sh of shapes) {
      const { o, cx, cy, rw, rh } = sh, col = o.color || COLORS[o.type] || COLORS.box, sw = fs * 0.14;
      const g = s('g', { class: 'obj', 'data-id': o.id, transform: top && sh.yaw ? `rotate(${-sh.yaw} ${cx} ${cy})` : null });
      const isFrame = o.type === 'frame';
      const round = top ? ROUND.has(o.type) : o.type === 'sphere' || o.type === 'sensor';
      const base = { class: 'shape', fill: col, 'fill-opacity': isFrame ? (o.opacity ? 0.04 : 0) : 0.13, stroke: col, 'stroke-width': sw, 'stroke-dasharray': isFrame ? `${fs * 0.6} ${fs * 0.4}` : null };
      const shape = round ? s('ellipse', { ...base, cx, cy, rx: rw / 2, ry: rh / 2 }) : s('rect', { ...base, x: cx - rw / 2, y: cy - rh / 2, width: rw, height: rh, rx: Math.min(rw, rh) * 0.12 });
      g.append(shape);
      const ref = { g, o, shape };

      if (LEVEL.has(o.type)) {
        const inset = Math.min(rw, rh) * 0.1, clipId = `eg-clip-${o.id}`;
        defs.append(s('clipPath', { id: clipId }, round ? s('ellipse', { cx, cy, rx: rw / 2 - inset, ry: rh / 2 - inset }) : s('rect', { x: cx - rw / 2 + inset, y: cy - rh / 2 + inset, width: rw - inset * 2, height: rh - inset * 2, rx: Math.min(rw, rh) * 0.08 })));
        ref.fill = s('rect', { x: cx - rw / 2, width: rw, y: cy + rh / 2, height: 0, fill: col, 'fill-opacity': 0.55, 'clip-path': `url(#${clipId})` });
        ref.span = [cy + rh / 2 - inset, rh - inset * 2];
        g.append(ref.fill);
      } else if (o.type === 'valve') {
        const r = Math.min(rw, rh) * 0.42;
        g.append(s('path', { d: `M${cx - r} ${cy - r * 0.7}L${cx + r} ${cy + r * 0.7}V${cy - r * 0.7}L${cx - r} ${cy + r * 0.7}Z`, fill: col, 'fill-opacity': 0.5, stroke: col, 'stroke-width': sw * 0.7 }));
      } else if (o.type === 'pump') {
        const r = Math.min(rw, rh) * 0.34;
        g.append(s('circle', { cx, cy, r, fill: 'none', stroke: col, 'stroke-width': sw }), s('path', { d: `M${cx - r * 0.5} ${cy - r * 0.6}L${cx + r * 0.75} ${cy}L${cx - r * 0.5} ${cy + r * 0.6}Z`, fill: col }));
      } else if (o.type === 'fan') {
        const r = Math.min(rw, rh) * 0.36;
        g.append(s('path', { d: `M${cx - r} ${cy}H${cx + r}M${cx} ${cy - r}V${cy + r}`, stroke: col, 'stroke-width': sw }));
      } else if (o.type === 'grow_tray' && !top && o.props?.plants !== false) {
        const n = clamp(Math.round(o.size[0] / 0.17), 1, 12), r = Math.min(rw / n, 22) * 0.36;
        for (let i = 0; i < n; i++) g.append(s('circle', { cx: cx - rw / 2 + (i + 0.5) * (rw / n), cy: cy - rh / 2 - r * 0.8, r, fill: '#3fae5a', 'fill-opacity': 0.75 }));
      } else if (o.type === 'grow_light' && !top) {
        const thr = (o.props?.throw ?? 0.35) * U;
        ref.beam = s('path', { d: `M${cx - rw / 2} ${cy + rh / 2}H${cx + rw / 2}L${cx + rw / 2 + thr * 0.25} ${cy + rh / 2 + thr}H${cx - rw / 2 - thr * 0.25}Z`, fill: col, 'fill-opacity': 0 });
        g.append(ref.beam);
      } else if (o.type === 'solar_panel') {
        const n = 4;
        for (let i = 1; i < n; i++) g.append(s('line', { x1: cx - rw / 2 + (i * rw) / n, x2: cx - rw / 2 + (i * rw) / n, y1: cy - rh / 2, y2: cy + rh / 2, stroke: col, 'stroke-width': sw * 0.5, opacity: 0.6 }));
      }
      if (o.label) {
        ref.text = s('text', { x: cx, y: cy + rh / 2 + fs * 1.25 }, s('tspan', null, o.label), s('tspan', { fill: '#3ddc97', 'font-family': 'ui-monospace, monospace', dx: fs * 0.4 }));
        this.labelLayer.append(ref.text);
      }
      this.refs.set(o.id, ref);
      body.append(g);
    }

    for (const l of this.scene.links) {
      const col = l.color || COLORS[l.type] || COLORS.pipe;
      const width = Math.max(fs * (l.type === 'wire' ? 0.1 : 0.22), (l.radius ?? 0.014) * 2 * U);
      const points = l.path.map((p) => this.pt(p).map((n) => n.toFixed(1)).join(',')).join(' ');
      linkLayer.append(s('polyline', { points, stroke: col, 'stroke-width': width, opacity: l.type === 'wire' ? 0.7 : 0.9 }));
      if (l.bind?.flow) {
        const fl = s('polyline', { points, stroke: '#eafffa', 'stroke-width': width * 0.45, visibility: 'hidden', class: 'flow' });
        linkLayer.append(fl);
        this.flows.push({ el: fl, key: l.bind.flow });
      }
    }
    // Nudge labels apart so stacked parts stay readable (widths are estimated: no layout reads needed).
    const placed = [];
    const labels = [...this.refs.values()].filter((r) => r.text).map((r) => ({ el: r.text, x: Number(r.text.getAttribute('x')), y: Number(r.text.getAttribute('y')), w: (r.o.label.length + (r.o.bind ? 9 : 0)) * fs * 0.56 }));
    labels.sort((a, b) => a.y - b.y || a.x - b.x);
    for (const l of labels) {
      for (let guard = 0; guard < 40 && placed.some((q) => Math.abs(q.x - l.x) < (q.w + l.w) / 2 && Math.abs(q.y - l.y) < fs * 1.15); guard++) l.y += fs * 1.2;
      l.el.setAttribute('y', l.y);
      placed.push(l);
    }
    svg.append(body, linkLayer, this.labelLayer);
    this.applyView();
    this.select(this.selected);
    this.update();
  }

  update() {
    if (!this.refs) return;
    for (const { o, fill, span, beam, text, shape } of this.refs.values()) {
      if (fill) {
        const f = o.bind?.level ? this.frac(o.bind.level) : 0.6;
        fill.setAttribute('y', span[0] - span[1] * f);
        fill.setAttribute('height', span[1] * f);
      }
      if (o.bind?.state && !LEVEL.has(o.type) && o.type !== 'frame') {
        const f = this.frac(o.bind.state);
        shape.setAttribute('fill-opacity', 0.1 + 0.5 * f);
        if (beam) beam.setAttribute('fill-opacity', 0.16 * f);
      }
      if (text) {
        const key = o.bind?.value || o.bind?.level || o.bind?.state, c = this.channels.get(key), v = this.values[key];
        text.lastChild.textContent = !c || v === undefined ? '' : c.type === 'boolean' ? (v ? 'on' : 'off') : `${Number(v).toFixed(c.precision ?? 1)}${c.unit ? ' ' + c.unit : ''}`;
      }
    }
    for (const f of this.flows) f.el.setAttribute('visibility', this.frac(f.key) > 0 ? 'visible' : 'hidden');
  }

  applyView() {
    const v = this.view;
    this.svg.setAttribute('viewBox', `${v.x} ${v.y} ${v.w} ${v.h}`);
  }

  bind() {
    const svg = this.svg;
    let drag = null, moved = 0;
    const scaleOf = () => {
      const r = svg.getBoundingClientRect();
      return Math.max(this.view.w / r.width, this.view.h / r.height);
    };
    svg.addEventListener('pointerdown', (e) => {
      svg.setPointerCapture(e.pointerId);
      drag = [e.clientX, e.clientY];
      moved = 0;
    });
    svg.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const k = scaleOf(), dx = e.clientX - drag[0], dy = e.clientY - drag[1];
      drag = [e.clientX, e.clientY];
      moved += Math.abs(dx) + Math.abs(dy);
      this.view.x -= dx * k;
      this.view.y -= dy * k;
      this.applyView();
    });
    const up = (e) => {
      if (!drag) return;
      drag = null;
      if (moved < 5 && e.type === 'pointerup') {
        // Pointer capture retargets the event to the <svg>, so find what is under the cursor.
        const id = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('.obj')?.getAttribute('data-id') || null;
        this.select(id);
        this.onSelect?.(id);
      }
    };
    svg.addEventListener('pointerup', up);
    svg.addEventListener('pointercancel', up);
    svg.addEventListener('wheel', (e) => {
      e.preventDefault();
      const r = svg.getBoundingClientRect(), f = clamp(Math.exp(e.deltaY * 0.0012), 0.5, 2), v = this.view;
      const nw = clamp(v.w * f, this.homeView.w * 0.08, this.homeView.w * 6), k = nw / v.w;
      const mx = v.x + ((e.clientX - r.left) / r.width) * v.w, my = v.y + ((e.clientY - r.top) / r.height) * v.h;
      this.view = { x: mx - (mx - v.x) * k, y: my - (my - v.y) * k, w: nw, h: v.h * k };
      this.applyView();
    }, { passive: false });
  }

  destroy() {
    this.svg.remove();
  }
}
