// SPDX-License-Identifier: AGPL-3.0-or-later
// Starter concepts. A new project is never empty: it opens with a working,
// simulated twin at roughly the chosen scale, which an AI agent then tailors.

export const TIERS = [
  null,
  'Single control loop',
  'Benchtop system',
  'Complete machine',
  'Room or workshop',
  'Building / hybrid power',
  'Off-grid home',
];

const O = (id, type, label, position, size, extra = {}) => ({ id, type, label, position, size, ...extra });
const L = (id, type, path, extra = {}) => ({ id, type, path, ...extra });
const sensor = (key, label, unit, min, max, sim, extra = {}) => ({ key, label, kind: 'sensor', unit, min, max, sim, ...extra });
const actuator = (key, label, extra = {}) => ({ key, label, kind: 'actuator', ...extra });

/* ---------- tier 1-2: a tank, a valve, a tray ---------- */

const micro = {
  scene: {
    version: 1,
    title: 'Gravity-fed tank with a metering valve',
    view: '3d',
    notes: 'Starter concept. Ask your AI to tailor it to your space and parts.',
    ground: { size: 3, grid: true },
    objects: [
      O('stand', 'frame', 'Stand', [0, 0, 0], [0.5, 0.6, 0.5], { info: 'Raises the tank so gravity does the pumping: no energy used to move water.' }),
      O('tank', 'tank', 'Tank', [0, 0.6, 0], [0.4, 0.5, 0.4], { bind: { level: 'tank_level' }, info: '20 L food-grade vessel with a lid.' }),
      O('level', 'sensor', 'Level', [0.12, 1.1, 0], [0.04, 0.08, 0.04], { bind: { value: 'tank_level' }, info: 'Ultrasonic or pressure level sensor.' }),
      O('valve', 'valve', 'Valve', [0.45, 0.25, 0], [0.14, 0.14, 0.08], { bind: { state: 'valve_open' }, info: 'Motorised ball valve, closes on power loss.' }),
      O('tray', 'grow_tray', 'Grow tray', [0.95, 0, 0], [0.6, 0.14, 0.4], { info: 'Whatever the water feeds: a tray, a wicking bed, a drip line.' }),
      O('refill', 'pump', 'Refill pump', [-0.1, 0, 0.5], [0.16, 0.14, 0.12], { bind: { state: 'refill' }, info: 'Small 12 V pump that tops the tank up from a barrel.' }),
      O('ctrl', 'controller', 'Controller', [-0.5, 0, 0], [0.16, 0.1, 0.12], { info: 'ESP32 or Raspberry Pi Pico W in a splash-proof box.' }),
    ],
    links: [
      L('feed', 'pipe', [[0.2, 0.66, 0], [0.3, 0.66, 0], [0.3, 0.32, 0], [0.38, 0.32, 0]], { bind: { flow: 'outflow' }, label: 'Feed' }),
      L('out', 'pipe', [[0.52, 0.32, 0], [0.95, 0.32, 0], [0.95, 0.16, 0]], { bind: { flow: 'outflow' } }),
      L('fill', 'pipe', [[-0.1, 0.12, 0.5], [-0.1, 1.16, 0.5], [-0.1, 1.16, 0], [-0.1, 1.1, 0]], { bind: { flow: 'refill' }, label: 'Refill' }),
      L('w1', 'wire', [[-0.5, 0.08, 0], [-0.5, 0.02, 0.2], [0.45, 0.02, 0.2], [0.45, 0.25, 0.04]]),
      L('w2', 'wire', [[-0.5, 0.08, 0], [-0.3, 0.6, -0.26], [-0.3, 1.1, -0.2], [0.12, 1.16, 0]]),
    ],
  },
  channels: [
    sensor('tank_level', 'Tank level', '%', 0, 100, { model: 'tank', initial: 82, drainBy: 'valve_open', drainRate: 1.2, fillBy: 'refill', fillRate: 2.5 }, { widget: 'level', warnLow: 15, group: 'Water' }),
    sensor('outflow', 'Outflow', 'L/min', 0, 4, { model: 'follow', source: 'valve_open', gain: 0.04, offset: 0, lag: 1.5, requires: 'tank_level' }, { precision: 2, widget: 'gauge', group: 'Water' }),
    sensor('water_temp', 'Water temperature', '°C', 0, 40, { model: 'noise', base: 19.5, amplitude: 0.6 }, { group: 'Water' }),
    actuator('valve_open', 'Valve opening', { unit: '%', min: 0, max: 100, step: 5, initial: 25, precision: 0 }),
    actuator('refill', 'Refill pump', { type: 'boolean', initial: 0 }),
  ],
  parts: [
    ['Food-grade tank with lid, 20 L', '1', 15],
    ['Motorised ball valve, 12 V, normally closed, 1/2"', '1', 22],
    ['ESP32 dev board (or Raspberry Pi Pico W)', '1', 8],
    ['Level sensor (ultrasonic or pressure)', '1', 9],
    ['12 V pump for refilling', '1', 12],
    ['2-channel MOSFET or relay board', '1', 5],
    ['12 V supply, fused', '1', 10],
    ['Tubing, bulkhead fitting, clamps, splash-proof box', 'set', 18],
  ],
};

