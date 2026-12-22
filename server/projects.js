// SPDX-License-Identifier: AGPL-3.0-or-later
// Projects: settings, the brief, and the design documents (scene, channels, guide).
import { col, audit } from './store.js';
import * as S from './security.js';
import { HttpError } from './security.js';
import { Invalid, validateScene, validateChannels, validateGuide, unboundKeys } from './schema.js';
import { starterFor, TIERS } from './templates.js';
import { latest, broadcast, forgetProject, resetSim, nodeView } from './telemetry.js';

const now = S.now;

const ENUMS = {
  environment: ['indoor', 'greenhouse', 'outdoor', 'mixed'],
  growMethod: ['none', 'nft', 'dwc', 'ebb_flow', 'drip', 'aeroponic', 'kratky', 'wicking', 'aquaponic'],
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
  environment: 'indoor', growMethod: 'nft', power: 'grid', water: 'mains', controller: 'esp32', connectivity: 'wifi',
  viz: '3d', vizDetail: 'standard', dashboard: 'standard', automation: 'assisted', units: 'metric', skill: 'beginner',
};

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
  out.budget = Math.round(n('budget', 0, 10_000_000, 100));
  out.retentionDays = Math.round(n('retentionDays', 1, 365, 30));
  out.currency = /^[A-Z]{3}$/.test(input.currency ?? base.currency ?? '') ? (input.currency ?? base.currency) : 'USD';
  out.crops = S.cleanText(input.crops ?? base.crops, 200, '');
  out.footprint = S.cleanText(input.footprint ?? base.footprint, 120, '');
  out.climate = S.cleanText(input.climate ?? base.climate, 120, '');
  return out;
}

export function summary(p) {
  const nodes = col.nodes.all().filter((n) => n.projectId === p.id).map(nodeView);
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    tier: p.tier,
    tierName: TIERS[p.tier],
    updated: p.updated,
    sim: !!p.sim?.enabled,
    designedBy: p.designedBy,
    channels: p.channels.length,
    objects: p.scene.objects.length,
    nodes: nodes.length,
    nodesOnline: nodes.filter((n) => n.online).length,
    guideDone: p.guide.steps.filter((s) => s.done).length,
    guideSteps: p.guide.steps.length,
  };
}

export function view(p) {
  return {
    ...summary(p),
    created: p.created,
    settings: p.settings,
    brief: p.brief,
    aiControl: !!p.aiControl,
    revision: p.revision,
    scene: p.scene,
    channelDefs: p.channels,
    guide: p.guide,
    nodeList: col.nodes.all().filter((n) => n.projectId === p.id).map(nodeView),
    values: latest(p.id),
  };
}

/** Replace any of scene / channels / guide after strict validation. Used by the UI import and by the MCP tools. */
export function applyDesign(p, design, actor, ip = '') {
  const changed = [];
  let warnings = [];
  try {
    if (design.channels !== undefined) {
      p.channels = validateChannels(design.channels);
      resetSim(p.id);
      changed.push(`${p.channels.length} channels`);
    }
    if (design.scene !== undefined) {
      p.scene = validateScene(design.scene);
      changed.push(`scene (${p.scene.objects.length} objects, ${p.scene.links.length} links)`);
    }
    if (design.guide !== undefined) {
      p.guide = validateGuide(design.guide, p.guide);
      changed.push(`guide (${p.guide.steps.length} steps)`);
    }
  } catch (e) {
    if (e instanceof Invalid) throw new HttpError(400, 'invalid_design', e.message);
    throw e;
  }
  if (!changed.length) throw new HttpError(400, 'invalid_design', 'Nothing to update: send scene, channels or guide.');
  const missing = unboundKeys(p.scene, p.channels);
  if (missing.length) warnings = [`The scene binds to channels that are not defined: ${missing.join(', ')}`];
  p.revision += 1;
  p.updated = now();
  if (actor !== 'owner') p.designedBy = actor;
  col.projects.put(p.id, p);
  audit(actor, 'design_updated', `${p.name}: ${changed.join(', ')}`, ip);
  broadcast(p.id, 'design', { revision: p.revision, by: actor });
  return { revision: p.revision, updated: changed, warnings };
}

