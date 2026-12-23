// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared vocabulary for project creation: the scale, the settings and the brief.
import { h, clear, field, select } from './dom.js';

export const TAGLINE = 'A self-hosted hub for your own automated systems.';
/** The project that comes with the app. Its design is made by the hub (server/machines). */
export const MACHINE = { name: 'Nutrient Dosing Machine', description: 'Mixes, checks and delivers batches for up to eight zones by itself.' };

// Cost ranges are rough, hardware-only guides in USD so the owner can calibrate
// ambition. They are deliberately wide: the budget field is what the AI agent designs to.
export const TIERS = [
  null,
  { name: 'Single control loop', short: 'One loop', low: 40, high: 120, time: 'A weekend', channels: '3–6', meters: [1, 1, 2, 1],
    blurb: 'One thing, automated well: a valve on a small tank, a fan that follows the temperature, a pump on a timer.',
    includes: ['One actuator and one or two sensors', 'A single microcontroller', 'A live dashboard with one control'] },
  { name: 'Benchtop system', short: 'Benchtop', low: 120, high: 400, time: '1–2 weekends', channels: '5–10', meters: [2, 1, 3, 2],
    blurb: 'A self-contained unit that fits on a bench or shelf: a few sensors and outputs working together, such as a tank, a small pump and a light.',
    includes: ['Several outputs that work together', 'Level and temperature sensing', 'Alerts when it needs you'] },
  { name: 'Complete machine', short: 'Machine', low: 400, high: 1500, time: '2–4 weekends', channels: '10–20', meters: [3, 2, 4, 3],
    blurb: 'A machine with several pumps, valves or motors that runs a whole process from start to finish, with the measurements to show it did.',
    includes: ['A process with several steps', 'Measurements at every step', 'Energy metering per load'] },
  { name: 'Room or workshop', short: 'Room', low: 1500, high: 6000, time: '1–2 months', channels: '20–40', meters: [4, 2, 5, 4],
    blurb: 'Several machines in one space, with shared air, heat, water or power, and control that keeps them in step.',
    includes: ['Several coordinated controllers', 'Climate and process loops', 'A detailed digital twin'] },
  { name: 'Building / hybrid power', short: 'Building', low: 6000, high: 20000, time: '2–4 months', channels: '30–60', meters: [5, 4, 5, 5],
    blurb: 'A garage, barn or small building that rides through outages: solar and battery backup, stored water, weather-aware control.',
    includes: ['Solar, battery and load management', 'Several zones, each with its own targets', 'Fail-safe behaviour off-grid'] },
  { name: 'Off-grid home', short: 'Off-grid', low: 20000, high: 80000, time: '6–12 months', channels: '50–80', meters: [6, 6, 6, 6],
    blurb: 'A whole dwelling as one system: solar, batteries, water, heating and smart-home functions, living off-grid but connected.',
    includes: ['Whole-home energy and water autonomy', 'Heating, water and appliances in one place', 'A near 1:1 simulated environment'] },
];
export const METERS = ['Complexity', 'Energy autonomy', 'Automation depth', 'Skills needed'];

