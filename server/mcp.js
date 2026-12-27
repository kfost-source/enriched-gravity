// SPDX-License-Identifier: AGPL-3.0-or-later
// Model Context Protocol endpoint (Streamable HTTP, stateless, JSON responses).
// This is what turns the instance into a connector for Claude and a plugin for
// ChatGPT. Both get the same tools, permissions and limits.
import { setImmediate as breathe } from 'node:timers/promises';
import { mustBeActive } from './archive.js';
import { log } from './log.js';
import { cfg } from './config.js';
import { col, audit, dispensable } from './store.js';
import * as S from './security.js';
import { HttpError } from './security.js';
import { authenticateBearer, readsAll } from './oauth.js';
import { connectionLabel } from './agents.js';
import { dosingView } from './dosing-hub.js';
import { DESIGN_GUIDE } from './schema.js';
import { applyDesign, createProject, summary, view } from './projects.js';
import { broadcast, queueCommand, safeValues } from './telemetry.js';
import { automationView } from './automation.js';
import { propose } from './proposals.js';
import { alertsFor, automationFor, equipmentFor, latestFor, sharedNames, telemetryFor, timesFor } from './agent-view.js';

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const pid = { type: 'string', description: 'Project id from list_projects.' };

// Hints for the agent's own confirmation prompts: ChatGPT, for one, asks its user before
// any tool that is not marked read-only. They describe the tools; they enforce nothing.
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
const ACT = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

// Said in words, so that an agent asks the owner instead of taking an ordinary value for a choice.
const NOT_DECIDED = 'not decided';
const plainly = (p) => (p.tier === null ? { ...p, tier: NOT_DECIDED, tierName: NOT_DECIDED } : p);

