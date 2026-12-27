// SPDX-License-Identifier: AGPL-3.0-or-later
// Strict validation for everything an AI agent (or a pasted file) can send.
//
// Security rule: a design is DATA, never code. The twin is drawn by the app's own
// renderer from this declarative description, so nothing an agent sends is ever
// executed, evaluated or inserted as markup. Unknown fields are rejected.
import { cleanText } from './security.js';
import { NDM3_PARTS } from './machines/ndm3-parts.js';
import { NDM3_SIGNALS } from './machines/ndm3.js';

export class Invalid extends Error {
  constructor(where, msg) {
    super(`${where}: ${msg}`);
  }
}
const fail = (where, msg) => {
  throw new Invalid(where, msg);
};

function obj(v, where, allowed) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail(where, 'must be an object');
  for (const k of Object.keys(v)) if (!allowed.includes(k)) fail(`${where}.${k}`, `unknown field (allowed: ${allowed.join(', ')})`);
  return v;
}
function arr(v, where, max, min = 0) {
  if (!Array.isArray(v)) fail(where, 'must be an array');
  if (v.length > max) fail(where, `at most ${max} items`);
  if (v.length < min) fail(where, `at least ${min} items`);
  return v;
}
function num(v, where, min, max, def) {
  if (v === undefined || v === null) {
    if (def !== undefined) return def;
    fail(where, 'is required');
  }
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(where, 'must be a finite number');
  if (v < min || v > max) fail(where, `must be between ${min} and ${max}`);
  return v;
}
function text(v, where, max, def) {
  if (v === undefined || v === null) {
    if (def !== undefined) return def;
    fail(where, 'is required');
  }
  if (typeof v !== 'string') fail(where, 'must be text');
  if (v.length > max) fail(where, `at most ${max} characters`);
  return cleanText(v, max, def ?? '');
}
/** A name of a channel or another short text: in one line, and with nothing in it that cannot be seen. Some languages and signs need joiners between two letters. */
export function nameText(v, where, max, def) {
  const shown = typeof v === 'string' ? v.replace(/(?![\u200c\u200d\ufe00-\ufe0f\u180b-\u180d\u180f\u{e0100}-\u{e01ef}])[\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu, '')
    // Another form of the sign before it: only emoji, Chinese and Mongolian signs have one, and digits in a key cap.
    .replace(/(?<![\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Script=Han}])(?<![\d#*](?=\ufe0f\u20e3))[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]+|(?<!\p{Script=Mongolian})[\u180b-\u180d\u180f]+/gu, '')
    .replace(/([\u200c\u200d])[\u200c\u200d]+/g, '$1')
    // No letter of these needs a joiner.
    .replace(/(?<=[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Georgian}\p{Script=Hebrew}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]\p{M}*)[\u200c\u200d]+/gu, '')
    .replace(/(?<![\p{L}\p{M}\p{Emoji_Modifier}\p{Extended_Pictographic}\ufe0f])[\u200c\u200d]+|(?<!\p{M})[\u200c\u200d]+(?![\p{L}\p{M}\p{Extended_Pictographic}])/gu, '').replace(/[\s\p{Cc}\u2028\u2029]+/gu, ' ')
    .replace(/(\p{M}{4})\p{M}+/gu, '$1') : v; // a pile of accents draws over what stands above it
  return text(shown, where, max, def);
}
function bool(v, where, def) {
  if (v === undefined || v === null) return def;
  if (typeof v !== 'boolean') fail(where, 'must be true or false');
  return v;
}
function oneOf(v, where, list, def) {
  if (v === undefined || v === null) {
    if (def !== undefined) return def;
    fail(where, 'is required');
  }
  if (!list.includes(v)) fail(where, `must be one of: ${list.join(', ')}`);
  return v;
}
function vec3(v, where, min, max) {
  if (!Array.isArray(v) || v.length !== 3) fail(where, 'must be [x, y, z]');
  return v.map((n, i) => num(n, `${where}[${i}]`, min, max));
}
const ID_RX = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const KEY_RX = /^[a-z][a-z0-9_]{0,39}$/;
function ident(v, where, rx = ID_RX) {
  if (v === 'constructor') fail(where, 'is a reserved word, choose another'); // every object has one already
  if (typeof v !== 'string' || !rx.test(v)) fail(where, rx === KEY_RX ? 'must be a lower_snake_case key (a-z, 0-9, _; max 40)' : 'must be a short lowercase id (a-z, 0-9, _ or -; max 40)');
  return v;
}
function color(v, where) {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v)) fail(where, 'must be a colour like #3ddc97');
  return v.toLowerCase();
}
const prune = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/* ---------- scene ---------- */

