// SPDX-License-Identifier: AGPL-3.0-or-later
// Sensors and outputs that the owner adds, changes or removes by hand, without an AI connection and
// without JSON. Only a signed-in browser gets here. A design replaces the whole list of channels; this
// changes one in the list as it is now, so two open pages or an AI at work cannot overwrite each other.
import { col, db, audit } from './store.js';
import * as S from './security.js';
import { HttpError } from './security.js';
import { Invalid, validateChannels } from './schema.js';
import { checkDesign, hasLimits, offWouldMove, programsWith, remembersOutput, saveDesign, whyNotOff } from './automation.js';
import { keepBefore, nextRevision } from './design-history.js';
import { inPlan } from './dosing-hub.js';
import { restValue } from './limits.js';
import { arrivals, broadcast, commandWaits, forgetReading, restSimulated, safeValues } from './telemetry.js';
import { saveWords } from './last-words.js';
import { seenByOwner } from './watched.js';
import { hiddenIn, view } from './projects.js';

const FIELDS = ['key', 'label', 'kind', 'type', 'labels', 'unit', 'min', 'max', 'step', 'group', 'warnLow', 'warnHigh', 'warnAfterSec', 'usual', 'widget', 'precision'];
const known = db.prepare(`SELECT EXISTS (SELECT 1 FROM samples WHERE project = :p AND channel = :k) OR EXISTS (SELECT 1 FROM hourly WHERE project = :p AND channel = :k)
  OR EXISTS (SELECT 1 FROM automation_log WHERE project = :p AND output = :k) OR EXISTS (SELECT 1 FROM alerts WHERE project = :p AND subject = :k) AS n`);

const refuse = (status, code, message) => { throw new HttpError(status, code, message); };
/** Decimals that show a step of this size. */
const decimals = (step) => [0, 1, 2, 3].find((n) => Math.abs(Number(step.toFixed(n)) - step) < 1e-9) ?? 4;

/** The machine's own list says what it has; a sensor made up beside it would not exist there. */
export const fromMachine = (p) => p.scene.objects.some((o) => o.type === 'model') || p.channels.some((c) => c.sim?.model === 'machine');

/** Names for off and on, in this order. An output keeps Off and On, so that nobody has to think about which one switches it off. */
function mayName({ kind, type }, labels) {
  if (labels != null && (kind !== 'sensor' || type !== 'boolean')) refuse(400, 'bad_channel', 'Only the states of an on/off sensor can be named here.');
  if (labels?.length && !(Array.isArray(labels) && labels.length === 2 && labels.every((l) => S.cleanText(l, 60, '')))) refuse(400, 'bad_channel', 'Name both states, off and on.');
}

/** How a number is shown. Its saved values, the downloads and the limits keep every decimal. */
function mayShow({ kind, type, labels }, { widget, precision }) {
  if (widget === undefined && precision === undefined) return;
  if (kind !== 'sensor' || type === 'boolean' || labels) refuse(400, 'bad_channel', 'Only for a sensor that measures a number can this be chosen.');
  if (widget !== undefined && !['stat', 'gauge', 'level'].includes(widget)) refuse(400, 'bad_channel', 'It can be shown as a number, a gauge or a level.');
  if (precision !== undefined && ![0, 1, 2, 3, 4].includes(precision)) refuse(400, 'bad_channel', 'It can be shown with 0 to 4 decimals.');
}