export function registerProjects(route) {
  const get = (ctx) => {
    const p = col.projects.get(ctx.params.id);
    if (!p) throw new HttpError(404, 'not_found');
    return p;
  };

  route('GET', '/api/projects', { auth: 'session' }, () => ({
    projects: col.projects.all().sort((a, b) => b.updated - a.updated).map(summary),
  }));

  route('POST', '/api/projects', { auth: 'session', limit: 96 * 1024 }, (ctx) => {
    if (col.projects.all().length >= 50) throw new HttpError(400, 'too_many_projects', 'This instance holds up to 50 projects.');
    const b = ctx.body;
    const name = S.cleanText(b.name, 80);
    if (!name) throw new HttpError(400, 'bad_name', 'Give the project a name.');
    const tier = Number(b.tier);
    if (!Number.isInteger(tier) || tier < 1 || tier > 6) throw new HttpError(400, 'bad_tier');
    const starter = starterFor(tier);
    const p = {
      id: `p_${S.rid(9)}`,
      name,
      description: S.cleanText(b.description, 600, ''),
      tier,
      settings: validateSettings(b.settings || {}),
      brief: S.cleanText(b.brief, 12_000, ''),
      created: now(),
      updated: now(),
      revision: 1,
      designedBy: 'starter',
      sim: { enabled: true },
      aiControl: false,
      scene: validateScene(starter.scene),
      channels: validateChannels(starter.channels),
      guide: validateGuide(starter.guide),
    };
    p.scene.view = p.settings.viz;
    col.projects.put(p.id, p);
    audit('owner', 'project_created', `${p.name} (tier ${tier})`, ctx.ip);
    return { project: view(p) };
  });

  route('GET', '/api/projects/:id', { auth: 'session' }, (ctx) => ({ project: view(get(ctx)) }));

  route('PATCH', '/api/projects/:id', { auth: 'session', limit: 96 * 1024 }, (ctx) => {
    const p = get(ctx);
    const b = ctx.body;
    if (b.aiControl !== undefined && !!b.aiControl !== !!p.aiControl) {
      // Letting an AI agent actuate hardware is the most sensitive switch in the app.
      if (ctx.session.sudoUntil < now()) throw new HttpError(403, 'step_up_required', 'Confirm with your authenticator code.');
      p.aiControl = b.aiControl === true;
      audit('owner', 'ai_control', `${p.name}: ${p.aiControl ? 'enabled' : 'disabled'}`, ctx.ip);
    }
    if (b.name !== undefined) p.name = S.cleanText(b.name, 80, p.name);
    if (b.description !== undefined) p.description = S.cleanText(b.description, 600, '');
    if (b.brief !== undefined) p.brief = S.cleanText(b.brief, 12_000, '');
    if (b.settings !== undefined) p.settings = validateSettings(b.settings, p.settings);
    if (b.sim !== undefined && !!b.sim !== !!p.sim?.enabled) {
      p.sim = { enabled: b.sim === true };
      resetSim(p.id);
      audit('owner', 'data_source', `${p.name}: ${p.sim.enabled ? 'simulation' : 'live hardware'}`, ctx.ip);
    }
    p.updated = now();
    col.projects.put(p.id, p);
    broadcast(p.id, 'design', { revision: p.revision, by: 'owner' });
    return { project: view(p) };
  });

  route('DELETE', '/api/projects/:id', { auth: 'sudo', emptyOk: true }, (ctx) => {
    const p = get(ctx);
    forgetProject(p.id);
    col.projects.del(p.id);
    audit('owner', 'project_deleted', p.name, ctx.ip);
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
    const s = p.guide.steps.find((x) => x.id === ctx.params.step);
    if (!s) throw new HttpError(404, 'not_found');
    s.done = ctx.body.done === true;
    col.projects.put(p.id, p);
    return { ok: true, done: s.done };
  });
}
