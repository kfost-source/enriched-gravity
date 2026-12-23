// SPDX-License-Identifier: AGPL-3.0-or-later
// The Nutrient Dosing Machine V3 as a project: its signals, its 3D model and its build guide.
// Names, tags and limits come from the machine's own files (signal_list.csv, sheet1_plumbing.svg and
// screen.h in github.com/kfost-source/nutrient-dosing-machine, v3.11.0). The machine's controller
// stays in charge of everything that happens in it: the hub only shows what the controller reports.
import { NDM3_PARTS } from './ndm3-parts.js';
import { STATES, createNdm3 } from './ndm3-sim.js';

export const ZONES = ['Leafy greens', 'Herbs', 'Tomato', 'Pepper', 'Cucumber', 'Strawberry'];
const STEP_NAMES = {
  IDLE: 'Waiting', FILL: 'Weighing in water', SRC_CHECK: 'Checking the water', TITRATE: 'Measuring the acid needed', ACID: 'Adding acid', AIR: 'Settling with air',
  DOSE_A: 'Adding stock A', MIX_A: 'Mixing stock A', DOSE_B: 'Adding stock B', MIX_B: 'Mixing stock B', DOSE_C: 'Adding stock C', MIX_C: 'Mixing stock C',
  TRIM_EC: 'Fine-tuning strength', VERIFY: 'Final check', DELIVER: 'Blending and sending', VALVE_TEST: 'Testing valves', RINSE_FILL: 'Rinsing', RINSE_OUT: 'Rinse to drain',
  DUMP: 'Batch to drain', HOLD: 'Batch held', SAFE: 'Safe state', WAND: 'Wand in use', CAL: 'Calibrating', PARK: 'Parked', SAFETEST: 'Safety test', FLUSH: 'Flushing',
  CLEAN: 'Cleaning', SETUP: 'First start and service',
};
const ALARMS = [
  'No alarm',
  'Dosing pump did not deliver', 'Stock is low', 'Valve stuck open', 'Valve stuck closed',
  'pH probes disagree', 'EC reading is not believable', 'Batch too strong', 'Mixing tank overfull',
  'Leak detected', 'Pump running dry', 'Zone link lost', 'Controller restarted by watchdog',
  'Power was restored', 'Low battery', 'Emergency stop pressed', 'No water supply',
  'Daily limit reached', 'Scale reading is wrong', 'Acid amount not confirmed', 'Your water has changed',
  'Dilution water stopped', 'Delivery stopped by the outlet check', 'Zone hose may be off', 'Pump tube is wearing',
  'Wand water did not reach the tank', 'Wand valve is leaking', 'Water went into the wrong tank', 'Probe calibration is due',
  'Calibration was not accepted', 'Water on the floor at a crop tank', 'Crop tank did not rise as expected', 'Batch came out too weak',
  'Acid is leaving the bottle', 'Fine acid pump needs a look', 'Too hot or too cold to run', 'Outlet pH probe looks wrong',
  'The blend was wrong', 'Water tank level looks stuck', 'Tank probes look stuck', 'The outlet stop did not close',
  'House water shutoff does not close', 'Monthly safety test is due', 'Cleaning is due', 'A recipe or limit has changed by itself',
  'Cleaner may still be inside', 'A circuit board does not answer', 'First start is not finished',
];