export const OBJECT_TYPES = [
  'box', 'cylinder', 'sphere', 'frame', 'tank', 'reservoir', 'valve', 'pump', 'grow_tray',
  'grow_light', 'solar_panel', 'battery', 'sensor', 'controller', 'fan', 'model',
];
/** Detailed models and simulated machines that ship with the app: name -> their parts or signals. */
const MODELS = { 'ndm-v3': NDM3_PARTS };
const MACHINES = { 'ndm-v3': new Set(NDM3_SIGNALS) };

export const LINK_TYPES = ['pipe', 'wire', 'duct'];

function bind(v, where, allowed) {
  if (v === undefined || v === null) return undefined;
  obj(v, where, allowed);
  const out = {};
  for (const k of allowed) if (v[k] !== undefined) out[k] = ident(v[k], `${where}.${k}`, KEY_RX);
  return Object.keys(out).length ? out : undefined;
}

export function validateScene(input) {
  const s = obj(input, 'scene', ['version', 'title', 'view', 'camera', 'ground', 'objects', 'links', 'notes']);
  const out = { version: 1 };
  if (s.version !== undefined && s.version !== 1) fail('scene.version', 'must be 1');
  out.title = text(s.title, 'scene.title', 80, '');
  out.view = oneOf(s.view, 'scene.view', ['3d', '2d'], '3d');
  out.notes = text(s.notes, 'scene.notes', 600, '');
  if (s.camera != null) {
    const c = obj(s.camera, 'scene.camera', ['azimuth', 'elevation', 'distance', 'target']);
    out.camera = {
      azimuth: num(c.azimuth, 'scene.camera.azimuth', -360, 360, 35),
      elevation: num(c.elevation, 'scene.camera.elevation', 2, 89, 24),
      distance: num(c.distance, 'scene.camera.distance', 0.2, 2000, 6),
      target: c.target ? vec3(c.target, 'scene.camera.target', -1000, 1000) : [0, 0.5, 0],
    };
  }
  if (s.ground != null) {
    const g = obj(s.ground, 'scene.ground', ['size', 'grid']);
    out.ground = { size: num(g.size, 'scene.ground.size', 0.5, 2000, 6), grid: bool(g.grid, 'scene.ground.grid', true) };
  }
  const ids = new Set(), parts = new Set();
  out.objects = arr(s.objects ?? [], 'scene.objects', 300).map((raw, i) => {
    const w = `scene.objects[${i}]`;
    const o = obj(raw, w, ['id', 'type', 'label', 'info', 'position', 'size', 'rotation', 'color', 'opacity', 'bind', 'props']);
    const id = ident(o.id, `${w}.id`);
    if (ids.has(id)) fail(`${w}.id`, `"${id}" is used twice`);
    ids.add(id);
    let rotation;
    if (typeof o.rotation === 'number') rotation = num(o.rotation, `${w}.rotation`, -360, 360);
    else if (o.rotation != null) rotation = vec3(o.rotation, `${w}.rotation`, -360, 360);
    const type = oneOf(o.type, `${w}.type`, OBJECT_TYPES);
    let props;
    if (o.props != null) {
      const p = obj(o.props, `${w}.props`, ['tilt', 'plants', 'throw', 'shelves', 'model', 'part', 'cover', 'shell']);
      props = prune({
        tilt: p.tilt === undefined ? undefined : num(p.tilt, `${w}.props.tilt`, -90, 90),
        model: p.model === undefined ? undefined : oneOf(p.model, `${w}.props.model`, Object.keys(MODELS)),
        part: p.part === undefined ? undefined : ident(p.part, `${w}.props.part`),
        cover: bool(p.cover, `${w}.props.cover`, undefined),
        shell: bool(p.shell, `${w}.props.shell`, undefined),
        plants: bool(p.plants, `${w}.props.plants`, undefined),
        throw: p.throw === undefined ? undefined : num(p.throw, `${w}.props.throw`, 0, 20),
        shelves: p.shelves === undefined ? undefined : Math.round(num(p.shelves, `${w}.props.shelves`, 0, 12)),
      });
    }
    if (type === 'model' && !Object.hasOwn(MODELS[props?.model] || {}, props?.part)) fail(`${w}.props`, 'needs "model" and the name of one of its parts as "part"');
    if (type === 'model') { // a detailed part has many triangles, so each is drawn once
      const name = `${props.model}/${props.part}`;
      if (parts.has(name)) fail(`${w}.props.part`, `"${props.part}" is used twice`);
      parts.add(name);
    }
    return prune({
      id,
      type,
      label: text(o.label, `${w}.label`, 60, '') || undefined,
      info: text(o.info, `${w}.info`, 300, '') || undefined,
      position: vec3(o.position, `${w}.position`, -1000, 1000),
      size: vec3(o.size, `${w}.size`, 0.005, 500),
      rotation,
      color: color(o.color, `${w}.color`),
      opacity: o.opacity === undefined ? undefined : num(o.opacity, `${w}.opacity`, 0.03, 1),
      bind: bind(o.bind, `${w}.bind`, ['level', 'state', 'value']),
      props,
    });
  });
  out.links = arr(s.links ?? [], 'scene.links', 300).map((raw, i) => {
    const w = `scene.links[${i}]`;
    const l = obj(raw, w, ['id', 'type', 'style', 'label', 'path', 'radius', 'color', 'bind']);
    const id = ident(l.id, `${w}.id`);
    if (ids.has(id)) fail(`${w}.id`, `"${id}" is used twice`);
    ids.add(id);
    return prune({
      id,
      type: oneOf(l.type, `${w}.type`, LINK_TYPES, 'pipe'),
      style: l.style === undefined ? undefined : oneOf(l.style, `${w}.style`, ['solid', 'flow']),
      label: text(l.label, `${w}.label`, 60, '') || undefined,
      path: arr(l.path, `${w}.path`, 40, 2).map((p, j) => vec3(p, `${w}.path[${j}]`, -1000, 1000)),
      radius: l.radius === undefined ? undefined : num(l.radius, `${w}.radius`, 0.002, 2),
      color: color(l.color, `${w}.color`),
      bind: bind(l.bind, `${w}.bind`, ['flow']),
    });
  });
  return out;
}

