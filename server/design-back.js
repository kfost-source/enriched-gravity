// SPDX-License-Identifier: AGPL-3.0-or-later
// Going back to an earlier design: the last design changes, and "Undo". Only for the owner in a signed-in browser.
// It follows the same rules as a change by hand, for every sensor and output it touches, and changes all or nothing.
// Limits, schedules, safe values, dosing, controllers, readings and the emergency stop stay as they are now.
import { col, audit } from './store.js';
import * as S from './security.js';
import { HttpError } from './security.js';
import { Invalid, validateChannels, validateGuide, validateScene } from './schema.js';
import { checkDesign, offWouldMove, programsWith, saveDesign, whyNotOff } from './automation.js';
import { fromMachine, mustHaveNoLimits } from './channels.js';
import { before, changesOf, keepBefore, nextRevision, wasOther } from './design-history.js';
import { inPlan } from './dosing-hub.js';
import { sensorIsBack } from './alerts.js';
import { view } from './projects.js';
import { safeOf } from './limits.js';
import { broadcast, commandWaits, firstWords, forgetReading, noPressBefore, recall, restSimulated, runWaits, safeValues, stillRuns } from './telemetry.js';
import { saveWords } from './last-words.js';
import { differences, seenByOwner, unlikeKnown } from './watched.js';

