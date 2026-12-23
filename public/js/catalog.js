// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared vocabulary for project creation: the scale, the settings and the brief.
import { h, field, select } from './dom.js';

export const TAGLINE = 'Open-source automation for easy-to-run, energy-efficient indoor hydroponic farms.';

// Cost ranges are rough, hardware-only guides in USD so the owner can calibrate
// ambition. They are deliberately wide: the budget field is what the AI agent designs to.
export const TIERS = [
  null,
  { name: 'Single control loop', short: 'One loop', low: 40, high: 120, time: 'A weekend', channels: '3–6', meters: [1, 1, 2, 1],
    blurb: 'One thing, automated well: a valve metering water out of a small tank, a pump on a timer, a light that follows the sun.',
    includes: ['One actuator and one or two sensors', 'A single microcontroller', 'A live dashboard with one control'] },
  { name: 'Countertop system', short: 'Countertop', low: 120, high: 400, time: '1–2 weekends', channels: '5–10', meters: [2, 1, 3, 2],
    blurb: 'A self-contained herb or salad unit: reservoir, small pump, light and level sensing in a footprint that fits a shelf.',
    includes: ['Watering and lighting schedules', 'Level and temperature sensing', 'Alerts when it needs you'] },
  { name: 'Grow rack', short: 'Rack', low: 400, high: 1500, time: '2–4 weekends', channels: '10–20', meters: [3, 2, 4, 3],
    blurb: 'A multi-tier recirculating rack with dimmable lights, pH and EC monitoring, and climate sensing: real, repeatable harvests.',
    includes: ['Recirculating nutrient loop', 'pH / EC / climate monitoring', 'Energy metering per load'] },
  { name: 'Grow room', short: 'Room', low: 1500, high: 6000, time: '1–2 months', channels: '20–40', meters: [4, 2, 5, 4],
    blurb: 'A tent or spare room with several racks, automatic nutrient dosing and closed-loop climate control.',
    includes: ['Several coordinated controllers', 'Nutrient dosing and climate loops', 'A detailed digital twin'] },
  { name: 'Greenhouse / hybrid power', short: 'Greenhouse', low: 6000, high: 20000, time: '2–4 months', channels: '30–60', meters: [5, 4, 5, 5],
    blurb: 'A greenhouse or garage farm that rides through outages: solar and battery backup, rainwater capture, weather-aware control.',
    includes: ['Solar, battery and load management', 'Rainwater and irrigation zones', 'Fail-safe behaviour off-grid'] },
  { name: 'Off-grid tiny house', short: 'Tiny house', low: 20000, high: 80000, time: '6–12 months', channels: '50–80', meters: [6, 6, 6, 6],
    blurb: 'A whole dwelling as one system: integrated hydroponics, solar, batteries, water and smart-home functions, living off-grid but connected.',
    includes: ['Whole-home energy and water autonomy', 'Integrated food production', 'A near 1:1 simulated environment'] },
];
export const METERS = ['Complexity', 'Energy autonomy', 'Automation depth', 'Skills needed'];

export const OPTIONS = {
  environment: ['Where it lives', [['indoor', 'Indoors'], ['greenhouse', 'Greenhouse'], ['outdoor', 'Outdoors'], ['mixed', 'Indoor + outdoor']]],
  growMethod: ['Growing method', [['nft', 'NFT channels'], ['dwc', 'Deep water culture'], ['ebb_flow', 'Ebb and flow'], ['drip', 'Drip'], ['aeroponic', 'Aeroponic'], ['kratky', 'Kratky (passive)'], ['wicking', 'Wicking bed'], ['aquaponic', 'Aquaponic'], ['none', 'Not a grow system']]],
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
  environment: 'indoor', growMethod: 'nft', power: 'grid', water: 'mains', controller: 'esp32', connectivity: 'wifi',
  skill: 'beginner', units: 'metric', viz: '3d', vizDetail: 'standard', dashboard: 'standard', automation: 'assisted',
  budget: 100, currency: 'USD', retentionDays: 30, crops: '', footprint: '', climate: '',
  repair: { offTheShelf: true, noCloudLockIn: true, printableParts: true, documentedBom: true },
  safety: { manualOverride: true, failSafe: true, leakDetection: true, lowVoltageOnly: true },
};

export const SPARKS = [
  ['Water', ['Let gravity do the pumping', 'Capture rainwater for the reservoir', 'Reuse dehumidifier or AC condensate', 'Vacation mode that stretches the water supply', 'Leak sensors that shut the supply valve']],
  ['Energy', ['Run pumps and lights when solar is plentiful', 'Battery-backed air pump for outages', 'Use LED waste heat to warm the root zone', 'Show the energy cost of every harvest', 'Sleep the electronics between readings']],
  ['Growing', ['A seedling shelf that feeds the main system', 'Staggered planting for a harvest every week', 'Track VPD, not just temperature and humidity', 'Automatic pH and nutrient dosing later, sensors now', 'A fish tank closing the loop (aquaponics)']],
  ['Living with it', ['A physical switch for every automated thing', 'An e-ink status panel that needs no phone', 'One alert a day at most unless it is urgent', 'Everything labelled so anyone can repair it', 'A simulated twin I can break safely first']],
];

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
    `- Growing method: ${label('growMethod', s.growMethod)}${s.crops ? `; crops: ${s.crops}` : ''}`,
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
  out.site = h('div.form-grid', pick('environment'), pick('growMethod'), text('crops', 'Crops', 'Basil, lettuce, strawberries…', 200), text('footprint', 'Space available', '120 × 50 cm shelf', 120), text('climate', 'Climate / room conditions', 'Cool basement, 16–20 °C', 120), pick('power'), pick('water'));
  out.hardware = h('div.form-grid', pick('controller'), pick('connectivity'), pick('skill'), pick('units'),
    field('Hardware budget', h('input.input.num', { type: 'number', min: 0, max: 10000000, step: 10, value: s.budget, on: { input: (e) => { s.budget = Math.max(0, Number(e.target.value) || 0); changed(); } } })),
    field('Currency', h('input.input', { value: s.currency, maxlength: 3, on: { input: (e) => { s.currency = e.target.value.toUpperCase(); changed(); } } }), 'Three-letter code'));
  out.twin = h('div.form-grid', pick('viz'), pick('vizDetail'), pick('dashboard'), pick('automation'),
    field('Keep history for (days)', h('input.input.num', { type: 'number', min: 1, max: 365, value: s.retentionDays, on: { input: (e) => { s.retentionDays = Math.min(365, Math.max(1, Number(e.target.value) || 30)); changed(); } } })));
  out.principles = h('div.split', flags('repair'), flags('safety'));
  out.refreshBudget = () => { out.hardware.querySelector('input[type=number]').value = s.budget; };
  return Object.fromEntries(Object.entries(out).filter(([k]) => groups.includes(k) || k === 'refreshBudget'));
}
