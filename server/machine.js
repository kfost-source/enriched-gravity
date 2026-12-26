// SPDX-License-Identifier: AGPL-3.0-or-later
// The machine of a project: what it says about itself, and the two requests that its owner can pass on.
// Only the simulated Nutrient Dosing Machine can be asked for now; docs/machine.md has the link to a
// real one. The machine decides by itself: a request is done only once its own state shows it.
import { mustBeActive } from './archive.js';
import { col, audit } from './store.js';
import { HttpError } from './security.js';
import { automationState } from './automation.js';
import { broadcast, simulatedMachine } from './telemetry.js';
import { ZONES } from './machines/ndm3.js';
import { isDone, readMachine, requestFor } from './machines/ndm3-requests.js';

const NAME = 'ndm-v3';
const LOOK_MS = 2000;
const WAIT_MS = 5 * 60_000; // longer than the machine needs to begin
const links = new Map(); // projectId -> { machine, sentAt, last, idleSince }

/** What the hub remembers about requests to exactly this machine. After a change of source it is another one, after a change of channels it is not. */
function linkOf(project) {
  const machine = simulatedMachine(project, NAME), known = links.get(project.id);
  if (!machine) {
    if (known) known.idleSince = null; // it stands still and nobody watches it
    return null;
  }
  if (known?.machine === machine) return known;
  const link = { machine, sentAt: -Infinity, last: null, idleSince: null };
  links.set(project.id, link);
  return link;
}

/** Has the machine done what it was asked for, also if it was late? And since when does it wait? */
function look(project, link) {
  const { last } = link, machine = readMachine(link.machine.state());
  if (machine?.state !== 'IDLE') link.idleSince = null;
  else link.idleSince ??= performance.now();
  if (last?.status !== 'waiting' && last?.status !== 'not seen') return;
  if (isDone(machine, last)) last.status = 'done';
  else if (last.status === 'waiting' && performance.now() - link.sentAt > WAIT_MS) last.status = 'not seen';
  else return;
  broadcast(project.id, 'machine', { status: last.status });
}
function lookAtAll() {
  for (const id of links.keys()) {
    const project = col.projects.get(id), link = project && linkOf(project);
    if (link) look(project, link);
    if (!project) links.delete(id);
  }
}

const idleOf = (link) => (link.idleSince === null ? 0 : performance.now() - link.idleSince);

function view(project) {
  const has = project.channels.some((c) => c.sim?.machine === NAME), link = linkOf(project);
  if (!link) return { has, linked: false };
  look(project, link);
  const machine = readMachine(link.machine.state()), now = { age: 0, sinceLast: performance.now() - link.sentAt, idle: idleOf(link), stop: automationState(project).stop };
  const why = (wish) => requestFor(machine, wish, now).refused || null;
  return {
    has, linked: true, simulated: machine.simulated, state: machine.state, alarms: machine.alarms, unlocked: machine.unlocked, last: link.last,
    zones: machine.zones.map((z) => ({
      zone: z.zone, name: ZONES[z.zone - 1] || null, on: z.on, kit: z.kit, strength: z.strength, most: Math.min(z.most ?? 0, 3.99),
      // What would be refused now, whatever the owner enters.
      goalRefused: why({ what: 'strength', zone: z.zone, value: 0.5 }), sendRefused: why({ what: 'send', zone: z.zone, hasRoom: true }),
    })),
  };
}

export function registerMachine(route) {
  const get = (ctx) => col.projects.get(ctx.params.id) || (() => { throw new HttpError(404, 'not_found'); })();

  route('GET', '/api/projects/:id/machine', { auth: 'session' }, (ctx) => view(get(ctx)));

  route('POST', '/api/projects/:id/machine/request', { auth: 'sudo' }, (ctx) => {
    mustBeActive(get(ctx));
    const project = get(ctx), link = linkOf(project), { what, zone, value, hasRoom, ...others } = ctx.body;
    if (Object.keys(others).length) throw new HttpError(400, 'bad_request', 'Unknown field.');
    if (!link) throw new HttpError(409, 'no_machine', 'There is no machine here that takes requests. For now that works in Simulation only.');
    const wish = what === 'strength' ? { what, zone, value } : { what, zone, hasRoom };
    look(project, link);
    const sinceLast = performance.now() - link.sentAt;
    const { line, refused } = requestFor(readMachine(link.machine.state()), wish, { age: 0, sinceLast, idle: idleOf(link), stop: automationState(project).stop });
    if (refused) throw new HttpError(409, 'machine_refused', refused);
    audit('owner', 'machine_request', `${project.name}: ${line} (simulated)`, ctx.ip); // first: what cannot be written down is not sent
    link.sentAt = performance.now(); // also if it is refused: the machine may have taken it
    const answer = link.machine.request(line);
    link.last = { what, zone, ...(what === 'strength' && { value }), at: Date.now(), status: answer?.ok ? 'waiting' : 'refused' };
    look(project, link);
    broadcast(project.id, 'machine', { status: link.last.status });
    return view(project);
  });

  setInterval(lookAtAll, LOOK_MS).unref();
}