/* ---------- tier 3-4: recirculating grow rack ---------- */

const rack = {
  scene: {
    version: 1,
    title: 'Two-tier recirculating grow rack',
    view: '3d',
    notes: 'Starter concept. Ask your AI to tailor it to your space and parts.',
    ground: { size: 4, grid: true },
    objects: [
      O('rack', 'frame', 'Rack', [0, 0, 0], [1.2, 1.9, 0.5], { info: 'Standard wire or slotted-angle shelving: cheap, strong, repairable.' }),
      O('res', 'reservoir', 'Reservoir', [0, 0.02, 0], [0.9, 0.3, 0.4], { bind: { level: 'res_level' }, info: '60 L opaque tote: light-proof to stop algae.' }),
      O('pump', 'pump', 'Pump', [-0.3, 0.32, 0], [0.14, 0.12, 0.1], { bind: { state: 'pump' }, info: 'Efficient DC pump, sized for the lift to the top tier.' }),
      O('tray_low', 'grow_tray', 'Lower tier', [0, 0.7, 0], [1.1, 0.1, 0.42]),
      O('tray_high', 'grow_tray', 'Upper tier', [0, 1.25, 0], [1.1, 0.1, 0.42]),
      O('light_low', 'grow_light', 'Light', [0, 1.14, 0], [1.0, 0.04, 0.3], { bind: { state: 'lights' }, props: { throw: 0.3 } }),
      O('light_high', 'grow_light', 'Light', [0, 1.72, 0], [1.0, 0.04, 0.3], { bind: { state: 'lights' }, props: { throw: 0.34 }, info: 'Dimmable full-spectrum LED bars.' }),
      O('fan', 'fan', 'Fan', [0.64, 1.35, 0], [0.2, 0.2, 0.06], { rotation: 90, bind: { state: 'fan' }, info: 'Low-power circulation fan.' }),
      O('ph', 'sensor', 'pH', [0.25, 0.32, 0.1], [0.03, 0.1, 0.03], { bind: { value: 'ph' } }),
      O('ec', 'sensor', 'EC', [0.36, 0.32, 0.1], [0.03, 0.1, 0.03], { bind: { value: 'ec' } }),
      O('air', 'sensor', 'Air', [-0.55, 1.55, 0.2], [0.04, 0.06, 0.04], { bind: { value: 'air_temp' }, info: 'Temperature and humidity sensor.' }),
      O('ctrl', 'controller', 'Controller', [-0.66, 1.0, 0], [0.08, 0.22, 0.18], { info: 'ESP32 with relay/MOSFET outputs in a ventilated box, mounted above the water line.' }),
    ],
    links: [
      L('supply', 'pipe', [[-0.3, 0.44, 0], [-0.56, 0.44, 0], [-0.56, 1.42, 0], [-0.48, 1.42, 0], [-0.48, 1.36, 0]], { bind: { flow: 'pump' }, label: 'Supply' }),
      L('cascade', 'pipe', [[0.5, 1.28, 0], [0.57, 1.28, 0], [0.57, 0.86, 0], [0.5, 0.86, 0], [0.5, 0.8, 0]], { bind: { flow: 'pump' } }),
      L('return', 'pipe', [[-0.45, 0.72, 0.14], [-0.45, 0.33, 0.14]], { bind: { flow: 'pump' }, label: 'Return' }),
      L('w1', 'wire', [[-0.66, 1.0, 0], [-0.62, 0.4, 0], [-0.3, 0.4, 0]]),
      L('w2', 'wire', [[-0.66, 1.22, 0], [-0.62, 1.76, 0], [-0.5, 1.76, 0]]),
    ],
  },
  channels: [
    sensor('res_level', 'Reservoir level', '%', 0, 100, { model: 'tank', initial: 78, leak: 0.04, fillBy: 'top_up', fillRate: 1.5 }, { widget: 'level', warnLow: 25, group: 'Nutrient loop' }),
    sensor('ph', 'pH', 'pH', 0, 14, { model: 'noise', base: 5.9, amplitude: 0.15 }, { precision: 2, warnLow: 5.5, warnHigh: 6.5, widget: 'gauge', group: 'Nutrient loop' }),
    sensor('ec', 'Conductivity', 'mS/cm', 0, 5, { model: 'noise', base: 1.6, amplitude: 0.1 }, { precision: 2, warnLow: 1, warnHigh: 2.4, widget: 'gauge', group: 'Nutrient loop' }),
    sensor('water_temp', 'Water temperature', '°C', 0, 40, { model: 'noise', base: 20.5, amplitude: 0.5 }, { group: 'Nutrient loop' }),
    sensor('air_temp', 'Air temperature', '°C', 0, 45, { model: 'follow', source: 'lights', gain: 0.06, offset: 19, lag: 25, noise: 0.15 }, { warnHigh: 30, group: 'Climate' }),
    sensor('humidity', 'Humidity', '%', 0, 100, { model: 'noise', base: 62, amplitude: 4 }, { precision: 0, warnHigh: 80, group: 'Climate' }),
    sensor('power_w', 'Power draw', 'W', 0, 260, { model: 'follow', source: 'lights', gain: 1.8, offset: 14, lag: 1, noise: 1.5 }, { precision: 0, widget: 'gauge', group: 'Energy' }),
    actuator('lights', 'Grow lights', { unit: '%', min: 0, max: 100, step: 10, initial: 80, precision: 0 }),
    actuator('pump', 'Circulation pump', { type: 'boolean', initial: 1 }),
    actuator('fan', 'Fan', { type: 'boolean', initial: 1 }),
    actuator('top_up', 'Top-up valve', { type: 'boolean', initial: 0 }),
  ],
  parts: [
    ['Shelving rack 120 × 50 × 190 cm', '1', 70],
    ['Opaque reservoir tote, 60 L, with lid', '1', 20],
    ['NFT channels or flood trays', '2', 60],
    ['DC circulation pump', '1', 25],
    ['Dimmable LED grow bars', '4', 140],
    ['ESP32 dev board + 4-channel relay/MOSFET board', '1', 18],
    ['pH and EC probes with interface boards', '1 each', 90],
    ['Temperature/humidity sensor, water temperature probe', '1 each', 12],
    ['Float switch, tubing, fittings, fused 12/24 V supply', 'set', 55],
  ],
};

