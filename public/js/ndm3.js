// SPDX-License-Identifier: AGPL-3.0-or-later
// The control screen of the Nutrient Dosing Machine: its real devices, in the order of its plumbing.
// The same drawing is used twice, as SVG on the dashboard and on a canvas for the touchscreen of the
// 3D model, so both always speak of the same things. It only shows. Nothing here sends a command.
// Tags, order and directions follow signal_list.csv, tube_list.csv and sheet1_plumbing.svg of the machine.
import { h, s, icon, clear, fmtValue, withUnit } from './dom.js';

export const ZONES = ['Leafy greens', 'Herbs', 'Tomato', 'Pepper', 'Cucumber', 'Strawberry', null, null];
/** The machine's own names of its steps, in the order of the reading "batch_step". */
export const STATES = ['IDLE', 'FILL', 'SRC_CHECK', 'TITRATE', 'ACID', 'AIR', 'DOSE_A', 'MIX_A', 'DOSE_B', 'MIX_B', 'DOSE_C', 'MIX_C', 'TRIM_EC', 'VERIFY', 'DELIVER', 'VALVE_TEST', 'RINSE_FILL', 'RINSE_OUT', 'DUMP', 'HOLD', 'SAFE', 'WAND', 'CAL', 'PARK', 'SAFETEST', 'FLUSH', 'CLEAN', 'SETUP'];
/** The part of a batch that a step belongs to. */
export const STAGES = [['Water', 'FILL', 'SRC_CHECK'], ['Acid', 'TITRATE', 'ACID'], ['Air', 'AIR'], ['Stock A', 'DOSE_A', 'MIX_A'], ['Stock B', 'DOSE_B', 'MIX_B'], ['Stock C', 'DOSE_C', 'MIX_C'], ['Check', 'TRIM_EC', 'VERIFY'], ['Blend and send', 'DELIVER', 'VALVE_TEST'], ['Rinse', 'RINSE_FILL', 'RINSE_OUT']];

export const W = 1340, H = 620;

/* ---------- devices ----------
   tag: the name on the machine; part: the part of the 3D model; keys: the readings it shows (the first
   one drives the symbol). passive: it is on the machine, but it is no signal of the controller.
   quiet: it is a signal, but the controller does not report it to the hub. */
