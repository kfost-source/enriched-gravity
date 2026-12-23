// SPDX-License-Identifier: AGPL-3.0-or-later
// The simulated Nutrient Dosing Machine: does it do what the machine's own controller program did in
// a recording, and do its readings, its 3D model and its screen all speak of the same devices?
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createNdm3 } from '../server/machines/ndm3-sim.js';
import { NDM3_SIGNALS, ndm3Project, readNdm3 } from '../server/machines/ndm3.js';
import { NDM3_PARTS } from '../server/machines/ndm3-parts.js';
import { validateScene } from '../server/schema.js';
import { DEVICES } from '../public/js/ndm3.js';
import { unpackModel } from '../public/js/models.js';

const root = path.resolve(import.meta.dirname, '..');
const recording = JSON.parse(fs.readFileSync(path.join(root, 'test/fixtures/ndm3-recording.json'), 'utf8'));
const calm = (options) => createNdm3({ random: () => 0.5, ...options });

test('a batch follows the recording of the machine\'s own controller program', () => {
  const m = calm(), starts = {};
  let at = 0;
  for (const want of recording.batch) {
    while (at < want.s) {
      m.step(1);
      at++;
      starts[m.state().state] ??= at;
    }
    const got = m.state();
    if (!recording.steps.some(([, s]) => Math.abs(s - want.s) < 25)) assert.equal(got.state, want.state, `at ${want.s} s`);
    const near = (key, by) => assert.ok(Math.abs(got[key] - want[key]) <= by, `${key} at ${want.s} s: ${got[key]}, recorded ${want[key]}`);
    near('level', 1.2);
    near('ec', want.state === 'RINSE_FILL' ? 1.6 : 0.9); // it changes within seconds then
    near('ph1', want.state === 'RINSE_FILL' ? 2 : 0.45);
    near('conc', 2.6);
  }
  for (const [state, s] of recording.steps) assert.ok(Math.abs(starts[state] - s) <= 25, `${state} starts at ${starts[state]} s, recorded ${s} s`);
});

test('two days go as in the recording: as many batches, a low stock, a refill', () => {
  const m = calm(), seen = new Set(), alarms = new Set();
  for (let s = 0; s < 48 * 3600; s += 5) {
    m.step(5);
    const d = m.state();
    seen.add(d.state);
    for (const a of d.alarms) alarms.add(a.id);
    for (const [i, z] of d.zones.entries()) assert.ok(z.today <= z.cap && z.pct <= 100, `zone ${i + 1} got too much`);
    assert.ok(d.stock.every((v) => v >= 0) && d.level < 20);
    // What the machine never does: two valves of different zones, or acid and pH up at once.
    assert.ok(d.out.zones.reduce((a, b) => a + b) <= 1);
    assert.ok(!(d.out.dose[5] && (d.out.dose[6] || d.out.dose[3])));
  }
  assert.ok(Math.abs(m.state().batches - recording.batchesIn48h) <= 6, `${m.state().batches} batches`);
  assert.ok(seen.has('IDLE') && seen.has('DELIVER'));
  for (let s = 0; s < 5 * 86400 && !alarms.has(2); s += 5) { m.step(5); for (const a of m.state().alarms) alarms.add(a.id); }
  assert.ok(alarms.has(2), 'the low stock was never noticed');
  for (let s = 0; s < 7200; s += 5) m.step(5);
  assert.ok(m.state().stock[0] > 2 && !m.state().alarms.length, 'the stock was not refilled');
});

test('its state has everything the machine\'s own program reports', () => {
  const d = calm({ seconds: 1900 }).state();
  assert.deepEqual(recording.fields.filter((k) => !(k in d)), []);
  assert.deepEqual(Object.keys(d.zones[0]), recording.zoneFields);
  assert.equal(d.sim, true);
  assert.equal(calm({ locked: true }).state().locked, true);
});

