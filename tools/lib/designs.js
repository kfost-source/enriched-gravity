// SPDX-License-Identifier: AGPL-3.0-or-later
// Small designs that tests and checks put into a new project, which starts empty.

const O = (id, type, label, position, size, extra = {}) => ({ id, type, label, position, size, ...extra });
const L = (id, type, path, extra = {}) => ({ id, type, path, ...extra });
const sensor = (key, label, unit, min, max, sim, extra = {}) => ({ key, label, kind: 'sensor', unit, min, max, sim, ...extra });
const actuator = (key, label, extra = {}) => ({ key, label, kind: 'actuator', ...extra });

/** A small system with sensors, a dial and a switch: a tank, a valve, a basin and a pump. */
export const TANK = {
  scene: {
    version: 1,
    title: 'Gravity-fed tank with a metering valve',
    view: '3d',
    notes: 'For the tests.',
    ground: { size: 3, grid: true },
    objects: [
      O('stand', 'frame', 'Stand', [0, 0, 0], [0.5, 0.6, 0.5], { info: 'Raises the tank so gravity does the pumping: no energy used to move water.' }),
      O('tank', 'tank', 'Tank', [0, 0.6, 0], [0.4, 0.5, 0.4], { bind: { level: 'tank_level' }, info: '20 L food-grade vessel with a lid.' }),
      O('level', 'sensor', 'Level', [0.12, 1.1, 0], [0.04, 0.08, 0.04], { bind: { value: 'tank_level' }, info: 'Ultrasonic or pressure level sensor.' }),
      O('valve', 'valve', 'Valve', [0.45, 0.25, 0], [0.14, 0.14, 0.08], { bind: { state: 'valve_open' }, info: 'Motorised ball valve, closes on power loss.' }),
      O('tray', 'reservoir', 'Basin', [0.95, 0, 0], [0.6, 0.14, 0.4], { info: 'Whatever the water feeds.' }),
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
};

/** A larger one with more kinds of parts: a two-level process rack. */
export const STATION = {
  scene: {
    version: 1,
    title: 'Two-level process rack',
    view: '3d',
    notes: 'For the checks.',
    ground: { size: 4, grid: true },
    objects: [
      O('rack', 'frame', 'Rack', [0, 0, 0], [1.2, 1.9, 0.5], { info: 'Standard wire or slotted-angle shelving: cheap, strong, repairable.' }),
      O('res', 'reservoir', 'Reservoir', [0, 0.02, 0], [0.9, 0.3, 0.4], { bind: { level: 'res_level' }, info: '60 L tote with a lid.' }),
      O('pump', 'pump', 'Pump', [-0.3, 0.32, 0], [0.14, 0.12, 0.1], { bind: { state: 'pump' }, info: 'Efficient DC pump, sized for the lift to the top tier.' }),
      O('tray_low', 'reservoir', 'Lower basin', [0, 0.7, 0], [1.1, 0.1, 0.42]),
      O('tray_high', 'reservoir', 'Upper basin', [0, 1.25, 0], [1.1, 0.1, 0.42]),
      O('light_low', 'grow_light', 'Light', [0, 1.14, 0], [1.0, 0.04, 0.3], { bind: { state: 'lights' }, props: { throw: 0.3 } }),
      O('light_high', 'grow_light', 'Light', [0, 1.72, 0], [1.0, 0.04, 0.3], { bind: { state: 'lights' }, props: { throw: 0.34 }, info: 'Dimmable work lights.' }),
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
    sensor('res_level', 'Reservoir level', '%', 0, 100, { model: 'tank', initial: 78, leak: 0.04, fillBy: 'top_up', fillRate: 1.5 }, { widget: 'level', warnLow: 25, group: 'Water loop' }),
    sensor('ph', 'pH', 'pH', 0, 14, { model: 'noise', base: 5.9, amplitude: 0.15 }, { precision: 2, warnLow: 5.5, warnHigh: 6.5, widget: 'gauge', group: 'Water loop' }),
    sensor('ec', 'Conductivity', 'mS/cm', 0, 5, { model: 'noise', base: 1.6, amplitude: 0.1 }, { precision: 2, warnLow: 1, warnHigh: 2.4, widget: 'gauge', group: 'Water loop' }),
    sensor('water_temp', 'Water temperature', '°C', 0, 40, { model: 'noise', base: 20.5, amplitude: 0.5 }, { group: 'Water loop' }),
    sensor('air_temp', 'Air temperature', '°C', 0, 45, { model: 'follow', source: 'lights', gain: 0.06, offset: 19, lag: 25, noise: 0.15 }, { warnHigh: 30, group: 'Climate' }),
    sensor('humidity', 'Humidity', '%', 0, 100, { model: 'noise', base: 62, amplitude: 4 }, { precision: 0, warnHigh: 80, group: 'Climate' }),
    sensor('power_w', 'Power draw', 'W', 0, 260, { model: 'follow', source: 'lights', gain: 1.8, offset: 14, lag: 1, noise: 1.5 }, { precision: 0, widget: 'gauge', group: 'Energy' }),
    actuator('lights', 'Lights', { unit: '%', min: 0, max: 100, step: 10, initial: 80, precision: 0 }),
    actuator('pump', 'Circulation pump', { type: 'boolean', initial: 1 }),
    actuator('fan', 'Fan', { type: 'boolean', initial: 1 }),
    actuator('top_up', 'Top-up valve', { type: 'boolean', initial: 0 }),
  ],
};

const guide = {
  title: 'Build it',
  summary: 'For the tests.',
  steps: [
    { id: 'plan', kind: 'plan', title: 'Look at the simulation', body: 'Try the controls.' },
    { id: 'safety', kind: 'safety', title: 'Plan for safety', body: 'Keep electronics dry.', warning: 'Mains wiring needs an electrician.' },
    { id: 'parts', kind: 'parts', title: 'Gather parts', body: 'A tank and a valve.', parts: [{ name: 'Tank, 20 L', qty: '1', approxCost: 15 }] },
    { id: 'build', kind: 'build', title: 'Assemble and leak-test', body: 'Fill with plain water.' },
    { id: 'connect', kind: 'connect', title: 'Connect the controller to this hub', body: 'Create a node on the Hardware tab.' },
    { id: 'test', kind: 'test', title: 'Check against the dashboard', body: 'Check each reading by hand.' },
  ],
};
TANK.guide = STATION.guide = guide;