const D = (tag, part, kind, x, y, keys, more) => ({ tag, part, kind, x, y, keys, ...more });
export const DEVICES = [
  D('ST-01', 'inlet', 'strainer', 70, 90, [], { passive: true, name: 'Strainer' }),
  D('IV-01', 'valve_iv', 'valve', 118, 90, ['iv_01'], { name: 'House water' }),
  D('FT-01', 'meter_in', 'meter', 170, 90, ['flow_house'], { name: 'House water', side: 'right' }),
  D('LT-W', 'water_tank', 'tank', 130, 160, ['tank_w_level'], { vessel: 'TK-W', name: 'Water tank', w: 80, hh: 110, ink: 'water' }),
  D('P-02', 'water_pump', 'pump', 170, 330, ['p_02'], { name: 'Water pump', side: 'left' }),
  D('FV-01', 'valve_fv', 'valve', 255, 285, ['fv_01'], { up: true, name: 'Water to TK-M' }),
  D('FT-03', 'meter_water', 'meter', 255, 510, ['flow_water'], { name: 'Dilution water', side: 'top' }),
  D('WV-01', 'valve_wv', 'valve', 400, 580, ['wv_01'], { name: 'Water wand', side: 'bottom' }),

  D('WT-01', 'mix_tank', 'tank', 350, 260, ['tank_m_level'], { vessel: 'TK-M', name: 'Mixing tank', w: 100, hh: 130, ink: 'batch' }),
  D('LSHH-M', 'mix_scale', 'flag', 478, 280, [], { quiet: true, name: 'High switch' }),
  D('AP-01', 'air_pump', 'pump', 308, 370, ['ap_01'], { small: true, name: 'Air', side: 'bottom' }),
  D('P-01', 'batch_pump', 'pump', 400, 450, ['p_01'], { name: 'Batch pump', side: 'left' }),
  D('AT-01A', 'batch_cell', 'probe', 0, 0, ['batch_ph_a'], { cell: 'FC-01', name: 'pH A' }),
  D('AT-01B', 'batch_cell', 'probe', 0, 0, ['batch_ph_b'], { cell: 'FC-01', name: 'pH B' }),
  D('AT-02', 'batch_cell', 'probe', 0, 0, ['batch_ec'], { cell: 'FC-01', name: 'EC' }),
  D('RV-01', 'valve_rv', 'valve', 800, 340, ['rv_01'], { up: true, name: 'Mixing loop', side: 'left' }),
  D('FT-02', 'meter_conc', 'meter', 660, 580, ['flow_conc'], { name: 'Concentrate', side: 'top' }),
  D('CV-01', 'valve_cv', 'valve', 770, 580, ['cv_01'], { name: 'Concentrate', side: 'top' }),

  D('LT-A', 'tank_a', 'tank', 474, 44, ['stock_a'], { vessel: 'TK-A', name: 'Stock A', w: 52, hh: 76, ink: 'a' }),
  D('LT-B', 'tank_b', 'tank', 544, 44, ['stock_b'], { vessel: 'TK-B', name: 'Stock B', w: 52, hh: 76, ink: 'b' }),
  D('LT-C', 'tank_c', 'tank', 614, 44, ['stock_c'], { vessel: 'TK-C', name: 'Stock C', w: 52, hh: 76, ink: 'c' }),
  D('BT-E', 'ec_bottle', 'tank', 684, 64, ['stock_ec'], { vessel: 'BT-E', passive: true, name: 'EC stock', w: 40, hh: 56, ink: 'c' }),
  D('WT-02', 'ph_down', 'tank', 838, 54, ['stock_ph_down'], { vessel: 'BT-D', name: 'pH down', w: 48, hh: 66, ink: 'acid' }),
  D('BT-U', 'ph_up', 'tank', 952, 64, ['stock_ph_up'], { vessel: 'BT-U', passive: true, name: 'pH up', w: 40, hh: 56, ink: 'up' }),
  D('DP-A', 'pump_a', 'pump', 500, 164, ['dp_a'], { small: true, name: 'Stock A' }),
  D('DP-B', 'pump_b', 'pump', 570, 164, ['dp_b'], { small: true, name: 'Stock B' }),
  D('DP-C', 'pump_c', 'pump', 640, 164, ['dp_c'], { small: true, name: 'Stock C' }),
  D('DP-E', 'pump_e', 'pump', 704, 164, ['dp_e'], { small: true, name: 'EC stock' }),
  D('DP-D', 'pump_d', 'pump', 774, 164, ['dp_d'], { small: true, name: 'Acid into the batch' }),
  D('DP-F', 'pump_f', 'pump', 862, 300, ['dp_f', 'dose_fine_acid'], { small: true, name: 'Fine acid' }),
  D('DP-U', 'pump_u', 'pump', 972, 300, ['dp_u', 'dose_ph_up'], { small: true, name: 'pH up' }),

  D('AT-04', 'outlet_cell', 'probe', 0, 0, ['outlet_ec'], { cell: 'OC-01', name: 'EC' }),
  D('AT-03', 'outlet_cell', 'probe', 0, 0, ['outlet_ph'], { cell: 'OC-01', name: 'pH' }),
  D('OS-1', 'probe_boxes', 'probe', 0, 0, ['outlet_ec_stop'], { cell: 'OC-01', name: 'Stops at EC' }),
  D('SV-01', 'valve_sv', 'valve', 1190, 440, ['sv_01'], { up: true, name: 'All deliveries', side: 'right' }),
  D('PT-01', 'outlet_manifold', 'flag', 1190, 36, [], { quiet: true, name: 'Pressure switch' }),
  ...ZONES.map((name, i) => D(`ZV-${i + 1}`, `zone_${i + 1}`, 'valve', 1222, 70 + i * 36, name ? [`zv_${i + 1}`, `zone_${i + 1}_ec`, `zone_${i + 1}_goal`, `zone_${i + 1}_tank`, `zone_${i + 1}_today`] : [], { small: true, zone: i + 1, name: name || 'Spare, capped', quiet: !name })),
  D('ZV-9', 'drain', 'valve', 1222, 70 + 8 * 36, ['zv_9'], { small: true, name: 'Drain', zone: 9 }),
  D('LS-T', 'tray', 'flag', 40, 586, [], { quiet: true, name: 'Drip tray' }),
];
/** Fixed equipment without a signal of its own. */
const MANIFOLDS = [{ tag: 'MX-01', part: 'dosing_manifold', x: 484, y: 208, w: 316, hh: 14 }, { tag: 'MF-01', part: 'outlet_manifold', x: 1183, y: 58, w: 14, hh: 312 }, { tag: 'MX-03', part: 'mixer', x: 988, y: 498, w: 44, hh: 24 }];
const CELLS = [{ tag: 'FC-01', part: 'batch_cell', name: 'Batch check', x: 502, y: 290, w: 222, hh: 74 }, { tag: 'OC-01', part: 'outlet_cell', name: 'Outlet', x: 1052, y: 470, w: 122, hh: 80 }];

