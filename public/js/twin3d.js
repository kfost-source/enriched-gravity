// SPDX-License-Identifier: AGPL-3.0-or-later
// 3D digital twin. A small, dependency-free WebGL renderer that draws a validated
// scene description (see server/schema.js) from built-in procedural parts.
// The scene is data: nothing in it is executed, and all text goes through textContent.
import { h, withUnit } from './dom.js';
import { MARK, STRIDE, haveModel, loadModel } from './models.js';

const DEG = Math.PI / 180;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/* ---------- tiny linear algebra (3x3 row-major, 4x4 column-major) ---------- */
const I3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const rx = (a) => { const c = Math.cos(a), s = Math.sin(a); return [1, 0, 0, 0, c, -s, 0, s, c]; };
const ry = (a) => { const c = Math.cos(a), s = Math.sin(a); return [c, 0, s, 0, 1, 0, -s, 0, c]; };
const rz = (a) => { const c = Math.cos(a), s = Math.sin(a); return [c, -s, 0, s, c, 0, 0, 0, 1]; };
function mul3(a, b) {
  const o = new Array(9);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
  return o;
}
const app3 = (m, v) => [m[0] * v[0] + m[1] * v[1] + m[2] * v[2], m[3] * v[0] + m[4] * v[1] + m[5] * v[2], m[6] * v[0] + m[7] * v[1] + m[8] * v[2]];
const appT3 = (m, v) => [m[0] * v[0] + m[3] * v[1] + m[6] * v[2], m[1] * v[0] + m[4] * v[1] + m[7] * v[2], m[2] * v[0] + m[5] * v[1] + m[8] * v[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const norm = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
/** Rotation whose local Y axis points along dir (for pipe segments). */
function alongY(dir) {
  const y = norm(dir);
  const ref = Math.abs(y[1]) > 0.99 ? [1, 0, 0] : [0, 1, 0];
  const x = norm(cross(ref, y));
  const z = cross(x, y);
  return [x[0], y[0], z[0], x[1], y[1], z[1], x[2], y[2], z[2]];
}
function mul4(a, b) {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  return o;
}
function perspective(fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2);
  const o = new Float32Array(16);
  o[0] = f / aspect; o[5] = f; o[10] = (far + near) / (near - far); o[11] = -1; o[14] = (2 * far * near) / (near - far);
  return o;
}
function lookAt(eye, target) {
  const f = norm(sub(target, eye));
  const r = norm(cross(f, [0, 1, 0]));
  const u = cross(r, f);
  const o = new Float32Array(16);
  o[0] = r[0]; o[4] = r[1]; o[8] = r[2]; o[12] = -dot(r, eye);
  o[1] = u[0]; o[5] = u[1]; o[9] = u[2]; o[13] = -dot(u, eye);
  o[2] = -f[0]; o[6] = -f[1]; o[10] = -f[2]; o[14] = dot(f, eye);
  o[15] = 1;
  return { m: o, f, r, u };
}

/* ---------- unit geometry ---------- */
function boxGeo() {
  const v = [], idx = [];
  for (let a = 0; a < 3; a++) for (const sgn of [1, -1]) {
    const n = [0, 0, 0], u = [0, 0, 0], w = [0, 0, 0];
    n[a] = sgn; u[(a + 1) % 3] = 1; w[(a + 2) % 3] = 1;
    const base = v.length / 6;
    for (const [su, sw] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) v.push(n[0] * 0.5 + u[0] * su * 0.5 + w[0] * sw * 0.5, n[1] * 0.5 + u[1] * su * 0.5 + w[1] * sw * 0.5, n[2] * 0.5 + u[2] * su * 0.5 + w[2] * sw * 0.5, ...n);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return { v, idx };
}
function cylGeo(seg = 28) {
  const v = [], idx = [];
  for (let i = 0; i <= seg; i++) {
    const a = (i / seg) * Math.PI * 2, c = Math.cos(a), s = Math.sin(a);
    v.push(c * 0.5, -0.5, s * 0.5, c, 0, s, c * 0.5, 0.5, s * 0.5, c, 0, s);
    if (i < seg) idx.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2);
  }
  for (const y of [-0.5, 0.5]) {
    const centre = v.length / 6;
    v.push(0, y, 0, 0, y * 2, 0);
    for (let i = 0; i <= seg; i++) {
      const a = (i / seg) * Math.PI * 2;
      v.push(Math.cos(a) * 0.5, y, Math.sin(a) * 0.5, 0, y * 2, 0);
      if (i < seg) idx.push(centre, centre + 1 + i, centre + 2 + i);
    }
  }
  return { v, idx };
}
function sphereGeo(lat = 12, lon = 20) {
  const v = [], idx = [];
  for (let i = 0; i <= lat; i++) {
    const t = (i / lat) * Math.PI;
    for (let j = 0; j <= lon; j++) {
      const p = (j / lon) * Math.PI * 2;
      const n = [Math.sin(t) * Math.cos(p), Math.cos(t), Math.sin(t) * Math.sin(p)];
      v.push(n[0] * 0.5, n[1] * 0.5, n[2] * 0.5, ...n);
      if (i < lat && j < lon) {
        const a = i * (lon + 1) + j, b = a + lon + 1;
        idx.push(a, b, a + 1, a + 1, b, b + 1);
      }
    }
  }
  return { v, idx };
}
const EDGES = (() => {
  const c = [];
  for (let i = 0; i < 8; i++) c.push([(i & 1) - 0.5, ((i >> 1) & 1) - 0.5, ((i >> 2) & 1) - 0.5]);
  const out = [];
  for (let i = 0; i < 8; i++) for (const bit of [1, 2, 4]) if (!(i & bit)) out.push(...c[i], ...c[i | bit]);
  return out;
})();

const VS = `
attribute vec3 aPos; attribute vec3 aNor;
uniform mat4 uVP; uniform mat4 uM; uniform mat3 uN;
varying vec3 vN; varying vec3 vW;
void main() { vec4 w = uM * vec4(aPos, 1.0); vW = w.xyz; vN = uN * aNor; gl_Position = uVP * w; }`;
const FS = `
precision mediump float;
uniform vec4 uColor; uniform float uEmit; uniform vec3 uEye; uniform vec3 uFog; uniform vec3 uRim; uniform vec2 uFogRange;
varying vec3 vN; varying vec3 vW;
void main() {
  vec3 n = normalize(vN);
  vec3 view = normalize(uEye - vW);
  if (dot(n, view) < 0.0) n = -n;
  float key = max(dot(n, normalize(vec3(0.45, 0.8, 0.35))), 0.0);
  float fill = max(dot(n, normalize(vec3(-0.6, 0.25, -0.5))), 0.0);
  float sky = 0.5 + 0.5 * n.y;
  vec3 lit = uColor.rgb * (0.22 + 0.26 * sky + 0.72 * key + 0.16 * fill);
  float rim = pow(1.0 - max(dot(n, view), 0.0), 3.0);
  lit += rim * uRim;
  vec3 col = mix(lit, uColor.rgb, uEmit);
  float fog = smoothstep(uFogRange.x, uFogRange.y, length(uEye - vW));
  gl_FragColor = vec4(mix(col, uFog, fog * (1.0 - uEmit * 0.6)), uColor.a);
}`;
const LVS = 'attribute vec3 aPos; uniform mat4 uVP; uniform mat4 uM; void main() { gl_Position = uVP * uM * vec4(aPos, 1.0); }';
const LFS = 'precision mediump float; uniform vec4 uColor; void main() { gl_FragColor = uColor; }';

// Detailed models: real materials (roughness, metal, clear plastic) under an even studio light.
const MVS = `
attribute vec3 aPos; attribute vec3 aNor; attribute vec4 aCol; attribute vec4 aPar;
uniform mat4 uVP; uniform mat4 uM; uniform mat3 uN; uniform vec3 uLo; uniform vec3 uSpan;
varying vec3 vN; varying vec3 vW; varying vec3 vL; varying vec4 vC; varying vec4 vP;
void main() {
  vL = uLo + aPos * 65535.0 / 16383.0 * uSpan;
  vec4 w = uM * vec4(vL, 1.0);
  vW = w.xyz; vN = uN * aNor; vC = vec4(aCol.rgb * aCol.rgb, aCol.a); vP = aPar;
  gl_Position = uVP * w;
}`;
const MFS = `
precision highp float;
uniform vec3 uEye; uniform vec3 uKey; uniform vec3 uSide; uniform vec4 uTint; uniform vec4 uFill; uniform vec3 uFillAt; uniform vec4 uLamp; uniform vec4 uScreen; uniform float uHasScreen; uniform sampler2D uTex; uniform float uAmbient;
varying vec3 vN; varying vec3 vW; varying vec3 vL; varying vec4 vC; varying vec4 vP;
// What a surface mirrors: a dark floor, a light wall and two long lamps overhead.
vec3 studio(vec3 r, float rough) {
  float soft = 0.06 + rough * 0.5;
  float up = smoothstep(-0.25 - soft, 0.35 + soft, r.y);
  float lampA = smoothstep(0.16 + soft, 0.02, abs(r.x * 0.75 + r.z * 0.35 - 0.42)) * smoothstep(0.1, 0.55, r.y);
  float lampB = smoothstep(0.12 + soft, 0.02, abs(r.x * 0.9 - r.z * 0.2 + 0.55)) * smoothstep(0.0, 0.5, r.y);
  return mix(vec3(0.24, 0.245, 0.25), vec3(0.8, 0.83, 0.86), up) + (vec3(1.5) * lampA + vec3(0.9, 0.95, 1.0) * lampB) * (1.0 - rough * 0.75);
}
float gloss(vec3 n, vec3 l, vec3 v, float rough) {
  float a = max(rough * rough, 0.01), d = max(dot(n, normalize(l + v)), 0.0);
  float k = d * d * (a * a - 1.0) + 1.0;
  return a * a / (3.14159 * k * k) * 0.25;
}
void main() {
  float mark = vP.w * 255.0;
  vec3 n = normalize(vN), v = normalize(uEye - vW);
  if (dot(n, v) < 0.0) n = -n;
  vec3 base = vC.rgb;
  float alpha = vC.a, rough = vP.y, metal = vP.z, ao = vP.x, glow = 0.0;
  if (mark > ${MARK.display - 20}.0 && uHasScreen > 0.5) {
    vec2 uv = vec2((vL.z - uScreen.z) / (uScreen.w - uScreen.z), (vL.y - uScreen.x) / (uScreen.y - uScreen.x));
    base = texture2D(uTex, clamp(uv, 0.0, 1.0)).rgb; base *= base * 1.35; glow = 1.0;
  } else if (mark > ${MARK.fill - 20}.0 && uFill.a > 0.0) {
    float under = smoothstep(uFillAt.z + 0.0015, uFillAt.z - 0.0015, vL.y) * step(uFillAt.x - 0.03, vL.y);
    base = mix(base, uFill.rgb, under * uFill.a);
    base = mix(base, base * 0.45, smoothstep(0.0025, 0.001, abs(vL.y - uFillAt.z)) * uFill.a);
  } else if (mark > ${MARK.light - 20}.0 && mark < ${MARK.light + 20}.0) glow = 0.9;
  else if (mark > ${MARK.lamp - 20}.0 && mark < ${MARK.lamp + 20}.0) { if (uLamp.a > 0.0) base = uLamp.rgb; glow = mix(0.25, 0.85, uLamp.a); }
  vec3 k1 = uKey, k2 = uSide;
  float d1 = max(dot(n, k1), 0.0), d2 = max(dot(n, k2), 0.0), nv = max(dot(n, v), 0.0);
  float open = mix(1.0, ao, 0.92);
  vec3 light = vec3(1.0, 0.985, 0.96) * d1 * 0.85 * mix(open, 1.0, 0.35) + vec3(0.86, 0.93, 1.0) * d2 * 0.42 * open + mix(vec3(0.34, 0.34, 0.345), vec3(0.6, 0.61, 0.63), 0.5 + 0.5 * n.y) * open * uAmbient;
  vec3 f0 = mix(vec3(0.04), base, metal);
  vec3 fres = f0 + (max(vec3(1.0 - rough), f0) - f0) * pow(1.0 - nv, 5.0);
  vec3 shine = studio(reflect(-v, n), rough) * fres * mix(open, 1.0, 0.15) * mix(1.0, 0.55, rough * (1.0 - metal));
  shine += (gloss(n, k1, v, rough) * d1 * 1.6 + gloss(n, k2, v, rough) * d2 * 0.6) * fres * open;
  vec3 col = base * (1.0 - metal) * light + shine;
  col = mix(col, base * 1.15, glow);
  float edge = pow(1.0 - nv, 2.0);
  col = mix(col, uTint.rgb, uTint.a * (0.35 + 0.65 * edge));
  if (alpha < 0.99) alpha = clamp(alpha + max(shine.r, max(shine.g, shine.b)) * 0.6, 0.0, 1.0);
  col = col / (1.0 + max(max(col.r, max(col.g, col.b)) - 0.8, 0.0));
  gl_FragColor = vec4(pow(col, vec3(1.0 / 2.2)), alpha);
}`;

// Where only the surface counts, not its look.
const DFS = 'precision mediump float; void main() { gl_FragColor = vec4(1.0); }';
// Puts a finished picture back, with how far away everything in it is.
const PVS = 'attribute vec2 aPos; varying vec2 vAt; void main() { vAt = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }';
const PFS = `#extension GL_EXT_frag_depth : enable
precision highp float;
uniform sampler2D uTex; uniform sampler2D uFar; varying vec2 vAt;
void main() { gl_FragColor = vec4(texture2D(uTex, vAt).rgb, 1.0); gl_FragDepthEXT = texture2D(uFar, vAt).r; }`;

/* ---------- how fast this device draws ---------- */
const TOO_SLOW = 34, QUICK = 20; // ms for one picture; between the two nothing changes, so it never flips back and forth
const STILL = 200; // ms without a turn or zoom
const LEVELS = 1000; // ms between two whole pictures for a level that moves, or for any value on a slow device
/** Remembered while the page is open, so that the next drawing starts right. */
const pace = { fine: [], light: [], slow: false };
const middle = (list) => (list.length < 3 ? null : [...list].sort((a, b) => a - b)[1]);

/* ---------- colours ---------- */
const hex = (s) => [parseInt(s.slice(1, 3), 16) / 255, parseInt(s.slice(3, 5), 16) / 255, parseInt(s.slice(5, 7), 16) / 255];
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const C = {
  body: hex('#5f7d73'), dark: hex('#222d2a'), metal: hex('#8b9a95'), steel: hex('#50645d'), glass: hex('#a8dce4'), water: hex('#2bb3c9'),
  accent: hex('#4ecca3'), aqua: hex('#5aa9f0'), amber: hex('#f5c542'), danger: hex('#ff6161'), leaf: hex('#3fae5a'), soil: hex('#3a2f26'),
  lamp: hex('#fff0c9'), pv: hex('#10294a'), pvLit: hex('#2f7de0'), pipe: hex('#3d8fa0'), wire: hex('#f2b84b'), duct: hex('#6d7f79'),
};
const hash = (i) => { const x = Math.sin(i * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };

/* ---------- procedural parts: each returns pieces in the object's local frame (origin = bottom centre) ---------- */
const P = (g, p, s, c, extra) => ({ g, p, s, c, ...extra });
const BUILD = {
  box: (o, w, hh, d) => [P('box', [0, hh / 2, 0], [w, hh, d], o.c || C.body, { a: o.opacity })],
  cylinder: (o, w, hh, d) => [P('cyl', [0, hh / 2, 0], [w, hh, d], o.c || C.body, { a: o.opacity })],
  model: (o, w, hh, d) => [P('box', [0, hh / 2, 0], [w, hh, d], C.metal, { a: 0.12 })], // only until the model has arrived
  sphere: (o, w, hh, d) => [P('sph', [0, hh / 2, 0], [w, hh, d], o.c || C.body, { a: o.opacity })],
  frame(o, w, hh, d) {
    const t = clamp(Math.min(w, hh, d) * 0.035, 0.012, 0.09), c = o.c || C.metal, out = [];
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) out.push(P('box', [sx * (w - t) / 2, hh / 2, sz * (d - t) / 2], [t, hh, t], c));
    for (const y of [t / 2, hh - t / 2]) {
      for (const sz of [-1, 1]) out.push(P('box', [0, y, sz * (d - t) / 2], [w, t, t], c));
      for (const sx of [-1, 1]) out.push(P('box', [sx * (w - t) / 2, y, 0], [t, t, d], c));
    }
    const n = o.props?.shelves || 0;
    for (let i = 1; i <= n; i++) out.push(P('box', [0, (hh * i) / (n + 1), 0], [w - t, t * 0.5, d - t], C.steel));
    if (o.opacity) out.push(P('box', [0, hh / 2, 0], [w, hh, d], C.glass, { a: o.opacity }));
    return out;
  },
  tank: (o, w, hh, d, x) => vessel('cyl', o, w, hh, d, x),
  reservoir: (o, w, hh, d, x) => vessel('box', o, w, hh, d, x),
  valve(o, w, hh, d, x) {
    const open = o.bind?.state ? x.frac(o.bind.state) : 0.5, cy = hh * 0.36;
    return [
      P('cyl', [0, cy, 0], [hh * 0.5, w, d * 0.8], o.c || C.metal, { r: rz(90 * DEG) }),
      P('sph', [0, cy, 0], [hh * 0.66, hh * 0.66, d], o.c || C.steel),
      P('cyl', [0, hh * 0.72, 0], [hh * 0.14, hh * 0.4, hh * 0.14], C.steel),
      P('box', [0, hh * 0.95, 0], [w * 0.95, hh * 0.1, d * 0.28], mix(C.amber, C.accent, open), { r: ry((1 - open) * 90 * DEG), e: 0.35 }),
    ];
  },
  pump(o, w, hh, d, x) {
    const on = o.bind?.state ? x.frac(o.bind.state) > 0 : false;
    return [
      P('box', [0, hh * 0.08, 0], [w, hh * 0.16, d], C.dark),
      P('cyl', [-w * 0.14, hh * 0.56, 0], [hh * 0.7, w * 0.62, d * 0.8], o.c || C.steel, { r: rz(90 * DEG) }),
      P('cyl', [w * 0.3, hh * 0.56, 0], [hh * 0.84, d * 0.6, hh * 0.84], on ? C.accent : C.metal, { r: rx(90 * DEG), e: on ? 0.35 + 0.25 * Math.sin(x.t * 6) : 0 }),
    ];
  },
  grow_tray(o, w, hh, d) {
    const out = [P('box', [0, hh / 2, 0], [w, hh, d], o.c || C.dark), P('box', [0, hh * 0.97, 0], [w * 0.94, hh * 0.12, d * 0.9], C.soil)];
    if (o.props?.plants === false) return out;
    let nx = clamp(Math.round(w / 0.17), 1, 12), nz = clamp(Math.round(d / 0.17), 1, 6);
    while (nx * nz > 48) nx -= 1;
    const ps = Math.min(w / nx, d / nz) * 0.8;
    for (let i = 0; i < nx; i++) for (let j = 0; j < nz; j++) {
      const k = hash(i * 13 + j * 7 + o.seed), sz = ps * (0.75 + 0.35 * k);
      out.push(P('sph', [(i + 0.5) * (w / nx) - w / 2, hh + sz * 0.42, (j + 0.5) * (d / nz) - d / 2], [sz, sz * 0.9, sz], mix(C.leaf, C.accent, k * 0.35)));
    }
    return out;
  },
  grow_light(o, w, hh, d, x) {
    const I = o.bind?.state ? x.frac(o.bind.state) : 0.7, thr = o.props?.throw ?? 0.35;
    const out = [P('box', [0, hh / 2, 0], [w, hh, d], C.dark), P('box', [0, hh * 0.08, 0], [w * 0.95, hh * 0.3, d * 0.82], mix(C.steel, o.c || C.lamp, I), { e: I })];
    if (I > 0.02 && thr > 0) out.push(P('box', [0, -thr / 2, 0], [w * 1.04, thr, d * 1.5], o.c || C.lamp, { a: 0.03 + 0.09 * I, e: 1 }));
    return out;
  },
  solar_panel(o, w, hh, d, x) {
    const tilt = (o.props?.tilt ?? 20) * DEG, r = rx(-tilt), power = o.bind?.state ? x.frac(o.bind.state) : 0.35;
    const lift = Math.abs(Math.sin(tilt)) * d / 2 + hh / 2;
    return [
      P('box', [0, lift, 0], [w, hh, d], C.metal, { r }),
      P('box', add([0, lift, 0], app3(r, [0, hh * 0.35, 0])), [w * 0.96, hh * 0.6, d * 0.97], mix(C.pv, C.pvLit, power * 0.75), { r, e: 0.1 + 0.3 * power }),
    ];
  },
  battery(o, w, hh, d, x) {
    const soc = o.bind?.level ? x.frac(o.bind.level) : 0.7, bar = Math.max(0.01, hh * 0.76 * soc);
    return [
      P('box', [0, hh / 2, 0], [w, hh, d], o.c || C.dark),
      P('cyl', [-w * 0.25, hh * 1.03, 0], [w * 0.12, hh * 0.06, w * 0.12], C.danger),
      P('cyl', [w * 0.25, hh * 1.03, 0], [w * 0.12, hh * 0.06, w * 0.12], C.metal),
      P('box', [0, hh / 2, d / 2 + 0.004], [w * 0.46, hh * 0.82, 0.006], [0.03, 0.05, 0.045]),
      P('box', [0, hh * 0.12 + bar / 2, d / 2 + 0.009], [w * 0.36, bar, 0.006], soc > 0.5 ? C.accent : soc > 0.2 ? C.amber : C.danger, { e: 0.9 }),
    ];
  },
  sensor(o, w, hh, d, x) {
    const m = Math.max(w, d);
    return [P('cyl', [0, (hh - m / 2) / 2, 0], [w * 0.36, Math.max(0.002, hh - m / 2), d * 0.36], C.steel), P('sph', [0, hh - m / 2, 0], [m, m, m], o.c || C.aqua, { e: 0.55 + 0.3 * Math.sin(x.t * 2 + o.seed) })];
  },
  controller(o, w, hh, d, x) {
    const led = Math.min(w, hh, d) * 0.16;
    return [P('box', [0, hh / 2, 0], [w, hh, d], o.c || C.dark), P('box', [0, hh / 2, d / 2 + 0.002], [w * 0.8, hh * 0.8, 0.004], C.steel),
      P('sph', [w * 0.28, hh * 0.78, d / 2 + 0.006], [led, led, led], x.live ? C.accent : C.amber, { e: x.live ? 0.6 + 0.4 * Math.sin(x.t * 3 + o.seed) : 0.5 })];
  },
  fan(o, w, hh, d, x) {
    const on = o.bind?.state ? x.frac(o.bind.state) > 0 : true, th = on ? x.t * 9 : o.seed, q = rx(90 * DEG);
    const out = [P('cyl', [0, hh / 2, 0], [w, d, hh], o.c || C.steel, { r: q, a: 0.3 }), P('cyl', [0, hh / 2, 0], [w * 0.24, d * 1.1, hh * 0.24], C.dark, { r: q })];
    for (let k = 0; k < 3; k++) {
      const a = th + (k * Math.PI * 2) / 3;
      out.push(P('box', [Math.cos(a) * w * 0.25, hh / 2 + Math.sin(a) * hh * 0.25, 0], [w * 0.4, hh * 0.13, d * 0.25], on ? C.aqua : C.metal, { r: rz(a), e: on ? 0.3 : 0 }));
    }
    return out;
  },
};
function vessel(g, o, w, hh, d, x) {
  const lvl = o.bind?.level ? x.frac(o.bind.level) : 0.6, lh = Math.max(0.002, hh * 0.93 * lvl), rim = Math.max(0.006, hh * 0.03);
  return [
    P(g, [0, rim / 2, 0], [w * 1.03, rim, d * 1.03], C.steel),
    P(g, [0, hh * 0.03 + lh / 2, 0], [w * 0.9, lh, d * 0.9], o.c || C.water, { a: 0.88, e: 0.12 }),
    P(g, [0, hh / 2, 0], [w, hh, d], C.glass, { a: 0.16 }),
    P(g, [0, hh - rim / 2, 0], [w * 1.03, rim, d * 1.03], C.steel),
  ];
}

export class Twin3D {
  constructor(host, { onSelect, onMissing, onLost } = {}) {
    this.host = host;
    this.onSelect = onSelect;
    this.onMissing = onMissing;
    this.onLost = onLost;
    this.canvas = h('canvas', { tabindex: 0, 'aria-label': 'Interactive 3D model. Drag to orbit, scroll to zoom, arrow keys to rotate.' });
    this.labels = h('div.twin-labels');
    const gl = (this.gl = this.canvas.getContext('webgl', { antialias: true, alpha: false, powerPreference: 'low-power' }));
    if (!gl) throw new Error('This browser cannot show 3D.');
    this.prog = this.program(VS, FS, ['uVP', 'uM', 'uN', 'uColor', 'uEmit', 'uEye', 'uFog', 'uRim', 'uFogRange']);
    this.lprog = this.program(LVS, LFS, ['uVP', 'uM', 'uColor']);
    this.modelProg = null;
    this.models = new Map(); // the version of each model that is drawn now
    this.versions = new Map();
    this.probe = 0; // so many pictures are drawn only to measure how long one takes
    this.due = Infinity; // when changed values need a whole picture
    this.wholeAt = 0; // when the last whole picture was drawn
    this.kept = null; // the last finished picture, while nothing in it has changed
    this.covers = true;
    this.geo = { box: this.mesh(boxGeo()), cyl: this.mesh(cylGeo()), sph: this.mesh(sphereGeo()) };
    host.append(this.canvas, this.labels);
    this.edgeBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(EDGES), gl.STATIC_DRAW);
    this.gridBuf = gl.createBuffer();
    this.gridCount = 0;
    this.cam = { az: 35 * DEG, el: 24 * DEG, dist: 6, target: [0, 0.5, 0] };
    this.scene = { objects: [], links: [] };
    this.items = [];
    this.links = [];
    this.bounds = { centre: [0, 0, 0], radius: 1 };
    this.home = structuredClone(this.cam);
    this.channels = new Map();
    this.values = {};
    this.live = false;
    this.selected = null;
    this.hovered = null;
    this.showLabels = true;
    this.labelEls = new Map();
    this.t0 = performance.now();
    this.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.visible = true;
    this.loop = this.loop.bind(this);
    this.readTheme();
    this.bind();
    this.resize();
    this.dirty = true;
  }

  /** Background, grid and outline colours come from the light or dark look of twins, not from colours the owner chose. */
  readTheme() {
    const css = getComputedStyle(this.host.isConnected ? this.host : document.documentElement), pick = (name) => hex(css.getPropertyValue(name).trim());
    this.look = { bg: pick('--twin-bg'), grid: pick('--twin-grid'), hover: pick('--muted'), chosen: pick('--accent'), running: pick('--good'), light: document.documentElement.dataset.theme === 'light', rim: document.documentElement.dataset.theme === 'light' ? [0, 0, 0] : [0.2, 0.2, 0.2] };
    this.dirty = true;
  }

  /** Something in the picture is different: draw all of it. */
  set dirty(on) {
    this.changed = on;
    if (!on) return;
    this.kept = null;
    this.wake();
  }

  /** Look again in `ms`. Nothing runs while nothing changes. */
  wake(ms = 0) {
    if (this.gone || this.raf || document.hidden) return;
    const at = performance.now() + ms;
    if (ms > 4 && this.timer && this.timerAt <= at) return;
    clearTimeout(this.timer);
    this.timer = null;
    if (ms <= 4) this.raf = requestAnimationFrame(this.loop);
    else {
      this.timerAt = at;
      this.timer = setTimeout(() => { this.timer = null; this.wake(); }, ms);
    }
  }

  /** Get a detailed model for this drawing. Until it is there its parts are shown as see-through boxes.
   *  The light version comes first: it is there sooner, and tells if this device can draw the fine one. */
  needModel(name) {
    if (this.versions.has(name)) return;
    this.versions.set(name, {});
    if (haveModel(name, 'fine') && !pace.slow) this.getModel(name, 'fine');
    else this.getModel(name, 'light');
  }

  getModel(name, version) {
    const have = this.versions.get(name);
    if (have[version] !== undefined) return;
    have[version] = null;
    loadModel(name, version).then(({ head, vertices, indices }) => {
      if (this.gone) return;
      const gl = this.gl;
      this.modelProg ||= this.program(MVS, MFS, ['uVP', 'uM', 'uN', 'uLo', 'uSpan', 'uEye', 'uKey', 'uSide', 'uTint', 'uFill', 'uFillAt', 'uLamp', 'uScreen', 'uHasScreen', 'uTex', 'uAmbient'], ['aPos', 'aNor', 'aCol', 'aPar']);
      const vb = gl.createBuffer(), ib = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, vb);
      gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
      have[version] = { head, vb, ib, version };
      this.probe = 4;
      this.dirty = true;
      if (head.display && !this.paint) this.needScreen(name);
    }).catch(() => {
      if (this.gone) return;
      if (have.fine || have.light) return; // the other version is good enough
      if (version === 'light') return this.getModel(name, 'fine');
      this.versions.delete(name); // tried again the next time the design is drawn
      this.onMissing?.();
    });
  }

  /** Which version of each model to draw now. Returns the one that counts for the time a picture takes. */
  chooseModels(turning) {
    let version = null;
    for (const [name, { fine, light }] of this.versions) {
      const model = pace.slow && turning ? light || fine : fine || light;
      this.models.set(name, model || null);
      if (model) version = model.version;
    }
    return version;
  }

  /** A picture took `ms`. On a slow device the light version is shown while the view turns. */
  measured(version, ms) {
    const list = pace[version];
    list.push(ms);
    if (list.length > 3) list.shift();
    const now = middle(list);
    if (now === null) return;
    if (version === 'fine' && now > TOO_SLOW) pace.slow = true;
    if (version === 'fine' && now < QUICK) pace.slow = false;
    for (const name of this.versions.keys()) {
      if (version === 'fine' && pace.slow) this.getModel(name, 'light');
      if (version === 'light' && now <= TOO_SLOW) this.getModel(name, 'fine'); // else it is never fetched
    }
  }

  /** The machine's own touchscreen shows its control screen, painted from the same readings as the dashboard. */
  async needScreen(name) {
    if (name !== 'ndm-v3') return;
    const { paintScreen } = await import('./ndm3.js');
    if (this.gone) return;
    const gl = this.gl, canvas = h('canvas', { width: 2048, height: 1024 }), g = canvas.getContext('2d'), texture = gl.createTexture();
    let at = 0;
    this.paint = (now) => {
      if (!this.newValues) return;
      if (now - at < 400) return this.wake(400 - now + at);
      at = now;
      this.newValues = false;
      this.small = true;
      g.setTransform(canvas.width / 1280, 0, 0, canvas.height / 800, 0, 0);
      paintScreen(g, this.values, [...this.channels.values()], now / 1000);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.screenTexture = texture;
    };
    this.newValues = this.dirty = true;
    // The app's font may still be on its way.
    document.fonts?.load("600 20px 'DM Sans'").then(() => { this.newValues = this.dirty = true; }).catch(() => {});
  }

  program(vs, fs, uniforms, attributes = ['aPos', 'aNor']) {
    const gl = this.gl;
    const make = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
      return sh;
    };
    const p = gl.createProgram();
    gl.attachShader(p, make(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, make(gl.FRAGMENT_SHADER, fs));
    attributes.forEach((name, i) => gl.bindAttribLocation(p, i, name));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    const u = {};
    for (const n of uniforms) u[n] = gl.getUniformLocation(p, n);
    return { p, u };
  }

  mesh({ v, idx }) {
    const gl = this.gl;
    const vb = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vb);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(v), gl.STATIC_DRAW);
    const ib = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(idx), gl.STATIC_DRAW);
    return { vb, ib, n: idx.length };
  }

  /* ----- data ----- */

  setScene(scene, channels, keepCamera = false) {
    this.scene = scene;
    this.channels = new Map(channels.map((c) => [c.key, c]));
    this.newValues = true;
    this.items = scene.objects.map((o, i) => {
      const rot = typeof o.rotation === 'number' ? ry(o.rotation * DEG) : Array.isArray(o.rotation) ? mul3(mul3(ry(o.rotation[1] * DEG), rx(o.rotation[0] * DEG)), rz(o.rotation[2] * DEG)) : I3;
      return { o: { ...o, c: o.color ? hex(o.color) : null, seed: i * 1.7 }, R: rot, pos: o.position };
    });
    for (const { o } of this.items) if (o.type === 'model') this.needModel(o.props.model);
    this.links = scene.links.map((l) => {
      const seg = [];
      let total = 0;
      for (let i = 0; i < l.path.length - 1; i++) {
        const L = len(sub(l.path[i + 1], l.path[i]));
        seg.push(L);
        total += L;
      }
      const r = l.radius ?? (l.type === 'wire' ? 0.006 : l.type === 'duct' ? 0.06 : 0.014);
      return { l, seg, total, r, c: l.color ? hex(l.color) : C[l.type] || C.pipe };
    });
    // Bounds, for auto-framing and the ground grid.
    let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    const grow = (p) => { for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], p[i]); hi[i] = Math.max(hi[i], p[i]); } };
    for (const { o } of this.items) {
      const r = Math.hypot(o.size[0], o.size[2]) / 2;
      grow([o.position[0] - r, o.position[1], o.position[2] - r]);
      grow([o.position[0] + r, o.position[1] + o.size[1], o.position[2] + r]);
    }
    for (const l of scene.links) l.path.forEach(grow);
    if (!Number.isFinite(lo[0])) { lo = [-1, 0, -1]; hi = [1, 1, 1]; }
    this.bounds = { centre: scale(add(lo, hi), 0.5), radius: Math.max(0.3, len(sub(hi, lo)) / 2) };
    this.home = scene.camera
      ? { az: scene.camera.azimuth * DEG, el: scene.camera.elevation * DEG, dist: scene.camera.distance, target: [...scene.camera.target] }
      : { az: 35 * DEG, el: 22 * DEG, dist: this.bounds.radius * 2.7, target: [...this.bounds.centre] };
    if (!keepCamera) this.cam = structuredClone(this.home);
    this.buildGrid(scene.ground?.grid === false ? 0 : Math.max(scene.ground?.size || 0, this.bounds.radius * 2.6));
    this.labels.replaceChildren();
    this.labelEls.clear();
    for (const { o } of this.items) {
      if (!o.label) continue;
      const el = h('div.twin-label', h('span', o.label), h('b'));
      this.labels.append(el);
      this.labelEls.set(o.id, el);
    }
    if (this.selected && !scene.objects.some((o) => o.id === this.selected)) this.selected = null;
    this.updateLabelText();
    this.dirty = true;
  }

  buildGrid(size) {
    const gl = this.gl, v = [];
    if (size > 0) {
      const step = size <= 4 ? 0.25 : size <= 12 ? 0.5 : size <= 40 ? 1 : size / 40;
      const n = Math.ceil(size / 2 / step), cx = Math.round(this.bounds.centre[0] / step) * step, cz = Math.round(this.bounds.centre[2] / step) * step;
      for (let i = -n; i <= n; i++) v.push(cx + i * step, 0, cz - n * step, cx + i * step, 0, cz + n * step, cx - n * step, 0, cz + i * step, cx + n * step, 0, cz + i * step);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.gridBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(v), gl.STATIC_DRAW);
    this.gridCount = v.length / 3;
  }

  setValues(values, live) {
    this.values = values;
    this.live = live;
    this.newValues = true;
    this.updateLabelText();
    const { switches, levels } = this.stateOf();
    if (switches !== this.switches) this.due = Math.min(this.due, pace.slow ? this.wholeAt + LEVELS : 0);
    else if (levels !== this.levels) this.due = Math.min(this.due, this.wholeAt + LEVELS);
    Object.assign(this, { switches, levels, small: true }); // at least the touchscreen and labels
    this.wake();
  }

  /** What the picture shows of the values. A level counts in steps too small to see. */
  stateOf() {
    const switches = [this.live], levels = [];
    for (const { o } of this.items) {
      const level = this.frac(o.bind?.level), state = this.frac(o.bind?.state);
      switches.push(o.type === 'model' ? Math.round(state * 10) + (state > 0 ? '+' : '') : state);
      levels.push(o.type === 'model' ? Math.round(level * 250) : level);
    }
    for (const { l } of this.links) switches.push(this.frac(l.bind?.flow) > 0);
    return { switches: switches.join(), levels: levels.join() };
  }

  frac(key) {
    const c = this.channels.get(key), v = this.values[key];
    if (!c || v === undefined) return 0;
    return c.type === 'boolean' ? (v ? 1 : 0) : clamp((v - c.min) / (c.max - c.min), 0, 1);
  }

  updateLabelText() {
    for (const { o } of this.items) {
      const el = this.labelEls.get(o.id);
      if (!el) continue;
      const key = o.bind?.value || o.bind?.level || o.bind?.state, c = this.channels.get(key), v = this.values[key];
      el.lastChild.textContent = !c || v === undefined ? '' : c.type === 'boolean' && !c.labels ? (v ? 'on' : 'off') : withUnit(c, v);
      // A detailed model has dozens of parts, so only tanks and what is running or open carry a label.
      el.classList.toggle('quiet', o.type === 'model' && o.id !== this.selected && o.id !== this.hovered && !(o.bind?.level || (o.bind?.state && this.frac(o.bind.state) > 0)));
      el.classList.toggle('sel', o.id === this.selected);
    }
  }

  select(id) {
    this.selected = id;
    this.updateLabelText();
    this.dirty = true;
  }
  setLabels(on) {
    this.showLabels = on;
    this.labels.classList.toggle('hidden', !on);
    this.dirty = true;
  }
  /** Doors and panels that hide what is inside can be taken off the picture. */
  setCovers(on) {
    this.covers = on;
    this.dirty = true;
  }
  shown(o) {
    return this.covers || !o.props?.cover;
  }
  /** Bring one part close, seen from the side it is on. */
  focus(id) {
    const it = this.items.find(({ o }) => o.id === id);
    if (!it) return;
    const c = this.bounds.centre, at = add(it.pos, [0, it.o.size[1] / 2, 0]), dx = at[0] - c[0], dz = at[2] - c[2];
    const az = Math.hypot(dx, dz) > this.bounds.radius * 0.12 ? Math.atan2(dx, dz) : this.cam.az;
    this.cam = { az, el: 16 * DEG, dist: Math.max(...it.o.size, this.bounds.radius * 0.12) * 2.4, target: at };
    this.dirty = true;
  }
  /** Straight from the front or from above. */
  lookFrom(side) {
    this.cam = { ...structuredClone(this.home), az: 0, el: (side === 'top' ? 88 : 3) * DEG, target: [...this.bounds.centre], dist: this.bounds.radius * 3 };
    this.dirty = true;
  }
  resetView() {
    this.cam = structuredClone(this.home);
    this.dirty = true;
  }

  /* ----- interaction ----- */

  bind() {
    const cv = this.canvas, pts = new Map();
    let moved = 0, pinch = 0;
    const on = (el, ev, fn, opts) => { el.addEventListener(ev, fn, opts); (this.unbind ||= []).push(() => el.removeEventListener(ev, fn, opts)); };
    on(cv, 'pointerdown', (e) => {
      cv.setPointerCapture(e.pointerId);
      pts.set(e.pointerId, [e.clientX, e.clientY]);
      moved = 0;
      pinch = 0;
      cv.classList.add('dragging');
    });
    on(cv, 'pointermove', (e) => {
      const prev = pts.get(e.pointerId);
      if (!prev) {
        const id = this.pick(e);
        if (id !== this.hovered) { this.hovered = id; cv.style.setProperty('cursor', id ? 'pointer' : ''); this.updateLabelText(); this.dirty = true; }
        return;
      }
      const dx = e.clientX - prev[0], dy = e.clientY - prev[1];
      pts.set(e.pointerId, [e.clientX, e.clientY]);
      moved += Math.abs(dx) + Math.abs(dy);
      this.held = moved >= 5;
      if (pts.size === 2) {
        const [a, b] = [...pts.values()], dist = Math.hypot(a[0] - b[0], a[1] - b[1]);
        if (pinch) this.zoom(pinch / dist);
        pinch = dist;
      } else if (e.buttons === 2 || e.shiftKey) {
        const k = this.cam.dist * 0.0016, { r, u } = this.view();
        this.cam.target = add(this.cam.target, add(scale(r, -dx * k), scale(u, dy * k)));
      } else {
        this.cam.az -= dx * 0.006;
        this.cam.el = clamp(this.cam.el + dy * 0.006, 2 * DEG, 88 * DEG);
      }
      this.dirty = true;
    });
    const up = (e) => {
      if (!pts.delete(e.pointerId)) return;
      cv.classList.remove('dragging');
      this.held = pts.size > 0;
      this.wake();
      if (moved < 5 && e.type === 'pointerup') {
        const id = this.pick(e);
        this.select(id);
        this.onSelect?.(id);
      }
    };
    on(cv, 'pointerup', up);
    on(cv, 'pointercancel', up);
    on(cv, 'pointerleave', () => { if (this.hovered) { this.hovered = null; this.updateLabelText(); this.dirty = true; } });
    on(cv, 'contextmenu', (e) => e.preventDefault());
    on(cv, 'wheel', (e) => { e.preventDefault(); this.zoom(Math.exp(e.deltaY * 0.0012)); }, { passive: false });
    on(cv, 'keydown', (e) => {
      const k = e.key;
      if (k === 'ArrowLeft') this.cam.az += 0.1;
      else if (k === 'ArrowRight') this.cam.az -= 0.1;
      else if (k === 'ArrowUp') this.cam.el = clamp(this.cam.el + 0.08, 2 * DEG, 88 * DEG);
      else if (k === 'ArrowDown') this.cam.el = clamp(this.cam.el - 0.08, 2 * DEG, 88 * DEG);
      else if (k === '+' || k === '=') this.zoom(0.88);
      else if (k === '-') this.zoom(1.14);
      else return;
      e.preventDefault();
      this.dirty = true;
    });
    on(window, 'eg:theme', () => this.readTheme());
    on(document, 'visibilitychange', () => { if (!document.hidden) this.dirty = true; }); // a hidden tab draws nothing
    // The browser takes the 3D view away when the graphics driver restarts, and at times when the computer slept.
    on(cv, 'webglcontextlost', () => this.onLost?.());
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(this.host);
    this.io = new IntersectionObserver((seen) => { this.visible = seen.at(-1).isIntersecting; this.wake(); }); // the newest of several counts
    this.io.observe(this.host);
  }

  zoom(f) {
    this.cam.dist = clamp(this.cam.dist * f, this.bounds ? this.bounds.radius * 0.25 : 0.2, this.bounds ? this.bounds.radius * 12 : 500);
    this.dirty = true;
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2), w = this.host.clientWidth, hh = this.host.clientHeight;
    if (!w || !hh) return;
    this.w = w;
    this.h = hh;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(hh * dpr);
    this.dirty = true;
  }

  view() {
    const { az, el, dist, target } = this.cam;
    const eye = add(target, [dist * Math.cos(el) * Math.sin(az), dist * Math.sin(el), dist * Math.cos(el) * Math.cos(az)]);
    const v = lookAt(eye, target);
    const proj = perspective(40 * DEG, this.w / this.h, Math.max(0.01, dist * 0.02), dist * 30 + 50);
    return { eye, vp: mul4(proj, v.m), f: v.f, r: v.r, u: v.u };
  }

  /** Ray-cast against each object's oriented bounding box. */
  pick(e) {
    const rect = this.canvas.getBoundingClientRect();
    const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1, ny = 1 - ((e.clientY - rect.top) / rect.height) * 2;
    const { eye, f, r, u } = this.view(), tan = Math.tan(20 * DEG);
    const dir = norm(add(f, add(scale(r, nx * tan * (this.w / this.h)), scale(u, ny * tan))));
    // Frames are open structures: they are only selectable where nothing else is under the pointer.
    let best = null, bestT = Infinity, shell = null, shellT = Infinity;
    for (const { o, R, pos } of this.items) {
      if (!this.shown(o)) continue;
      const lo = appT3(R, sub(eye, pos)), ld = appT3(R, dir);
      const pad = 0.012, mn = [-o.size[0] / 2 - pad, -pad, -o.size[2] / 2 - pad], mx = [o.size[0] / 2 + pad, o.size[1] + pad, o.size[2] / 2 + pad];
      let t0 = 0, t1 = Infinity;
      for (let i = 0; i < 3 && t0 <= t1; i++) {
        if (Math.abs(ld[i]) < 1e-9) { if (lo[i] < mn[i] || lo[i] > mx[i]) t0 = Infinity; continue; }
        const a = (mn[i] - lo[i]) / ld[i], b = (mx[i] - lo[i]) / ld[i];
        t0 = Math.max(t0, Math.min(a, b));
        t1 = Math.min(t1, Math.max(a, b));
      }
      if (t0 > t1) continue;
      if (o.type === 'frame' || o.props?.shell) { if (t0 < shellT) { shellT = t0; shell = o.id; } }
      else if (t0 < bestT) { bestT = t0; best = o.id; }
    }
    return best ?? shell;
  }

  /* ----- drawing ----- */

  loop() {
    this.raf = 0;
    if (document.hidden || !this.visible || !this.w) return; // each wakes it again when it changes
    const now = performance.now(), turn = JSON.stringify(this.cam), animated = this.moves && !this.reduced;
    if (turn !== this.lastTurn) { this.lastTurn = turn; this.turnedAt = now; }
    const turning = this.held || now - this.turnedAt < STILL;
    this.paint?.(now);
    const rate = pace.slow ? 100 : 50; // ms between two pictures while something moves
    if (this.changed || this.probe || now >= this.due || (this.rough && !turning)) this.picture(now, turning);
    else if (this.small || (animated && now - this.last >= rate - 4)) {
      this.small = false;
      this.last = now;
      // Of a detailed model only what moves is drawn again, over the picture that is there already.
      if (!this.overlay((now - this.t0) / 1000)) this.picture(now, turning);
    }
    if (this.probe) this.wake();
    else if (this.rough && !this.held) this.wake(STILL - now + this.turnedAt + 5);
    if (this.due < Infinity) this.wake(this.due - performance.now());
    if (this.moves && !this.reduced) this.wake(this.last + rate - performance.now());
  }

  /** Draw everything, and now and then measure how long that takes. */
  picture(now, turning) {
    const gl = this.gl, version = this.chooseModels(turning && !this.probe);
    this.changed = this.small = false;
    this.kept = null;
    this.last = this.wholeAt = now;
    this.due = Infinity;
    this.count = (this.count || 0) + 1;
    const measure = version && (this.probe > 0 || this.count % 10 === 0), from = performance.now();
    this.draw((now - this.t0) / 1000, !turning);
    this.rough = pace.slow && turning && [...this.versions.values()].some((v) => v.fine);
    if (!measure) return;
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4)); // waits until the picture is finished
    if (this.probe !== 4) this.measured(version, performance.now() - from); // the first one also prepares the programs
    if (this.probe && !--this.probe && version === 'light' && middle(pace.light) > TOO_SLOW && !this.asked) {
      this.asked = setTimeout(() => { this.probe = 4; this.wake(); }, 2000); // perhaps it was only busy with opening the page
    }
  }

  draw(t, keep) {
    const gl = this.gl, { prog, lprog } = this;
    if (!this.w) return;
    const { eye, vp } = this.view();
    const { look } = this, fog = look.bg;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(...fog, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);

    // Collect every piece in world space.
    this.moves = false;
    let pulses = false;
    const twin = this;
    const x = { get t() { twin.moves = pulses = true; return twin.reduced ? 0 : t; }, frac: (k) => this.frac(k), live: this.live };
    const solid = [], clear = [];
    const put = (g, pos, R, s, c, a = 1, e = 0) => (a < 0.995 ? clear : solid).push({ g, pos, R, s, c, a, e });
    const detailed = [];
    for (const { o, R, pos } of this.items) {
      if (!this.shown(o)) continue;
      if (o.type === 'model') {
        const model = this.models.get(o.props.model), part = model?.head.parts[o.props.part];
        if (part) { detailed.push({ o, R, pos, model, part }); continue; }
      }
      for (const p of (BUILD[o.type] || BUILD.box)(o, o.size[0], o.size[1], o.size[2], x)) {
        put(p.g, add(pos, app3(R, p.p)), p.r ? mul3(R, p.r) : R, p.s, p.c, p.a ?? 1, p.e ?? 0);
      }
    }
    for (const { l, seg, total, r, c } of this.links) {
      const flowing = l.bind?.flow ? this.frac(l.bind.flow) > 0 : false;
      if (flowing) this.moves = true;
      // The tubes of a detailed model are part of it already: then only what moves in them is drawn.
      const drawn = l.style !== 'flow' || !this.items.some(({ o }) => o.type === 'model' && this.models.get(o.props.model));
      for (let i = 0; drawn && i < seg.length; i++) {
        const a = l.path[i], b = l.path[i + 1];
        if (seg[i] > 1e-6) put('cyl', scale(add(a, b), 0.5), alongY(sub(b, a)), [r * 2, seg[i], r * 2], c, 1, flowing ? 0.25 : 0.05);
        put('sph', a, I3, [r * 2.25, r * 2.25, r * 2.25], c, 1, flowing ? 0.25 : 0.05);
      }
      if (drawn) put('sph', l.path.at(-1), I3, [r * 2.25, r * 2.25, r * 2.25], c, 1, 0.05);
    }
    clear.sort((p, q) => len(sub(q.pos, eye)) - len(sub(p.pos, eye)));

    // Ground grid and outlines (lines).
    gl.useProgram(lprog.p);
    gl.uniformMatrix4fv(lprog.u.uVP, false, vp);
    gl.enableVertexAttribArray(0);
    gl.disableVertexAttribArray(1);
    const ident = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    if (this.gridCount) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.gridBuf);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
      gl.uniformMatrix4fv(lprog.u.uM, false, ident);
      gl.uniform4f(lprog.u.uColor, ...look.grid, 1);
      gl.drawArrays(gl.LINES, 0, this.gridCount);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.edgeBuf);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    for (const [id, col] of [[this.hovered, look.hover], [this.selected, look.chosen]]) {
      const it = id && this.items.find((i) => i.o.id === id);
      if (!it) continue;
      if (it.o.type === 'model' && this.models.get(it.o.props.model)) continue; // tinted instead
      const s = it.o.size.map((v) => v * 1.06 + 0.02);
      gl.uniformMatrix4fv(lprog.u.uM, false, this.model(add(it.pos, app3(it.R, [0, it.o.size[1] / 2, 0])), it.R, s));
      gl.uniform4f(lprog.u.uColor, ...col, 1);
      gl.drawArrays(gl.LINES, 0, 24);
    }

    // Solids, then see-through pieces back to front.
    gl.useProgram(prog.p);
    gl.enableVertexAttribArray(1);
    gl.uniformMatrix4fv(prog.u.uVP, false, vp);
    gl.uniform3f(prog.u.uEye, ...eye);
    gl.uniform3f(prog.u.uFog, ...fog);
    gl.uniform3f(prog.u.uRim, ...look.rim);
    gl.uniform2f(prog.u.uFogRange, this.cam.dist * 1.6 + this.bounds.radius, this.cam.dist * 6 + this.bounds.radius * 6);
    const drawPiece = this.piecePen();
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    solid.forEach(drawPiece);
    if (detailed.length) this.drawModels(detailed, 0, { eye, vp, x });
    gl.useProgram(prog.p);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    clear.forEach(this.piecePen());
    if (detailed.length) this.drawModels(detailed, 1, { eye, vp, x });
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    if (keep && detailed.length && !pulses && this.canKeep()) {
      gl.bindTexture(gl.TEXTURE_2D, this.store.colour);
      gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGB, 0, 0, this.canvas.width, this.canvas.height, 0);
      // Levels and lamps change colours only: how far away everything is stays as it was.
      const place = JSON.stringify([this.cam, this.canvas.width, this.canvas.height, detailed.map(({ o, model, pos, R }) => [o.id, model.version, pos, R, o.size]), solid.map((p) => [p.g, p.pos, p.R, p.s])]);
      this.kept = { detailed, solid, eye, vp, x, place };
    }
    this.drawFlow(t);
    this.placeLabels(vp);
  }

  /** Draws simple pieces with the program that is in use. */
  piecePen() {
    const gl = this.gl, { prog } = this;
    let bound = null;
    return (p) => {
      const m = this.geo[p.g];
      if (bound !== m) {
        gl.bindBuffer(gl.ARRAY_BUFFER, m.vb);
        gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
        gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, m.ib);
        bound = m;
      }
      const R = p.R, s = p.s;
      gl.uniformMatrix4fv(prog.u.uM, false, this.model(p.pos, R, s));
      gl.uniformMatrix3fv(prog.u.uN, false, [R[0] / s[0], R[3] / s[0], R[6] / s[0], R[1] / s[1], R[4] / s[1], R[7] / s[1], R[2] / s[2], R[5] / s[2], R[8] / s[2]]);
      gl.uniform4f(prog.u.uColor, p.c[0], p.c[1], p.c[2], p.a);
      gl.uniform1f(prog.u.uEmit, clamp(p.e, 0, 1));
      gl.drawElements(gl.TRIANGLES, m.n, gl.UNSIGNED_SHORT, 0);
    };
  }

  /** Drops that move along the links with flow. */
  drawFlow(t) {
    if (this.reduced) return;
    const gl = this.gl, pen = this.piecePen();
    gl.useProgram(this.prog.p);
    gl.enableVertexAttribArray(1);
    for (const { l, seg, total, r, c } of this.links) {
      if (!(total > 0) || !(l.bind?.flow && this.frac(l.bind.flow) > 0)) continue;
      const n = clamp(Math.floor(total / 0.22), 1, 14);
      for (let k = 0; k < n; k++) {
        let dd = (((t * 0.4) / total + k / n) % 1) * total, i = 0;
        while (i < seg.length - 1 && dd > seg[i]) dd -= seg[i++];
        const f = seg[i] ? dd / seg[i] : 0;
        pen({ g: 'sph', pos: add(l.path[i], scale(sub(l.path[i + 1], l.path[i]), f)), R: I3, s: [r * 3.4, r * 3.4, r * 3.4], c: mix(c, [1, 1, 1], 0.55), a: 1, e: 1 });
      }
    }
  }

  /** Can this browser put a finished picture back with its depth? Makes what that needs, in the size of the picture. */
  canKeep() {
    if (this.store === null) return false;
    const gl = this.gl, { width, height } = this.canvas;
    if (!this.store) {
      this.store = null;
      if (!gl.getExtension('WEBGL_depth_texture') || !gl.getExtension('EXT_frag_depth')) return false;
      const texture = () => {
        const tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
        return tex;
      };
      const quad = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, quad);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      try {
        this.store = { quad, colour: texture(), far: texture(), side: texture(), frame: gl.createFramebuffer(), back: this.program(PVS, PFS, ['uTex', 'uFar'], ['aPos']), depth: this.program(MVS, DFS, ['uVP', 'uM', 'uN', 'uLo', 'uSpan'], ['aPos', 'aNor', 'aCol', 'aPar']) };
      } catch {
        return false;
      }
    }
    const s = this.store;
    if (s.width === width && s.height === height) return true;
    Object.assign(s, { width, height, place: null });
    gl.bindTexture(gl.TEXTURE_2D, s.side);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindTexture(gl.TEXTURE_2D, s.far);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH_COMPONENT, width, height, 0, gl.DEPTH_COMPONENT, gl.UNSIGNED_INT, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, s.frame);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, s.side, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, s.far, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!ok) this.store = null;
    return ok;
  }

  /** Put the kept picture back and draw only the flow and the touchscreen over it. False if there is none. */
  overlay(t) {
    const { kept, store } = this, gl = this.gl;
    if (!kept) return false;
    const { detailed, solid, eye, vp, x } = kept;
    if (store.place !== kept.place) { // how far away everything is, once
      gl.bindFramebuffer(gl.FRAMEBUFFER, store.frame);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.useProgram(this.prog.p);
      gl.enableVertexAttribArray(1);
      solid.forEach(this.piecePen());
      this.drawModels(detailed, 0, { eye, vp, x }, store.depth);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      store.place = kept.place;
    }
    gl.useProgram(store.back.p);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, store.far);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, store.colour);
    gl.uniform1i(store.back.u.uTex, 0);
    gl.uniform1i(store.back.u.uFar, 1);
    gl.disableVertexAttribArray(1);
    gl.bindBuffer(gl.ARRAY_BUFFER, store.quad);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.depthFunc(gl.ALWAYS);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.depthFunc(gl.LESS);
    const screen = detailed.filter(({ o }) => o.props.part === 'screen');
    if (screen.length) {
      gl.enable(gl.POLYGON_OFFSET_FILL);
      gl.polygonOffset(-1, -4); // it lies exactly on what is there
      this.drawModels(screen, 0, { eye, vp, x });
      gl.disable(gl.POLYGON_OFFSET_FILL);
    }
    this.drawFlow(t);
    this.placeLabels(vp);
    return true;
  }

  /** Put the labels where their parts are. */
  placeLabels(vp) {
    // Labels are ordinary DOM text positioned over the canvas.
    // Where two would overlap, the selected part wins, then parts with a live value, then the nearest.
    if (this.showLabels) {
      const spots = [], taken = [];
      for (const { o, pos, R } of this.items) {
        const el = this.labelEls.get(o.id);
        if (!el) continue;
        const w = add(pos, app3(R, [0, o.size[1], 0]));
        const cw = vp[3] * w[0] + vp[7] * w[1] + vp[11] * w[2] + vp[15];
        const sx = ((vp[0] * w[0] + vp[4] * w[1] + vp[8] * w[2] + vp[12]) / cw * 0.5 + 0.5) * this.w;
        const sy = (0.5 - (vp[1] * w[0] + vp[5] * w[1] + vp[9] * w[2] + vp[13]) / cw * 0.5) * this.h;
        const show = cw > 0 && sx > -40 && sx < this.w + 40 && sy > 0 && sy < this.h + 20;
        // Close up, names of parts behind the one looked at would only cover it.
        const behind = this.cam.dist < this.home.dist * 0.7 && cw > this.cam.dist * 1.12 && o.id !== this.selected && o.id !== this.hovered;
        if (show && !behind && this.shown(o) && !el.classList.contains('quiet')) spots.push({ el, x: sx, y: sy - 12, half: el.textContent.length * 3.2 + 11, rank: (o.id === this.selected || o.id === this.hovered ? 0 : el.lastChild.textContent ? 1e6 : 2e6) + cw });
        else el.classList.remove('placed');
      }
      spots.sort((a, b) => a.rank - b.rank);
      for (const p of spots) {
        const underTools = p.y < 80 && p.x - p.half < 370;
        const free = !underTools && !taken.some((q) => Math.abs(p.x - q.x) < p.half + q.half && Math.abs(p.y - q.y) < 23);
        p.el.classList.toggle('placed', free);
        if (!free) continue;
        taken.push(p);
        p.el.style.setProperty('transform', `translate(${Math.round(p.x)}px, ${Math.round(p.y)}px) translate(-50%, -100%)`);
      }
    }
  }

  /** Draw the parts of detailed models: solid surfaces first (clear = 0), see-through ones later (clear = 1). */
  drawModels(list, clear, { eye, vp, x }, { p, u } = this.modelProg) {
    const gl = this.gl, { look } = this;
    gl.useProgram(p);
    gl.uniformMatrix4fv(u.uVP, false, vp);
    gl.uniform3f(u.uEye, ...eye);
    // The lamps stand beside the viewer and turn along, so every side of a model is lit well.
    const lamp = (turn, lift) => norm([Math.sin(this.cam.az + turn), lift, Math.cos(this.cam.az + turn)]);
    gl.uniform3f(u.uKey, ...lamp(0.55, 1.15));
    gl.uniform3f(u.uSide, ...lamp(-1.1, 0.45));
    gl.uniform1f(u.uAmbient, look.light ? 1.05 : 0.9);
    gl.uniform1i(u.uTex, 0);
    for (const i of [0, 1, 2, 3]) gl.enableVertexAttribArray(i);
    if (clear) list = list.filter((d) => [...d.part.ranges, ...(d.model.head.parts[d.part.like]?.ranges || [])].some((r) => r[3])).sort((a, b) => len(sub(b.pos, eye)) - len(sub(a.pos, eye)));
    for (const { o, R, pos, model, part } of list) {
      const { head } = model, span = sub(head.hi, head.lo);
      gl.bindBuffer(gl.ARRAY_BUFFER, model.vb);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, model.ib);
      gl.uniform3f(u.uLo, ...head.lo);
      gl.uniform3f(u.uSpan, ...span);
      const chosen = o.id === this.selected, running = !part.fill && o.props.part !== head.lamp && o.bind?.state && x.frac(o.bind.state) > 0;
      gl.uniform4f(u.uTint, ...(chosen ? look.chosen : o.id === this.hovered ? look.hover : look.running), chosen ? 0.5 : o.id === this.hovered ? 0.28 : running ? 0.4 : 0);
      if (part.fill) {
        const [y0, y1] = part.fill, f = o.bind?.level ? x.frac(o.bind.level) : 0;
        gl.uniform4f(u.uFill, ...(o.c || C.water).map((v) => v ** 2.2), o.bind?.level && f > 0 ? 0.8 : 0);
        gl.uniform3f(u.uFillAt, y0, y1, y0 + (y1 - y0) * f);
      } else gl.uniform4f(u.uFill, 0, 0, 0, 0);
      const signal = o.props.part === head.lamp && o.bind?.state ? x.frac(o.bind.state) : null;
      gl.uniform4f(u.uLamp, ...(signal === null ? [0, 0, 0, 0] : [...(signal > 0.6 ? [0.85, 0.04, 0.02] : signal > 0.1 ? [0.95, 0.45, 0.02] : [0.05, 0.6, 0.15]), 1]));
      const screen = o.props.part === 'screen' && this.screenTexture;
      gl.uniform4f(u.uScreen, ...(head.display || [0, 1, 0, 1]));
      gl.uniform1f(u.uHasScreen, screen ? 1 : 0);
      if (screen) { gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, screen); }
      const ref = head.parts[part.like];
      for (const [from, ranges] of [[part.box, part.ranges], [ref?.box, ref?.ranges || []]]) {
        if (!ranges.some((r) => Number(r[3]) === clear)) continue;
        // The part is moved from its place in the model to its place in the scene.
        const s = [0, 1, 2].map((i) => o.size[i] / from[i + 3]);
        const at = sub(pos, app3(R, [from[0] * s[0], from[1] * s[1], from[2] * s[2]]));
        gl.uniformMatrix4fv(u.uM, false, this.model(at, R, s));
        gl.uniformMatrix3fv(u.uN, false, [R[0] / s[0], R[3] / s[0], R[6] / s[0], R[1] / s[1], R[4] / s[1], R[7] / s[1], R[2] / s[2], R[5] / s[2], R[8] / s[2]]);
        for (const [v0, i0, count, see] of ranges) {
          if (Number(see) !== clear) continue;
          const at0 = v0 * STRIDE;
          gl.vertexAttribPointer(0, 3, gl.UNSIGNED_SHORT, true, STRIDE, at0);
          gl.vertexAttribPointer(1, 3, gl.BYTE, true, STRIDE, at0 + 8);
          gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, STRIDE, at0 + 12);
          gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, true, STRIDE, at0 + 16);
          gl.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_SHORT, i0 * 2);
        }
      }
    }
    gl.disableVertexAttribArray(2);
    gl.disableVertexAttribArray(3);
  }

  model(pos, R, s) {
    return new Float32Array([R[0] * s[0], R[3] * s[0], R[6] * s[0], 0, R[1] * s[1], R[4] * s[1], R[7] * s[1], 0, R[2] * s[2], R[5] * s[2], R[8] * s[2], 0, pos[0], pos[1], pos[2], 1]);
  }

  destroy() {
    this.gone = true;
    cancelAnimationFrame(this.raf);
    clearTimeout(this.timer);
    clearTimeout(this.asked);
    this.ro.disconnect();
    this.io.disconnect();
    this.unbind?.forEach((f) => f());
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
    this.canvas.remove();
    this.labels.remove();
  }
}