/** Channel keys a scene refers to that the project does not define (reported as warnings). */
export function unboundKeys(scene, channels) {
  const known = new Set(channels.map((c) => c.key));
  const missing = new Set();
  for (const it of [...scene.objects, ...scene.links]) for (const k of Object.values(it.bind || {})) if (!known.has(k)) missing.add(k);
  return [...missing];
}

/* ---------- channels ---------- */

const SIM_FIELDS = {
  constant: ['model', 'value'],
  noise: ['model', 'base', 'amplitude'],
  sine: ['model', 'base', 'amplitude', 'periodSec'],
  tank: ['model', 'initial', 'inflow', 'leak', 'fillBy', 'fillRate', 'drainBy', 'drainRate'],
  follow: ['model', 'source', 'gain', 'offset', 'lag', 'requires', 'noise'],
  machine: ['model', 'machine', 'signal'],
};
const BIG = 1e9;

/**
 * The states in which an on/off sensor warns: { low: while off, high: while on }. A limit that stands alone names
 * its state whatever its number is. Of two, only those count that a reading can cross, so 0 and 1 is just a range.
 */
export function warnStates({ warnLow, warnHigh }) {
  const low = warnLow != null, high = warnHigh != null;
  return low && high ? { low: warnLow > 0, high: warnHigh < 1 } : { low, high };
}

