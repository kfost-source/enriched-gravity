// SPDX-License-Identifier: AGPL-3.0-or-later
// Detailed 3D models that ship with the app. A model is one packed file of plain data (positions,
// shading, materials and triangles, see docs/models.md); it holds no program code.
const files = new Map();

export const MODELS = { 'ndm-v3': { fine: '/models/ndm-v3.bin', light: '/models/ndm-v3-light.bin' } };

/** Is this version here already, from an earlier look at it? */
export const haveModel = (name, version) => files.get(`${name} ${version}`)?.done === true;

/** Fetch and unpack a version of a model once: 'fine', or 'light' with fewer triangles. Resolves to { head, vertices, indices }. */
export function loadModel(name, version) {
  if (!Object.hasOwn(MODELS, name)) return Promise.reject(new Error('This model is not part of the app.'));
  const key = `${name} ${version}`;
  if (!files.has(key)) {
    const load = fetch(MODELS[name][version]).then(async (res) => {
      if (!res.ok) throw new Error('The 3D model could not be loaded.');
      return unpackModel(await res.arrayBuffer());
    });
    load.then(() => (load.done = true), () => files.delete(key));
    files.set(key, load);
  }
  return files.get(key);
}

/** How a vertex is stored for drawing: position (3 x uint16), normal, colour, and shading (4 bytes each). */
export const STRIDE = 20;
/** Marks in the fourth shading byte: what is special about a surface. */
export const MARK = { plain: 0, lamp: 60, light: 120, fill: 180, display: 240 };

export function unpackModel(buffer) {
  const bytes = new Uint8Array(buffer), view = new DataView(buffer);
  if (String.fromCharCode(...bytes.subarray(0, 4)) !== 'EGM3') throw new Error('This file is not a 3D model.');
  const size = view.getUint32(4, true);
  const head = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + size)));
  const n = head.vertices, m = head.indices;
  if (bytes.length !== 8 + size + n * 10 + m * 2) throw new Error('This 3D model is damaged.');
  let at = 8 + size;
  const vertices = new ArrayBuffer(n * STRIDE), v8 = new Uint8Array(vertices), v16 = new Uint16Array(vertices);
  // Every column is stored as differences to the value before it, low bytes first, then high bytes.
  const wide = (count, put) => {
    let last = 0;
    for (let i = 0; i < count; i++) {
      const z = bytes[at + i] | (bytes[at + count + i] << 8);
      last = (last + ((z >>> 1) ^ -(z & 1))) & 0xffff;
      put(i, last);
    }
    at += count * 2;
  };
  const narrow = (put) => {
    let last = 0;
    for (let i = 0; i < n; i++) put(i, (last = (last + bytes[at + i]) & 255));
    at += n;
  };
  for (let k = 0; k < 3; k++) wide(n, (i, v) => { v16[i * (STRIDE / 2) + k] = v; });
  narrow((i, v) => { v8[i * STRIDE + 16] = v; });
  // Which vertices belong to a part that shows a level, by the material of its wall.
  const fillOf = new Int16Array(n).fill(-1);
  for (const part of Object.values(head.parts)) {
    if (!part.fill) continue;
    for (const [v0] of part.ranges) fillOf.fill(part.fill[2], v0, nextStart(head, v0, n));
  }
  const paint = head.materials.map(([r, g, b, rough, metal, alpha, emit]) => [Math.sqrt(r) * 255, Math.sqrt(g) * 255, Math.sqrt(b) * 255, alpha * 255, rough * 255, metal * 255, emit > 0.9 ? MARK.light : emit > 0 ? MARK.lamp : 0]);
  narrow((i, k) => {
    const p = paint[k], o = i * STRIDE;
    v8[o + 12] = p[0]; v8[o + 13] = p[1]; v8[o + 14] = p[2]; v8[o + 15] = p[3];
    if (k === head.shadow) v8[o + 15] = 255 - v8[o + 16]; // the shadow on the floor: darker where less light arrives
    v8[o + 17] = p[4]; v8[o + 18] = p[5];
    v8[o + 19] = k === head.screen ? MARK.display : k === fillOf[i] ? MARK.fill : p[6];
  });
  // Which way the surface faces there, exactly as in the CAD file: the unit sphere folded onto a square.
  const fold = new Uint8Array(n);
  narrow((i, x) => { fold[i] = x; });
  narrow((i, w) => {
    let x = fold[i] / 127 - 1, y = w / 127 - 1;
    const z = 1 - Math.abs(x) - Math.abs(y);
    if (z < 0) [x, y] = [(1 - Math.abs(y)) * (x < 0 ? -1 : 1), (1 - Math.abs(x)) * (y < 0 ? -1 : 1)];
    const k = 127 / Math.hypot(x, y, z), o = i * STRIDE;
    v8[o + 8] = Math.round(x * k); v8[o + 9] = Math.round(y * k); v8[o + 10] = Math.round(z * k);
  });
  // Triangles count back from the next vertex that was not used yet, in every range anew.
  const indices = new Uint16Array(m);
  const ranges = Object.values(head.parts).flatMap((part) => part.ranges);
  for (const [, from, count] of ranges) {
    for (let i = from, fresh = 0; i < from + count; i++) {
      const back = bytes[at + i] | (bytes[at + m + i] << 8);
      indices[i] = fresh - back;
      if (!back) fresh++;
    }
  }
  return { head, vertices, indices };
}

/** Where the vertices of the range after the one starting at v0 begin. */
function nextStart(head, v0, end) {
  let next = end;
  for (const part of Object.values(head.parts)) for (const [s] of part.ranges) if (s > v0 && s < next) next = s;
  return next;
}