/** What the form asks for, as a channel of a design. */
function channelFrom(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) refuse(400, 'bad_channel', 'Say what to add.');
  const odd = Object.keys(input).find((k) => !FIELDS.includes(k));
  if (odd) refuse(400, 'bad_channel', `"${odd.slice(0, 40)}" cannot be set here.`);
  const { usual, ...c } = input;
  if (!S.cleanText(c.label, 60, '')) refuse(400, 'bad_channel', 'Give it a name.');
  if (typeof c.key !== 'string' || !/^[a-z][a-z0-9_]{0,39}$/.test(c.key)) refuse(400, 'bad_channel', 'The key begins with a small letter and has only a to z, 0 to 9 and _, up to 40 in all.');
  mayName(c, c.labels);
  mayShow(c, c);
  if (c.kind === 'actuator' && c.type !== 'boolean' && c.step != null && !(c.step >= 1e-6)) refuse(400, 'bad_channel', 'The step has to be at least 0.000001.');
  if (c.type !== 'boolean' && !(Number.isFinite(c.min) && Number.isFinite(c.max) && c.max > c.min)) refuse(400, 'bad_channel', 'The highest value has to be above the lowest.');
  let made;
  try {
    [made] = validateChannels([c]);
    const { type, min, max } = made;
    if (made.kind === 'actuator') {
      if (usual != null || c.warnLow != null || c.warnHigh != null) refuse(400, 'bad_channel', 'An output has no usual value and no warnings.');
      if (type === 'number') {
        if (made.step > max - min) refuse(400, 'bad_channel', 'The step is larger than the whole range.');
        c.precision = Math.max(decimals(made.step), decimals(min), decimals(max));
      }
      c.initial = restValue(made); // it starts "off", whatever its range is
    } else if (type === 'boolean') {
      if (usual != null && ![0, 1, true, false].includes(usual)) refuse(400, 'bad_channel', 'The usual value is on or off.');
      // Without a word about it, the usual state is not the one that warns.
      c.sim = { model: 'constant', value: Number(!!(usual ?? (made.warnLow !== undefined && made.warnHigh === undefined))) };
    } else {
      const base = usual ?? (min + max) / 2;
      if (typeof base !== 'number' || !(base >= min && base <= max)) refuse(400, 'bad_channel', `The usual value has to be from ${min} to ${max}.`);
      for (const w of [made.warnLow, made.warnHigh]) if (w !== undefined && (w < min || w > max)) refuse(400, 'bad_channel', `A warning has to be from ${min} to ${max}.`);
      if (made.warnLow >= made.warnHigh) refuse(400, 'bad_channel', '"Warn below" has to be lower than "Warn above".');
      c.precision ??= max - min <= 5 ? 2 : max - min <= 200 ? 1 : 0;
      c.widget ??= 'gauge';
      c.sim = { model: 'noise', base, amplitude: (max - min) * 0.02 };
    }
    return validateChannels([c])[0];
  } catch (e) {
    if (e instanceof Invalid) refuse(400, 'bad_channel', e.message.replace(/^channels\[0\]\.?/, ''));
    throw e;
  }
}

const CHANGES = ['label', 'labels', 'unit', 'min', 'max', 'step', 'group', 'warnLow', 'warnHigh', 'warnAfterSec', 'usual', 'widget', 'precision'];
const SOURCES = ['source', 'requires', 'fillBy', 'drainBy'];

