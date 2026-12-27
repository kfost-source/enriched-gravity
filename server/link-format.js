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

// Many devices can share an address, such as all those of a LoRaWAN application, or the sensors behind one gateway. These names say
// which one it was. Two that share a word would end each other's alerts. One whose id changes from message to message would keep its alert
// for ever, so of the ids that one part of a message has for the same thing only the first counts, and what is often the number of a message doesn't.
const plainKey = (k) => k.toLowerCase().replace(/[^a-z0-9]/g, '');
const WHO = [
  // `maybe` can also be those of a gateway, or a model, so a name beside them counts, too. `word`: this can hold a state, such as "online".
  { kind: 'device', sure: ['deviceid', 'deveui', 'deviceeui', 'devid', 'deviceuid', 'deviceuuid', 'devicesn', 'deviceserial', 'deviceserialnumber', 'devicemac', 'ieeeaddr', 'ieeeaddress', 'eui', 'coreid', 'uniqueid'],
    maybe: ['macaddress', 'mac', 'serialnumber', 'serial', 'imei'], word: 'device', names: ['devicename', 'friendlyname'] },
  { kind: 'node', sure: ['nodeid'], maybe: [], word: 'node', names: ['nodename'] },
  { kind: 'sensor', sure: ['sensorid', 'entityid', 'sensormac', 'sensoreui', 'sensoruid', 'sensoruuid', 'sensorserial', 'moduleid', 'probeid'], maybe: [], word: 'sensor', names: ['sensorname'] },
];
const STATES = new Set(['normal', 'ok', 'idle', 'triggered', 'no leak', 'present', 'absent', 'connected', 'disconnected', 'unknown', 'unavailable']); // not "high" or "leak": sensors are called that
// Parts beside the readings that say who it was. With a kind, "id" and "name" in them are the device's, too.
const AROUND = [['enddeviceids', 'device'], ['deviceinfo', 'device'], ['device', 'device'], ['node', 'node'], ['sensor', 'sensor'], ['meta'], ['metadata'], ['tags'], ['labels'], ['header']];
const THINGS = /(sensor|device|node|tag|probe|detector|module)s?$/i; // in a list of these, too
const kindOf = (list) => { const what = THINGS.exec(list)?.[1].toLowerCase(); return what && (what === 'device' || what === 'node' ? what : 'sensor'); };
const SAYS_WHO = new Set(WHO.flatMap(({ sure, maybe, word, names }) => [...sure, ...maybe, word, ...names]));
const LONGEST = 64;
const nameIn = (v) => (typeof v === 'string' || Number.isSafeInteger(v) ? cleanText(String(v), LONGEST).replace(/\s+/g, ' ') : '');
const short = (id, shown = id) => (id.length > LONGEST ? `${shown.slice(0, 40)}…${sha256(id).slice(0, 16)}` : shown); // two long ones may begin alike
const idIn = (v) => (nameIn(v) === '__proto__' ? '(__proto__)' : short(String(v), nameIn(v)));
const isState = (key, v) => (key === 'sensor' && readingOf(v) !== null) || (typeof v === 'string' && [WORDS, STATES].some((x) => x.has(v.trim().toLowerCase())));