export const OPTIONS = {
  environment: ['Where it lives', [['indoor', 'Indoors'], ['outdoor', 'Outdoors'], ['mixed', 'Indoor + outdoor'], ['greenhouse', 'Greenhouse']]],
  growMethod: ['Growing method', [['soil', 'Soil or pots'], ['nft', 'NFT channels'], ['dwc', 'Deep water culture'], ['ebb_flow', 'Ebb and flow'], ['drip', 'Drip'], ['aeroponic', 'Aeroponic'], ['kratky', 'Kratky (passive)'], ['wicking', 'Wicking bed'], ['aquaponic', 'Aquaponic']]],
  power: ['Power', [['grid', 'Grid'], ['hybrid', 'Grid + solar'], ['solar_battery', 'Solar + battery (off-grid)'], ['battery_only', 'Battery only']]],
  water: ['Water source', [['mains', 'Mains'], ['rainwater', 'Rainwater'], ['well', 'Well'], ['hauled', 'Hauled / tank']]],
  controller: ['Controller', [['esp32', 'ESP32'], ['raspberry_pi', 'Raspberry Pi'], ['pi_pico', 'Raspberry Pi Pico W'], ['arduino', 'Arduino'], ['undecided', 'Let the AI suggest']]],
  connectivity: ['Connectivity', [['wifi', 'Wi-Fi'], ['ethernet', 'Ethernet'], ['lora', 'LoRa'], ['cellular', 'Cellular']]],
  skill: ['Your experience', [['beginner', 'New to this'], ['intermediate', 'Built a few things'], ['advanced', 'Experienced']]],
  units: ['Units', [['metric', 'Metric'], ['imperial', 'Imperial']]],
  viz: ['Digital twin', [['3d', '3D model'], ['2d', '2D schematic']]],
  vizDetail: ['Twin detail', [['schematic', 'Schematic'], ['standard', 'Standard'], ['detailed', 'Detailed, near 1:1']]],
  dashboard: ['Dashboard depth', [['essential', 'Essentials only'], ['standard', 'Standard'], ['expert', 'Expert HMI']]],
  automation: ['Automation level', [['monitor', 'Monitor only'], ['assisted', 'Assisted (I confirm)'], ['autonomous', 'Autonomous with limits']]],
};
export const FLAGS = {
  repair: ['Open and repairable', {
    offTheShelf: 'Off-the-shelf parts available from several suppliers',
    noCloudLockIn: 'No vendor cloud or proprietary hub',
    printableParts: 'Custom parts must be printable or hand-made',
    documentedBom: 'Full bill of materials and wiring documented',
  }],
  safety: ['Safety', {
    manualOverride: 'Manual override for everything automated',
    failSafe: 'Actuators fail safe on power or signal loss',
    leakDetection: 'Leak detection under tanks and joints',
    lowVoltageOnly: 'Low-voltage DC only (no mains work)',
  }],
};
export const DEFAULT_SETTINGS = {
  environment: 'indoor', growMethod: 'none', power: 'grid', water: 'mains', controller: 'esp32', connectivity: 'wifi',
  skill: 'beginner', units: 'metric', viz: '3d', vizDetail: 'standard', dashboard: 'standard', automation: 'assisted',
  budget: 100, currency: 'USD', retentionDays: 30, crops: '', footprint: '', climate: '',
  repair: { offTheShelf: true, noCloudLockIn: true, printableParts: true, documentedBom: true },
  safety: { manualOverride: true, failSafe: true, leakDetection: true, lowVoltageOnly: true },
};

export const SPARKS = [
  ['Water', ['Let gravity do the pumping', 'Capture rainwater for the tank', 'Reuse dehumidifier or AC condensate', 'Vacation mode that stretches the water supply', 'Leak sensors that shut the supply valve']],
  ['Energy', ['Run heavy loads when solar is plentiful', 'Battery backup for what must not stop', 'Reuse waste heat from one part to warm another', 'Show the energy cost of every batch', 'Sleep the electronics between readings']],
  ['Running it', ['Sensors now, automatic control later', 'A log of every batch or run', 'Notice wear early from how long a pump runs', 'Two machines that take turns on one supply', 'Stop safely and carry on where it left off']],
  ['Living with it', ['A physical switch for every automated thing', 'An e-ink status panel that needs no phone', 'One alert a day at most unless it is urgent', 'Everything labelled so anyone can repair it', 'A simulated twin I can break safely first']],
];

/** Growing something is optional; the stored value for a project that does not is "none". */
const grows = (s) => s.growMethod !== 'none';

const label = (key, value) => OPTIONS[key][1].find(([v]) => v === value)?.[1] || value;

/** The prompt handed to the AI agent. Written from the owner's point of view, addressed to the agent. */
const lowerFirst = (x) => x.charAt(0).toLowerCase() + x.slice(1);