/** The channel `old` with what the owner changed. Fields that are not sent stay. With null, a warning goes, and the group and the usual value are the ordinary ones again. */
function changed(old, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) refuse(400, 'bad_channel', 'Say what to change.');
  const odd = Object.keys(input).find((k) => !CHANGES.includes(k));
  if (odd) refuse(400, 'bad_channel', `"${odd.slice(0, 40)}" cannot be changed here.`);
  const { usual: asked, ...rest } = input, c = structuredClone({ ...old, ...rest }), sensor = old.kind === 'sensor';
  const usual = asked === null && sensor && old.type === 'number' && ['noise', 'constant'].includes(c.sim?.model) ? (c.min + c.max) / 2 : asked;
  if (!S.cleanText(c.label, 60, '')) refuse(400, 'bad_channel', 'Give it a name.');
  const only = (names, why) => { if (names.some((k) => input[k] != null && input[k] !== old[k])) refuse(400, 'bad_channel', why); };
  if (input.labels !== undefined) mayName(old, input.labels ?? []);
  mayShow(old, input);
  if (old.type === 'boolean') {
    if (c.labels == null) delete c.labels;
    only(['unit', 'min', 'max', 'step'], 'On or off has no range.');
    if (c.warnLow == null && c.warnHigh == null) delete c.warnAfterSec;
  }
  if (old.labels && old.type !== 'boolean') only(['unit', 'min', 'max', 'step'], 'The range of this sensor comes from the names of its states.');
  if (!sensor && ['usual', 'warnLow', 'warnHigh', 'warnAfterSec'].some((k) => input[k] != null)) refuse(400, 'bad_channel', 'An output has no usual value and no warnings.');
  if (old.type === 'number') {
    for (const k of ['min', 'max']) if (!Number.isFinite(c[k])) refuse(400, 'bad_channel', 'The highest value has to be above the lowest.');
    if (c.max <= c.min) refuse(400, 'bad_channel', 'The highest value has to be above the lowest.');
    const moved = ['min', 'max', 'step'].some((k) => c[k] !== old[k]);
    if (sensor) {
      const inside = (v) => typeof v === 'number' && v >= c.min && v <= c.max;
      if (usual != null) {
        if (c.sim && !['noise', 'constant'].includes(c.sim.model)) refuse(400, 'bad_channel', 'This sensor is simulated from others, so it has no usual value.');
        if (!inside(usual)) refuse(400, 'bad_channel', `The usual value has to be from ${c.min} to ${c.max}.`);
        c.sim = c.sim?.model === 'constant' ? { ...c.sim, value: usual } : { model: 'noise', amplitude: (c.max - c.min) * 0.02, ...c.sim, base: usual };
      } else if (moved && ['noise', 'constant'].includes(c.sim?.model) && !inside(c.sim.base ?? c.sim.value ?? c.min)) refuse(400, 'bad_channel', `Its usual value has to be from ${c.min} to ${c.max}, too.`);
      const warnings = ['warnLow', 'warnHigh'].filter((k) => c[k] != null);
      for (const k of warnings) if ((moved || input[k] != null) && !inside(c[k])) refuse(400, 'bad_channel', `A warning has to be from ${c.min} to ${c.max}.`);
      if (warnings.length === 2 && c.warnLow >= c.warnHigh) refuse(400, 'bad_channel', '"Warn below" has to be lower than "Warn above".');
    } else if (moved) {
      if (!(c.step >= 1e-6)) refuse(400, 'bad_channel', 'The step has to be at least 0.000001.');
      if (c.step > c.max - c.min) refuse(400, 'bad_channel', 'The step is larger than the whole range.');
      c.precision = Math.max(old.precision, decimals(c.step), decimals(c.min), decimals(c.max));
    }
    if (c.initial != null && !(c.initial >= c.min && c.initial <= c.max)) c.initial = sensor ? undefined : restValue(c);
  } else if (sensor && usual != null) {
    if (![0, 1, true, false].includes(usual)) refuse(400, 'bad_channel', 'The usual value is on or off.');
    if (c.sim && c.sim.model !== 'constant') refuse(400, 'bad_channel', 'This sensor is simulated from others, so it has no usual value.');
    c.sim = { model: 'constant', value: usual ? 1 : 0 };
  }
  return c;
}

/** An output with limits of its own is not removed together with them. Says how the owner gets there. */
export function mustHaveNoLimits(p, c, then = 'remove it') {
  if (c.kind !== 'actuator' || !hasLimits(p, c.key)) return;
  const rest = restValue(c), to = c.type === 'boolean' ? 'off' : rest, own = safeValues(p)[c.key] !== rest;
  refuse(409, 'design_conflict', `${c.label} has limits of its own. Open “Limits” for it on the Automation tab, delete its conditions, empty the other fields${own ? `, choose ${to} as its safe value` : ''} and save. Then switch it off, and ${then}.`);
}

const named = (c) => `${c.kind === 'sensor' ? 'sensor' : 'output'} "${c.label}" (${c.key})`;
/** The lists of changes have room for 400 characters, with the name of the project: what does not fit is counted, so that the end of the sentence is never cut off. */
function namedAll(cs) {
  const names = cs.map(named), all = names.join(', ');
  if (all.length <= 300) return all;
  let n = 0;
  for (let room = 290; n < names.length && (room -= names[n].length + 2) >= 0;) n++;
  return `${names.slice(0, n).join(', ')} and ${names.length - n} more`;
}
export const keyInUse = (p, key) => p.channels.some((c) => c.key === key);
/** Equipment whose reading once went to a sensor with this key would go on into the new one. */
const fedByLink = (p, key) => col.links.all().some((l) => l.projectId === p.id && l.fields.some((f) => f.channel === key));
/** Whether an earlier sensor or output had this key: its readings, also one that is not in the history, its running time, its "off" and one that still waits stay its own. */
export const keyUsedOnce = (p, key) => !!known.get({ p: p.id, k: key }).n || remembersOutput(p, key) || commandWaits(p.id, key) || fedByLink(p, key) || Object.hasOwn(arrivals(p.id), key);

