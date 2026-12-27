// SPDX-License-Identifier: AGPL-3.0-or-later
// Projects: settings, the brief, and the design documents (scene, channels, guide).
import { mustBeActive } from './archive.js';
import { col, db, audit, transaction } from './store.js';
import * as S from './security.js';
import { lived } from './lived.js';
import { HttpError } from './security.js';
import { Invalid, validateScene, validateChannels, validateGuide, unboundKeys, MOST_CHANNELS } from './schema.js';
import { designFor, TIERS } from './templates.js';
import { checkDesign, checkSource, copySettings, endAll, hasLimits, saveDesign } from './automation.js';
import { outputFacts } from './automation-format.js';
import { keepBefore, keysKept, nextRevision, wouldClose } from './design-history.js';
import { hasDosing, reliesOn } from './dosing-hub.js';
import { latest, broadcast, checkAllOff, endPresses, mayStillRun, queueCommand, deleteProjectData, firstWords, forgetProject, forgetReading, redesignSim, switchSource, linksOf, nodeView, quietOf, recall, safeUnknown, safeValues, simulatedValue } from './telemetry.js';
import { hubClock } from './clock.js';
import { saveWords } from './last-words.js';
import { allSeen, differences, inWords, seenByOwner, takenAway, takenAwayPrint, touched } from './watched.js';
import { fromMachine, keyUsedOnce } from './channels.js';
import { restValue } from './limits.js';

const now = S.now;
const hasPlants = db.prepare('SELECT EXISTS (SELECT 1 FROM batches WHERE project = ?) OR EXISTS (SELECT 1 FROM grow_log WHERE project = ?) AS n');

const ENUMS = {
  environment: ['indoor', 'greenhouse', 'outdoor', 'mixed'],
  growMethod: ['none', 'soil', 'nft', 'dwc', 'ebb_flow', 'drip', 'aeroponic', 'kratky', 'wicking', 'aquaponic'],
  power: ['grid', 'solar_battery', 'hybrid', 'battery_only'],
  water: ['mains', 'rainwater', 'well', 'hauled'],
  controller: ['esp32', 'raspberry_pi', 'pi_pico', 'arduino', 'undecided'],
  connectivity: ['wifi', 'ethernet', 'lora', 'cellular'],
  viz: ['3d', '2d'],
  vizDetail: ['schematic', 'standard', 'detailed'],
  dashboard: ['essential', 'standard', 'expert'],
  automation: ['monitor', 'assisted', 'autonomous'],
  units: ['metric', 'imperial'],
  skill: ['beginner', 'intermediate', 'advanced'],
};
const FLAGS = {
  repair: ['offTheShelf', 'noCloudLockIn', 'printableParts', 'documentedBom'],
  safety: ['manualOverride', 'failSafe', 'leakDetection', 'lowVoltageOnly'],
};
const DEFAULTS = {
  environment: 'indoor', growMethod: 'none', power: 'grid', water: 'mains', controller: 'undecided', connectivity: 'wifi',
  viz: '3d', vizDetail: 'standard', dashboard: 'standard', automation: 'assisted', units: 'metric', skill: 'beginner', budget: 100,
};

/*
 * What nobody has decided is kept beside the settings, as { name: the ordinary value stored for it }. The settings
 * themselves always hold a usable value, so an older version of the hub reads them as before. If it changes one,
 * the two differ, and the setting counts as decided.
 */
const MAY_BE_OPEN = [...Object.keys(ENUMS).filter((k) => k !== 'growMethod' && k !== 'controller'), 'budget']; // those two have a value for it
const OPEN_TIER = 2;
const isOpen = (p, k) => Object.hasOwn(p.undecided ?? {}, k) && p.undecided[k] === (k === 'tier' ? p.tier : p.settings[k]);
const saysOpen = (v) => v === null || v === 'undecided';