const TOOLS = [
  {
    name: 'get_design_guide',
    title: 'Read the design guide',
    annotations: READ,
    scope: 'read',
    description: 'Read this first. Explains how to design for Enriched Gravity: the scene format for the 2D/3D digital twin, channels, simulation models, the build guide, and the security rules.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => DESIGN_GUIDE.replaceAll('{origin}', cfg.origin),
  },
  {
    name: 'list_projects',
    title: 'List projects',
    annotations: READ,
    scope: 'read',
    description: "List the owner's projects with their scale, data source, build progress and when they were created and last changed.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => {
      const { head, at } = timesFor(null, null);
      return { ...head, projects: col.projects.all().sort((a, b) => b.created - a.created).map((p) => ({ ...plainly(summary(p)), created: at(p.created), updated: at(p.updated) })) };
    },
  },
  {
    name: 'create_project',
    title: 'Create a project',
    annotations: { ...WRITE, destructiveHint: false, idempotentHint: false },
    scope: 'design',
    description: 'Create a new, empty project. It starts in Simulation with AI control off, and everything the owner did not decide says so. Only do this when the owner asked for a new project, and look at list_projects first. Then design it with set_channels, set_scene and set_build_guide. You cannot delete a project.',
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'Up to 80 characters.' }, description: { type: 'string', description: 'One or two sentences, up to 600 characters.' }, brief: { type: 'string', description: 'What the owner told you about it: purpose, place, wishes. Only what the owner said, up to 12,000 characters.' } }, required: ['name'], additionalProperties: false },
    run: ({ name, description, brief }, who, ip) => {
      const p = createProject({ name, description, brief }, who, ip);
      return { project_id: p.id, name: p.name, revision: p.revision, source: 'simulation', next: 'Read get_design_guide, then call set_channels with this project_id and revision.', for_the_owner: `${cfg.origin}/#/p/${p.id}` };
    },
  },
  {
    name: 'get_project',
    title: 'Read a project',
    annotations: READ,
    scope: 'read',
    description: "Get one project in full: the owner's settings and brief (a setting that says \"not decided\" is for you to ask about), the current scene, channels, build guide, the equipment that sends readings and the latest readings. Where several sensors or outputs have the same name, same_names says how the app tells them apart.",
    inputSchema: { type: 'object', properties: { project_id: pid }, required: ['project_id'], additionalProperties: false },
    run: (a, _who, _ip, token) => {
      const p = project(a), v = view(p);
      // Plants the owner has switched off stay saved, but are not something to design for.
      const settings = Object.fromEntries(Object.entries({ ...v.settings, ...(v.settings.growMethod === 'none' && { crops: '' }) }).map(([k, x]) => [k, x === null || x === 'undecided' ? NOT_DECIDED : x]));
      if (settings.budget === NOT_DECIDED) delete settings.currency;
      const { head, at } = timesFor(p, token), same = sharedNames(p);
      const { channelDefs: channels, hidden: _, values, nodeList, linkList, quiet, safeUnknown, plantRecords, takenAway, takenAwayPrint, nodes, nodesOnline, links, linksOnline, ...rest } = plainly(v);
      return { ...head, ...rest, created: at(v.created), updated: at(v.updated), source: v.sim ? 'simulation' : 'live hardware', settings, channels, ...(Object.keys(same).length && { same_names: same }), equipment: equipmentFor(p, at), latest: latestFor(p, at) };
    },
  },
  {
    name: 'set_channels',
    title: 'Replace channels',
    annotations: WRITE,
    scope: 'design',
    description: 'Replace the project\'s channel list (sensors and actuators, with optional simulation models). Send the complete list, starting from the channels of get_project, with its revision: a list from before somebody else\'s change is refused. On live hardware you can add sensors, with warnings, but not remove or change those that are there: send them exactly as get_project gives them. While the owner has AI control on, or the project uses live hardware, actuators cannot be added or removed, and their name, type, unit, min, max, step and precision cannot change. See get_design_guide.',
    inputSchema: { type: 'object', properties: { project_id: pid, revision: { type: 'integer', description: 'The revision of the project that get_project gave you with the channels you started from. After a change of your own, the one in its answer.' }, channels: { type: 'array', items: { type: 'object' } } }, required: ['project_id', 'revision', 'channels'], additionalProperties: false },
    run: (a, who, ip) => applyDesign(project(a), { channels: a.channels }, who, ip, a.revision),
  },
  {
    name: 'set_scene',
    title: 'Replace the digital twin',
    annotations: WRITE,
    scope: 'design',
    description: "Replace the project's digital-twin scene. The owner's browser redraws it immediately. Send the complete scene as declarative JSON. See get_design_guide.",
    inputSchema: { type: 'object', properties: { project_id: pid, scene: { type: 'object' } }, required: ['project_id', 'scene'], additionalProperties: false },
    run: (a, who, ip) => applyDesign(project(a), { scene: a.scene }, who, ip),
  },
  {
    name: 'set_build_guide',
    title: 'Replace the build guide',
    annotations: WRITE,
    scope: 'design',
    description: "Replace the project's step-by-step build guide (parts, safety, wiring, firmware, connecting the controller, testing). Send the complete guide. See get_design_guide.",
    inputSchema: { type: 'object', properties: { project_id: pid, guide: { type: 'object' } }, required: ['project_id', 'guide'], additionalProperties: false },
    run: (a, who, ip) => applyDesign(project(a), { guide: a.guide }, who, ip),
  },
  {
    name: 'propose_automation',
    title: 'Suggest a schedule or rule',
    annotations: WRITE,
    scope: 'design',
    more: true,
    description: 'Suggest one schedule (by the clock) or rule (by a sensor) that sets an output. Nothing runs and nothing changes: it waits on the Automation tab until the owner has opened, checked and saved it, or dismisses it. Look at get_automation first. The same name again replaces your earlier suggestion. At most 5 of yours can wait in a project. Rules cannot use pH, EC or ORP, and dosing pumps cannot be used.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: pid,
        name: { type: 'string', description: 'What it is for, in up to 60 characters.' },
        reason: { type: 'string', description: 'Why you suggest it, for the owner to read, in up to 300 characters.' },
        type: { type: 'string', enum: ['schedule', 'rule'] },
        output: { type: 'string', description: 'Key of the output.' },
        value: { type: 'number', description: 'What the output is set to while it runs: 1 for on, 0 for off, or a number within its range. Not its safe value.' },
        days: { type: 'array', items: { type: 'integer', minimum: 1, maximum: 7 }, description: 'Schedule: 1 is Monday, 7 is Sunday. Without it every day.' },
        from: { type: 'string', description: 'Schedule: start, such as 06:30, in the time_zone of get_automation.' },
        to: { type: 'string', description: 'Schedule: end. Earlier than the start means the next day, the same time means 24 hours.' },
        everySec: { type: 'integer', description: 'Schedule, to run in turns: seconds from one start to the next, 60 to 86400. Needs forSec.' },
        forSec: { type: 'integer', description: 'Schedule, to run in turns: how many seconds each turn lasts.' },
        sensor: { type: 'string', description: 'Rule: key of the sensor.' },
        when: { type: 'string', enum: ['above', 'below', 'on', 'off'], description: 'Rule: above or below for a number, on or off for a switch.' },
        start: { type: 'number', description: 'Rule with a number: the reading at which it starts.' },
        stop: { type: 'number', description: 'Rule with a number: the reading at which it stops. Lower than start for above, higher for below.' },
      },
      required: ['project_id', 'name', 'reason', 'type', 'output', 'value'],
      additionalProperties: false,
    },
    run: (a, who, ip, token) => {
      const p = project(a), view = automationView(p), zone = timesFor(p, token).head.time_zone, made = propose(p, view, a, zone, who, ip, token.id);
      broadcast(p.id, 'automation', { stop: view.stop });
      return { suggested: made, time_zone: zone, next: 'Nothing runs yet. Tell the owner: open the project in Enriched Gravity, Automation tab, "Suggestions", check it and save it.' };
    },
  },
  {
    name: 'get_telemetry',
    title: 'Read live values',
    annotations: READ,
    scope: 'read',
    description: 'Latest value of every channel: v is the value, time when it was measured, age_seconds how long ago (t is the same time in milliseconds). If age_seconds is null, nobody knows how old the value is, so do not rely on it. All times are in the time_zone of the answer, unless one names another offset; now is the present. Name a channel to get its history as well, from history_from to history_to. A long history is thinned out to the lowest and highest reading of each stretch of time, and history_averages has the average of each. your_commands says what became of the commands that you sent.',
    inputSchema: {
      type: 'object',
      properties: { project_id: pid, channel: { type: 'string', description: 'Key of a channel, for its history.' }, minutes: { type: 'number', minimum: 1, maximum: 43200, description: 'How far back the history goes, in minutes: 1440 is a day, 10080 a week, 43200 the most. Without it 60.' } },
      required: ['project_id'],
      additionalProperties: false,
    },
    run: (a, _who, _ip, token) => telemetryFor(project(a), a, token),
  },
  {
    name: 'get_alerts',
    title: 'Read alerts',
    annotations: READ,
    scope: 'read',
    more: true,
    description: 'What is wrong right now, in all projects or in one: values over a limit, silent sensors, controllers that are offline, an emergency stop, things that wait for the owner. With a project_id also the last 20 alerts of it that ended. Read only: only the owner can mark an alert as seen.',
    inputSchema: { type: 'object', properties: { project_id: { ...pid, description: 'Only this project. Leave it out for all.' } }, additionalProperties: false },
    run: (a, _who, _ip, token) => alertsFor(a.project_id === undefined ? null : project(a), token),
  },
  {
    name: 'get_automation',
    title: 'Read schedules, rules and limits',
    annotations: READ,
    scope: 'read',
    more: true,
    description: 'The schedules, rules and output limits of a project, whether they run and why not, the emergency stop, what controls each output now, and what was switched last. Use it to explain why an output runs or does not. Only the owner can change them, on the Automation tab; propose_automation suggests one.',
    inputSchema: { type: 'object', properties: { project_id: pid }, required: ['project_id'], additionalProperties: false },
    run: (a, _who, _ip, token) => automationFor(project(a), token),
  },
  {
    name: 'get_dosing',
    title: 'Read the dosing plan and log',
    annotations: READ,
    scope: 'read',
    description: 'For projects that dose pH and nutrients into a tank: the plan, what dosing does now and why, the amounts of the last 24 hours, calibrations and the newest log entries. Read only: only the owner can change the plan, start dosing or run a dosing pump. It runs in Simulation only. plan is null when the project does not use dosing.',
    inputSchema: { type: 'object', properties: { project_id: pid }, required: ['project_id'], additionalProperties: false },
    run: (a) => dosingView(project(a), { log: 30 }),
  },
  {
    name: 'send_command',
    lenient: true, // nothing may hold up an "off", so the command itself is what gets checked
    title: 'Send a hardware command',
    annotations: ACT,
    scope: 'control',
    description: 'Set an actuator channel (for example open a valve to 40 %). Only works when the owner enabled AI control for the project. Values outside the channel limits are refused. Read get_telemetry first and pass on its source: a command for real hardware is refused without it. The answer says whether it was carried out. If it is still waiting, look at your_commands in get_telemetry a few seconds later. Confirm with the owner before actuating real hardware.',
    inputSchema: {
      type: 'object',
      properties: { project_id: pid, channel: { type: 'string' }, value: { type: ['number', 'boolean'] }, source: { type: 'string', enum: ['simulation', 'live hardware'], description: 'What you expect to move, as get_telemetry reported it. The command is refused if the owner has switched since. Only switching off (0, or the minimum) works without it.' } },
      required: ['project_id', 'channel', 'value'],
      additionalProperties: false,
    },
    run: (a, who, ip, { id: tokenId }) => {
      const p = project(a);
      if (!p.aiControl) throw new HttpError(403, 'ai_control_disabled', 'The owner has not enabled AI control for this project (project Settings tab).');
      const sent = queueCommand(p, S.plain(a.channel), a.value, who, ip, tokenId, { source: a.source });
      return { ...sent, meaning: sent.status === 'acked' ? 'Done.' : 'Not confirmed yet. Call get_telemetry in a few seconds: your_commands says whether the controller carried it out.' };
    },
  },
];