test('only the two requests the hub may ever make are known, and only when they fit', () => {
  const m = calm({ unlinked: [2] });
  assert.equal(m.state().zones[1].link, 0);
  assert.deepEqual(m.request('ec 1 1.60'), { ok: true });
  assert.equal(m.state().zones[0].ec, 1.6);
  for (const line of ['ec 1 1.95', 'ec 7 1.50', 'ec 9 1.5', 'ec 1 1.5\n', 'sendnow 1', 'sendnow 7', 'wand 0 4', 'reset', 'estop 1', 'zone 1 0', '', 'sendnow 2 ']) assert.equal(m.request(line).ok, false, line);
  assert.deepEqual(m.request('sendnow 2'), { ok: true });
  m.step(40);
  assert.equal(m.state().state, 'FILL');
  assert.equal(m.request('sendnow 2').ok, false, 'the machine is busy');
  assert.deepEqual(calm({ locked: true }).request('ec 1 1.60'), { ok: false, why: 'locked' });
});

test('a zone without a sensor kit gets 24 L every 12 hours at the earliest, and never an empty batch', () => {
  const m = calm({ unlinked: [2, 4] }), got = []; // zone 2 may have only 20 L a day
  for (let minute = 0, last = 0; minute < 60 * 60; minute++) {
    m.step(60);
    const { zones } = m.state();
    assert.ok(Object.values(m.state()).every((v) => typeof v !== 'number' || Number.isFinite(v)), `a broken number after ${minute} minutes`);
    if (zones[3].today > last) got.push([minute / 60, zones[3].today - last]);
    last = zones[3].today;
    assert.ok(zones[1].today <= 26, 'more than 6 L over its daily amount');
  }
  assert.ok(got.length >= 3, 'it was forgotten');
  assert.ok(got.every(([at, litres], i) => litres === 24 && at - (i ? got[i - 1][0] : 0) >= 12), JSON.stringify(got));
});

test('a zone without a sensor kit: 24 L, never less than 12 and never far more than its daily amount', () => {
  const m = createNdm3({ unlinked: [4] });
  let sent = 0, before = 0;
  for (let i = 0; i < 3 * 1440; i++) {
    m.step(60);
    const s = m.state(), z = s.zones[3];
    if (s.state === 'IDLE') m.request('sendnow 4');
    assert.ok([s.ec, s.ph1, s.outec, s.outph, z.today].every(Number.isFinite), JSON.stringify([i, s.ec, s.ph1]));
    if (z.today > before) {
      sent++;
      assert.ok(z.today - before >= 11 && z.today - before <= 25 && z.today <= z.cap + 6, `${before} and then ${z.today} L`);
    }
    before = z.today;
  }
  assert.ok(sent > 6, `${sent} batches`);
});

test('a requested batch waits for the zones whose tanks the machine can see', () => {
  const m = calm({ unlinked: [6] }), order = [];
  while (m.state().state !== 'IDLE') m.step(1);
  assert.deepEqual(m.request('sendnow 6'), { ok: true });
  for (let i = 0, was = 'IDLE'; i < 86400 && !order.includes(5); i += 5) {
    m.step(5);
    const { state, zone } = m.state();
    if (state === 'FILL' && was !== 'FILL') order.push(zone);
    was = state;
  }
  assert.ok(order.length > 1 && order.at(-1) === 5, order.join());
});

test('every reading of the project comes from the machine\'s state', () => {
  const { channels } = ndm3Project(), d = calm({ seconds: 1900 }).state(), values = readNdm3(d);
  assert.deepEqual(Object.keys(values), NDM3_SIGNALS);
  for (const c of channels) assert.ok(values[c.key] >= (c.min ?? 0) && values[c.key] <= (c.max ?? 1), `${c.key} is ${values[c.key]}`);
  assert.ok(channels.every((c) => c.kind === 'sensor'), 'the hub only watches this machine');
  // A real machine doesn't say what its pumps and valves do. Then those readings are missing, not zero.
  const { out, ...real } = d;
  assert.ok(out);
  const less = readNdm3(real);
  assert.equal(less.batch_ec, values.batch_ec);
  assert.ok(!('p_01' in less) && !('zv_1' in less));
});