/** Adds these to the project, in a transaction together with what `more` writes. Returns the number of the change, for "Undo". */
export function addChannels(p, added, ip, more) {
  if (p.channels.length + added.length > 80) refuse(409, 'too_many_channels', 'A project holds up to 80 sensors and outputs.');
  let channels;
  try {
    channels = validateChannels([...p.channels, ...added]);
  } catch (e) {
    if (e instanceof Invalid) refuse(400, 'invalid_design', e.message.replace(/^channels\[\d+\]\.?/, ''));
    throw e;
  }
  const what = `${namedAll(added)} added`;
  let change;
  saveDesign(p, checkDesign(p, channels, 'owner'), () => {
    change = keepBefore(p, { channels }, { ts: S.now(), how: 'hand', what });
    col.projects.update(p.id, { channels, watched: seenByOwner(p, channels), revision: nextRevision(p), updated: S.now() });
    audit('owner', 'design_updated', `${p.name}: ${what}`, ip);
    more?.();
  });
  // The simulator goes on as it is, and gives the new ones their first value by itself.
  broadcast(p.id, 'design', { revision: p.revision, by: 'owner' });
  return change;
}

export function registerChannels(route) {
  /** The project and one of its channels, if the page showed the design as it is now. */
  const find = (ctx) => {
    const p = col.projects.get(ctx.params.id), old = p?.channels.find((c) => c.key === ctx.params.key);
    if (!p) throw new HttpError(404, 'not_found');
    if (fromMachine(p)) refuse(409, 'from_machine', 'The sensors and outputs of this project come from the machine itself, so they cannot be changed here.');
    if (ctx.body.revision !== p.revision) refuse(409, 'design_changed', 'The project was changed meanwhile, in another window or by an AI. Look at it again, then try once more.');
    if (!old) refuse(404, 'unknown_channel', 'It is not in this project any more.');
    return { p, old };
  };
  const planned = (c) => `${c.label} is used by the dosing plan. Change or delete the plan on the Dosing tab first.`;
  const mustBeOff = (p, c) => {
    const why = c.kind === 'actuator' && whyNotOff(p, c);
    if (why) refuse(409, 'output_not_off', why);
  };
  const save = (p, channels, detail, ip) => {
    let change;
    saveDesign(p, checkDesign(p, channels, 'owner'), () => {
      change = keepBefore(p, { channels }, { ts: S.now(), how: 'hand', what: detail });
      col.projects.update(p.id, { channels, watched: seenByOwner(p, channels), revision: nextRevision(p), updated: S.now() });
      audit('owner', 'design_updated', `${p.name}: ${detail}`, ip);
    });
    saveWords(p);
    broadcast(p.id, 'design', { revision: p.revision, by: 'owner' });
    return change;
  };

  route('PATCH', '/api/projects/:id/channels/:key', { auth: 'session' }, (ctx) => {
    const { p, old } = find(ctx), draft = changed(old, ctx.body.channel);
    let channels;
    try {
      channels = validateChannels(p.channels.map((c) => (c === old ? draft : c)));
    } catch (e) {
      if (e instanceof Invalid) refuse(400, 'bad_channel', e.message.replace(/^channels\[\d+\]\.?/, ''));
      throw e;
    }
    const c = channels.find((x) => x.key === old.key);
    if (inPlan(p, old.key) && ['unit', 'min', 'max'].some((k) => c[k] !== old[k])) refuse(409, 'channel_used', planned(old));
    const range = c.kind === 'actuator' && ['min', 'max', 'step'].some((k) => c[k] !== old[k]);
    if (range) mustBeOff(p, old);
    const moves = range && offWouldMove(p, old, c);
    if (moves) refuse(409, 'off_would_move', moves);
    const change = save(p, channels, `${named(c)} changed`, ctx.ip);
    if (range && p.sim?.enabled) restSimulated(p, c);
    return { project: view(p), change };
  });

  /** The order and the groups of the dashboard, and what is hidden on it. Hiding is only about the dashboard: nothing else in the hub looks at it. */
  route('POST', '/api/projects/:id/arrange', { auth: 'session' }, (ctx) => {
    const p = col.projects.get(ctx.params.id), { revision, order, hidden } = ctx.body;
    if (!p) throw new HttpError(404, 'not_found');
    if (fromMachine(p)) refuse(409, 'from_machine', 'The sensors and outputs of this project come from the machine itself, so they cannot be arranged here.');
    if (revision !== p.revision) refuse(409, 'design_changed', 'The project was changed meanwhile, in another window or by an AI. Close this, look at it again, then arrange it once more.');
    const was = new Map(p.channels.map((c) => [c.key, c])), before = new Set(hiddenIn(p));
    if (!Array.isArray(order) || order.length !== was.size || new Set(order.map((x) => x?.key)).size !== was.size || !order.every((x) => was.has(x?.key) && S.cleanText(x.group, 40, ''))) refuse(400, 'bad_order', 'Name each sensor and output once, with its group.');
    if (!Array.isArray(hidden) || hidden.length > was.size || !hidden.every((key) => was.has(key))) refuse(400, 'bad_order', 'Only what is in the project can be hidden.');
    const away = [...new Set(hidden)];
    for (const key of away) if (!before.has(key)) mustBeOff(p, was.get(key));
    let channels;
    try {
      channels = validateChannels(order.map(({ key, group }) => (was.get(key).group === group ? was.get(key) : { ...was.get(key), group })));
    } catch (e) {
      if (e instanceof Invalid) refuse(400, 'bad_order', e.message.replace(/^channels\[\d+\]\.?/, ''));
      throw e;
    }
    const moved = channels.some((c, i) => c.key !== p.channels[i].key || c.group !== p.channels[i].group), other = away.length !== before.size || away.some((key) => !before.has(key));
    const change = moved ? save(p, channels, 'dashboard arranged', ctx.ip) : undefined; // first, because it can refuse
    if (other) {
      col.projects.update(p.id, { hidden: away });
      audit('owner', 'dashboard_hidden', `${p.name}: ${away.length} hidden on the dashboard`, ctx.ip);
    }
    if (other && !moved) broadcast(p.id, 'design', { revision: p.revision, by: 'owner' });
    return { project: view(p), change };
  });

  route('POST', '/api/projects/:id/channels/:key/remove', { auth: 'session' }, (ctx) => {
    const { p, old } = find(ctx);
    mustBeOff(p, old);
    if (inPlan(p, old.key)) refuse(409, 'channel_used', planned(old));
    const used = programsWith(p, old.key);
    if (used.length) refuse(409, 'channel_used', `${old.label} is used on the Automation tab, by: ${used.join(', ')}. Change or delete that first.`);
    mustHaveNoLimits(p, old);
    const from = p.channels.filter((c) => SOURCES.some((f) => c.sim?.[f] === old.key)).map((c) => c.label);
    if (from.length) refuse(409, 'channel_used', `In Simulation, these are worked out from ${old.label}: ${from.join(', ')}. Remove them first, or ask your AI to change them.`);
    const channels = p.channels.filter((c) => c !== old);
    const change = save(p, channels, `${named(old)} removed`, ctx.ip);
    forgetReading(p.id, old.key);
    return { project: view(p), change };
  });

  route('POST', '/api/projects/:id/channels', { auth: 'session' }, (ctx) => {
    const p = col.projects.get(ctx.params.id);
    if (!p) throw new HttpError(404, 'not_found');
    if (fromMachine(p)) refuse(409, 'from_machine', 'The sensors and outputs of this project come from the machine itself, so none can be added here.');
    const { revision, channel } = ctx.body;
    if (revision !== p.revision) refuse(409, 'design_changed', 'The project was changed meanwhile, in another window or by an AI. Look at it again, then add this once more.');
    const c = channelFrom(channel);
    if (keyInUse(p, c.key)) refuse(409, 'key_used', `The key "${c.key}" is in use already. Choose another one.`);
    if (keyUsedOnce(p, c.key)) refuse(409, 'key_used', `The key "${c.key}" belonged to an earlier sensor or output, and its history is kept. Choose another one.`);
    const change = addChannels(p, [c], ctx.ip);
    return { project: view(p), key: c.key, change };
  });
}
