// SPDX-License-Identifier: AGPL-3.0-or-later
// Makes sense of what equipment sends to a link (links.js): finds the readings in almost any JSON, form or
// query, and suggests how to show each of them. Everything here comes from outside and is only data.
import { HttpError, sha256 } from './security.js';
import { cleanText } from './text.js';

export const MAX_FIELDS = 200;
const MAX_DEPTH = 8, MAX_NAME = 120, BIG = 1e9;

const WORDS = new Map([
  ...['on', 'true', 'yes', 'open', 'opened', 'detected', 'online', 'wet', 'active'].map((w) => [w, true]),
  ...['off', 'false', 'no', 'closed', 'clear', 'offline', 'dry', 'inactive'].map((w) => [w, false]),
]);
// Only units that are known, so that a date or a version number is never taken for a reading.
const UNITS = new Set(['%', '°C', '°F', 'C', 'F', 'K', 'V', 'mV', 'A', 'mA', 'W', 'kW', 'MW', 'VA', 'var', 'Wh', 'kWh', 'MWh', 'Hz', 'kHz', 'Pa', 'hPa', 'kPa', 'bar', 'mbar', 'psi',
  'mm', 'cm', 'm', 'km', 'L', 'l', 'mL', 'ml', 'm³', 'm3', 'L/min', 'l/min', 'L/h', 'm³/h', 'm3/h', 'm/s', 'km/h', 'mph', 'g', 'kg', 't', 'ppm', 'ppb', 'µg/m³', 'lx', 'lux', 'W/m²', 'dB', 'dBm',
  'pH', 'mS/cm', 'µS/cm', 'rpm', 's', 'min', 'h', 'd', '°', 'mm/h', 'B', 'kB', 'MB', 'GB', 'Nm', 'N']);
/** Moments, not measurements. */
const TIME = /(^|[._/ -])(ts|time|timestamp|date|datetime|epoch|unixtime|last_?(seen|updated?|changed))$/i;
const NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d{1,2})?$/i;

/** One value from outside as { type, value, unit? }, or null when it is no reading. */
export function readingOf(v) {
  if (typeof v === 'boolean') return { type: 'boolean', value: v ? 1 : 0 };
  if (typeof v === 'number') return Number.isFinite(v) && Math.abs(v) <= BIG ? { type: 'number', value: v } : null;
  if (typeof v !== 'string' || v.length > 40) return null;
  const s = v.trim();
  if (NUMBER.test(s)) return readingOf(Number(s));
  const word = WORDS.get(s.toLowerCase());
  if (word !== undefined) return readingOf(word);
  const m = /^([+-]?\d+(?:\.\d+)?) ?([^\d\s].{0,7})$/.exec(s); // "21.5 °C"
  if (!m || !UNITS.has(m[2])) return null;
  const r = readingOf(Number(m[1]));
  return r && { ...r, unit: m[2] };
}

/* ---------- who sent it ---------- */

// Many devices can share an address, such as all those of a LoRaWAN application. These names say which one it was. A bare "id" is left
// out: it is often a number of the message.
const plainKey = (k) => k.toLowerCase().replace(/[^a-z0-9]/g, '');
const IDS = ['deviceid', 'deveui', 'deviceeui', 'devid', 'deviceuid', 'deviceuuid', 'devicemac', 'macaddress', 'mac', 'sensorid', 'nodeid', 'deviceserial', 'serialnumber', 'device', 'devicename', 'sensorname', 'nodename'];
const NAMES = ['devicename', 'sensorname', 'nodename'], AROUND = ['enddeviceids', 'deviceinfo', 'device', 'sensor'];
const nameIn = (v) => (typeof v === 'string' || Number.isSafeInteger(v) ? cleanText(String(v), 64) : '');
const idIn = (v) => (nameIn(v) === '__proto__' ? '__proto' : String(v).length > 64 ? `${nameIn(v).slice(0, 40)}…${sha256(String(v)).slice(0, 16)}` : nameIn(v)); // two long ones may begin alike
/** { id, name } of the device in this part of a message, or undefined. */
function deviceIn(o, deeper = true) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return undefined;
  const keys = new Map(Object.keys(o).slice(0, MAX_FIELDS).map((k) => [plainKey(k.slice(0, 40)), k])), first = (list, as) => { for (const k of list) if (keys.has(k) && nameIn(o[keys.get(k)])) return as(o[keys.get(k)]); return ''; };
  const id = first(deeper ? IDS : [...IDS, 'id', 'eui', 'name'], idIn);
  if (id) return { id, name: first(NAMES, nameIn) || id };
  if (deeper) for (const k of AROUND) {
    const inside = keys.has(k) && deviceIn(o[keys.get(k)], false);
    if (inside) return inside;
  }
  return undefined;
}