const yes = (v) => (v ? 1 : 0);
/** key: [label, unit, min, max, group, how to read it from the machine's state, more channel fields] */
const S = {
  batch_step: ['Batch step', '', 0, STATES.length - 1, 'Batch', (d) => Math.max(0, STATES.indexOf(d.state)), { labels: STATES.map((s) => STEP_NAMES[s]) }],
  batch_zone: ['Batch goes to', '', 0, 8, 'Batch', (d) => d.zone + 1, { labels: ['No zone', ...Array.from({ length: 8 }, (_, i) => `Zone ${i + 1} ${ZONES[i] || 'Spare'}`)] }],
  batch_volume: ['Batch volume', 'L', 0, 60, 'Batch', (d) => (d.zone < 0 ? 0 : d.final)],
  tank_m_level: ['TK-M mixing tank', 'kg', 0, 19, 'Batch', (d) => d.level, { precision: 1, widget: 'level' }],
  batch_ec: ['AT-02 batch EC', 'mS/cm', 0, 12, 'Batch', (d) => d.ec, { precision: 2 }],
  batch_ph_a: ['AT-01A batch pH', 'pH', 0, 14, 'Batch', (d) => d.ph1, { precision: 2 }],
  batch_ph_b: ['AT-01B batch pH', 'pH', 0, 14, 'Batch', (d) => d.ph2, { precision: 2 }],

  outlet_ec: ['AT-04 outlet EC', 'mS/cm', 0, 5, 'Outlet', (d) => d.outec, { precision: 2, widget: 'gauge' }],
  outlet_ec_stop: ['OS-1 stops above EC', 'mS/cm', 0, 9, 'Outlet', (d) => d.limit, { precision: 2 }],
  outlet_ph: ['AT-03 outlet pH', 'pH', 0, 14, 'Outlet', (d) => d.outph, { precision: 2, widget: 'gauge', warnLow: 5 }],
  flow_conc: ['FT-02 concentrate flow', 'L/min', 0, 10, 'Outlet', (d) => d.conc],
  flow_water: ['FT-03 water flow', 'L/min', 0, 10, 'Outlet', (d) => d.water],
  dose_fine_acid: ['Fine acid', 'mL/min', 0, 3, 'Outlet', (d) => d.fine, { precision: 2 }],
  dose_ph_up: ['pH up', 'mL/min', 0, 3, 'Outlet', (d) => d.base, { precision: 2 }],

  stock_a: ['TK-A stock A', 'L', 0, 8.5, 'Stock', (d) => d.stock[0], { widget: 'level', warnLow: 0.8 }],
  stock_b: ['TK-B stock B', 'L', 0, 8.5, 'Stock', (d) => d.stock[1], { widget: 'level', warnLow: 0.8 }],
  stock_c: ['TK-C stock C', 'L', 0, 8.5, 'Stock', (d) => d.stock[2], { widget: 'level', warnLow: 0.8 }],
  stock_ph_down: ['BT-D pH down', 'L', 0, 4.25, 'Stock', (d) => d.stock[3], { precision: 2, widget: 'level', warnLow: 0.4 }],
  stock_ec: ['BT-E EC stock', 'L', 0, 1, 'Stock', (d) => d.stock[4], { precision: 2, widget: 'level', warnLow: 0.1 }],
  stock_ph_up: ['BT-U pH up', 'L', 0, 1, 'Stock', (d) => d.stock[6], { precision: 2, widget: 'level', warnLow: 0.1 }],

  tank_w_level: ['TK-W water tank', 'L', 0, 3.7, 'Water', (d) => d.out?.tank, { widget: 'level' }],
  flow_house: ['FT-01 house water', 'L/min', 0, 15, 'Water', (d) => d.out?.house],

  ...Object.fromEntries(ZONES.flatMap((name, i) => {
    const n = i + 1, group = `Zone ${n} ${name}`;
    return [
      [`zone_${n}_ec`, ['EC', 'mS/cm', 0, 5, group, (d) => d.zones[i].now, { precision: 2 }]],
      [`zone_${n}_goal`, ['EC goal', 'mS/cm', 0, 5, group, (d) => d.zones[i].ec, { precision: 2 }]],
      [`zone_${n}_tank`, ['Tank', '%', 0, 100, group, (d) => d.zones[i].pct, { precision: 0, widget: 'level', warnLow: 40 }]],
      [`zone_${n}_today`, ['Sent today', 'L', 0, 300, group, (d) => d.zones[i].today, { precision: 0 }]],
    ];
  })),

  p_01: ['P-01 batch pump', '%', 0, 100, 'Pumps', (d) => d.out?.p1, { precision: 0 }],
  p_02: ['P-02 water pump', '%', 0, 100, 'Pumps', (d) => d.out?.p2, { precision: 0 }],
  ...Object.fromEntries([['a', 'stock A'], ['b', 'stock B'], ['c', 'stock C'], ['d', 'acid'], ['e', 'EC stock'], ['u', 'pH up'], ['f', 'fine acid']]
    .map(([k, what], i) => [`dp_${k}`, [`DP-${k.toUpperCase()} ${what}`, null, 0, 1, 'Pumps', (d) => d.out && yes(d.out.dose[i])]])),
  ap_01: ['AP-01 air to mixing tank', null, 0, 1, 'Pumps', (d) => d.out && yes(d.out.air)],

  iv_01: ['IV-01 house water', null, 0, 1, 'Valves', (d) => d.out && yes(d.out.inlet)],
  fv_01: ['FV-01 water to mixing tank', null, 0, 1, 'Valves', (d) => d.out && yes(d.out.fill)],
  rv_01: ['RV-01 mixing loop', null, 0, 1, 'Valves', (d) => d.out && yes(d.out.rv)],
  cv_01: ['CV-01 concentrate', null, 0, 1, 'Valves', (d) => d.out && yes(d.out.cv)],
  sv_01: ['SV-01 all deliveries', null, 0, 1, 'Valves', (d) => d.out && yes(d.out.sv)],
  wv_01: ['WV-01 water wand', null, 0, 1, 'Valves', (d) => d.out && yes(d.out.wv)],
  ...Object.fromEntries(ZONES.map((name, i) => [`zv_${i + 1}`, [`ZV-${i + 1} ${name}`, null, 0, 1, 'Valves', (d) => d.out && yes(d.out.zones[i])]])),
  zv_9: ['ZV-9 drain', null, 0, 1, 'Valves', (d) => d.out && yes(d.out.drain)],

  alarm: ['Alarm', '', 0, ALARMS.length - 1, 'Machine', (d) => d.alarms.reduce((a, b) => (b.level > a.level || (b.level === a.level && a.title === 'Zone link lost') ? b : a), { level: 0, id: 0 }).id, { labels: ALARMS }],
  alarm_level: ['Alarm level', '', 0, 3, 'Machine', (d) => Math.max(0, ...d.alarms.map((a) => a.level)), { labels: ['None', 'Notice', 'Alarm', 'Critical alarm'] }],
  supply_volts: ['Supply', 'V', 0, 30, 'Machine', (d) => d.volts, { warnLow: 22 }],
  box_temp: ['TT-P control box', '°C', 0, 80, 'Machine', (d) => d.panel, { precision: 0, warnHigh: 50 }],
  batches_sent: ['Batches sent', '', 0, 1_000_000, 'Machine', (d) => d.batches, { precision: 0 }],
};