/** Settings and size as the owner gave them, where null or "undecided" stands for "not decided": what to store for them. */
function decide(b, p = null) {
  const undecided = Object.fromEntries(Object.entries(p?.undecided ?? {}).filter(([k]) => isOpen(p, k))), next = {};
  if (b.settings !== undefined || !p) {
    const sent = b.settings ?? (p ? null : {});
    if (!sent || typeof sent !== 'object' || Array.isArray(sent)) throw new HttpError(400, 'bad_settings');
    const given = { ...sent };
    const open = MAY_BE_OPEN.filter((k) => (given[k] === undefined ? !p : saysOpen(given[k])));
    for (const k of open) given[k] = DEFAULTS[k];
    next.settings = validateSettings(given, p?.settings);
    for (const k of MAY_BE_OPEN) if (given[k] !== undefined) delete undecided[k];
    for (const k of open) undecided[k] = next.settings[k];
  }
  if (b.tier !== undefined || !p) {
    const open = b.tier === undefined || saysOpen(b.tier), tier = open ? OPEN_TIER : Number(S.plain(b.tier));
    if (!Number.isInteger(tier) || tier < 1 || tier > 6) throw new HttpError(400, 'bad_tier');
    next.tier = tier;
    delete undecided.tier;
    if (open) undecided.tier = tier;
  }
  return { ...next, undecided };
}

/** The settings for the owner's pages: what is not decided says so. */
const shownSettings = (p) => Object.fromEntries(Object.entries(p.settings).map(([k, v]) => [k, isOpen(p, k) ? (k === 'budget' ? null : 'undecided') : v]));

export function validateSettings(input, base = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'bad_settings');
  const out = { ...base };
  for (const [k, list] of Object.entries(ENUMS)) {
    const v = input[k] ?? base[k] ?? DEFAULTS[k];
    if (!list.includes(v)) throw new HttpError(400, 'bad_settings', `settings.${k} must be one of: ${list.join(', ')}`);
    out[k] = v;
  }
  for (const [group, names] of Object.entries(FLAGS)) {
    const src = input[group] && typeof input[group] === 'object' ? input[group] : base[group] || {};
    out[group] = Object.fromEntries(names.map((n) => [n, src[n] === undefined ? true : src[n] === true]));
  }
  const n = (k, min, max, def) => {
    const v = input[k] ?? base[k] ?? def;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw new HttpError(400, 'bad_settings', `settings.${k} must be between ${min} and ${max}`);
    return v;
  };
  out.budget = Math.round(n('budget', 0, 10_000_000, DEFAULTS.budget));
  out.retentionDays = Math.round(n('retentionDays', 1, 365, 30));
  out.currency = /^[A-Z]{3}$/.test(input.currency ?? base.currency ?? '') ? (input.currency ?? base.currency) : 'USD';
  out.crops = S.cleanText(input.crops ?? base.crops, 200, '');
  out.footprint = S.cleanText(input.footprint ?? base.footprint, 120, '');
  out.climate = S.cleanText(input.climate ?? base.climate, 120, '');
  return out;
}

/** When its equipment was last heard from, or null. */
const heardFrom = (p) => Math.max(0, ...[...col.nodes.all().filter((n) => n.projectId === p.id).map(nodeView), ...linksOf(p.id)].map((x) => x.lastSeen || 0)) || null;
export function summary(p) {
  const nodes = col.nodes.all().filter((n) => n.projectId === p.id).map(nodeView), links = linksOf(p.id).filter((l) => !l.node); // what a controller found counts with the controller
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    tier: isOpen(p, 'tier') ? null : p.tier,
    tierName: isOpen(p, 'tier') ? '' : TIERS[p.tier],
    updated: p.updated,
    sim: !!p.sim?.enabled,
    ...(p.archived && { archived: true }),
    designedBy: p.designedBy,
    ...(p.createdBy && { createdBy: p.createdBy }),
    channels: p.channels.length,
    objects: p.scene.objects.length,
    nodes: nodes.length,
    nodesOnline: nodes.filter((n) => n.online).length,
    links: links.length,
    linksOnline: links.filter((l) => l.online).length,
    guideDone: p.guide.steps.filter((s) => s.done).length,
    guideSteps: p.guide.steps.length,
  };
}

/** What the owner has hidden on the dashboard, of what is there. */
export const hiddenIn = (p) => (p.hidden ?? []).filter((key) => p.channels.some((c) => c.key === key));