export function composeBrief(d) {
  const t = TIERS[d.tier];
  const s = d.settings;
  const on = (group) => Object.entries(FLAGS[group][1]).filter(([k]) => s[group]?.[k]).map(([, text]) => `- ${text}`);
  const lines = [
    `PROJECT: ${d.name || 'Untitled project'}`,
    `SCALE: ${d.tier} of 6 — ${t.name}. ${t.blurb}`,
    '',
    'WHAT I WANT',
    d.description?.trim() || '(Describe what you want this system to do for you.)',
    '',
    'SITE AND SYSTEM',
    `- Location: ${label('environment', s.environment)}${s.footprint ? `, footprint ${s.footprint}` : ''}${s.climate ? `, climate: ${s.climate}` : ''}`,
    ...(grows(s) ? [`- Growing method: ${label('growMethod', s.growMethod)}${s.crops ? `; crops: ${s.crops}` : ''}`] : []),
    `- Power: ${label('power', s.power)}; water: ${label('water', s.water)}`,
    `- Controller: ${label('controller', s.controller)} over ${label('connectivity', s.connectivity)}`,
    `- Hardware budget: about ${s.budget} ${s.currency}; units: ${s.units}; my experience: ${label('skill', s.skill)}`,
    '',
    'TWIN AND DASHBOARD',
    `- ${label('viz', s.viz)}, ${label('vizDetail', s.vizDetail).toLowerCase()} detail`,
    `- Dashboard: ${label('dashboard', s.dashboard).toLowerCase()}; automation: ${lowerFirst(label('automation', s.automation))}`,
    '',
    'PRINCIPLES (non-negotiable unless I say so)',
    ...on('repair'),
    ...on('safety'),
  ];
  if (d.sparks?.length) lines.push('', 'IDEAS I WANT TO EXPLORE', ...d.sparks.map((x) => `- ${x}`));
  lines.push(
    '',
    'WHAT I NEED FROM YOU',
    '1. Read get_design_guide and this project with get_project.',
    '2. Ask me the few questions that most change the design, and tell me honestly if my scale, budget and experience do not fit together.',
    '3. Propose the system in plain language first. Once I agree, define the channels (with simulation models), build the digital twin scene, and write the step-by-step build guide with a parts list.',
    '4. Then walk me through connecting the real hardware, one step at a time.',
  );
  return lines.join('\n');
}

/** Settings editor shared by project creation and the project Settings tab. */
export function settingsForm(settings, onChange, groups = ['site', 'hardware', 'twin', 'principles']) {
  const s = settings;
  const changed = () => onChange?.(s);
  const pick = (key) => field(OPTIONS[key][0], select(OPTIONS[key][1], s[key], (v) => { s[key] = v; changed(); }));
  const text = (key, labelText, placeholder, max) => field(labelText, h('input.input', { value: s[key] || '', placeholder, maxlength: max, on: { input: (e) => { s[key] = e.target.value; changed(); } } }));
  const flags = (group) => h('div.col', h('span.eyebrow', FLAGS[group][0]), Object.entries(FLAGS[group][1]).map(([k, labelText]) =>
    h('label.check', h('input', { type: 'checkbox', checked: !!s[group][k], on: { change: (e) => { s[group][k] = e.target.checked; changed(); } } }), h('span', labelText))));
  const out = {};
  // Turning it off hides the two fields; what was chosen comes back if it is turned on again before saving.
  let method = grows(s) ? s.growMethod : 'soil';
  const plantFields = h('div.form-grid');
  const drawPlantFields = () => {
    clear(plantFields).append(...(grows(s) ? [pick('growMethod'), text('crops', 'What you grow', 'Basil, lettuce, strawberries…', 200)] : []));
    plantFields.classList.toggle('hidden', !grows(s));
  };
  const growing = h('label.check', h('input', { type: 'checkbox', checked: grows(s), on: { change: (e) => {
    if (!e.target.checked) method = s.growMethod;
    s.growMethod = e.target.checked ? method : 'none';
    drawPlantFields();
    changed();
  } } }), h('span', 'This project grows plants'));
  drawPlantFields();
  out.site = h('div.col.gap-lg', h('div.form-grid', pick('environment'), text('footprint', 'Space available', '120 × 50 cm shelf', 120), text('climate', 'Climate / room conditions', 'Unheated garage, 5–30 °C', 120), pick('power'), pick('water')), growing, plantFields);
  out.hardware = h('div.form-grid', pick('controller'), pick('connectivity'), pick('skill'), pick('units'),
    field('Hardware budget', h('input.input.num', { type: 'number', min: 0, max: 10000000, step: 10, value: s.budget, on: { input: (e) => { s.budget = Math.max(0, Number(e.target.value) || 0); changed(); } } })),
    field('Currency', h('input.input', { value: s.currency, maxlength: 3, on: { input: (e) => { s.currency = e.target.value.toUpperCase(); changed(); } } }), 'Three-letter code'));
  out.twin = h('div.form-grid', pick('viz'), pick('vizDetail'), pick('dashboard'), pick('automation'),
    field('Keep history for (days)', h('input.input.num', { type: 'number', min: 1, max: 365, value: s.retentionDays, on: { input: (e) => { s.retentionDays = Math.min(365, Math.max(1, Number(e.target.value) || 30)); changed(); } } })));
  out.principles = h('div.split', flags('repair'), flags('safety'));
  out.refreshBudget = () => { out.hardware.querySelector('input[type=number]').value = s.budget; };
  return Object.fromEntries(Object.entries(out).filter(([k]) => groups.includes(k) || k === 'refreshBudget'));
}