/** The hub's readings from one state of the machine, simulated or real. Anything the state doesn't say is left out. */
export function readNdm3(state) {
  const out = {};
  for (const [key, [, , , , , read]] of Object.entries(S)) {
    const [, n] = /^zone_(\d)_(?:ec|tank)$/.exec(key) || [];
    if (n && state.zones[n - 1].link === 0) continue; // without a sensor kit there is nothing to read in that tank
    const v = read(state);
    if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
  }
  return out;
}
export const NDM3_SIGNALS = Object.keys(S);

/** A new project's machine has been running for this long, in seconds, and is just sending a batch. */
export const NDM3_START = 35_820;
/** One zone has no sensor kit. The machine sends it a batch every 12 hours at the earliest, and sooner when its owner asks. */
export const NDM3_UNLINKED = [4];
export function simulateNdm3() {
  const machine = createNdm3({ seconds: NDM3_START, unlinked: NDM3_UNLINKED });
  return { step: (dt) => machine.step(dt), read: () => readNdm3(machine.state()), state: machine.state, request: machine.request };
}

function channels() {
  return Object.entries(S).map(([key, [label, unit, min, max, group, , more]]) => ({
    key, label, kind: 'sensor', group,
    ...(unit === null ? { type: 'boolean', labels: group === 'Valves' ? ['Closed', 'Open'] : ['Off', 'Running'] } : { unit, min, max, ...more }),
    sim: { model: 'machine', machine: 'ndm-v3', signal: key },
  }));
}