export function view(p) {
  return {
    ...summary(p),
    created: p.created,
    settings: shownSettings(p),
    brief: p.brief,
    aiControl: !!p.aiControl,
    revision: p.revision,
    scene: p.scene,
    channelDefs: p.channels,
    hidden: hiddenIn(p),
    safe: safeValues(p),
    dosing: hasDosing(p),
    safeUnknown: safeUnknown(p),
    plantRecords: !!hasPlants.get(p.id, p.id).n,
    guide: p.guide,
    nodeList: col.nodes.all().filter((n) => n.projectId === p.id).map(nodeView),
    linkList: linksOf(p.id),
    quiet: quietOf(p.id),
    takenAway: takenAway(p),
    takenAwayPrint: takenAwayPrint(p),
    values: latest(p.id),
  };
}

/** Outputs that are added, removed or changed by a new channel list. */
function changedOutputs(before, after) {
  const facts = (list) => new Map(list.filter((c) => c.kind === 'actuator').map((c) => [c.key, outputFacts(c)]));
  const [a, b] = [facts(before), facts(after)];
  return [...new Set([...a.keys(), ...b.keys()])].filter((key) => a.get(key) !== b.get(key));
}

/** A list from before somebody else's change would undo that change without a word. */
function mustBeUpToDate(p, read) {
  if (read === undefined || read === null) throw new HttpError(400, 'revision_missing', 'Send "revision" with the list: the number that get_project gave you together with the channels you started from.');
  if (read !== p.revision) throw new HttpError(409, 'design_changed', 'The project is not as you read it, or was changed since, by the owner or by another connection. Nothing was saved. Call get_project again, make your change in the channels it gives you now, and send them with its revision.');
}

/** Names from an older version may hold what is taken out of new ones. Sent back as they are, they have not been changed. */
function asSaved(before, channels, sent) {
  return channels.map((c, i) => {
    const old = before.find((x) => x.key === c.key && x.kind === c.kind && x.type === c.type), is = (k) => old[k] !== undefined && JSON.stringify(sent[i][k]) === JSON.stringify(old[k]);
    return old ? { ...c, ...Object.fromEntries(['label', 'unit', 'group', 'labels'].filter(is).map((k) => [k, old[k]])) } : c;
  });
}

const FOR_OWNER = 10;
const counted = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;

/**
 * Replace any of scene / channels / guide, all or none: every part is validated before the
 * live project changes. Used by the UI import and by the MCP tools.
 * @param read the revision that an AI connection read before it sent a list of channels
 */