const own = (o, k) => (o && typeof o === 'object' && Object.hasOwn(o, k) ? o[k] : undefined);

/** What walks through a value and collects the readings in it. */
function collector() {
  const out = new Map();
  // Asked before anything is done with a name. A long one would otherwise cost its length again for every value below it.
  const full = (name) => name.length > MAX_NAME || out.size >= MAX_FIELDS;
  const put = (name, v, unit, device) => {
    if (full(name)) return;
    const clean = cleanText(name, MAX_NAME);
    if (!clean || TIME.test(clean)) return;
    const r = readingOf(v), was = out.get(clean);
    // The same reading of several devices in one message.
    if (r && was && device && was.device && was.device.id !== device.id && r.type === was.type) (was.others ??= []).push({ value: r.value, device });
    else if (r) out.set(clean, { ...r, ...(unit && { unit }), ...(device && { device }) });
  };
  const walk = (v, name = '', depth = 0, from = undefined) => {
    if (v === null || typeof v !== 'object') return put(name || 'value', v, undefined, from);
    const device = deviceIn(v) ?? from; // in a list, each part can name its own
    if (depth > MAX_DEPTH || full(name)) return;
    const at = (k) => (name ? `${name}.${k}` : String(k));
    if (Array.isArray(v)) {
      v.slice(0, MAX_FIELDS).forEach((x, i) => {
        const title = own(x, 'name') ?? own(x, 'n') ?? own(x, 'key'), value = own(x, 'value') ?? own(x, 'v');
        if (typeof title === 'string' && value !== undefined && typeof value !== 'object') put(at(title), value, cleanText(own(x, 'unit') ?? own(x, 'u'), 12), deviceIn(x) ?? device);
        else walk(x, at(i + 1), depth + 1, device);
      });
      return;
    }
    for (const [k, x] of Object.entries(v)) walk(x, at(k), depth + 1, device);
  };
  return { out, put, walk };
}

/** What a controller says it has found: Map(name -> { type, unit?, label? }). */
export function offered(found) {
  const out = new Map();
  for (const x of Array.isArray(found) ? found.slice(0, MAX_FIELDS) : []) {
    const name = cleanText(own(x, 'name'), MAX_NAME), type = own(x, 'type');
    if (!name || name !== x.name || !['number', 'boolean'].includes(type)) continue; // a name that had to be changed would not be known there
    const unit = cleanText(own(x, 'unit'), 12), label = cleanText(own(x, 'label'), 60);
    out.set(name, { name, type, ...(unit && type === 'number' && { unit }), ...(label && { label }) });
  }
  return out;
}
const MAX_AGE = 30 * 86_400;
/**
 * A program repeats a reading for as long as it holds. One that is not from now comes as [value, seconds], or as [value, null] if
 * nobody knows how old it is, such as one that the MQTT server had kept. One from more than 30 days ago counts as such.
 * As { value, t }, or null if that makes no sense.
 * @param t the time now; a reading of unknown age gets null instead
 */
export function timed(said, t) {
  if (!Array.isArray(said)) return { value: said, t };
  const [value, age] = said;
  if (said.length !== 2 || !(age === null || (Number.isSafeInteger(age) && age >= 0))) return null;
  return { value, t: age === null || age > MAX_AGE ? null : t - age * 1000 };
}
/** Readings by their exact names: Map(name -> { type, value, t }). */
export function readings(said, t) {
  const out = new Map();
  if (said && typeof said === 'object' && !Array.isArray(said)) for (const [name, v] of Object.entries(said).slice(0, MAX_FIELDS)) {
    const x = timed(v, t), r = !x || typeof x.value === 'string' ? null : readingOf(x.value);
    if (r) out.set(name, { ...r, t: x.t });
  }
  return out;
}

/**
 * Every reading in a message: Map(name -> { type, value, unit?, label?, device?, others? }). Names show the way to the value, "sensor.temperature".
 * A list of { name, value } is read by those names.
 */