export const MOST_CHANNELS = 80;
export function validateChannels(input) {
  const keys = new Set();
  const out = arr(input, 'channels', MOST_CHANNELS).map((raw, i) => {
    const w = `channels[${i}]`;
    const c = obj(raw, w, ['key', 'label', 'kind', 'type', 'unit', 'min', 'max', 'step', 'precision', 'widget', 'warnLow', 'warnHigh', 'warnAfterSec', 'group', 'initial', 'labels', 'sim']);
    const key = ident(c.key, `${w}.key`, KEY_RX);
    if (keys.has(key)) fail(`${w}.key`, `"${key}" is used twice`);
    if (key in {}) fail(`${w}.key`, 'this name is reserved');
    keys.add(key);
    const kind = oneOf(c.kind, `${w}.kind`, ['sensor', 'actuator']);
    const type = oneOf(c.type, `${w}.type`, ['number', 'boolean'], 'number');
    const min = type === 'boolean' ? 0 : num(c.min, `${w}.min`, -BIG, BIG, 0);
    const max = type === 'boolean' ? 1 : num(c.max, `${w}.max`, -BIG, BIG, 100);
    if (max <= min) fail(`${w}.max`, 'must be greater than min');
    const ch = {
      key,
      label: nameText(c.label, `${w}.label`, 60, key),
      kind,
      type,
      unit: type === 'boolean' ? '' : nameText(c.unit, `${w}.unit`, 12, ''),
      min,
      max,
      step: type === 'boolean' ? 1 : num(c.step, `${w}.step`, 1e-6, BIG, kind === 'actuator' ? (max - min) / 100 : 1),
      precision: Math.round(num(c.precision, `${w}.precision`, 0, 4, 1)),
      widget: oneOf(c.widget, `${w}.widget`, ['stat', 'gauge', 'level', 'toggle', 'slider'], type === 'boolean' ? (kind === 'actuator' ? 'toggle' : 'stat') : kind === 'actuator' ? 'slider' : 'stat'),
      group: nameText(c.group, `${w}.group`, 40, kind === 'actuator' ? 'Controls' : 'Sensors'),
    };
    if (c.warnLow != null) ch.warnLow = num(c.warnLow, `${w}.warnLow`, -BIG, BIG);
    if (c.warnHigh != null) ch.warnHigh = num(c.warnHigh, `${w}.warnHigh`, -BIG, BIG);
    // On or off: one half lies between them, so a limit there means "while it is on" or "while it is off",
    // also for a version of the hub that knows nothing more about it.
    if (kind === 'sensor' && type === 'boolean') {
      const { low, high } = warnStates(ch);
      for (const [k, warns] of [['warnLow', low], ['warnHigh', high]]) if (warns) ch[k] = 0.5; else delete ch[k];
    }
    if (c.warnAfterSec != null) {
      if (kind !== 'sensor' || type !== 'boolean') fail(`${w}.warnAfterSec`, 'is for on/off sensors');
      if (ch.warnLow === undefined && ch.warnHigh === undefined) fail(`${w}.warnAfterSec`, 'needs warnHigh (warn while it is on) or warnLow (warn while it is off)');
      ch.warnAfterSec = Math.round(num(c.warnAfterSec, `${w}.warnAfterSec`, 10, 86400));
    }
    if (c.labels != null) {
      if (kind !== 'sensor' || (type !== 'boolean' && min !== 0)) fail(`${w}.labels`, 'are for on/off sensors and for number sensors that start at 0');
      ch.labels = arr(c.labels, `${w}.labels`, 100, 2).map((l, j) => nameText(l, `${w}.labels[${j}]`, 60));
      if (type === 'boolean' && ch.labels.length !== 2) fail(`${w}.labels`, 'must be two names, for off and on');
      if (type !== 'boolean' && max !== ch.labels.length - 1) fail(`${w}.max`, 'must be the number of labels minus 1');
      Object.assign(ch, { step: 1, precision: 0, unit: '' });
    }
    if (c.initial != null) ch.initial = type === 'boolean' ? (c.initial ? 1 : 0) : num(c.initial, `${w}.initial`, min, max);
    if (c.sim != null) {
      if (kind === 'actuator') fail(`${w}.sim`, 'actuators hold their commanded value; use "initial" instead');
      const model = oneOf(c.sim?.model, `${w}.sim.model`, Object.keys(SIM_FIELDS));
      const s = obj(c.sim, `${w}.sim`, SIM_FIELDS[model]);
      const sim = { model };
      for (const f of SIM_FIELDS[model]) {
        if (f === 'model' || s[f] == null) continue;
        if (['fillBy', 'drainBy', 'source', 'requires'].includes(f)) sim[f] = ident(s[f], `${w}.sim.${f}`, KEY_RX);
        else if (f === 'machine') sim[f] = oneOf(s[f], `${w}.sim.machine`, Object.keys(MACHINES));
        else if (f === 'signal') sim[f] = ident(s[f], `${w}.sim.signal`, KEY_RX);
        else if (f === 'periodSec') sim[f] = num(s[f], `${w}.sim.${f}`, 5, 604800);
        else if (f === 'lag') sim[f] = num(s[f], `${w}.sim.${f}`, 0, 3600);
        else sim[f] = num(s[f], `${w}.sim.${f}`, -BIG, BIG);
      }
      if (model === 'follow' && !sim.source) fail(`${w}.sim.source`, 'is required');
      if (model === 'machine' && !MACHINES[sim.machine]?.has(sim.signal)) fail(`${w}.sim`, 'needs "machine" and the name of one of its signals as "signal"');
      ch.sim = sim;
    }
    return ch;
  });
  for (const [i, c] of out.entries()) {
    for (const f of ['fillBy', 'drainBy', 'source', 'requires']) {
      if (c.sim?.[f] && !keys.has(c.sim[f])) fail(`channels[${i}].sim.${f}`, `no channel called "${c.sim[f]}"`);
    }
  }
  return out;
}