test('screen, 3D model and signal list speak of the same devices', () => {
  const { scene, channels } = ndm3Project(), keys = new Set(channels.map((c) => c.key)), objects = new Map(scene.objects.map((o) => [o.id, o]));
  const signals = new Set(recording.signalTags);
  assert.ok(DEVICES.length > 40);
  for (const d of DEVICES) {
    assert.ok(signals.has(d.tag) || d.passive, `${d.tag} is not in the machine's signal list`);
    assert.ok(objects.has(d.part), `${d.tag} is not on the 3D model`);
    for (const k of d.keys || []) assert.ok(keys.has(k), `${d.tag} shows ${k}, which is no reading`);
  }
  for (const c of channels) assert.ok(c.label, c.key);
  const shown = new Set(DEVICES.flatMap((d) => d.keys || []));
  for (const o of scene.objects) for (const k of Object.values(o.bind || {})) if (k !== 'alarm_level' && k !== 'box_temp' && k !== 'supply_volts') assert.ok(shown.has(k), `${o.id} follows ${k}, which the screen does not show`);
});

test('a design may use each detailed part once', () => {
  const part = (id) => ({ id, type: 'model', position: [0, 0, 0], size: [1, 1, 1], props: { model: 'ndm-v3', part: 'cart' } });
  assert.equal(validateScene({ objects: [part('a')], links: [] }).objects.length, 1);
  assert.throws(() => validateScene({ objects: [part('a'), part('b')], links: [] }), /used twice/);
});

for (const [version, most] of [['ndm-v3', 1_100_000], ['ndm-v3-light', 560_000]]) test(`the packed 3D model ${version} is whole and matches the scene`, () => {
  const b = fs.readFileSync(path.join(root, `public/models/${version}.bin`));
  const { head, vertices, indices } = unpackModel(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
  assert.deepEqual(Object.fromEntries(Object.entries(head.parts).map(([k, p]) => [k, p.box])), NDM3_PARTS);
  assert.equal(indices.length, head.indices);
  const drawn = Object.values(head.parts).flatMap((p) => p.ranges).reduce((n, [, , count]) => n + count / 3, 0);
  assert.ok(drawn < most, `${drawn} triangles are drawn`);
  assert.equal(vertices.byteLength, head.vertices * 20);
  for (const p of Object.values(head.parts)) for (const [, from, count] of p.ranges) assert.ok(count % 3 === 0 && from + count <= head.indices);
  // Parts that are covered in the middle, such as the tube under the grip of a handle, are there from end to end.
  const v16 = new Uint16Array(vertices), at = (i) => [0, 1, 2].map((k) => head.lo[k] + (v16[i * 10 + k] / 16383) * (head.hi[k] - head.lo[k]));
  const seen = { '-0.425': new Set(), 0.471: new Set() }; // centimetres of tube that have a surface
  for (const p of Object.values(head.parts)) for (const [base, from, count] of p.ranges) for (let i = from; i < from + count; i += 3) {
    const t = [0, 1, 2].map((k) => at(base + indices[i + k]));
    for (const x of Object.keys(seen)) {
      if (!t.every((c) => Math.hypot(c[0] - x, c[1] - 1.064) < 0.0135)) continue;
      const z = t.map((c) => c[2] * 100);
      for (let cm = Math.floor(Math.min(...z)); cm < Math.max(...z); cm++) seen[x].add(cm);
    }
  }
  for (const [x, cm] of Object.entries(seen)) for (let z = -18; z < 18; z++) assert.ok(cm.has(z), `the handle at ${x} m has a gap at ${z} cm`);
  // The stored directions fit the triangles, or the light would fall on the surfaces the wrong way.
  const v8 = new Int8Array(vertices);
  let area = 0, wrong = 0;
  for (const p of Object.values(head.parts)) for (const [base, from, count] of p.ranges) for (let i = from; i < from + count; i += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => base + indices[i + k]), [A, B, C] = [a, b, c].map(at), u = B.map((x, k) => x - A[k]), w = C.map((x, k) => x - A[k]);
    const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]], size = Math.hypot(...n);
    area += size;
    if ([a, b, c].some((j) => n[0] * v8[j * 20 + 8] + n[1] * v8[j * 20 + 9] + n[2] * v8[j * 20 + 10] < 0.7 * 127 * size)) wrong += size;
  }
  assert.ok(wrong / area < 0.01, `${(100 * wrong / area).toFixed(2)} % of the surface faces another way than it says`);
  assert.match(head.notice, /Kurt Foster.*CERN-OHL-P-2\.0/);
  assert.throws(() => unpackModel(new ArrayBuffer(64)), /not a 3D model/);
});
