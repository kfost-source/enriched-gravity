// SPDX-License-Identifier: AGPL-3.0-or-later
// Units and dates for plant tracking. The hub stores metric; this file is the only place that
// converts, so a grower can switch units at any time without touching stored data.

const same = (v) => v;
const METRIC = {
  water_temp: ['°C', same, same, 1], air_temp: ['°C', same, same, 1],
  volume_l: ['L', same, same, 1], weight_g: ['g', same, same, 0],
};
const cToF = (v) => v * 1.8 + 32, fToC = (v) => (v - 32) / 1.8;
const L_PER_GAL = 3.785411784, G_PER_OZ = 28.349523125;
const IMPERIAL = {
  water_temp: ['°F', cToF, fToC, 0], air_temp: ['°F', cToF, fToC, 0],
  volume_l: ['US gal', (v) => v / L_PER_GAL, (v) => v * L_PER_GAL, 1], weight_g: ['oz', (v) => v / G_PER_OZ, (v) => v * G_PER_OZ, 1],
};
const COMMON = {
  ph: ['', same, same, 1], ec: ['mS/cm', same, same, 1], humidity: ['%', same, same, 0], light_hours: ['h a day', same, same, 0],
};
export const LABELS = { ph: 'pH', ec: 'EC (feed strength)', water_temp: 'Water temperature', air_temp: 'Air temperature', humidity: 'Humidity', light_hours: 'Light', volume_l: 'Water added', weight_g: 'Weight' };
export const TARGET_KEYS = ['ph', 'ec', 'water_temp', 'air_temp', 'humidity', 'light_hours'];

/** Kinds of log entry: [icon, name]. */
export const KINDS = { reading: ['drop', 'Water test'], feeding: ['leaf', 'Feeding'], water_change: ['refresh', 'Water change'], harvest: ['check', 'Harvest'], note: ['list', 'Note'], stage: ['arrow', 'New stage'] };

/** Which live sensor measures what. Channels are free-form, so go by unit and name. */
export function sensorFor(key, channels) {
  const named = (rx) => (c) => rx.test(`${c.key} ${c.name ?? c.label}`);
  const match = {
    ph: (c) => /^ph$/i.test(c.unit) || /^ph$/i.test(c.key),
    ec: (c) => /^ms\/cm$/i.test(c.unit),
    water_temp: (c) => c.unit === '°C' && named(/water|reservoir|nutrient|solution|tank/i)(c),
    air_temp: (c) => c.unit === '°C' && named(/air|indoor|room|tent/i)(c),
    humidity: (c) => c.unit === '%' && named(/humid/i)(c),
  }[key];
  return match && channels.find((c) => c.kind === 'sensor' && match(c));
}

/** What a log entry says, without its note. */
export const entryText = (e, units) => {
  const amount = e.amount !== undefined ? `${e.amount.toLocaleString()} ${e.amount_unit}` : '';
  return [
    e.product, amount,
    e.volume_l !== undefined && `${units.text('volume_l', e.volume_l)} of water`,
    e.weight_g !== undefined && units.text('weight_g', e.weight_g),
    e.ph !== undefined && `pH ${units.num('ph', e.ph)}`,
    e.ec !== undefined && `EC ${units.text('ec', e.ec)}`,
    e.water_temp !== undefined && `water ${units.text('water_temp', e.water_temp)}`,
  ].filter(Boolean).join(' · ');
};

/** What the hub accepts, in stored units. */
const LIMITS = { ph: [0, 14], ec: [0, 20], water_temp: [-5, 60], air_temp: [-40, 70], humidity: [0, 100], light_hours: [0, 24], volume_l: [0, 100_000], weight_g: [0, 1_000_000] };

export function unitsFor(system) {
  const table = { ...COMMON, ...(system === 'imperial' ? IMPERIAL : METRIC) };
  // pH and EC keep 2 decimals so that a typed 5.85 is not shown as 5.9.
  const digits = (key) => (key === 'ph' || key === 'ec' ? 2 : table[key][3]);
  const num = (key, v) => table[key][1](v).toLocaleString(undefined, { maximumFractionDigits: digits(key) });
  const shown = (key, v) => Number(table[key][1](v).toFixed(digits(key)));
  const unit = (key) => table[key][0];
  const text = (key, v) => [num(key, v), unit(key)].filter(Boolean).join(' ');
  return {
    unit,
    num,
    text,
    /** Compared as shown on screen, so that "64 °F" is never too low for "64–72 °F". */
    judge: (key, v, range) => {
      if (!range) return { cls: '', word: '' };
      if (shown(key, v) < shown(key, range[0])) return { cls: 'warn', word: 'too low' };
      if (shown(key, v) > shown(key, range[1])) return { cls: 'warn', word: 'too high' };
      return { cls: 'ok', word: 'on target' };
    },
    range: (key, [lo, hi]) => [lo === hi ? num(key, lo) : `${num(key, lo)}–${num(key, hi)}`, unit(key)].filter(Boolean).join(' '),
    /** For number inputs: plain digits, no thousands separators. */
    toInput: (key, v) => (v === null || v === undefined ? '' : String(+table[key][1](v).toFixed(2))),
    fromInput: (key, v, label = LABELS[key]) => {
      const stored = table[key][2](v), [lo, hi] = LIMITS[key];
      if (stored < lo - 1e-9 || stored > hi + 1e-9) throw new Error(`${label} must be from ${num(key, lo)} to ${text(key, hi)}.`);
      return Math.min(hi, Math.max(lo, stored));
    },
  };
}

const DAY = 86_400_000;
const midnight = (ts) => new Date(ts).setHours(0, 0, 0, 0);
/** Calendar days between two moments. Rounded because a day is 23 or 25 hours when clocks change. */
export const daysBetween = (a, b) => Math.round((midnight(b) - midnight(a)) / DAY);
/** The day something started is day 1. */
export const dayNumber = (from, at = Date.now()) => daysBetween(from, at) + 1;
export const day = (ts) => new Date(ts).toLocaleDateString(undefined, { dateStyle: 'medium' });
export const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

const pad = (n) => String(n).padStart(2, '0');
export function toDateInput(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
export const toTimeInput = (ts) => `${toDateInput(ts)}T${pad(new Date(ts).getHours())}:${pad(new Date(ts).getMinutes())}`;
/** Noon keeps a date-only choice on the same day in every nearby time zone; today means now. */
export const fromDateInput = (v) => (v === toDateInput(Date.now()) ? Date.now() : new Date(`${v}T12:00`).getTime());
/** The last moment of a day, for "until": everything logged that day still counts. */
export const endOfDateInput = (v) => Math.min(Date.now(), new Date(`${v}T23:59:59.999`).getTime());