export function flatten(raw, query) {
  const { out, put, walk } = collector();
  const asked = Object.fromEntries(query), shelly = /^shelly/i.test(asked.id ?? '') ? { id: idIn(asked.id), name: nameIn(asked.id) } : undefined; // older ones add their id by themselves
  const sender = deviceIn(asked) ?? shelly;
  for (const [k, v] of query) put(k, v, undefined, sender);
  const text = raw?.length ? raw.toString('utf8').replace(/^\ufeff/, '').trim() : '';
  if (!text) return out;
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: a form (temperature=21.5&humidity=40), or one per line.
    if (!text.includes('=') && !readingOf(text)) throw new HttpError(400, 'not_understood', 'Send the readings as JSON, for example {"temperature": 21.5}.');
    if (!text.includes('=')) put('value', text, undefined, sender);
    else {
      const all = text.split(/[\r\n]+/).flatMap((line) => [...new URLSearchParams(line)]).map(([k, v]) => [k.trim(), v]), device = deviceIn(Object.fromEntries(all)) ?? sender;
      for (const [k, v] of all) put(k, v, undefined, device);
    }
    return out;
  }
  walk(body, '', 0, sender);
  return out;
}

/* ---------- how to show it ---------- */

// By name: what it probably is, with a range wide enough for ordinary equipment. The owner can change all of it.
const KINDS = [
  [/batter|\bsoc\b/i, { unit: '%', min: 0, max: 100, widget: 'level' }],
  [/humid|moisture|\brh\b/i, { unit: '%', min: 0, max: 100, widget: 'gauge' }],
  [/\bph\b/i, { unit: 'pH', min: 0, max: 14, widget: 'gauge' }],
  [/temp|\bt[cf]\b|dew ?point/i, { unit: '°C', min: -40, max: 125, widget: 'gauge' }],
  [/co2|carbon dioxide/i, { unit: 'ppm', min: 0, max: 10000 }],
  [/barometer|pressure/i, { unit: '', min: 0, max: 2000 }],
  [/rssi|signal/i, { unit: 'dBm', min: -130, max: 20 }],
  [/link ?quality|\blqi\b/i, { unit: '', min: 0, max: 256 }],
  [/level|percent/i, { unit: '%', min: 0, max: 100, widget: 'level' }],
];
const BY_UNIT = {
  '%': { min: 0, max: 100, widget: 'gauge' }, '°C': { min: -40, max: 125, widget: 'gauge' }, '°F': { min: -40, max: 257, widget: 'gauge' }, pH: { min: 0, max: 14, widget: 'gauge' },
  hPa: { min: 0, max: 2000 }, dBm: { min: -130, max: 20 }, ppm: { min: 0, max: 10000 },
};
const SAME = { C: '°C', F: '°F', l: 'L', ml: 'mL', 'l/min': 'L/min', m3: 'm³', 'm3/h': 'm³/h', lux: 'lx' };

/** Words from a technical name: "zigbee2mqtt/Tank sensor.waterTemp_1" -> "Tank sensor water temp 1" */
function labelOf(name) {
  const parts = name.split(/[./:]+/).filter(Boolean);
  const words = parts.slice(-2).join(' ').replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[_\-\s]+/g, ' ').trim();
  const text = words.length > 60 ? parts.at(-1).slice(0, 60) : words;
  return text ? text[0].toUpperCase() + text.slice(1) : 'Reading';
}

/** A round number well above `v`, so that an ordinary reading never sits at the end of its scale. */
const roomy = (v) => Math.min(BIG, 10 ** Math.ceil(Math.log10(Math.max(1, Math.abs(v)) * 10)));

/** A sensor for this reading, as schema.js wants it: { key, label, kind, type, unit, min, max, precision, widget } */
export function suggest(field) {
  const label = field.label || labelOf(field.name);
  let key = label.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+|_+$/g, '').slice(0, 40).replace(/_+$/, '') || 'reading';
  if (key in {}) key = `${key.slice(0, 35)}_1`;
  if (field.type === 'boolean') return { key, label, kind: 'sensor', type: 'boolean' };
  const known = field.value !== undefined, v = field.value ?? 0, given = SAME[field.unit] ?? field.unit;
  const guess = given ? BY_UNIT[given] : KINDS.find(([rx]) => rx.test(label) || rx.test(field.name.replace(/_/g, ' ')))?.[1];
  // A guess that the reading itself contradicts is no guess: 0.4 may be 40 %, but 180 is not.
  const fits = guess && (!known || v > guess.min - 1e-9 && v < guess.max + 1e-9);
  const range = fits ? guess : { min: v < 0 ? -roomy(v) : 0, max: known ? roomy(v) : 1e6 };
  return {
    key, label, kind: 'sensor', type: 'number', unit: given ?? (fits ? guess.unit : ''), min: range.min, max: range.max,
    precision: !known ? 1 : Math.abs(v) >= 1000 ? 0 : Math.abs(v) >= 10 || Number.isInteger(v) ? 1 : 2, widget: (fits && guess.widget) || 'stat',
  };
}