export function applyDesign(p, design, actor, ip = '', read) {
  if (design.channels !== undefined && actor !== 'owner') mustBeUpToDate(p, read);
  const next = {};
  const changed = [];
  let warnings = [];
  try {
    if (design.channels !== undefined) {
      next.channels = asSaved(p.channels, validateChannels(design.channels), design.channels);
      changed.push(counted(next.channels.length, 'channel'));
    }
    if (design.scene !== undefined) {
      next.scene = validateScene(design.scene);
      changed.push(`scene (${counted(next.scene.objects.length, 'object')}, ${counted(next.scene.links.length, 'link')})`);
    }
    if (design.guide !== undefined) {
      next.guide = validateGuide(design.guide, p.guide);
      changed.push(`guide (${counted(next.guide.steps.length, 'step')})`);
    }
  } catch (e) {
    if (e instanceof Invalid) throw new HttpError(400, 'invalid_design', e.message);
    throw e;
  }
  // With AI control on, the owner has allowed agents to drive these outputs within these limits.
  // An agent must not extend that permission. Nor may it narrow a limit or remove an output:
  // it could switch a pump on and then leave the owner no valid value to switch it off with.
  // Another name, unit, step or number of decimals would make the owner's own controls mislead.
  // The same goes for live hardware without AI control: what may be running needs its "off".
  if (next.channels && (p.aiControl || !p.sim?.enabled) && actor !== 'owner') {
    const keys = changedOutputs(p.channels, next.channels);
    if (keys.length) {
      audit(actor, 'output_limits_refused', `${p.name}: ${keys.join(', ')}`, ip);
      throw new HttpError(403, 'output_limits', `While AI control is on, or the project uses live hardware, a connection cannot add or remove outputs or change their name, type, unit, min, max, step or precision: ${keys.join(', ')}. Ask the owner to make this change, or to switch the project to Simulation, with AI control off, while you redesign.`);
    }
  }
  // In a project with the model of a machine, the machine says what there is, and the owner can neither change sensors by hand nor undo.
  if (actor !== 'owner') {
    const was = fromMachine(p), is = fromMachine({ scene: next.scene ?? p.scene, channels: next.channels ?? p.channels });
    if (!was && is) throw new HttpError(403, 'machine_model', 'Only the owner can start a project with the detailed model of a machine, on the Overview of the app. Use the ordinary object types and simulation models here.');
    const model = (scene) => JSON.stringify(scene.objects.filter((o) => o.type === 'model'));
    if (was && next.scene && model(next.scene) !== model(p.scene)) throw new HttpError(403, 'machine_model', 'The detailed model of the machine cannot be changed or removed by a connection. Leave its object as get_project gives it.');
  }
  const less = next.channels && actor !== 'owner' ? differences(p.channels, next.channels) : [];
  if (next.channels && actor !== 'owner' && (!p.sim?.enabled || fromMachine(p))) {
    const machine = fromMachine(p), kept = touched(p.channels, next.channels, machine), had = new Set(p.channels.map((c) => c.key));
    if (kept.length) {
      audit(actor, 'watch_refused', `${p.name}: ${kept.map((c) => c.key).join(', ')}`, ip);
      const why = machine ? 'The sensors and outputs of this project come from the model of a machine, so a connection cannot add, change or remove any'
        : 'This project uses live hardware, so a connection can add sensors, but not remove or change those that are there, nor their warnings';
      throw new HttpError(403, 'sensor_kept', `${why}. Nothing was saved. Send what is there exactly as get_project gives it. This is different: ${kept.map((c) => `${c.label} (${c.key})`).join(', ')}.${machine ? '' : ' The owner can change them in the app.'}`);
    }
    if (next.channels.length > p.channels.length && next.channels.length > MOST_CHANNELS - FOR_OWNER) {
      throw new HttpError(409, 'channels_kept_free', `A project holds up to ${MOST_CHANNELS} sensors and outputs, and on live hardware the last ${FOR_OWNER} places are for the owner. Nothing was saved.`);
    }
    const known = new Set([...(p.watched ?? []).map((c) => c.key), ...keysKept(p)]);
    const used = next.channels.filter((c) => !had.has(c.key) && (known.has(c.key) || keyUsedOnce(p, c.key)));
    if (used.length) throw new HttpError(409, 'key_used', `These keys belonged to an earlier sensor or output, and its history is kept: ${used.map((c) => c.key).join(', ')}. Nothing was saved. Choose other keys.`);
  }
  if (less.length) warnings.push(`Changed for the owner: ${inWords(less)}. If that was not meant, put it back. The owner is asked about it before this project uses live hardware.`);
  const kept = [];
  if (next.channels && actor !== 'owner') {
    // What an output starts with in Simulation would switch it at the next start of the hub.
    for (const c of next.channels) {
      const old = p.channels.find((x) => x.key === c.key && x.kind === 'actuator');
      if (!old || c.kind !== 'actuator' || !(hasLimits(p, c.key) || reliesOn(p, c.key))) continue;
      if (JSON.stringify([c.initial, c.sim]) !== JSON.stringify([old.initial, old.sim])) kept.push(c.key);
      for (const k of ['initial', 'sim']) {
        if (old[k] === undefined) delete c[k];
        else c[k] = old[k];
      }
    }
  }
  const checked = next.channels && checkDesign(p, next.channels, actor);
  if (next.channels && actor !== 'owner') {
    // Those that the owner has seen on live hardware count as well: there may be real readings of them.
    const seen = new Map((p.watched ?? []).map((c) => [c.key, c])), here = new Map(p.channels.map((c) => [c.key, c])), alike = (a, b) => a.kind === b.kind && a.type === b.type;
    const unlike = next.channels.filter((c) => { const was = seen.get(c.key), is = here.get(c.key); return was && !(is && alike(is, c)) && (!alike(was, c) || (!is && (was.unit ?? '') !== c.unit)); });
    const other = [...new Set([...unlike.map((c) => c.key), ...wouldClose(p, next.channels)])];
    if (other.length) throw new HttpError(409, 'key_used', `These keys stand for something else that the owner had set up: ${other.join(', ')}. Nothing was saved. Choose other keys for the new ones.`);
  }
  if (!changed.length) throw new HttpError(400, 'invalid_design', 'Nothing to update: send scene, channels or guide.');
  const missing = unboundKeys(next.scene ?? p.scene, next.channels ?? p.channels);
  if (missing.length) warnings = [...warnings, `The scene binds to channels that are not defined: ${missing.join(', ')}`];
  if (checked?.offs?.stays.length) warnings.push(`“Off” stays as it was: ${checked.offs.stays.join(', ')}. The owner can change it on the Automation tab.`);
  const before = p.channels;
  next.revision = nextRevision(p);
  if (kept.length) warnings.push(`These outputs have limits or belong to dosing, so the value they start with was not changed: ${kept.join(', ')}. Only the owner can change it.`);
  next.updated = now();
  if (actor !== 'owner') next.designedBy = actor;
  if (next.channels) next.watched = actor === 'owner' ? seenByOwner(p, next.channels) : p.watched ?? allSeen(p);
  saveDesign(p, checked, () => {
    keepBefore(p, next, { ts: next.updated, actor, how: 'design', what: `${changed.join(', ')} replaced` });
    col.projects.update(p.id, next);
    audit(actor, 'design_updated', `${p.name}: ${changed.join(', ')}`, ip);
  });
  if (next.channels) {
    for (const c of p.channels) if (c.kind === 'sensor' && !before.some((x) => x.key === c.key)) forgetReading(p.id, c.key); // from before it was removed
    redesignSim(p, before);
    firstWords(p);
    saveWords(p);
    recall(p);
  }
  broadcast(p.id, 'design', { revision: p.revision, by: actor });
  return { revision: p.revision, updated: changed, warnings };
}