const refuse = (status, code, message) => { throw new HttpError(status, code, message); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const differ = (a, b, keys) => keys.some((k) => a[k] !== b[k]);
const isOutput = (c) => c.kind === 'actuator';

/** What going back would do, or an error that says why it cannot be done now. Changes nothing. */
function plan(p, id) {
  const machine = 'The sensors and outputs of this project come from the machine itself, so there is no way back to an earlier design.';
  if (fromMachine(p)) refuse(409, 'from_machine', machine);
  const then = before(p, id);
  if (!then) refuse(404, 'change_gone', 'This state is not kept any more.');
  let channels, scene, guide;
  try {
    channels = validateChannels(then.channels);
    scene = validateScene(then.scene);
    // The ticks are the owner's own progress: they stay as they are now, and a step that comes back has its last one.
    guide = validateGuide(then.guide, { steps: [...then.steps, ...p.guide.steps] });
  } catch (e) {
    if (e instanceof Invalid) refuse(409, 'invalid_design', `This earlier design does not pass today's checks: ${e.message}`);
    throw e;
  }
  if (fromMachine({ scene, channels })) refuse(409, 'from_machine', 'The sensors and outputs of that design came from a machine itself, so there is no way back to it.');

  const now = new Map(p.channels.map((c) => [c.key, c])), next = new Map(channels.map((c) => [c.key, c]));
  const added = [], changed = [], removed = [], rest = [];
  // Asked first, because it knows what "off" will be. The more helpful reasons below are said before its own.
  let checked, conflict;
  try {
    checked = checkDesign(p, channels, 'owner');
  } catch (e) {
    conflict = e;
  }
  const offs = safeValues({ ...p, channels }), offOf = (c) => (checked?.offs ? safeOf({ limits: checked.offs.limits }, c) : offs[c.key]);
  const connected = col.nodes.all().some((n) => n.projectId === p.id && n.lastSeen);
  const mustBeOff = (c) => {
    const why = isOutput(c) && whyNotOff(p, c);
    if (why) refuse(409, 'output_not_off', why);
  };
  for (const c of channels) {
    const old = now.get(c.key);
    if ((old && (old.kind !== c.kind || old.type !== c.type)) || wasOther(then.fresh.get(c.key), c)) {
      refuse(409, 'key_used', `The key "${c.key}" of ${c.label} has stood for something else since then, and its history is kept. The two cannot be mixed.`);
    }
    // What an output starts with in Simulation would switch it at the next start of the hub, so an earlier design does not
    // bring back a start that is not "off". One that is in the design now keeps what it has, if that fits.
    if (isOutput(c) && c.initial !== offOf(c) && !(old && same([old.initial, old.sim], [c.initial, c.sim]))) c.initial = old?.initial >= c.min && old.initial <= c.max ? old.initial : offOf(c);
    if (!old) {
      if (isOutput(c) && stillRuns(p, c.key)) refuse(409, 'output_not_off', `A controller has not said yet that the real ${c.label} is off. The hub keeps telling it, so try again in a moment. If the controller no longer exists, delete it on the Hardware tab.`);
      // Without a controller that was ever connected, nobody will answer an "off". Anything else has to have expired first.
      if (connected ? commandWaits(p.id, c.key) : runWaits(p.id, c.key)) refuse(409, 'output_not_off', `A command for ${c.label} from before it was removed still waits for its controller. Try again in a moment. If the controller no longer exists, delete it on the Hardware tab.`);
      added.push(c);
      if (isOutput(c)) rest.push(c);
      continue;
    }
    if (same(old, c)) continue;
    changed.push(c);
    if (inPlan(p, c.key) && differ(old, c, ['unit', 'min', 'max'])) refuse(409, 'channel_used', `${old.label} is used by the dosing plan. Change or delete the plan on the Dosing tab first.`);
    if (!isOutput(c) || !differ(old, c, ['min', 'max', 'step'])) continue;
    mustBeOff(old);
    const moves = offWouldMove(p, old, c);
    if (moves) refuse(409, 'off_would_move', moves);
    rest.push(c);
  }
  for (const c of p.channels) {
    if (next.has(c.key)) continue;
    mustBeOff(c);
    if (inPlan(p, c.key)) refuse(409, 'channel_used', `${c.label} is used by the dosing plan. Change or delete the plan on the Dosing tab first.`);
    const used = programsWith(p, c.key);
    if (used.length) refuse(409, 'channel_used', `${c.label} is used on the Automation tab, by: ${used.join(', ')}. Change or delete that first.`);
    mustHaveNoLimits(p, c, 'try again');
    removed.push(c);
  }
  if (conflict) throw conflict;
  return { said: then.how === 'back' ? 'Undid going back' : `Went back to before: ${then.what}`, what: then.what, channels, scene, guide, added, changed, removed, rest, checked };
}

export function registerDesignBack(route) {
  const get = (ctx) => col.projects.get(ctx.params.id) ?? refuse(404, 'not_found');
  const idOf = (ctx) => (/^\d{1,15}$/.test(ctx.params.change) ? Number(ctx.params.change) : refuse(404, 'change_gone', 'This state is not kept any more.'));

  route('GET', '/api/projects/:id/changes', { auth: 'session' }, (ctx) => {
    const p = get(ctx);
    return { revision: p.revision, changes: fromMachine(p) ? [] : changesOf(p.id) };
  });

  /** What it would do, for the question before it. A refusal is an answer here, too: { refused }. */
  route('GET', '/api/projects/:id/changes/:change', { auth: 'session' }, (ctx) => {
    const p = get(ctx), label = (c) => c.label;
    let to;
    try {
      to = plan(p, idOf(ctx));
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) return { revision: p.revision, refused: e.message };
      throw e;
    }
    const next = new Set(to.channels.map((c) => c.key)), outputs = [...to.added, ...to.changed].filter(isOutput);
    return {
      // Those that change, and those that come back unlike the owner knew them.
      details: [...differences(p.channels, to.channels).filter((x) => next.has(x.key)), ...unlikeKnown(p, to.added)
        .filter((x) => to.added.some((c) => c.key === x.key))].map((x) => `${x.label}: ${x.what}`),
      revision: p.revision, aiControl: !!p.aiControl, what: to.what, added: to.added.map(label), changed: to.changed.map((c) => (p.channels.find((x) => x.key === c.key).label)), removed: to.removed.map(label),
      order: !same(p.channels.filter((c) => next.has(c.key)).map((c) => c.key), to.channels.filter((c) => p.channels.some((x) => x.key === c.key)).map((c) => c.key)), scene: !same(to.scene, p.scene), guide: !same(to.guide, p.guide), ai: p.aiControl ? outputs.map(label) : [],
    };
  });

  route('POST', '/api/projects/:id/changes/:change/back', { auth: 'session' }, (ctx) => {
    const p = get(ctx), id = idOf(ctx);
    // The question named what an AI could switch again. If that has changed, it has to be asked anew.
    const other = ctx.body.aiControl !== undefined && ctx.body.aiControl !== !!p.aiControl;
    if (ctx.body.revision !== p.revision || other) refuse(409, 'design_changed', 'The project was changed meanwhile, in another window or by an AI. Look at it again, then try once more.');
    const { said, channels, scene, guide, added, removed, rest, checked } = plan(p, id);
    const all = changesOf(p.id), byHand = all.every((c) => c.id < id || (c.actor === 'owner' && c.how === 'hand'));
    const back = { byHand, ai: all.some((c) => c.actor !== 'owner') };
    let change;
    saveDesign(p, checked, () => {
      change = keepBefore(p, { channels, scene, guide }, { ts: S.now(), how: 'back', what: said });
      if (change === null) return;
      col.projects.update(p.id, { channels, scene, guide, watched: seenByOwner(p, channels, back), revision: nextRevision(p), updated: S.now() });
      audit('owner', 'design_updated', `${p.name}: ${said}`, ctx.ip);
    });
    if (change === null) return { project: view(p), change };
    for (const c of [...removed, ...added.filter((x) => !isOutput(x))]) forgetReading(p.id, c.key); // nor does an old reading come back
    noPressBefore(p, rest); // a press from before the output was removed can still be on its way
    if (p.sim?.enabled) for (const c of rest) restSimulated(p, c);
    for (const c of added) if (!isOutput(c)) sensorIsBack(p.id, c.key);
    firstWords(p);
    saveWords(p);
    recall(p); // but what a link last said about an on/off sensor still holds
    broadcast(p.id, 'design', { revision: p.revision, by: 'owner' });
    return { project: view(p), change };
  });
}