/* ---------- tubes: colour, when something flows in them, corner points ---------- */
const at = (v, k) => (v[k] ?? 0) > 0;
const batchRuns = (v) => at(v, 'p_01') && at(v, 'rv_01'), sending = (v) => at(v, 'flow_conc') || (at(v, 'cv_01') && at(v, 'p_01'));
const waterOut = (v) => at(v, 'flow_water'), wand = (v) => at(v, 'wv_01') && at(v, 'p_02'), leaving = (v) => at(v, 'sv_01') && (waterOut(v) || sending(v));
export const PIPES = [
  ['water', (v) => at(v, 'iv_01'), [[24, 90], [170, 90], [170, 150]]],
  ['water', (v) => at(v, 'p_02'), [[170, 270], [170, 330]]],
  ['water', (v) => at(v, 'fv_01') && at(v, 'p_02'), [[170, 330], [255, 330], [255, 236], [374, 236], [374, 260]]],
  ['water', (v) => waterOut(v) || wand(v), [[170, 330], [170, 510], [330, 510]]],
  ['water', wand, [[330, 510], [330, 580], [462, 580]]],
  ['water', waterOut, [[330, 510], [988, 510]]],
  ['air', (v) => at(v, 'ap_01'), [[308, 370], [350, 370]]],
  ['batch', (v) => at(v, 'p_01'), [[400, 390], [400, 450], [560, 450]]],
  ['batch', (v) => batchRuns(v) || sending(v), [[560, 450], [610, 450]]],
  ['batch', batchRuns, [[610, 450], [800, 450], [800, 215]]],
  ['batch', batchRuns, [[484, 215], [420, 215], [420, 260]]],
  ['batch', (v) => at(v, 'p_01'), [[560, 450], [560, 364]]],
  ['batch', (v) => at(v, 'p_01'), [[502, 340], [450, 340]]],
  ['batch', sending, [[610, 450], [610, 580], [1010, 580], [1010, 522]]],
  ...[['a', 500, 120], ['b', 570, 120], ['c', 640, 120], ['c', 704, 120, 'e']].map(([ink, x, y, k = ink]) => [ink, (v) => at(v, `dp_${k}`), [[x, y], [x, 208]]]),
  ['acid', (v) => at(v, 'dp_d'), [[852, 120], [852, 134], [774, 134], [774, 208]]],
  ['acid', (v) => at(v, 'dp_f'), [[862, 120], [862, 510]]],
  ['up', (v) => at(v, 'dp_u'), [[972, 120], [972, 510]]],
  ['out', (v) => waterOut(v) || sending(v), [[1032, 510], [1052, 510]]],
  ['out', leaving, [[1174, 510], [1190, 510], [1190, 370]]],
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ['out', (v) => leaving(v) && at(v, `zv_${n}`), [[1197, 34 + n * 36], [1250, 34 + n * 36]]]),
];
const NOTES = [
  [8, 74, 'House water', 'start'], [218, 146, 'air gap', 'start'], [470, 584, 'to the wand', 'start'],
  [620, 238, 'MX-01  dosing manifold', 'middle'], [1010, 490, 'MX-03', 'middle'], [1176, 206, 'MF-01', 'end'],
];

const WIDE = { W, H, devices: DEVICES, manifolds: MANIFOLDS, cells: CELLS, pipes: PIPES, notes: NOTES };

/* ---------- the same devices and tubes for narrow cards, with the zones in a row at the bottom ---------- */
const ZONE_X = (i) => 74 + i * 103;
/** Where a device is that is not at the same place as in the wide drawing. */
const MOVED = {
  'AP-01': [288, 370], 'FT-03': [250, 570], 'WV-01': [400, 640], 'WT-01': [330, 260], 'LSHH-M': [458, 280], 'P-01': [380, 450], 'RV-01': [780, 340], 'FT-02': [660, 640], 'CV-01': [760, 640],
  'LT-A': [454, 44], 'LT-B': [524, 44], 'LT-C': [594, 44], 'BT-E': [664, 64], 'WT-02': [812, 54], 'BT-U': [924, 64],
  'DP-A': [480, 164], 'DP-B': [550, 164], 'DP-C': [620, 164], 'DP-E': [684, 164], 'DP-D': [754, 164], 'DP-F': [836, 510, { side: 'left' }], 'DP-U': [944, 510, { side: 'left' }],
  'SV-01': [600, 766], 'PT-01': [36, 790], 'LS-T': [36, 730], 'ZV-9': [ZONE_X(8), 852, { up: true }],
  ...Object.fromEntries(ZONES.map((_, i) => [`ZV-${i + 1}`, [ZONE_X(i), 852, { up: true }]])),
};
const NARROW = {
  W: 970,
  H: 920,
  devices: DEVICES.map((d) => (MOVED[d.tag] ? { ...d, x: MOVED[d.tag][0], y: MOVED[d.tag][1], ...MOVED[d.tag][2] } : d)),
  manifolds: [{ ...MANIFOLDS[0], x: 464 }, { ...MANIFOLDS[1], x: 30, y: 810, w: 912, hh: 14 }, { ...MANIFOLDS[2], x: 852, y: 708 }],
  cells: [{ ...CELLS[0], x: 482 }, { ...CELLS[1], x: 690, y: 680 }],
  // In the order of PIPES, because what flows in them is the same.
  pipes: [
    [[24, 90], [170, 90], [170, 150]],
    [[170, 270], [170, 330]],
    [[170, 330], [255, 330], [255, 236], [354, 236], [354, 260]],
    [[170, 330], [170, 570], [330, 570]],
    [[330, 570], [330, 640], [462, 640]],
    [[330, 570], [944, 570], [944, 720], [896, 720]],
    [[288, 370], [330, 370]],
    [[380, 390], [380, 450], [540, 450]],
    [[540, 450], [590, 450]],
    [[590, 450], [780, 450], [780, 215]],
    [[464, 215], [400, 215], [400, 260]],
    [[540, 450], [540, 364]],
    [[482, 340], [430, 340]],
    [[590, 450], [590, 640], [874, 640], [874, 708]],
    ...[480, 550, 620, 684].map((x) => [[x, 120], [x, 208]]),
    [[826, 120], [826, 134], [754, 134], [754, 208]],
    [[836, 120], [836, 570]],
    [[944, 120], [944, 570]],
    [[852, 720], [812, 720]],
    [[690, 720], [600, 720], [600, 810]],
    ...[0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => [[ZONE_X(i), 824], [ZONE_X(i), 872]]),
  ].map((pts, i) => [PIPES[i][0], PIPES[i][1], pts]),
  notes: [
    [8, 74, 'House water', 'start'], [218, 146, 'air gap', 'start'], [470, 644, 'to the wand', 'start'],
    [600, 238, 'MX-01  dosing manifold', 'middle'], [874, 750, 'MX-03', 'middle'], [942, 802, 'MF-01', 'end'],
  ],
};