/* ---------- tier 5-6: off-grid tiny house ---------- */

const house = {
  scene: {
    version: 1,
    title: 'Off-grid tiny house with integrated hydroponics',
    view: '3d',
    notes: 'Starter concept. Ask your AI to tailor it to your site, climate and loads.',
    ground: { size: 12, grid: true },
    objects: [
      O('shell', 'frame', 'Tiny house', [0, 0, 0], [6, 2.6, 2.4], { opacity: 0.07, info: 'Insulated shell, 6 × 2.4 m.' }),
      ...[0, 1, 2, 3].map((i) => O(`pv${i + 1}`, 'solar_panel', i === 0 ? 'Solar array' : undefined, [-2.1 + i * 1.4, 2.64, 0], [1.15, 0.04, 2.0], { props: { tilt: 10 }, bind: { state: 'solar_w' }, info: '4 × 400 W panels on the roof.' })),
      O('battery', 'battery', 'Battery', [2.5, 0, -0.85], [0.6, 0.9, 0.4], { bind: { level: 'battery_soc' }, info: 'LiFePO4 bank with a serviceable BMS.' }),
      O('inverter', 'controller', 'Inverter / hub', [2.5, 1.25, -1.1], [0.45, 0.5, 0.14], { info: 'Charge controller, inverter and the automation hub.' }),
      O('cistern', 'tank', 'Rainwater', [-3.9, 0, 0], [1.2, 1.6, 1.2], { bind: { level: 'water_level' }, info: 'Roof-fed cistern with first-flush diverter.' }),
      O('wpump', 'pump', 'Water pump', [-2.85, 0, -0.85], [0.22, 0.18, 0.16], { bind: { state: 'pump' } }),
      O('rack', 'frame', 'Grow wall', [-1.5, 0, -0.9], [1.6, 2.0, 0.5]),
      O('res', 'reservoir', 'Nutrients', [-1.5, 0.02, -0.9], [1.2, 0.3, 0.4], { bind: { level: 'res_level' } }),
      O('tray1', 'grow_tray', undefined, [-1.5, 0.7, -0.9], [1.5, 0.1, 0.42]),
      O('tray2', 'grow_tray', undefined, [-1.5, 1.3, -0.9], [1.5, 0.1, 0.42]),
      O('light1', 'grow_light', undefined, [-1.5, 1.16, -0.9], [1.4, 0.04, 0.3], { bind: { state: 'lights' }, props: { throw: 0.32 } }),
      O('light2', 'grow_light', 'Lights', [-1.5, 1.78, -0.9], [1.4, 0.04, 0.3], { bind: { state: 'lights' }, props: { throw: 0.34 } }),
      O('vent', 'fan', 'Vent', [2.98, 2.0, 0.4], [0.32, 0.32, 0.08], { rotation: 90, bind: { state: 'vent' } }),
      O('climate', 'sensor', 'Climate', [0.2, 2.1, 0], [0.05, 0.08, 0.05], { bind: { value: 'indoor_temp' } }),
      O('living', 'box', 'Living area', [1.0, 0, 0.55], [2.0, 0.45, 1.0], { color: '#3a4a45' }),
    ],
    links: [
      L('rain', 'pipe', [[-3.0, 2.6, 0], [-3.9, 2.6, 0], [-3.9, 1.62, 0]], { label: 'Roof runoff' }),
      L('draw', 'pipe', [[-3.3, 0.12, 0], [-3.1, 0.12, -0.85], [-2.96, 0.12, -0.85]], { bind: { flow: 'pump' } }),
      L('feed', 'pipe', [[-2.74, 0.12, -0.85], [-2.2, 0.12, -0.85], [-2.2, 0.26, -0.85], [-2.1, 0.26, -0.85]], { bind: { flow: 'pump' } }),
      L('dc', 'wire', [[0, 2.66, -1.0], [2.5, 2.5, -1.12], [2.5, 1.75, -1.12]], { label: 'PV' }),
      L('batt', 'wire', [[2.5, 1.25, -1.05], [2.5, 0.92, -0.9]]),
    ],
  },
  channels: [
    sensor('solar_w', 'Solar input', 'W', 0, 1600, { model: 'sine', base: 520, amplitude: 760, periodSec: 240 }, { precision: 0, widget: 'gauge', group: 'Energy' }),
    sensor('load_w', 'House load', 'W', 0, 2000, { model: 'follow', source: 'lights', gain: 2.6, offset: 150, lag: 2, noise: 12 }, { precision: 0, widget: 'gauge', group: 'Energy' }),
    sensor('battery_soc', 'Battery', '%', 0, 100, { model: 'tank', initial: 64, fillBy: 'solar_w', fillRate: 0.9, drainBy: 'load_w', drainRate: 1.6 }, { widget: 'level', warnLow: 20, group: 'Energy' }),
    sensor('water_level', 'Rainwater cistern', '%', 0, 100, { model: 'tank', initial: 71, inflow: 0.02, drainBy: 'pump', drainRate: 0.25 }, { widget: 'level', warnLow: 15, group: 'Water' }),
    sensor('res_level', 'Nutrient reservoir', '%', 0, 100, { model: 'tank', initial: 58, leak: 0.05, fillBy: 'pump', fillRate: 1.2 }, { widget: 'level', warnLow: 25, group: 'Water' }),
    sensor('ph', 'pH', 'pH', 0, 14, { model: 'noise', base: 6.0, amplitude: 0.15 }, { precision: 2, warnLow: 5.5, warnHigh: 6.5, group: 'Water' }),
    sensor('indoor_temp', 'Indoor temperature', '°C', -10, 45, { model: 'follow', source: 'solar_w', gain: 0.005, offset: 18.5, lag: 40, noise: 0.1 }, { warnHigh: 30, group: 'Climate' }),
    sensor('humidity', 'Humidity', '%', 0, 100, { model: 'noise', base: 55, amplitude: 4 }, { precision: 0, group: 'Climate' }),
    actuator('lights', 'Grow lights', { unit: '%', min: 0, max: 100, step: 10, initial: 60, precision: 0 }),
    actuator('pump', 'Water pump', { type: 'boolean', initial: 0 }),
    actuator('vent', 'Vent fan', { type: 'boolean', initial: 1 }),
  ],
  parts: [
    ['Solar panels, 400 W class', '4', 800],
    ['LiFePO4 battery bank with BMS, ~5 kWh', '1', 1600],
    ['MPPT charge controller and inverter', '1', 900],
    ['Rainwater cistern, first-flush diverter, filter', '1', 450],
    ['DC water pump and pressure switch', '1', 120],
    ['Grow wall: rack, trays, reservoir, LED bars', '1', 420],
    ['Raspberry Pi hub + ESP32 nodes, sensors, relays', 'set', 260],
    ['Cable, breakers, fuses, enclosures, fittings', 'set', 500],
  ],
};