/** What this part of a message says about who sent it, as [{ kind, id, name }]. @param of the kind of thing that this part describes: its "id" and "name" count, too. @param titled whether "name" is that of a reading */
function whoIn(o, { of, titled = false, deeper = true } = {}) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return [];
  const keys = new Map(Object.keys(o).slice(0, MAX_FIELDS).map((k) => [plainKey(k.slice(0, 40)), k])), at = (k) => (keys.has(k) ? o[keys.get(k)] : undefined);
  const first = (list) => { const k = list.find((x) => nameIn(at(x))); return k && at(k); }, parts = [];
  for (const { kind, sure, maybe, word, names } of WHO) {
    const other = first(maybe), name = first(kind === of && !titled ? [...names, 'name'] : names);
    // A bare "id" beside an id of the same kind is the number of a message.
    const id = first(sure) ?? (kind === of && other === undefined ? first(['id']) : undefined);
    const ids = id !== undefined ? [id] : [other, isState(word, at(word)) || !nameIn(at(word)) ? undefined : at(word), name].filter((x) => x !== undefined);
    if (ids.length) parts.push({ kind, id: ids.map(idIn).join(' / '), name: nameIn(name) || ids.map(idIn).join(' ') });
  }
  if (deeper) for (const [k, what] of AROUND) parts.push(...whoIn(at(k), { of: what, deeper: false }));
  // rtl_433 sends { model, id }.
  if (!parts.length && deeper && typeof at('model') === 'string' && nameIn(at('id'))) parts.push({ kind: 'device', id: `${idIn(at('model'))} / ${idIn(at('id'))}`, name: `${nameIn(at('model'))} ${nameIn(at('id'))}` });
  if (!parts.length && /^shelly/i.test(nameIn(at('src')))) parts.push({ kind: 'device', id: idIn(at('src')), name: idIn(at('src')) });
  return parts;
}
/** A device as { id, name, parts }, or undefined. What is said further in is added: a gateway names itself around its sensors. */
function deviceOf(parts, around) {
  const all = [...(around?.parts ?? [])];
  for (const p of parts) if (!all.some((x) => x.kind === p.kind && x.id === p.id)) all.push(p);
  if (all.length === (around?.parts.length ?? 0)) return around;
  const names = all.map((p) => p.name).join(' ');
  return { id: short(all.map((p) => p.id).join(' / ')), name: names.length > LONGEST ? `…${names.slice(1 - LONGEST)}` : names, parts: all };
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
    const r = readingOf(v), was = out.get(clean), who = device && { id: device.id, name: device.name };
    if (!r) return;
    // The same reading of several devices in one message: the last one of each counts.
    const others = was?.others ?? new Map();
    if (was) others.set(was.device?.id ?? '', { value: was.value, ...(was.device && { device: was.device }) });
    others.delete(who?.id ?? '');
    out.set(clean, { ...r, ...(unit && { unit }), ...(who && { device: who }), ...(others.size && { others }) });
  };
  const walk = (v, name = '', depth = 0, from = undefined, of = undefined) => {
    if (v === null || typeof v !== 'object') return put(name || 'value', v, undefined, from);
    if (depth > MAX_DEPTH || full(name)) return;
    const device = deviceOf(whoIn(v, { of }), from); // in a list, each part can name its own
    const at = (k) => (name ? `${name}.${k}` : String(k));
    if (Array.isArray(v)) {
      const kind = kindOf(name);
      v.slice(0, MAX_FIELDS).forEach((x, i) => {
        const title = own(x, 'name') ?? own(x, 'n') ?? own(x, 'key'), value = own(x, 'value') ?? own(x, 'v');
        if (typeof title === 'string' && value !== undefined && typeof value !== 'object') put(at(title), value, cleanText(own(x, 'unit') ?? own(x, 'u'), 12), deviceOf(whoIn(x, { of: kind, titled: true }), device)); // "name" is that of the reading
        else walk(x, at(i + 1), depth + 1, device, kind);
      });
      return;
    }
    for (const [k, x] of Object.entries(v)) walk(x, at(k), depth + 1, device);
  };
  const isWho = ([k, v]) => { const key = plainKey(k.slice(0, 40)); return SAYS_WHO.has(key) && nameIn(v) !== '' && !isState(key, v); };
  /** Names with values, in their order, as in a form. One that names its device anew is about another one from there on. */
  const list = (pairs, around) => {
    if (!pairs.length) return around;
    // What is said once, at the beginning, is about all of them.
    const keyOf = ([k]) => plainKey(k.slice(0, 40)), lead = pairs.findIndex((x) => !isWho(x));
    const then = lead > 0 && isWho(pairs.at(-1)) ? pairs.slice(lead).filter(isWho) : [];
    if (new Set(then.map(keyOf)).size < then.length && !then.some((x) => pairs.slice(0, lead).some((y) => keyOf(x) === keyOf(y)))) {
      const all = list(pairs.slice(0, lead), around);
      return list(pairs.slice(lead), all);
    }
    // "leak=1&device=a&leak=0&device=b": the device comes after its values.
    const after = isWho(pairs.at(-1)) && !isWho(pairs[0]), order = after ? [...pairs].reverse() : pairs, whose = [];
    let about = [], device = around;
    const end = (at) => {
      device = deviceOf(whoIn(Object.fromEntries(about)), around);
      while (whose.length < at) whose.push(device);
    };
    order.forEach((pair, at) => {
      if (isWho(pair)) {
        const key = plainKey(pair[0].slice(0, 40)), value = idIn(pair[1]), was = about.findIndex(([k]) => k === key);
        if (was >= 0 && about[was][1] !== value) {
          end(at);
          about = about.slice(0, was); // what was said after it was about the one before
        }
        if (!about.some(([k]) => k === key)) about.push([key, value]);
      }
    });
    end(order.length);
    if (after) whose.reverse();
    pairs.forEach(([k, v], i) => put(k, v, undefined, whose[i]));
    return device;
  };
  /** A form: one line, a line for each value, or a line for each device. */
  const form = (text, around) => {
    const lines = text.split(/[\r\n]+/).map((line) => [...new URLSearchParams(line)].map(([k, v]) => [k.trim(), v])).filter((x) => x.length);
    const heads = lines.filter((x) => x.every(isWho)).flat(), isOne = new Set(heads.map(([k]) => plainKey(k))).size === new Set(heads.map(([k, v]) => `${plainKey(k)}=${v}`)).size;
    if (lines.length < 2 || !isOne || !lines.some((x) => x.some(isWho) && !x.every(isWho))) return void list(lines.flat(), around);
    const all = deviceOf(whoIn(Object.fromEntries(heads)), around);
    let last = all;
    for (const x of lines) last = list(x, x.some(isWho) ? all : last);
  };
  return { out, walk, put, list, form };
}