/* ---------- the 3D model ---------- */

/** part: [label, what it is, bindings] */
const PARTS = {
  cart: ['Cart', 'Stainless frame, 997 × 610 × 1080 mm, on four locking casters. It fits through a door.'],
  tank_a: ['TK-A', 'Stock tank A, 8.5 L. The level strip LT-A reads it over its whole height.', { level: 'stock_a' }],
  tank_b: ['TK-B', 'Stock tank B, 8.5 L. The level strip LT-B reads it over its whole height.', { level: 'stock_b' }],
  tank_c: ['TK-C', 'Stock tank C, 8.5 L. The level strip LT-C reads it over its whole height.', { level: 'stock_c' }],
  ph_down: ['BT-D', 'Bottle of pH down, 4.25 L of 1 N acid. It stands on its own scale, WT-02.', { level: 'stock_ph_down' }],
  ec_bottle: ['BT-E', 'Bottle of EC stock, 1 L, for fine-tuning the strength.', { level: 'stock_ec' }],
  ph_up: ['BT-U', 'Bottle of pH up, 1 L.', { level: 'stock_ph_up' }],
  spare_bottle: ['BT-S', 'Spare bottle place, capped.'],
  mix_tank: ['TK-M', 'Mixing tank. It hangs on the scale WT-01, so water and every dose are weighed.', { level: 'tank_m_level' }],
  mix_scale: ['WT-01', 'Scale under the mixing tank.', { value: 'tank_m_level' }],
  water_tank: ['TK-W', 'Water tank, 3.7 L. The air gap above it keeps the house water apart.', { level: 'tank_w_level' }],
  inlet: ['BH-02 and ST-01', 'House water comes in here, through a strainer.'],
  meter_in: ['FT-01', 'House water meter.', { value: 'flow_house' }],
  meter_conc: ['FT-02', 'Concentrate meter.', { value: 'flow_conc' }],
  meter_water: ['FT-03', 'Dilution water meter.', { value: 'flow_water' }],
  batch_pump: ['P-01', 'Batch pump: moves the mixing loop and sends the concentrate.', { state: 'p_01' }],
  water_pump: ['P-02', 'Water pump: fills the mixing tank, thins the batch and feeds the wand.', { state: 'p_02' }],
  pump_a: ['DP-A', 'Dosing pump for stock A.', { state: 'dp_a' }],
  pump_b: ['DP-B', 'Dosing pump for stock B.', { state: 'dp_b' }],
  pump_c: ['DP-C', 'Dosing pump for stock C.', { state: 'dp_c' }],
  pump_d: ['DP-D', 'Dosing pump for acid into the batch.', { state: 'dp_d' }],
  pump_e: ['DP-E', 'Dosing pump for EC stock.', { state: 'dp_e' }],
  pump_f: ['DP-F', 'Fine acid into the dilution water, 3 mL/min at most. Relay K3 lets it run only while DP-U cannot.', { state: 'dp_f' }],
  pump_u: ['DP-U', 'pH up into the dilution water. Relay K3 lets it run only while DP-F cannot.', { state: 'dp_u' }],
  pump_box: ['DB-01 and DB-02', 'Boxes with the drivers of the dosing pumps.'],
  dosing_manifold: ['MX-01', 'Dosing manifold: all stocks join the mixing loop here.'],
  air_pump: ['AP-01', 'Air pump of the mixing tank. Bubbles settle the pH after the acid.', { state: 'ap_01' }],
  air_stock: ['AP-02 and AP-03', 'Air pumps of the stock tanks. They mix a tank after it was refilled.'],
  batch_cell: ['FC-01', 'Flow cell of the batch, with two pH probes (AT-01A and AT-01B) and the EC probe AT-02.', { value: 'batch_ec' }],
  outlet_cell: ['OC-01', 'Outlet cell with the pH probe AT-03 and the EC probe AT-04. The separate board OS-1 stops the delivery at pH 5.0 or 10% too strong.', { value: 'outlet_ec' }],
  mixer: ['MX-03', 'Static mixer: joins the concentrate with plain water.'],
  valve_iv: ['IV-01', 'House water valve. Closed without power.', { state: 'iv_01' }],
  valve_fv: ['FV-01', 'Water into the mixing tank, in series with the high switch LSHH-M. Closed without power.', { state: 'fv_01' }],
  valve_rv: ['RV-01', 'Mixing loop valve. Closed without power.', { state: 'rv_01' }],
  valve_cv: ['CV-01', 'Concentrate valve. Closed without power.', { state: 'cv_01' }],
  valve_sv: ['SV-01', 'Every delivery passes this valve, in series with relay K4. Closed without power.', { state: 'sv_01' }],
  valve_wv: ['WV-01', 'Valve of the water wand. Closed without power.', { state: 'wv_01' }],
  outlet_manifold: ['MF-01', 'Outlet manifold with the pressure switch PT-01.'],
  ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`zone_${i + 1}`, ZONES[i]
    ? [`ZV-${i + 1}`, `Outlet valve of zone ${i + 1}, ${ZONES[i]}. Closed without power.`, { state: `zv_${i + 1}` }]
    : [`ZV-${i + 1}`, `Outlet valve of zone ${i + 1}, spare. The outlet is capped.`]])),
  drain: ['ZV-9', 'Drain valve. Rinse water and refused batches leave here.', { state: 'zv_9' }],
  lines_water: ['Water lines', 'Plain water from TK-W through P-02 to the mixing tank and to the blend.'],
  lines_batch: ['Batch lines', 'Batch at three times strength: the mixing loop and the way to the blend.'],
  lines_dosing: ['Dosing lines', 'Thin tubes from the stocks to the dosing pumps and on to MX-01.'],
  tray: ['Drip tray', 'Slide-out tray under everything wet, about 30 L, with the leak sensor LS-T.'],
  control_box: ['EN-01', 'Control box with the controller, the relays and the lights ready, check and alarm.', { value: 'box_temp' }],
  screen: ['Touchscreen', 'The machine\'s own screen, 10.1 inch.'],
  estop: ['Emergency stop', 'Hard-wired: it cuts the power of pumps and valves without any program. It works only at the machine.'],
  beacon: ['BC-01', 'Beacon: green, amber or red.', { state: 'alarm_level' }],
  power: ['PS-01', '24 V power supply.', { value: 'supply_volts' }],
  probe_boxes: ['Probe boxes', 'Electronics of the pH and EC probes, kept apart from each other.'],
  scale_board: ['WB-1', 'Board that reads both scales.'],
  worktop: ['Work top', 'Places for the calibration cups.'],
  acid_cover: ['Acid cover', 'Locks over the acid bottle.'],
  care_cabinet: ['Care kit', 'Cabinet for buffers, cups and gloves.'],
  wand: ['Water wand', 'Fills the stock tanks with measured plain water.'],
  front_door: ['Front door', 'Clear door with a lock. Take the covers off the picture to see inside.'],
  service_door: ['Service door', 'Clear door to the bottles.'],
  outlet_panel: ['Outlet panel', 'Eight zone outlets and the drain.'],
  rear_skin: ['Rear panel', 'Closed panel at the back.'],
};
const COVERS = new Set(['front_door', 'service_door', 'outlet_panel', 'rear_skin']);
const SHELLS = new Set(['cart', 'lines_water', 'lines_batch', 'lines_dosing', 'pump_box', 'control_box']);