function project(a) {
  const p = col.projects.get(S.plain(a?.project_id));
  if (!p) throw new HttpError(404, 'not_found', `There is no project with the id "${S.plain(a?.project_id).slice(0, 60)}". ${col.projects.all().length ? `The ids are: ${col.projects.all().slice(0, 20).map((x) => `${x.id} (${x.name})`).join(', ')}.` : 'There is no project yet.'}`);
  return p;
}

/** Neither the limit of tool calls nor a strange version holds up an "off". */
function isOff(tool, args) {
  const p = tool.name === 'send_command' && col.projects.get(S.plain(args?.project_id)), key = p && S.plain(args.channel), safe = p && safeValues(p);
  return !!p && Object.hasOwn(safe, key) && Number(args.value) === safe[key] && ['number', 'boolean'].includes(typeof args.value);
}

const switchesOff = (msg) => (Array.isArray(msg) ? msg.length > 0 && msg.every((m) => !Array.isArray(m) && switchesOff(m)) : msg?.method === 'tools/call' && msg.params?.name === 'send_command' && isOff(msg.params, msg.params.arguments));

const TYPES = {
  string: (v) => typeof v === 'string', number: (v) => typeof v === 'number' && Number.isFinite(v), integer: (v) => Number.isInteger(v), boolean: (v) => typeof v === 'boolean',
  array: (v) => Array.isArray(v), object: (v) => !!v && typeof v === 'object' && !Array.isArray(v),
};
/** Says what is wrong with the inputs of a call, instead of going on with something the agent did not mean. */
function mustFit({ name, lenient, inputSchema: { properties, required = [] } }, args) {
  const refuse = (text) => { throw new HttpError(400, 'invalid_arguments', text); }, inputs = Object.keys(properties);
  const known = inputs.length ? `${name} takes: ${inputs.map((k) => (required.includes(k) ? k : `${k} (optional)`)).join(', ')}.` : `${name} takes no inputs.`;
  if (args !== undefined && args !== null && !TYPES.object(args)) refuse(`The arguments have to be an object. ${known}`);
  const out = {};
  for (const [k, v] of Object.entries(args ?? {})) {
    if (lenient && k !== 'project_id' && k !== 'channel') {
      out[k] = v;
      continue;
    }
    if (!Object.hasOwn(properties, k)) refuse(`"${k.slice(0, 40)}" is not an input of this tool. ${known}`);
    if (v === null && !required.includes(k)) continue; // some clients send null for what they leave out
    const p = properties[k], types = [p.type].flat(), says = p.description ? ` ${p.description}` : '';
    if (!types.some((t) => TYPES[t](v))) refuse(`"${k}" has to be ${types.map((t) => (/^[aio]/.test(t) ? `an ${t}` : `a ${t}`)).join(' or ')}.${says}`);
    if (p.enum && !p.enum.includes(v)) refuse(`"${k}" has to be one of: ${p.enum.join(', ')}.${says}`);
    if (v < p.minimum || v > p.maximum) refuse(`"${k}" has to be from ${p.minimum} to ${p.maximum}.${says}`);
    out[k] = v;
  }
  const missing = required.find((k) => out[k] === undefined);
  if (missing) refuse(`"${missing}" is missing. ${properties[missing].description ?? ''} ${known}`.replace(/ {2,}/g, ' '));
  return out;
}

