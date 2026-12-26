// SPDX-License-Identifier: AGPL-3.0-or-later
// Model Context Protocol endpoint (Streamable HTTP, stateless, JSON responses).
// This is what turns the instance into a connector for Claude and a plugin for
// ChatGPT. Both get the same tools, permissions and limits.
import { setImmediate as breathe } from 'node:timers/promises';
import { log } from './log.js';
import { cfg } from './config.js';
import { col, audit, dispensable } from './store.js';
import * as S from './security.js';
import { HttpError } from './security.js';
import { authenticateBearer } from './oauth.js';
import { connectionLabel } from './agents.js';
import { dosingView } from './dosing-hub.js';
import { DESIGN_GUIDE } from './schema.js';
import { applyDesign, summary, view } from './projects.js';
import { history, latest, queueCommand, sourceName } from './telemetry.js';

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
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
    description: "List the owner's projects with their scale, data source and build progress.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => ({ projects: col.projects.all().map((p) => plainly(summary(p))) }),
  },
  {
    name: 'get_project',
    title: 'Read a project',
    annotations: READ,
    scope: 'read',
    description: "Get one project in full: the owner's settings and brief (a setting that says \"not decided\" is for you to ask about), the current scene, channels, build guide, connected hardware nodes and latest readings.",
    inputSchema: { type: 'object', properties: { project_id: pid }, required: ['project_id'], additionalProperties: false },
    run: (a) => {
      const v = view(project(a));
      // Plants the owner has switched off stay saved, but are not something to design for.
      const settings = Object.fromEntries(Object.entries({ ...v.settings, ...(v.settings.growMethod === 'none' && { crops: '' }) }).map(([k, x]) => [k, x === null || x === 'undecided' ? NOT_DECIDED : x]));
      if (settings.budget === NOT_DECIDED) delete settings.currency;
      return { ...plainly(v), settings, channels: v.channelDefs, channelDefs: undefined, nodes: v.nodeList, nodeList: undefined, plantRecords: undefined, takenAway: undefined, takenAwayPrint: undefined };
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
    name: 'get_telemetry',
    title: 'Read live values',
    annotations: READ,
    scope: 'read',
    description: 'Latest value of every channel with the time t it was measured, plus recent history when a channel is named. If t is null, nobody knows how old the value is, so do not rely on it. A long history is thinned out to the lowest and highest reading of each stretch of time; history_averages then has [time, average, number of readings] for each stretch.',
    inputSchema: {
      type: 'object',
      properties: { project_id: pid, channel: { type: 'string', description: 'Optional channel key for history.' }, minutes: { type: 'number', description: 'History window, default 60.' } },
      required: ['project_id'],
      additionalProperties: false,
    },
    run: async (a) => {
      const p = project(a);
      const out = { source: sourceName(p), latest: latest(p.id) };
      if (a.channel) {
        if (!p.channels.some((c) => c.key === a.channel)) throw new HttpError(404, 'unknown_channel', `No channel called "${S.plain(a.channel)}".`);
        const { points, means } = await history(p, a.channel, Number(S.plain(a.minutes)) || 60);
        out.history = points;
        if (means) out.history_averages = means;
      }
      return out;
    },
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
    title: 'Send a hardware command',
    annotations: ACT,
    scope: 'control',
    description: 'Set an actuator channel (for example open a valve to 40 %). Only works when the owner enabled AI control for the project. Values outside the channel limits are refused. Read get_telemetry first and pass on its source: a command for real hardware is refused without it. Confirm with the owner before actuating real hardware.',
    inputSchema: {
      type: 'object',
      properties: { project_id: pid, channel: { type: 'string' }, value: { type: ['number', 'boolean'] }, source: { type: 'string', enum: ['simulation', 'live hardware'], description: 'What you expect to move, as get_telemetry reported it. The command is refused if the owner has switched since. Only switching off (0, or the minimum) works without it.' } },
      required: ['project_id', 'channel', 'value'],
      additionalProperties: false,
    },
    run: (a, who, ip, tokenId) => {
      const p = project(a);
      if (!p.aiControl) throw new HttpError(403, 'ai_control_disabled', 'The owner has not enabled AI control for this project (project Settings tab).');
      return queueCommand(p, S.plain(a.channel), a.value, who, ip, tokenId, { source: a.source });
    },
  },
];

function project(a) {
  const p = col.projects.get(S.plain(a?.project_id));
  if (!p) throw new HttpError(404, 'not_found', 'No such project. Call list_projects.');
  return p;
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
          'Enriched Gravity is the owner\'s self-hosted hub for their own automated systems, whatever those do. Call get_design_guide before designing. Designs are declarative JSON only. Never ask the owner to share passwords, authenticator codes or node keys.',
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
      if (!S.rateLimit(`mcp:${token.id}`, 120, 60_000)) return text('rate_limited: At most 120 tool calls a minute. Wait a moment.', true);
      const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      const done = (result) => {
        if (tool.scope === 'read') dispensable(() => audit(who, `mcp:${tool.name}`, S.plain(args.project_id), ip));
        return text(result);
      };
      const failed = (e) => {
        if (e instanceof HttpError) return text(`${e.code}: ${e.message}`, true);
        log.error('agent_tool_failed', 'MCP tool error.', { tool: tool.name, error: e });
        return text('internal_error', true);
      };
      try {
        const result = tool.run(args, who, ip, token.id);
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
    const { body, token } = ctx;
    const one = (m) => {
      // Checked each time: the owner may have revoked it since.
      if (!col.tokens.get(token.id)) throw new HttpError(401, 'unauthorized', 'A valid access token is required.');
      return dispatch(m, token, ctx.ip);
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