/* ---------- build guide ---------- */

export const STEP_KINDS = ['plan', 'safety', 'parts', 'build', 'wiring', 'firmware', 'connect', 'test'];

export function validateGuide(input, previous) {
  const g = obj(input, 'guide', ['title', 'summary', 'steps']);
  const ids = new Set();
  const done = new Map((previous?.steps || []).map((s) => [s.id, s.done]));
  return {
    title: text(g.title, 'guide.title', 100, 'Build guide'),
    summary: text(g.summary, 'guide.summary', 800, ''),
    steps: arr(g.steps, 'guide.steps', 60).map((raw, i) => {
      const w = `guide.steps[${i}]`;
      const s = obj(raw, w, ['id', 'title', 'kind', 'body', 'warning', 'parts', 'done']);
      const id = ident(s.id, `${w}.id`);
      if (ids.has(id)) fail(`${w}.id`, `"${id}" is used twice`);
      ids.add(id);
      return prune({
        id,
        title: text(s.title, `${w}.title`, 120),
        kind: oneOf(s.kind, `${w}.kind`, STEP_KINDS, 'build'),
        body: text(s.body, `${w}.body`, 3000, ''),
        warning: text(s.warning, `${w}.warning`, 500, '') || undefined,
        parts: s.parts == null ? undefined : arr(s.parts, `${w}.parts`, 40).map((rp, j) => {
          const p = obj(rp, `${w}.parts[${j}]`, ['name', 'qty', 'note', 'approxCost']);
          return prune({
            name: text(p.name, `${w}.parts[${j}].name`, 100),
            qty: text(typeof p.qty === 'number' ? String(p.qty) : p.qty, `${w}.parts[${j}].qty`, 16, '1'),
            note: text(p.note, `${w}.parts[${j}].note`, 200, '') || undefined,
            approxCost: p.approxCost == null ? undefined : num(p.approxCost, `${w}.parts[${j}].approxCost`, 0, 1e7),
          });
        }),
        // Progress belongs to the owner: an agent cannot tick steps off, and re-sending a guide keeps what was done.
        done: done.get(id) === true,
      });
    }),
  };
}

/* ---------- the guide an AI agent reads before designing ---------- */