/** What off and on mean for each kind of on/off sensor, as Home Assistant defines it: home-assistant.io/integrations/binary_sensor. */
const NAMED = {
  battery: ['Normal', 'Low'], battery_charging: ['Not charging', 'Charging'], carbon_monoxide: ['Clear', 'Detected'], cold: ['Normal', 'Cold'], connectivity: ['Disconnected', 'Connected'],
  door: ['Closed', 'Open'], garage_door: ['Closed', 'Open'], gas: ['Clear', 'Detected'], glass_break: ['Clear', 'Broken'], heat: ['Normal', 'Hot'], light: ['No light', 'Light'], lock: ['Locked', 'Unlocked'], moisture: ['Dry', 'Wet'],
  motion: ['Clear', 'Detected'], moving: ['Not moving', 'Moving'], occupancy: ['Clear', 'Detected'], opening: ['Closed', 'Open'], plug: ['Unplugged', 'Plugged in'], presence: ['Away', 'Home'],
  problem: ['OK', 'Problem'], running: ['Not running', 'Running'], safety: ['Safe', 'Unsafe'], smoke: ['Clear', 'Detected'], sound: ['Clear', 'Detected'], tamper: ['Clear', 'Tampering'],
  vibration: ['Clear', 'Detected'], window: ['Closed', 'Open'],
};
/** What a controller says it has found: Map(name -> { type, unit?, label?, device?, class? }). */
export function offered(found) {
  const out = new Map();
  for (const x of Array.isArray(found) ? found.slice(0, MAX_FIELDS) : []) {
    const name = cleanText(own(x, 'name'), MAX_NAME), type = own(x, 'type');
    if (!name || name !== x.name || !['number', 'boolean'].includes(type)) continue; // a name that had to be changed would not be known there
    const unit = cleanText(own(x, 'unit'), 12), label = cleanText(own(x, 'label'), 60), device = cleanText(own(x, 'device'), 40), is = own(x, 'class');
    out.set(name, { name, type, ...(unit && type === 'number' && { unit }), ...(label && { label }), ...(device && { device }), ...(type === 'boolean' && own(NAMED, is) && { class: is }) });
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
  const { out, walk, put, list, form } = collector();
  const asked = query.get('id') ?? '', shelly = /^shelly/i.test(asked) ? deviceOf([{ kind: 'device', id: idIn(asked), name: idIn(asked) }]) : undefined; // older ones add their id by themselves
  const sender = list([...query], shelly);
  const text = raw?.length ? raw.toString('utf8').replace(/^\ufeff/, '').trim() : '';
  if (!text) return out;
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: a form (temperature=21.5&humidity=40), or one per line.
    if (!text.includes('=') && !readingOf(text)) throw new HttpError(400, 'not_understood', 'Send the readings as JSON, for example {"temperature": 21.5}.');
    if (!text.includes('=')) put('value', text, undefined, sender);
    else form(text, sender);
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
// Decimals, where one would hide something or say nothing. A program at home names its readings before anyone has seen a value.
const DECIMALS = { kWh: 2, MWh: 2, kW: 2, A: 2, V: 2, Hz: 2, bar: 2, pH: 2, 'mS/cm': 2, 'm³': 2, 'm³/h': 2, 'µS/cm': 0, s: 0, lx: 0, dBm: 0, hPa: 1 };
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
  if (field.type === 'boolean') return { key, label, kind: 'sensor', type: 'boolean', ...(own(NAMED, field.class) && { labels: NAMED[field.class] }) };
  const known = field.value !== undefined, v = field.value ?? 0, given = SAME[field.unit] ?? field.unit;
  const guess = given ? BY_UNIT[given] : KINDS.find(([rx]) => rx.test(label) || rx.test(field.name.replace(/_/g, ' ')))?.[1];
  const unit = given || guess?.unit || '', usual = /co2|carbon dioxide/i.test(label) && unit === 'ppm' ? 0 : own(DECIMALS, unit), byValue = Math.abs(v) >= 1000 ? 0 : Math.abs(v) >= 10 || Number.isInteger(v) ? 1 : 2;
  // A guess that the reading itself contradicts is no guess: 0.4 may be 40 %, but 180 is not.
  const fits = guess && (!known || v > guess.min - 1e-9 && v < guess.max + 1e-9);
  const range = fits ? guess : { min: v < 0 ? -roomy(v) : 0, max: known ? roomy(v) : 1e6 };
  return {
    key, label, kind: 'sensor', type: 'number', unit: given ?? (fits ? guess.unit : ''), min: range.min, max: range.max,
    precision: usual === undefined ? (known ? byValue : 1) : known && Math.abs(v) < 10 && !Number.isInteger(v) ? Math.max(usual, byValue) : usual, widget: (fits && guess.widget) || 'stat',
  };
}
