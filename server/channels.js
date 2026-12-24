// SPDX-License-Identifier: AGPL-3.0-or-later
// A sensor or output that the owner adds by hand, without an AI connection and without JSON. Only a
// signed-in browser gets here. A design replaces the whole list of channels; this adds one to the
// list as it is now, so two open pages or an AI at work cannot overwrite each other.
import { col, db, audit } from './store.js';
import * as S from './security.js';
import { HttpError } from './security.js';
import { Invalid, validateChannels } from './schema.js';
import { checkDesign, remembersOutput, saveDesign } from './automation.js';
import { restValue } from './limits.js';
import { arrivals, broadcast, commandWaits } from './telemetry.js';
import { view } from './projects.js';

const FIELDS = ['key', 'label', 'kind', 'type', 'unit', 'min', 'max', 'step', 'group', 'warnLow', 'warnHigh', 'usual'];
const known = db.prepare(`SELECT EXISTS (SELECT 1 FROM samples WHERE project = :p AND channel = :k) OR EXISTS (SELECT 1 FROM hourly WHERE project = :p AND channel = :k)
  OR EXISTS (SELECT 1 FROM automation_log WHERE project = :p AND output = :k) OR EXISTS (SELECT 1 FROM alerts WHERE project = :p AND subject = :k) AS n`);

const refuse = (status, code, message) => { throw new HttpError(status, code, message); };
/** Decimals that show a step of this size. */
const decimals = (step) => [0, 1, 2, 3].find((n) => Math.abs(Number(step.toFixed(n)) - step) < 1e-9) ?? 4;

/** The machine's own list says what it has; a sensor made up beside it would not exist there. */
export const fromMachine = (p) => p.scene.objects.some((o) => o.type === 'model') || p.channels.some((c) => c.sim?.model === 'machine');

/** What the form asks for, as a channel of a design. */
function channelFrom(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) refuse(400, 'bad_channel', 'Say what to add.');
  const odd = Object.keys(input).find((k) => !FIELDS.includes(k));
  if (odd) refuse(400, 'bad_channel', `"${odd.slice(0, 40)}" cannot be set here.`);
  const { usual, ...c } = input;
  if (!S.cleanText(c.label, 60, '')) refuse(400, 'bad_channel', 'Give it a name.');
  if (typeof c.key !== 'string' || !/^[a-z][a-z0-9_]{0,39}$/.test(c.key)) refuse(400, 'bad_channel', 'The key begins with a small letter and has only a to z, 0 to 9 and _, up to 40 in all.');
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
      if (c.warnLow != null || c.warnHigh != null) refuse(400, 'bad_channel', 'An on/off sensor has no warnings.');
      if (usual != null && ![0, 1, true, false].includes(usual)) refuse(400, 'bad_channel', 'The usual value is on or off.');
      c.sim = { model: 'constant', value: usual ? 1 : 0 };
    } else {
      const base = usual ?? (min + max) / 2;
      if (typeof base !== 'number' || !(base >= min && base <= max)) refuse(400, 'bad_channel', `The usual value has to be from ${min} to ${max}.`);
      for (const w of [made.warnLow, made.warnHigh]) if (w !== undefined && (w < min || w > max)) refuse(400, 'bad_channel', `A warning has to be from ${min} to ${max}.`);
      if (made.warnLow >= made.warnHigh) refuse(400, 'bad_channel', '"Warn below" has to be lower than "Warn above".');
      c.precision = max - min <= 5 ? 2 : max - min <= 200 ? 1 : 0;
      c.widget = 'gauge';
      c.sim = { model: 'noise', base, amplitude: (max - min) * 0.02 };
    }
    return validateChannels([c])[0];
  } catch (e) {
    if (e instanceof Invalid) refuse(400, 'bad_channel', e.message.replace(/^channels\[0\]\.?/, ''));
    throw e;
  }
}

export const keyInUse = (p, key) => p.channels.some((c) => c.key === key);
/** Equipment whose reading once went to a sensor with this key would go on into the new one. */
const fedByLink = (p, key) => col.links.all().some((l) => l.projectId === p.id && l.fields.some((f) => f.channel === key));
/** Whether an earlier sensor or output had this key: its readings, also one that is not in the history, its running time, its "off" and one that still waits stay its own. */
export const keyUsedOnce = (p, key) => !!known.get({ p: p.id, k: key }).n || remembersOutput(p, key) || commandWaits(p.id, key) || fedByLink(p, key) || Object.hasOwn(arrivals(p.id), key);

/** Adds these to the project, in a transaction together with what `more` writes. */
export function addChannels(p, added, ip, more) {
  if (p.channels.length + added.length > 80) refuse(409, 'too_many_channels', 'A project holds up to 80 sensors and outputs.');
  let channels;
  try {
    channels = validateChannels([...p.channels, ...added]);
  } catch (e) {
    if (e instanceof Invalid) refuse(400, 'invalid_design', e.message.replace(/^channels\[\d+\]\.?/, ''));
    throw e;
  }
  const offs = checkDesign(p, channels, 'owner');
  saveDesign(p, offs, () => {
    col.projects.update(p.id, { channels, revision: p.revision + 1, updated: S.now() });
    audit('owner', 'design_updated', `${p.name}: ${added.map((c) => `${c.kind === 'sensor' ? 'sensor' : 'output'} "${c.label}" (${c.key})`).join(', ')} added`, ip);
    more?.();
  });
  // The simulator goes on as it is, and gives the new ones their first value by itself.
  broadcast(p.id, 'design', { revision: p.revision, by: 'owner' });
}

export function registerChannels(route) {
  route('POST', '/api/projects/:id/channels', { auth: 'session' }, (ctx) => {
    const p = col.projects.get(ctx.params.id);
    if (!p) throw new HttpError(404, 'not_found');
    if (fromMachine(p)) refuse(409, 'from_machine', 'The sensors and outputs of this project come from the machine itself, so none can be added here.');
    const { revision, channel } = ctx.body;
    if (revision !== p.revision) refuse(409, 'design_changed', 'The project was changed meanwhile, in another window or by an AI. Look at it again, then add this once more.');
    const c = channelFrom(channel);
    if (keyInUse(p, c.key)) refuse(409, 'key_used', `The key "${c.key}" is in use already. Choose another one.`);
    if (keyUsedOnce(p, c.key)) refuse(409, 'key_used', `The key "${c.key}" belonged to an earlier sensor or output, and its history is kept. Choose another one.`);
    addChannels(p, [c], ctx.ip);
    return { project: view(p), key: c.key };
  });
}