/* ---------- the drawing, as plain shapes ----------
   Every device gives the same list of shapes whatever its readings, so an update only changes attributes. */
const P = (d, o) => ({ t: 'path', d, ...o });
const T = (x, y, text, o) => ({ t: 'text', x, y, text, size: 12.5, fill: 'text', ...o });
const box = (x, y, w, hh, r = 0) => `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${hh - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${2 * r - w}a${r} ${r} 0 0 1 ${-r} ${-r}v${2 * r - hh}a${r} ${r} 0 0 1 ${r} ${-r}z`;
const ring = (x, y, r) => `M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0z`;

/** Where the name and value of a symbol go. */
function caption(d, r, value) {
  const { x, y } = d, side = d.side || (d.up || d.small ? 'right' : 'top');
  if (side === 'right') return [T(x + r + 6, y - 2, d.tag, { fill: 'dim' }), T(x + r + 6, y + 13, value, { bold: true })];
  if (side === 'left') return [T(x - r - 6, y - 2, d.tag, { fill: 'dim', align: 'end' }), T(x - r - 6, y + 13, value, { bold: true, align: 'end' })];
  const dy = side === 'top' ? -r - 20 : r + 13;
  return [T(x, y + dy, d.tag, { fill: 'dim', align: 'middle' }), T(x, y + dy + 14, value, { bold: true, align: 'middle' })];
}
function shapes(d, v, channel, plan = WIDE) {
  const key = d.keys[0], value = v[key], known = value !== undefined, on = known && value > 0, { x, y } = d;
  const say = (k = key, unit = true) => (channel(k) ? (unit ? withUnit : fmtValue)(channel(k), v[k]).replace('No reading', '–') : '–');
  if (d.kind === 'tank') {
    const { w, hh } = d, c = channel(key), f = c && known ? Math.min(1, Math.max(0, (value - c.min) / (c.max - c.min))) : 0, low = known && c?.warnLow !== undefined && value < c.warnLow;
    const fill = Math.max(0, (hh - 6) * f);
    return [P(box(x, y, w, hh, 7), { fill: 'well', stroke: low ? 'warn' : 'edge', width: 1.5 }), P(`M${x + 3} ${y + hh - 3 - fill}h${w - 6}v${fill}h${6 - w}z`, { fill: low ? 'warn' : d.ink, alpha: 0.6 }),
      T(x + w / 2, y - 8, d.vessel, { align: 'middle', fill: 'dim' }), T(x + w / 2, y + hh / 2 + 4, say(), { align: 'middle', bold: true, size: w > 70 ? 17 : 12.5 }), ...(w > 70 ? [T(x + w / 2, y + hh - 10, d.tag, { align: 'middle', fill: 'dim', size: 11.5 })] : [])];
  }
  if (d.kind === 'pump') {
    const r = d.small ? 11 : 17, k = r * 0.5, text = !known ? '–' : channel(key)?.type === 'boolean' ? (d.keys[1] && on ? say(d.keys[1]) : on ? 'Running' : 'Off') : on ? say() : 'Off';
    return [P(ring(x, y, r), { fill: on ? 'on' : 'node', stroke: on ? 'on' : 'edge', width: 1.5 }), P(`M${x - k * 0.7} ${y - k}L${x + k * 1.1} ${y}L${x - k * 0.7} ${y + k}z`, { fill: on ? 'back' : 'dim' }), ...caption(d, r, text)];
  }
  if (d.kind === 'valve') {
    const r = d.small ? 9 : 12, q = r * 0.72, body = d.up ? `M${x - q} ${y - r}h${2 * q}L${x - q} ${y + r}h${2 * q}z` : `M${x - r} ${y - q}v${2 * q}L${x + r} ${y - q}v${2 * q}z`;
    const symbol = [P(ring(x, y, r + 2), { fill: 'card' }), P(body, { fill: on ? 'on' : 'node', stroke: on ? 'on' : 'edge', width: 1.5 })];
    if (d.zone) {
      const ec = `zone_${d.zone}_ec`, spare = !d.keys.length;
      const [tx, ty, line, align] = d.up ? [x, y + 36, 15, 'middle'] : [x + 34, y - 2, 14, 'start'];
      return [...symbol, T(tx, ty, d.zone < 9 ? `${d.zone}  ${spare ? 'Spare' : d.name}` : 'Drain', { fill: spare ? 'dim' : 'text', bold: on, align }), T(tx, ty + line, spare ? 'capped' : d.zone < 9 ? (on ? 'Filling now' : `EC ${say(ec, false)}`) : on ? 'Open' : 'Closed', { fill: on ? 'on' : 'dim', size: 12, align })];
    }
    return [...symbol, ...caption(d, r, !known ? '–' : on ? 'Open' : 'Closed')];
  }
  if (d.kind === 'meter') return [P(ring(x, y, 13), { fill: 'node', stroke: on ? 'on' : 'edge', width: 1.5 }), T(x, y + 4, 'F', { align: 'middle', bold: true, fill: on ? 'on' : 'dim' }), ...caption(d, 13, say())];
  if (d.kind === 'strainer') return [P(box(x - 10, y - 10, 20, 20, 5), { fill: 'node', stroke: 'edge', width: 1.5 }), P(`M${x - 5} ${y - 6}L${x + 5} ${y + 6}M${x + 5} ${y - 6}L${x - 5} ${y + 6}`, { stroke: 'dim', width: 1.2 }), T(x, y + 26, d.tag, { align: 'middle', fill: 'dim' })];
  if (d.kind === 'flag') return [P(box(x - 6, y - 6, 12, 12, 3), { fill: 'node', stroke: 'edge', width: 1.5 }), T(x + 12, y + 4, `${d.tag}  ${d.name}`, { fill: 'dim' })];
  // A probe in a flow cell.
  const cell = plan.cells.find((c) => c.tag === d.cell), row = plan.devices.filter((o) => o.cell === d.cell), i = row.indexOf(d);
  if (cell.w > 200) {
    const cx = cell.x + (cell.w / row.length) * (i + 0.5);
    return [T(cx, cell.y + 34, `${d.tag} ${d.name.split(' ')[0]}`, { align: 'middle', fill: 'dim', size: 12 }), T(cx, cell.y + 58, say(key, false), { align: 'middle', bold: true, size: 20 })];
  }
  const cy = cell.y + 34 + i * 19;
  return [T(cell.x + 10, cy, d.name, { fill: 'dim', size: 12 }), T(cell.x + cell.w - 10, cy, say(key, false), { align: 'end', bold: true, size: 14 })];
}
/** Everything that never changes. */
function backdrop({ manifolds, cells, notes } = WIDE) {
  const mixer = manifolds.at(-1);
  return [
    ...manifolds.map((m) => P(box(m.x, m.y, m.w, m.hh, 5), { fill: 'node', stroke: 'edge', width: 1.5 })),
    P(`M${mixer.x + 8} ${mixer.y + 6}l8 12l8 -12l8 12`, { stroke: 'dim', width: 1.4 }),
    ...cells.flatMap((c) => [P(box(c.x, c.y, c.w, c.hh, 9), { fill: 'well', stroke: 'edge', width: 1.5 }), T(c.x + 10, c.y + 15, `${c.tag}  ${c.name}`, { fill: 'dim', size: 12 })]),
    ...notes.map(([x, y, text, align]) => T(x, y, text, { align, fill: 'dim', size: 12 })),
  ];
}
const pathOf = (pts) => pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x} ${y}`).join('');

/* ---------- on the dashboard ---------- */

const NS = 'http://www.w3.org/2000/svg';
const TOKEN = (name) => `var(--hmi-${name})`;
function put(el, sh) {
  const set = (k, v) => { if (el.getAttribute(k) !== v) el.setAttribute(k, v); };
  if (sh.t === 'text') {
    if (el.textContent !== sh.text) el.textContent = sh.text;
    set('x', String(sh.x));
    set('y', String(sh.y));
    set('font-size', String(sh.size));
    set('text-anchor', sh.align || 'start');
    set('font-weight', sh.bold ? '600' : '450');
  } else {
    set('d', sh.d);
    set('stroke', sh.stroke ? TOKEN(sh.stroke) : 'none');
    if (sh.width) set('stroke-width', String(sh.width));
    if (sh.alpha) set('fill-opacity', String(sh.alpha));
  }
  set('fill', sh.fill ? TOKEN(sh.fill) : 'none');
}
const make = (sh) => { const el = document.createElementNS(NS, sh.t === 'text' ? 'text' : 'path'); put(el, sh); return el; };

/** The flow picture. onPick(device) is called when one is chosen by mouse, finger or keyboard. */
export function mimic(channels, onPick, plan = WIDE) {
  const known = new Map(channels.map((c) => [c.key, c])), channel = (k) => known.get(k);
  const pipes = plan.pipes.map(([ink, flows, pts]) => {
    return { flows, el: s('g', { class: 'tube', stroke: TOKEN(ink) }, s('path', { d: pathOf(pts) }), s('path', { class: 'moving', d: pathOf(pts) })) };
  });
  const devices = plan.devices.map((d) => {
    const el = s('g', { class: 'device', tabindex: 0, role: 'button', 'data-tag': d.tag }), first = shapes(d, {}, channel, plan), nodes = first.map(make);
    const texts = first.filter((x) => x.t === 'text');
    const cell = plan.cells.find((c) => c.tag === d.cell), row = plan.devices.filter((o) => o.cell === d.cell).indexOf(d);
    // An invisible area that is easy to hit.
    const [x, y, w, hh] = d.kind === 'tank' ? [d.x - 4, d.y - 18, d.w + 8, d.hh + 22] : cell ? (cell.w > 200 ? [cell.x + row * (cell.w / 3) + 2, cell.y + 20, cell.w / 3 - 4, 50] : [cell.x + 2, cell.y + 20 + row * 19, cell.w - 4, 19])
      : d.zone && d.up ? [d.x - 49, d.y - 16, 98, 74] : [d.x - 18, d.y - 17, d.zone ? 136 : 36, 34];
    el.append(s('path', { class: 'hit', d: box(x, y, w, hh, 6) }), ...nodes);
    const pick = () => onPick(d);
    el.addEventListener('click', pick);
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
    return { d, el, nodes, texts };
  });
  const svg = s('svg', { class: `mimic ${plan === WIDE ? 'wide' : 'narrow'}`, viewBox: `0 0 ${plan.W} ${plan.H}`, role: 'group', 'aria-label': 'Flow through the machine' }, ...pipes.map((p) => p.el), ...backdrop(plan).map(make), ...devices.map((x) => x.el));
  return {
    el: svg,
    update(v) {
      for (const p of pipes) p.el.classList.toggle('flows', p.flows(v));
      for (const { d, el, nodes } of devices) {
        const now = shapes(d, v, channel, plan);
        now.forEach((sh, i) => put(nodes[i], sh));
        el.setAttribute('aria-label', `${d.vessel && d.vessel !== d.tag ? `${d.vessel}, ` : ''}${d.tag}, ${d.name}: ${d.keys.length ? d.keys.map((k) => (channel(k) ? withUnit(channel(k), v[k]) : '')).join(', ') : 'no reading'}`);
      }
    },
    choose(tag) { for (const { d, el } of devices) el.classList.toggle('chosen', d.tag === tag); },
  };
}

/* ---------- on the machine's own touchscreen ---------- */

// Fixed colours: the machine's screen does not follow the light or dark look of the app.
const INK = { back: '#101010', card: '#181818', well: '#0f0f0f', node: '#2b2b2b', edge: '#4a4a4a', text: '#f4f4f4', dim: '#a3a3a3', on: '#4ecca3', warn: '#f5c542', accent: '#ff8a4c',
  water: '#5aa9f0', batch: '#ff8a4c', out: '#4ecca3', a: '#7ac77f', b: '#6fb4ee', c: '#e6a15c', acid: '#f0857f', up: '#b79cf0', air: '#cfd4d6', idle: '#333333' };
const FONT = "'DM Sans', system-ui, sans-serif";

/** Paints the machine's screen, 1280 × 800, for the same readings that the dashboard shows. */
export function paintScreen(g, v, channels, seconds = 0) {
  const known = new Map(channels.map((c) => [c.key, c])), channel = (k) => known.get(k), say = (k) => (channel(k) ? withUnit(channel(k), v[k]).replace('No reading', '–') : '–');
  const text = (x, y, str, { size = 14, fill = 'text', bold, align = 'start' } = {}) => {
    g.font = `${bold ? 600 : 450} ${size}px ${FONT}`;
    g.fillStyle = INK[fill];
    g.textAlign = align === 'middle' ? 'center' : align;
    g.fillText(str, x, y);
  };
  const round = (x, y, w, hh, r, fill) => { g.fillStyle = INK[fill]; g.fill(new Path2D(box(x, y, w, hh, r))); };
  const shape = (sh) => {
    if (sh.t === 'text') return text(sh.x, sh.y, sh.text, sh);
    const p = new Path2D(sh.d);
    if (sh.fill) { g.globalAlpha = sh.alpha ?? 1; g.fillStyle = INK[sh.fill]; g.fill(p); g.globalAlpha = 1; }
    if (sh.stroke) { g.strokeStyle = INK[sh.stroke]; g.lineWidth = sh.width; g.stroke(p); }
  };
  g.save();
  round(0, 0, 1280, 800, 0, 'back');
  const alarm = v.alarm_level ?? 0;
  text(28, 50, 'Dosing machine', { size: 28, bold: true });
  text(28, 76, 'Flow', { size: 16, fill: 'dim' });
  round(280, 22, 720, 60, 14, 'card');
  text(300, 48, say('batch_step'), { size: 21, bold: true });
  text(300, 70, v.batch_zone ? `for ${say('batch_zone').toLowerCase()}` : 'No batch', { size: 15, fill: 'dim' });
  const stage = stageOf(v);
  STAGES.forEach((_, i) => round(620 + i * 40, 46, 34, 10, 5, i === stage ? 'accent' : i < stage ? 'on' : 'idle'));
  round(1016, 22, 236, 60, 14, alarm > 1 ? 'acid' : alarm ? 'warn' : 'card');
  text(1036, 58, alarm ? say('alarm').slice(0, 26) : 'No alarm', { size: 17, bold: true, fill: alarm ? 'back' : 'on' });

  round(20, 96, 1240, 590, 18, 'card');
  g.save();
  g.translate(32, 112);
  g.scale(1216 / W, 1216 / W);
  g.lineJoin = 'round';
  for (const [ink, flows, pts] of PIPES) {
    const on = flows(v), p = new Path2D(pathOf(pts));
    g.lineWidth = 5;
    g.strokeStyle = on ? INK[ink] : INK.idle;
    g.stroke(p);
    if (!on) continue;
    g.setLineDash([7, 13]);
    g.lineDashOffset = -(seconds * 28) % 20;
    g.lineWidth = 2.4;
    g.strokeStyle = '#ffffff';
    g.stroke(p);
    g.setLineDash([]);
  }
  backdrop().forEach(shape);
  for (const d of DEVICES) shapes(d, v, channel).forEach(shape);
  g.restore();

  // Pages of the machine's own menu. This picture always shows the first one.
  ['Flow', 'Zones', 'Stock', 'Calibrate', 'Log', 'Service'].forEach((name, i) => {
    round(20 + i * 208, 704, 200, 76, 14, i ? 'card' : 'node');
    if (!i) round(60, 768, 120, 4, 2, 'accent');
    text(120 + i * 208, 750, name, { size: 20, bold: !i, fill: i ? 'dim' : 'text', align: 'middle' });
  });
  g.restore();
}
export const stageOf = (v) => STAGES.findIndex((x) => x.includes(STATES[v.batch_step]));

/* ---------- the dashboard ---------- */

/** Whether a project is this machine: its own model, and the readings this screen needs. */
const SHOWN = new Set([...DEVICES.flatMap((d) => d.keys), 'batch_step', 'batch_zone', 'batch_volume', 'batches_sent', 'alarm', 'alarm_level', 'outlet_ec_stop', ...ZONES.flatMap((name, i) => (name ? ['ec', 'goal', 'today', 'tank'].map((k) => `zone_${i + 1}_${k}`) : []))]);
/** Whether the control screen has a place for this signal. */
export const onScreen = (key) => SHOWN.has(key);
export const isNdm3 = (project) => project.scene.objects.some((o) => o.type === 'model' && o.props?.model === 'ndm-v3') && ['batch_step', 'batch_zone', 'tank_m_level', 'outlet_ec'].every((k) => project.channelDefs.some((c) => c.key === k));

/**
 * @param project   the project
 * @param openChart opens the full chart of one reading, or null for a saved copy
 * @param onModel   shows a part on the 3D model
 * @param onPick    is told which part was chosen
 * @param requests  the part with the owner's two requests (machine-requests.js), or null for a saved copy
 */
export function ndm3Dashboard(project, { openChart, onModel, onPick, chart, chosen, requests }) {
  const channels = project.channelDefs, known = new Map(channels.map((c) => [c.key, c])), channel = (k) => known.get(k);
  const parts = new Map(project.scene.objects.map((o) => [o.props?.part, o]));
  let v = {}, picked = null;
  const updates = [];
  const live = (key, el = h('span')) => { updates.push(() => { const t = channel(key) ? fmtValue(channel(key), v[key]) : '–'; if (el.textContent !== t) el.textContent = t; }); return el; };
  const unit = (key) => h('small', channel(key)?.unit || '');

  /* summary cards */
  const card = (ic, label, value, sub) => h('div.card.stat', h('span.round', icon(ic, 20)), h('div.grow', h('span.label', label), h('div.value', value), sub));
  const stepText = h('span'), stepZone = h('span.sub'), alarmText = h('span'), alarmSub = h('span.sub'), phSub = h('span.sub'), ecSub = h('span.sub'), tankSub = h('span.sub');
  const alarmCard = card('alert', 'Alarm', alarmText, alarmSub);
  updates.push(() => {
    const say = (k) => (channel(k) ? withUnit(channel(k), v[k]).replace('No reading', '–') : '–');
    stepText.textContent = say('batch_step');
    stepZone.textContent = v.batch_zone ? `${say('batch_volume')} for ${say('batch_zone').toLowerCase()}` : 'No batch now';
    const level = v.alarm_level ?? 0;
    alarmText.textContent = level ? say('alarm') : 'None';
    alarmSub.textContent = level ? say('alarm_level') : 'All normal';
    alarmCard.classList.toggle('good', !level && v.alarm_level !== undefined);
    alarmCard.classList.toggle('warn', level === 1);
    alarmCard.classList.toggle('bad', level > 1);
    ecSub.textContent = v.outlet_ec_stop > 0 ? `Stops above ${fmtValue(channel('outlet_ec_stop'), v.outlet_ec_stop)}` : 'Nothing sent now';
    phSub.textContent = 'Stops below 5.0';
    tankSub.textContent = `${v.batches_sent ?? '–'} batches sent`;
  });
  const summary = h('div.stats', h('div.card.stat.wide', h('span.round.hot', icon('refresh', 20)), h('div.grow', h('span.label', 'Batch'), h('div.value.words', stepText), stepZone)),
    card('bolt', 'Outlet EC', [live('outlet_ec'), unit('outlet_ec')], ecSub), card('drop', 'Outlet pH', live('outlet_ph'), phSub), card('scale', 'Mixing tank', [live('tank_m_level'), unit('tank_m_level')], tankSub), alarmCard);

  /* batch steps */
  const stages = h('ol.stages', STAGES.map(([name]) => h('li', h('i'), h('span', name))));
  updates.push(() => { const at = stageOf(v); [...stages.children].forEach((li, i) => { li.className = i === at ? 'now' : i < at ? 'done' : ''; if (i === at) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current'); }); });

  /* flow */
  const detail = h('div.device-card', { role: 'status' });
  // Two arrangements of the same devices. The style sheet shows the one whose words are large enough to read.
  const pictures = [WIDE, NARROW].map((plan) => mimic(channels, (d) => pick(d.tag === picked?.tag ? null : d), plan));
  function pick(d) {
    picked = d;
    onPick?.(d?.part ?? null);
    for (const p of pictures) p.choose(d?.tag);
    clear(detail);
    detail.classList.toggle('hidden', !d);
    if (!d) return;
    const o = parts.get(d.part);
    detail.append(...[h('div.grow', h('h3', `${d.vessel && d.vessel !== d.tag ? `${d.vessel} and ` : ''}${d.tag}`, h('span.muted', d.name)), h('p.muted.small', o?.info || '')),
      h('dl.pairs', d.keys.filter(channel).map((k) => h('div', h('dt.eyebrow', channel(k).label.replace(`${d.tag} `, '')), h('dd', { 'data-k': k }, withUnit(channel(k), v[k]))))),
      d.quiet && !d.keys.length && d.name !== 'Spare, capped' ? h('p.small.faint', 'The controller acts on it by itself and does not report it here.') : null,
      h('div.row', openChart && d.keys.filter(channel).filter((k) => channel(k).type === 'number').slice(0, 1).map((k) => h('button.btn.sm', { type: 'button', on: { click: () => openChart(channel(k)) } }, icon('chart', 14), 'Chart')),
        h('button.btn.sm', { type: 'button', on: { click: () => onModel(d.part) } }, icon('cube', 14), 'Show on the model'), h('button.btn.sm.ghost', { type: 'button', 'aria-label': 'Close', on: { click: () => pick(null) } }, icon('x', 14)))].filter(Boolean));
  }
  updates.push(() => { for (const p of pictures) p.update(v); for (const dd of detail.querySelectorAll('[data-k]')) dd.textContent = withUnit(channel(dd.dataset.k), v[dd.dataset.k]); });
  const flow = h('section.card.flow', h('div.row.between.wrap', h('h2', 'Process flow'), h('span.small.faint', 'The machine\'s own controller is in charge. Only the red button on the machine stops it: this app cannot.')), stages,
    h('p.flow-more', icon('arrow', 14), 'Scroll sideways to see the whole flow.'), h('div.mimic-wrap', { tabindex: 0, 'aria-label': 'Process flow, scrolls sideways' }, pictures.map((p) => p.el)), detail);

  /* zones */
  const zones = h('section.card', h('h2', 'Zones'), requests?.status, h('div.zones', ZONES.map((name, i) => {
    const n = i + 1, key = (x) => `zone_${n}_${x}`;
    if (!name) return h('div.zone.spare', h('div.row.between', h('b', `${n}  Spare`), h('span.chip', 'Outlet capped')));
    const bar = h('i'), status = h('span.chip'), el = h('div.zone', h('div.row.between', h('b', `${n}  ${name}`), status),
      h('div.row.between.ends', h('div', h('span.label', 'EC now'), h('div.value', live(key('ec')))), h('div', h('span.label', 'Goal above source'), h('div.value', live(key('goal')))), h('div', h('span.label', 'Sent today'), h('div.value', live(key('today')), h('small', 'L')))),
      h('div.bar', { 'aria-hidden': 'true' }, bar), h('span.small.faint.level', live(key('tank')), ' % of the tank'), requests?.zone(n));
    updates.push(() => {
      const pct = v[key('tank')], filling = v[`zv_${n}`] > 0, next = v.batch_zone === n && !filling, low = pct < (channel(key('tank'))?.warnLow ?? 0);
      bar.style.setProperty('width', `${pct ?? 0}%`);
      bar.closest('.zone').classList.toggle('no-kit', pct === undefined);
      bar.classList.toggle('low', low);
      status.className = `chip${filling ? ' ok' : next ? ' hot' : low ? ' warn' : ''}`;
      status.textContent = filling ? 'Filling now' : next ? 'Batch in work' : pct === undefined ? requests?.hasNoKit(n) ? 'No sensor' : 'No reading' : low ? 'Low' : 'In range';
      el.classList.toggle('active', filling || next);
    });
    return el;
  })));

  /* stocks */
  const stock = h('section.card', h('h2', 'Stock'), h('div.stocks', DEVICES.filter((d) => d.kind === 'tank' && d.keys[0].startsWith('stock_')).map((d) => {
    const c = channel(d.keys[0]), bar = h('i', { class: `ink-${d.ink}` }), days = h('span.small');
    updates.push(() => { const x = v[c?.key], low = c && x < c.warnLow; bar.style.setProperty('width', `${c && x !== undefined ? Math.min(100, (x / c.max) * 100) : 0}%`); bar.classList.toggle('low', !!low); days.textContent = low ? 'Low, refill' : `of ${c?.max ?? '–'} ${c?.unit ?? ''}`; days.className = `small ${low ? 'warned' : 'faint'}`; });
    return h('div', h('div.row.between', h('span', h('b', d.vessel), ` ${d.name}`), h('span', h('b.num', live(d.keys[0])), ' ', days)), h('div.bar', bar));
  })));

  const el = h('div.hmi', summary, flow, h('div.hmi-low', chart ? h('section.card.trend', chart) : null, stock), zones);
  pick(chosen ? DEVICES.find((d) => d.part === chosen) || null : null);
  return { el, update(values) { v = values; for (const f of updates) f(); } };
}