/** The public description of a tool. securitySchemes is also mirrored in _meta, where typed SDKs keep it. */
function describe({ name, title, description, inputSchema, annotations, scope }) {
  const securitySchemes = [{ type: 'oauth2', scopes: scope === 'read' ? ['read'] : ['read', scope] }];
  return { name, title, description, inputSchema, annotations: { title, ...annotations }, securitySchemes, _meta: { securitySchemes } };
}

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

/** The reply, or a promise of it from a tool that takes its time. */
function dispatch(msg, token, ip) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg?.id, -32600, 'Invalid request');
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  const ok = (result) => (isNotification ? null : { jsonrpc: '2.0', id, result });
  const who = `ai:${connectionLabel(token)}`;

  switch (method) {
    case 'initialize':
      return ok({
        protocolVersion: PROTOCOLS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'enriched-gravity', title: 'Enriched Gravity', version: cfg.version },
        instructions:
          'Enriched Gravity is the owner\'s self-hosted hub for their own automated systems, whatever those do. Call list_projects first, and get_design_guide before designing. get_alerts and get_automation say what is wrong and why an output does not run. Designs are declarative JSON only. Never ask the owner to share passwords, authenticator codes or node keys.',
      });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS.filter((t) => token.scopes.includes(t.scope)).map(describe) });
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${S.plain(params?.name)}`);
      const text = (t, isError = false) => ok({ content: [{ type: 'text', text: typeof t === 'string' ? t : JSON.stringify(t) }], isError });
      if (!token.scopes.includes(tool.scope)) {
        return text(`This connection does not have the "${tool.scope}" permission. To add it, the owner connects this app again (Enriched Gravity, AI connection) and ticks it there, then revokes the old connection.`, true);
      }
      if (!S.rateLimit(`mcp:${token.id}`, 120, 60_000) && !isOff(tool, params.arguments)) return text('rate_limited: At most 120 tool calls a minute. Wait a moment.', true);
      if (tool.more && !token.scopes.includes('read')) return text('This needs the "read" permission as well.', true);
      if (tool.more && !readsAll(token)) {
        return text('owner_has_to_agree: This connection was made before "Read" covered alerts, schedules, limits and the emergency stop. The owner can allow it with one press: Enriched Gravity, AI connection, "Allow". Until then, this tool is closed.', true);
      }
      let args = params.arguments;
      const done = (result) => {
        if (tool.scope === 'read') dispensable(() => audit(who, `mcp:${tool.name}`, S.plain(args.project_id) || 'all', ip));
        return text(result);
      };
      const failed = (e) => {
        if (e instanceof HttpError) return text(`${e.code}: ${e.message}`, true);
        log.error('agent_tool_failed', 'MCP tool error.', { tool: tool.name, error: e });
        return text('internal_error', true);
      };
      try {
        args = mustFit(tool, args);
        const at = tool.scope !== 'read' && args.project_id && col.projects.get(args.project_id);
        if (at && !isOff(tool, args)) mustBeActive(at);
        const result = tool.run(args, who, ip, token);
        return result instanceof Promise ? result.then(done).catch(failed) : done(result);
      } catch (e) {
        return failed(e);
      }
    }
    default:
      return isNotification ? null : rpcError(id, -32601, `Method not found: ${method}`);
  }
}

export function registerMcp(route) {
  const before = (ctx) => {
    // Browsers must not be able to reach this endpoint from another site.
    const origin = ctx.req.headers.origin;
    if (origin && !cfg.allowedOrigins.has(origin)) throw new HttpError(403, 'bad_origin');
    ctx.token = authenticateBearer(ctx);
  };
  route('POST', '/mcp', { auth: 'open', limit: 768 * 1024, before }, (ctx) => {
    const { body, token } = ctx, version = ctx.req.headers['mcp-protocol-version'];
    if (version !== undefined && !PROTOCOLS.includes(version) && !switchesOff(body)) throw new HttpError(400, 'unsupported_protocol_version', `This hub speaks ${PROTOCOLS.join(', ')}.`);
    const one = (m) => {
      // Checked each time: the owner may have revoked it since.
      const still = col.tokens.get(token.id); // with the permissions it has now
      if (!still) throw new HttpError(401, 'unauthorized', 'A valid access token is required.');
      return dispatch(m, still, ctx.ip);
    };
    const answer = (replies) => {
      if (replies.length) return Array.isArray(body) ? { __status: 200, body: replies } : replies[0];
      ctx.res.writeHead(202, { 'Cache-Control': 'no-store' });
      return ctx.res.end();
    };
    if (!Array.isArray(body)) {
      const reply = one(body), send = (r) => answer([r].filter(Boolean));
      return reply instanceof Promise ? reply.then(send) : send(reply);
    }
    return (async () => {
      const replies = [];
      for (const m of body.slice(0, 20)) {
        replies.push(await one(m));
        await breathe(); // however much an agent asks for, everybody else gets a turn in between
      }
      return answer(replies.filter(Boolean));
    })();
  });
  // No server-initiated stream and no sessions: GET and DELETE are not offered.
  const no = () => {
    const e = new HttpError(405, 'method_not_allowed');
    e.headers = { Allow: 'POST' };
    throw e;
  };
  route('GET', '/mcp', { auth: 'open' }, no);
  route('DELETE', '/mcp', { auth: 'open', emptyOk: true }, no);
}