const MOST_PROJECTS = 50, MOST_BY_AI = 40, DAY_BY_AI = 5;
/** Is there room for one more, and does it have a name? */
function roomFor(b) {
  const all = col.projects.all(), name = S.cleanText(b.name, 80);
  if (all.length >= MOST_PROJECTS) throw new HttpError(400, 'too_many_projects', `This hub holds up to ${MOST_PROJECTS} projects${all.some((p) => p.archived) ? ', and those in the archive count, too. Delete one that you no longer need' : ''}.`);
  if (!name) throw new HttpError(400, 'bad_name', 'Give the project a name.');
  return { all, name };
}
/** @param b { name, description, brief, start } and for the owner also { settings, tier } */
export function createProject(b, actor, ip = '') {
  const byAi = actor !== 'owner', { all, name } = roomFor(b);
  const design = designFor(b.start ?? 'empty');
  if (!design) throw new HttpError(400, 'bad_start');
  const decided = decide(b);
  if (byAi) {
    if (all.length >= MOST_BY_AI) throw new HttpError(400, 'too_many_projects', 'There is little room left for projects, so only the owner can create more, in the app.');
    const twin = all.find((p) => p.name.trim().toLowerCase() === name.toLowerCase());
    if (twin?.archived) throw new HttpError(409, 'name_taken', `There is a project called "${twin.name}" in the archive (${twin.id}), and only the owner can take it out of there. Ask the owner, or choose another name.`);
    if (twin) throw new HttpError(409, 'name_taken', `There is a project called "${twin.name}" already (${twin.id}). Go on with that one, or choose another name.`);
    // Counted twice: a deleted project is missing in the first, and a restart forgets the second.
    if (all.filter((p) => p.createdBy && Math.abs(now() - p.created) < 86_400_000).length >= DAY_BY_AI || !S.rateLimit('ai-projects', DAY_BY_AI, 86_400_000)) throw new HttpError(429, 'rate_limited', `AI connections can create ${DAY_BY_AI} projects a day, all together. The owner can create more in the app.`);
  }
  const p = {
    id: `p_${S.rid(9)}`,
    name,
    description: S.cleanText(b.description, 600, ''),
    ...decided,
    brief: S.cleanText(b.brief, 12_000, ''),
    created: now(),
    updated: now(),
    revision: 1,
    designedBy: byAi ? actor : (b.start ?? 'empty') === 'empty' ? 'owner' : 'machine',
    ...(byAi && { createdBy: actor }),
    sim: { enabled: true },
    aiControl: false,
    scene: validateScene(design.scene),
    channels: validateChannels(design.channels),
    guide: validateGuide(design.guide),
  };
  p.scene.view = p.settings.viz;
  p.watched = allSeen(p);
  transaction(() => {
    col.projects.put(p.id, p);
    audit(actor, 'project_created', `${p.name}${isOpen(p, 'tier') ? '' : ` (${TIERS[p.tier]})`}`, ip);
  });
  return p;
}