// Middle lines of the tubes in the CAD model, in its own millimetres: x along the cart, y from front to back, z up.
const TUBES = {
  house_water: ['iv_01', '#5aa9f0', [[262, 512, 595], [334, 512, 595], [403, 512, 595], [470, 520, 600]]],
  fill_1: ['fv_01', '#5aa9f0', [[191, 167, 513], [191, 372, 513], [247, 372, 513], [341, 372, 522], [341, 372, 624], [440, 372, 624], [440, 372, 590]]],
  water_suction: ['p_02', '#5aa9f0', [[394, 514, 369], [362, 514, 369], [362, 330, 369], [362, 220, 513], [362, 174, 513]]],
  dilution: ['flow_water', '#5aa9f0', [[191, 145, 513], [191, 118, 513], [191, 118, 356], [191, 64, 356], [191, 40, 374], [398, 40, 374]]],
  batch_suction: ['p_01', '#ff9a5c', [[390, 156, 419], [376, 156, 419], [359, 156, 395], [343, 156, 395]]],
  mixing_loop: ['rv_01', '#ff9a5c', [[191, 165, 395], [191, 440, 395], [191, 440, 614], [204, 350, 614], [204, 175, 614], [252, 165, 620], [650, 165, 620]]],
  concentrate: ['cv_01', '#ff9a5c', [[191, 440, 434], [341, 440, 434], [384, 440, 434], [384, 440, 534], [384, 110, 534], [423, 40, 534], [423, 40, 400]]],
  outlet: ['sv_01', '#58d6a0', [[398, 40, 374], [600, 40, 372], [725, 40, 372], [749, 33, 372], [749, 33, 634], [867, 33, 634], [867, 490, 634], [867, 490, 501]]],
  dose_a: ['dp_a', '#58c27d', [[279, 219, 659], [261, 170, 645], [261, 55, 645], [297, 55, 639], [297, 155, 639]]],
  dose_b: ['dp_b', '#6fb4ee', [[461, 219, 659], [443, 170, 645], [443, 55, 645], [479, 55, 639], [479, 155, 639]]],
  dose_c: ['dp_c', '#f08c45', [[643, 219, 659], [625, 170, 645], [625, 55, 645], [661, 55, 639], [637, 155, 639]]],
  fine_acid: ['dp_f', '#ff8d86', [[852, 210, 710], [852, 210, 722], [748, 210, 722], [748, 37, 722], [748, 14, 693], [748, 14, 402], [258, 8, 402], [258, 34, 395]]],
  ph_up_line: ['dp_u', '#b79cf0', [[852, 368, 710], [852, 368, 728], [748, 368, 728], [748, 31, 728], [748, 8, 699], [748, 8, 411], [274, 8, 411], [274, 34, 395]]],
  air: ['ap_01', '#d5dadd', [[480, 507, 644], [470, 440, 634], [470, 430, 632], [470, 430, 420]]],
  ...Object.fromEntries(ZONES.map((_, i) => [`to_zone_${i + 1}`, [`zv_${i + 1}`, '#58d6a0', [[790, [70, 175, 280, 385, 490, 70][i], i < 5 ? 372 : 492], [935, [70, 175, 280, 385, 490, 70][i], i < 5 ? 372 : 492]]]])),
  to_drain: ['zv_9', '#b58a72', [[790, 385, 492], [935, 385, 492]]],
};
const place = ([x, y, z]) => [x - 485, z, 280 - y].map((mm) => Math.round(mm * 10) / 10000);