export const DESIGN_GUIDE = `# Enriched Gravity — design guide for AI agents

You are helping the owner of a self-hosted Enriched Gravity instance design, simulate and build an
automated system (anything from one valve on a tank, through a complete machine, to an off-grid home). Design for the
purpose the owner gives you, and do not assume one.
You shape a project with set_channels, set_scene and set_build_guide. create_project makes a new, empty one, when the owner
asks for it. Everything you send is validated declarative JSON: the app draws it with its own renderer. You cannot send code, HTML, scripts, URLs to load, or images.

Work in this order: get_project -> (talk with the owner) -> set_channels -> set_scene -> set_build_guide.
Each call replaces the whole document, so always send the complete version. set_channels also needs the revision that
get_project gave you with the channels. If somebody changed the project since, it is refused: read it again first.

## Principles the owner cares about
- Open hardware and right to repair: prefer ESP32 / Raspberry Pi class controllers, standard fittings,
  screw terminals, parts available from more than one supplier. Name generic part types, not one vendor.
- Energy efficiency: size pumps, lights and fans to the need; say what each load draws.
- Safety first: mains voltage work needs a qualified person. Keep water away from electrics, design
  actuators to fail safe (valves closed, pumps off), include manual overrides.
- Respect project.settings (budget, skill level, controller, power, units) and project.brief.
- A setting or a scale that says "not decided" was not chosen by the owner. Don't guess it: ask, if it matters
  for the design. The owner can record the answer on the Settings tab of the project.

## 1. Channels (set_channels) — the live signals
One entry per sensor reading or controllable output. Fields:
  key        lower_snake_case, unique (e.g. "tank_level")
  label      short human name
  kind       "sensor" | "actuator"
  type       "number" (default) | "boolean"
  unit       e.g. "%", "°C", "L/min", "W", "pH", "mS/cm"
  min, max   expected range (also the hard limits for actuator commands). "Off" is the value in it closest to 0. Once a controller
             has been connected, a design keeps the "off" of every actuator: a range without it is refused
  step       actuator increment
  precision  decimals to show (0-4)
  widget     "stat" | "gauge" | "level" | "toggle" | "slider"
  group      dashboard section name
  warnLow, warnHigh   optional alert thresholds. For an on/off sensor, "warnHigh": 0.5 warns the owner while it is on (a leak, an
             open door), and "warnLow": 0.5 while it is off (e.g. a power or "ready" contact). Set the one that means trouble
  warnAfterSec   on/off sensors with a threshold: how long without a break it must be in that state first, 10 to 86400.
             Leave it out for a leak, which then warns after about 10 seconds; e.g. 600 for a door that may stand open for a while
  labels     for a number sensor that stands for a state: names for 0, 1, 2, ... (min 0, max = names - 1);
             for an on/off sensor: two names, such as ["Closed", "Open"]
  initial    starting value (actuators)
  sim        optional simulation model for sensors, so the twin runs before hardware exists:
    {"model":"constant","value":n}
    {"model":"noise","base":n,"amplitude":n}                     slow random wander around base
    {"model":"sine","base":n,"amplitude":n,"periodSec":n}        e.g. day/night cycles
    {"model":"tank","initial":n,"inflow":n,"leak":n,"fillBy":key,"fillRate":n,"drainBy":key,"drainRate":n}
        integrates a level: rates are units per second when the source channel is at its max / on
    {"model":"follow","source":key,"gain":n,"offset":n,"lag":seconds,"requires":key,"noise":n}
        value = offset + gain * source, smoothed; drops to offset while "requires" is empty/off
Up to 80 channels; on live hardware the last 10 places are for the owner, so leave some free.

## 2. Scene (set_scene) — the digital twin
Coordinates are metres, right-handed, Y is up, the floor is y = 0.
{
  "version": 1, "title": "...", "view": "3d" | "2d", "notes": "...",
  "camera": {"azimuth": deg, "elevation": deg, "distance": m, "target": [x,y,z]},   (optional: auto-fit)
  "ground": {"size": m, "grid": true},
  "objects": [ {
      "id": "tank1", "type": "...", "label": "...", "info": "one or two sentences shown when selected",
      "position": [x, y, z],     the BOTTOM-CENTRE of the object
      "size": [width(x), height(y), depth(z)],
      "rotation": yawDegrees | [rx, ry, rz],
      "color": "#rrggbb", "opacity": 0.03-1,
      "bind": {"level": key, "state": key, "value": key},
      "props": {"tilt": deg, "plants": bool, "throw": m, "shelves": n}
  } ],
  "links": [ {"id": "p1", "type": "pipe" | "wire" | "duct", "label": "...",
              "path": [[x,y,z], [x,y,z], ...], "radius": m, "color": "#rrggbb", "bind": {"flow": key}} ]
}
Object types and how bindings animate them:
  box, cylinder, sphere   plain solids for anything without a dedicated type (furniture, walls, tables)
  frame        open beam structure (racks, stands, rooms). With "opacity" it gets glass-like walls. props.shelves adds shelves.
  tank         vertical cylindrical vessel; bind.level fills it
  reservoir    rectangular vessel; bind.level fills it
  valve        inline valve (flow axis = local X); bind.state (0-100 % or boolean) turns the handle
  pump         bind.state lights it while running
  grow_tray    shallow tray filled with soil; send props.plants=false unless it holds plants
  grow_light   any light panel; glows with bind.state (boolean or 0-100 %); props.throw = light cone length
  solar_panel  props.tilt in degrees; bind.state = power channel makes it glow with output
  battery      bind.level = state of charge
  sensor       small probe; bind.value shows its reading in the label
  controller   electronics enclosure
  fan          bind.state spins it (flow axis = local Z)
  model        a part of a detailed model that ships with the app, such as the Nutrient Dosing Machine; keep these
               objects as they are (props.model, props.part, position, size) and change only label, info and bind
Links follow their path points; bind.flow animates flow while that channel is above zero / on.
"style": "flow" draws only the moving flow, for tubes that a detailed model already shows.
Limits: 300 objects, 300 links, 40 points per path. Keep ids stable between revisions.
Every id (objects, links, guide steps) is lowercase: a-z, 0-9, "_" or "-", starting with a letter or digit, max 40, unique.
Model real proportions. Place objects so they rest on something (y = height of what is underneath).
For detailed twins, compose larger things from several objects rather than one big box.

## 3. Build guide (set_build_guide) — the owner's step-by-step path to working hardware
{"title": "...", "summary": "...", "steps": [ {
    "id": "wire-valve", "title": "...",
    "kind": "plan" | "safety" | "parts" | "build" | "wiring" | "firmware" | "connect" | "test",
    "body": "plain text; use short numbered lines", "warning": "optional safety note",
    "parts": [{"name": "...", "qty": "2", "note": "...", "approxCost": 12.5}] } ]}
Plain text only (no markdown tables, no HTML). The owner ticks steps off; you cannot.
Always include: a parts list with rough costs, a safety step, a "connect" step that names the way
from section 4 that fits the equipment, and a "test" step that checks every channel against the live dashboard.

## 4. Connecting equipment (for your "connect" step)
Everything starts on the project's Hardware tab, which shows the steps for each way. Choose the simplest one that fits, and
don't write a program where one of these does the work:
  Wi-Fi plugs and sensors (Shelly, Tasmota and similar), Home Assistant, MQTT devices (also Zigbee through Zigbee2MQTT), and
  solar inverters, batteries and power meters over Modbus, ESPHome devices with web_server, common sensors wired to a Raspberry Pi (1-Wire and I2C), any device in the same home with a web address that answers in JSON: the ready-made program hardware/home.py runs on a computer in the
  same home (also a Raspberry Pi), finds what is there, and the owner picks the readings in the app. No code is needed.
  Equipment and services that can send a web request by themselves: the app makes a secret address, and the owner picks the readings.
  A small board (ESP32 and similar): one command on a computer with a USB cable sets it up with MicroPython and its sensors.
  For this way the hub needs a public HTTPS address. Drivers were tested with simulated devices only, so plan a careful first test.
  A Raspberry Pi or a computer with sensors of its own, or anything else that runs Python: hardware/eg_node.py, below.
hardware/README.md in the repository describes each way, hardware/DEVICES.md the sensors and drivers.
You can't connect anything yourself: keys, codes and secret addresses are made by the owner, in the app.

The protocol, for a controller that needs its own program:
Controllers never accept inbound connections. A node POSTs readings to
{origin}/api/node/v1/sync every few seconds over HTTPS, signs each request with its node key
(HMAC-SHA256), and receives any pending actuator commands in the reply. hardware/README.md in the
repository documents the protocol; hardware/eg_node.py is a dependency-free reference client.
Node keys are created by the owner in the Hardware tab. Never ask the owner to paste a key into chat.

## 5. Reading and control
All times in answers are in the time_zone that stands beside them; now is the present.
get_telemetry returns the latest values, with their age, and the history of one channel. get_alerts says what is wrong right now.
get_automation has the schedules, rules, limits and the emergency stop, and what controls each output: look there before you say why
an output runs or doesn't. get_dosing has the dosing plan and its log. Schedules, rules and dosing run in Simulation only, and only the
owner can start them, on the Automation and Dosing tabs. propose_automation suggests a schedule or rule: it waits on the Automation
tab until the owner has opened, checked and saved it, so tell the owner about it. Limits and dosing plans can't be suggested. If several channels have the same name, same_names in get_project says
how the app tells them apart; keep their labels as they are. The owner can go back to before your changes, under Design changes on the Settings tab.
send_command exists only
when the owner granted this connection the "control" permission AND enabled AI control for the
project; values outside a channel's min/max are refused. Ask before actuating anything.
While AI control is on, or the project uses live hardware, set_channels must keep every actuator with the same key, label, type,
unit, min, max, step and precision (send them all, as get_project gives them). To change one, ask the owner to do it, or to switch to Simulation with AI control off first.
On live hardware the same goes for sensors: add new ones, with their warnings, but send every sensor that is there exactly as
get_project gives it. Only the owner can change or remove one, in the app. In a project with the model of a machine, no channel can be added or changed.
`;