/**
 * A new project that begins with the design of another one. Only what is named here comes along: no equipment, keys, readings,
 * records, suggestions or permission for an AI. It is in Simulation, and what switches by itself is off.
 */
function copyProject(from, b, ip) {
  const { all, name } = roomFor(b), at = now(), twin = all.find((p) => p.name.trim().toLowerCase() === name.toLowerCase()), { description, brief, tier, settings, undecided, designedBy, scene, channels, guide, watched, hidden } = structuredClone(from);
  // Also what a second press gets, after the answer to the first was lost.
  if (twin) throw new HttpError(409, 'name_taken', `There is a project called “${twin.name}” already. Give the copy another name.`);
  const p = {
    id: `p_${S.rid(9)}`, name, description, tier, settings, ...(undecided && { undecided }), brief, created: at, updated: at, revision: 1, designedBy,
    sim: { enabled: true }, aiControl: false, scene, channels,
    guide: { ...guide, steps: guide.steps.map((s) => ({ ...s, done: false })) },
    ...(hidden && { hidden }),
    // What an AI changed and the owner has not seen yet is asked about before the copy goes live, too.
    ...(watched && { watched: watched.filter((c) => !c.gone || channels.some((x) => x.key === c.key)) }),
  };
  transaction(() => {
    col.projects.put(p.id, p);
    copySettings(from, p);
    audit('owner', 'project_copied', `${p.name}, from ${from.name}`, ip);
  });
  return p;
}