function scene() {
  return {
    version: 1,
    title: 'Nutrient Dosing Machine V3',
    view: '3d',
    notes: 'The model is made from the CAD file of version 3.11.0. The machine is a design and has not been built yet.',
    camera: { azimuth: -40, elevation: 14, distance: 2.1, target: [0, 0.55, 0] },
    ground: { size: 3, grid: true },
    objects: Object.entries(NDM3_PARTS).map(([part, box]) => {
      const [label, info, bind] = PARTS[part];
      const props = { model: 'ndm-v3', part, ...(COVERS.has(part) ? { cover: true } : {}), ...(COVERS.has(part) || SHELLS.has(part) ? { shell: true } : {}) };
      return { id: part, type: 'model', label, info, position: box.slice(0, 3), size: box.slice(3), props, ...(bind ? { bind } : {}) };
    }),
    links: Object.entries(TUBES).map(([id, [flow, color, path]]) => ({ id, type: 'pipe', style: 'flow', path: path.map(place), radius: 0.005, color, bind: { flow } })),
  };
}

/* ---------- the build guide ---------- */

const REPO = 'github.com/kfost-source/nutrient-dosing-machine';
const guide = {
  title: 'Build the Nutrient Dosing Machine V3',
  summary: `The full plans are in ${REPO}, folder v3. Version 3.11.0 is a design: no machine has been built from it yet, and its programs have only run in simulation. These steps follow its own building guide.`,
  steps: [
    { id: 'plan', kind: 'plan', title: 'Read the plans', body: '1. Read "Before you build" and "Measure before cutting" in v3/README.md.\n2. Open the building guide in v3/guides: it covers all 11 stages.\n3. Turn the model on the Twin tab and take the covers off to see where every part sits.' },
    { id: 'safety', kind: 'safety', title: 'Get the plans checked', body: '1. Ask a welder, a machinist and a qualified electrician to look at the plans.\n2. Have the acid cover, gloves and eye protection ready before any acid is in the room.\n3. The emergency stop, the watchdog, the high switch and the outlet check OS-1 are part of the machine. Never leave one out or bypass it.', warning: 'The machine keeps its own safety functions. This hub cannot stop it: use the red button on the machine.' },
    { id: 'parts', kind: 'parts', title: 'Order the parts', body: 'The complete list, with sizes and sources, is v3/v3_bom.csv. The largest groups are below. The prototype is estimated at about $17,730 in all; no seller has quoted.', parts: [
      { name: 'Stainless frame, panels and doors', qty: '1 set', note: 'Drawings NDM-V3_build_drawings.pdf' },
      { name: 'Stock tanks TK-A, TK-B and TK-C', qty: '3', note: '8.5 L each, with level strips' },
      { name: 'Mixing tank TK-M with scale WT-01', qty: '1', note: '6 gal' },
      { name: 'Dosing pumps DP-A to DP-F and DP-U', qty: '7' },
      { name: 'Motor ball valves', qty: '15', note: 'IV-01, FV-01, RV-01, CV-01, SV-01, WV-01 and ZV-1 to ZV-9' },
      { name: 'Pumps P-01 and P-02', qty: '2', note: '24 V' },
      { name: 'Controller with four output modules', qty: '1', note: 'Prototype: Arduino Opta' },
      { name: 'pH and EC probes', qty: '5', note: 'AT-01A, AT-01B, AT-02, AT-03 and AT-04' },
    ] },
    { id: 'build', kind: 'build', title: 'Build the cart and the plumbing', body: '1. Build the frame, the shelves and the drip tray.\n2. Mount tanks, pumps and valves by the drawings.\n3. Run the tubes by v3/diagrams/tube_list.csv.\n4. Fill with plain water and look for leaks before any electronics go in.' },
    { id: 'wiring', kind: 'wiring', title: 'Wire the control box', body: '1. Follow v3/diagrams/wire_list.csv and the wiring sheets.\n2. Label both ends of every cable with its tag.\n3. Test the emergency stop first, with nothing else powered.', warning: 'Mains wiring must be done or checked by a qualified electrician.' },
    { id: 'firmware', kind: 'firmware', title: 'Load the machine\'s own programs', body: '1. The programs are in v3/controls. They have never run on a real controller, so expect corrections at the bench.\n2. Go through the seven steps of the first start on the machine\'s own screen.' },
    { id: 'test', kind: 'test', title: 'Compare with the simulation', body: '1. Run batches of plain water only.\n2. Compare the times and amounts with the dashboard of this project.\n3. Do the monthly safety test of float, tray sensor and stop button before the first real batch.' },
  ],
};

export const ndm3Project = () => ({ scene: scene(), channels: channels(), guide: structuredClone(guide) });
export const NDM3_NAME = 'Nutrient Dosing Machine';
export const NDM3_DESCRIPTION = 'Mixes, checks and delivers batches for up to eight zones by itself.';