function guide(t, tierName) {
  const partsStep = {
    id: 'parts',
    kind: 'parts',
    title: 'Gather parts',
    body: 'A rough shopping list for this starter concept. Prices are ballpark figures in USD and vary a lot by region: treat them as a guide, not a quote. Prefer standard fittings and parts you can buy from more than one supplier.',
    parts: t.parts.map(([name, qty, approxCost]) => ({ name, qty, approxCost })),
  };
  return {
    title: `Starter build guide — ${tierName}`,
    summary: 'A generic path from idea to live dashboard. Connect your AI (AI connection page) and ask it to rewrite this guide for your exact parts, space and skill level.',
    steps: [
      { id: 'plan', kind: 'plan', title: 'Explore the simulated twin', body: '1. Open the Twin tab and orbit around the model.\n2. Open the Dashboard tab: the simulation is running, so try the controls and watch the twin react.\n3. Note what you would change. That list is your brief for the AI.' },
      { id: 'safety', kind: 'safety', title: 'Plan for safety', body: '1. Keep all electronics above and away from water; add drip loops to every cable.\n2. Use low-voltage DC (12/24 V) wherever you can, with a fuse on every supply.\n3. Choose actuators that fail safe: valves that close and pumps that stop when power or signal is lost.\n4. Keep a manual override (switch or hand valve) for everything automated.', warning: 'Mains-voltage wiring must be done or checked by a qualified electrician.' },
      partsStep,
      { id: 'build', kind: 'build', title: 'Assemble and leak-test', body: '1. Assemble the structure and plumbing dry.\n2. Fill with plain water and run everything by hand for an hour.\n3. Fix every drip before any electronics go near it.' },
      { id: 'wiring', kind: 'wiring', title: 'Wire sensors and actuators', body: '1. Mount the controller in a splash-proof, ventilated box.\n2. Wire each sensor and actuator, labelling both ends of every cable.\n3. Test each output on the bench before connecting the real load.' },
      { id: 'connect', kind: 'connect', title: 'Connect the controller to this hub', body: '1. Open the Hardware tab and create a node. The key is shown once: put it straight onto the controller.\n2. Copy hardware/eg_node.py to the controller (or ask your AI to port it to your board).\n3. Fill in read_sensors(), apply_command(), fail_safe() and LIMITS for your wiring.\n4. Switch the project from Simulation to Live hardware. The node only makes outbound HTTPS requests, so no ports are opened on your network.' },
      { id: 'test', kind: 'test', title: 'Verify against the dashboard', body: '1. Check each reading on the dashboard against a hand measurement.\n2. Send each command and confirm the real device responds, then confirm it stops when the controller loses power.\n3. Watch a full day of data before you trust any automation.' },
    ],
  };
}

export function starterFor(tier) {
  const t = tier <= 2 ? micro : tier <= 4 ? rack : house;
  return { scene: structuredClone(t.scene), channels: structuredClone(t.channels), guide: guide(t, TIERS[tier]) };
}