export function registerProjects(route) {
  const get = (ctx) => {
    const p = col.projects.get(ctx.params.id);
    if (!p) throw new HttpError(404, 'not_found');
    return p;
  };

  route('GET', '/api/projects', { auth: 'session', shows: true }, () => ({
    projects: col.projects.all().sort((a, b) => b.updated - a.updated).map((p) => ({ ...summary(p), heard: heardFrom(p) })),
  }));

  route('POST', '/api/projects', { auth: 'session', limit: 96 * 1024 }, (ctx) => {
    const b = ctx.body, start = b.start === undefined ? 'empty' : S.plain(b.start);
    return { project: view(createProject({ ...b, start }, 'owner', ctx.ip)) };
  });

  route('POST', '/api/projects/:id/copy', { auth: 'session' }, (ctx) => ({ project: view(copyProject(get(ctx), ctx.body, ctx.ip)) }));

  route('GET', '/api/projects/:id', { auth: 'session', shows: true }, (ctx) => ({ project: view(get(ctx)), clock: hubClock() }));

  route('PATCH', '/api/projects/:id', { auth: 'session', limit: 96 * 1024 }, (ctx) => {
    const p = get(ctx);
    const b = ctx.body;
    // Collect and check every change first; the live project is only touched once all of it is valid.
    const next = { updated: now() };
    const events = [];
    if ((b.aiControl === true && !p.aiControl) || (b.sim !== undefined && !!b.sim !== !!p.sim?.enabled)) mustBeActive(p);
    if (b.aiControl !== undefined && !!b.aiControl !== !!p.aiControl) {
      // Letting an AI agent actuate hardware is the most sensitive switch in the app.
      if (ctx.session.sudoUntil < lived()) throw new HttpError(403, 'step_up_required', 'Confirm with your authenticator code.');
      // The app names the design it showed the owner; an agent may have changed the limits since.
      if (b.aiControl === true && b.revision !== undefined && b.revision !== p.revision) {
        throw new HttpError(409, 'design_changed', 'The design changed while you were deciding. Check the output limits again.');
      }
      next.aiControl = b.aiControl === true;
      events.push(['ai_control', next.aiControl ? 'enabled' : 'disabled']);
    }
    if (b.name !== undefined) next.name = S.cleanText(b.name, 80, p.name);
    if (b.description !== undefined) next.description = S.cleanText(b.description, 600, '');
    if (b.brief !== undefined) next.brief = S.cleanText(b.brief, 12_000, '');
    if (b.settings !== undefined || b.tier !== undefined) Object.assign(next, decide(b, p));
    if (b.sim !== undefined && !!b.sim !== !!p.sim?.enabled) {
      checkSource(p, b.sim !== true);
      const away = takenAway(p);
      if (b.sim !== true && away.length && b.seen !== takenAwayPrint(p)) {
        throw new HttpError(409, 'less_watched', `The sensors or outputs of this project were changed while it was in Simulation: ${inWords(away.slice(0, 3))}${away.length > 3 ? `, and ${away.length - 3} more` : ''}. Look at them, reload the page, then switch.`);
      }
      next.watched = allSeen(p);
      next.sim = { enabled: b.sim === true };
      next.sourceLog = [...(p.sourceLog || []), [now(), next.sim.enabled]].slice(-1000); // tells live history from simulated
      events.push(['data_source', next.sim.enabled ? 'simulation' : 'live hardware']);
    }
    transaction(() => {
      col.projects.update(p.id, next);
      for (const [action, detail] of events) audit('owner', action, `${p.name}: ${detail}`, ctx.ip);
    });
    if (next.sim) switchSource(p);
    broadcast(p.id, 'design', { revision: p.revision, by: 'owner' });
    return { project: view(p) };
  });

  route('GET', '/api/projects/:id/running', { auth: 'session' }, (ctx) => ({ outputs: mayStillRun(get(ctx)) }));

  /** Simulated outputs go to their safe value, except those that are plainly off. */
  const restAll = (p, ip) => {
    for (const c of p.sim?.enabled ? p.channels : []) if (c.kind === 'actuator' && simulatedValue(p, c.key) !== restValue(c)) queueCommand(p, c.key, safeValues(p)[c.key], 'owner', ip);
  };
  /** Nothing is deleted, so it can be taken back at any time. What runs at its equipment comes first, as before deleting it. */
  route('POST', '/api/projects/:id/archive', { auth: 'session' }, (ctx) => {
    const p = get(ctx), into = ctx.body.archived !== false;
    if (into === !!p.archived) return { project: view(p) };
    if (into) {
      checkAllOff(p, null, ctx.body.accepted);
      const unsure = mayStillRun(p).map((o) => o.key);
      endAll(p, ctx.ip);
      endPresses(p);
      transaction(() => {
        col.projects.update(p.id, { archived: now(), aiControl: false });
        audit('owner', 'project_archived', p.name, ctx.ip);
      });
      // Simulated outputs stop as well, and equipment that is out of reach is told as soon as it is back.
      for (const c of p.channels) if (unsure.includes(c.key) && !p.sim?.enabled) queueCommand(p, c.key, safeValues(p)[c.key], 'owner', ctx.ip);
      restAll(p, ctx.ip);
    } else {
      transaction(() => {
        col.projects.update(p.id, { archived: null });
        audit('owner', 'project_unarchived', p.name, ctx.ip);
      });
      restAll(p, ctx.ip); // after a restart, simulated outputs begin at their `initial`
    }
    broadcast(p.id, 'design', { revision: p.revision, by: 'owner' });
    return { project: view(p) };
  });

  route('DELETE', '/api/projects/:id', { auth: 'sudo', emptyOk: true }, (ctx) => {
    const p = get(ctx);
    checkAllOff(p, null, ctx.body.accepted);
    transaction(() => {
      deleteProjectData(p.id);
      col.projects.del(p.id);
      audit('owner', 'project_deleted', p.name, ctx.ip);
    });
    forgetProject(p.id);
    return { ok: true };
  });

  // Manual path for owners who work with Claude by copy and paste instead of the connector.
  route('PUT', '/api/projects/:id/design', { auth: 'session', limit: 768 * 1024 }, (ctx) => {
    const p = get(ctx);
    const { scene, channels, guide } = ctx.body;
    return { ...applyDesign(p, { scene, channels, guide }, 'owner', ctx.ip), project: view(p) };
  });

  route('POST', '/api/projects/:id/steps/:step', { auth: 'session' }, (ctx) => {
    const p = get(ctx);
    if (!p.guide.steps.some((s) => s.id === ctx.params.step)) throw new HttpError(404, 'not_found');
    const done = ctx.body.done === true;
    const steps = p.guide.steps.map((s) => (s.id === ctx.params.step ? { ...s, done } : s));
    col.projects.update(p.id, { guide: { ...p.guide, steps } });
    return { ok: true, done };
  });
}
