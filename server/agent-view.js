// SPDX-License-Identifier: AGPL-3.0-or-later
// What an AI connection reads, put so that it needs no guessing: times as a clock shows them, names beside keys, and
// states in words. Nothing here says anything about alerts outside the app: neither places nor addresses.
import { col } from './store.js';
import { readsAll } from './oauth.js';
import { words } from '../public/js/alert-words.js';
import { alertsNow, alertsOver } from './alerts.js';
import { automationView } from './automation.js';
import { agentCommands, history, latest, linksOf, nodeView, sourceName } from './telemetry.js';
import { namesIn } from './names.js';
import { HttpError, now } from './security.js';

const HERE = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const clocks = new Map();
function clockIn(zone) {
  if (!clocks.has(zone)) {
    if (clocks.size > 50) clocks.clear();
    clocks.set(zone, new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short', timeStyle: 'medium' }));
  }
  return clocks.get(zone);
}
/** The zone of the project's schedules. Without any, that of the hub's computer. */
function zoneOf(project) {
  const { doc } = automationView(project);
  return doc.timeZone === 'UTC' && !doc.programs.length ? HERE : doc.timeZone;
}
const utc = (minutes) => `UTC${minutes < 0 ? '-' : '+'}${Math.floor(Math.abs(minutes) / 60)}${minutes % 60 ? `:${String(Math.abs(minutes % 60)).padStart(2, '0')}` : ''}`;
/**
 * Every time in an answer is written like `now`. One from before the clocks were changed says so, because an hour can come twice.
 * @param token only a connection that may read schedules hears which time zone they have
 */
export function timesFor(project, token) {
  const zone = project && readsAll(token) ? zoneOf(project) : HERE, clock = clockIn(zone);
  const ahead = (t, text) => Math.round((Date.parse(`${text.replace(' ', 'T')}Z`) - t) / 60_000);
  const today = now(), here = clock.format(today), offset = ahead(today, here);
  const at = (t) => {
    if (!Number.isFinite(t)) return null;
    const text = clock.format(t), other = ahead(t, text);
    return other === offset ? text : `${text} (${utc(other)})`;
  };
  return { head: { now: here, time_zone: zone, utc_offset: utc(offset) }, at };
}

/** Nobody knows how old something from the future is: the clock of the hub was set back since. */
const secondsSince = (t) => (t === null || t - now() > 5000 ? null : Math.max(0, Math.round((now() - t) / 1000)));
export function latestFor(project, at) {
  return Object.fromEntries(Object.entries(latest(project.id)).map(([key, x]) => [key, { ...x, time: at(x.t), age_seconds: secondsSince(x.t) }]));
}

const STATUS = {
  pending: 'waiting for the controller to ask for it', sent: 'sent to the controller, not confirmed yet', acked: 'confirmed',
  expired: 'NOT confirmed in time: do not assume that it was carried out', superseded: 'replaced by a newer command',
};
export function commandsFor(project, tokenId, at) {
  return agentCommands(project.id, tokenId).map((c) => ({ id: c.id, channel: c.channel, value: c.value, time: at(c.wall), status: c.status, meaning: STATUS[c.status] }));
}

const unknownChannel = (project, key) => new HttpError(404, 'unknown_channel', `No channel called "${key}". The keys are: ${project.channels.map((c) => c.key).join(', ') || 'none yet'}.`);
const mustHave = (project, key) => { if (!project.channels.some((c) => c.key === key)) throw unknownChannel(project, key); };

export async function telemetryFor(project, { channel, minutes = 60 }, token) {
  const { head, at } = timesFor(project, token), out = { ...(project.archived && { archived: 'The owner has put this project into the archive: nothing in it runs until the owner takes it out, and in Simulation its values stand still.' }), source: sourceName(project), ...head, latest: latestFor(project, at) };
  const sent = commandsFor(project, token.id, at);
  if (sent.length) out.your_commands = sent;
  if (channel !== undefined) {
    mustHave(project, channel);
    const { points, means } = await history(project, channel, minutes);
    Object.assign(out, { history_channel: channel, history_from: at(now() - minutes * 60_000), history_to: head.now, history_columns: ['time', 'value'], history: points.map(([t, v]) => [at(t), v]) });
    if (means) Object.assign(out, { history_averages_columns: ['time', 'average', 'number of readings'], history_averages: means.map(([t, ...rest]) => [at(t), ...rest]) });
  }
  return out;
}

/** What brings the readings, in words. An address or a key is never in it. */
const KINDS = { program: 'found in the home by the program on a computer there', homeassistant: 'Home Assistant', webhook: 'sends its readings to a secret address' };
export function equipmentFor(project, at) {
  const name = new Map(namesIn(project).map((c) => [c.key, c.label])), called = (keys) => keys.map((k) => ({ key: k, name: name.get(k) ?? k }));
  return [
    ...col.nodes.all().filter((n) => n.projectId === project.id).map(nodeView).map((n) => ({
      name: n.name, kind: 'controller, or a program on a computer in the home', online: n.online, last_heard: at(n.lastSeen), feeds: called(n.channels.filter((k) => name.has(k))),
      ...(n.unused.length && { sends_also: n.unused.map(({ key, type }) => ({ key, type })) }),
    })),
    ...linksOf(project.id).filter((l) => l.channels.length || !l.node).map((l) => {
      const kind = col.links.get(l.id)?.connector;
      return { name: l.name, kind: KINDS[kind] ?? (kind || KINDS.webhook), online: l.online, last_heard: at(l.lastSeen), feeds: called(l.channels) };
    }),
  ];
}
/** Those that share a name with another one: key -> the name as the app shows it, with where it comes from. */
export const sharedNames = (project) => Object.fromEntries(namesIn(project).filter((c) => c.from).map((c) => [c.key, c.label]));

const MOST_ALERTS = 100;
/** Open alerts, and the last ones of one project that ended. */
export function alertsFor(project, token) {
  const { head, at } = timesFor(project, token), open = alertsNow(project?.id);
  const say = (a) => {
    const [title, text] = words(a, a.cleared != null || !!a.recovering, at);
    return {
      ...(a.project ? { project_id: a.project, project: a.projectName } : { project: 'the hub itself' }), what: title, more: text, about: a.subject,
      source: a.simulated ? 'simulation' : 'live hardware', since: at(a.opened), ...(a.cleared != null && { ended: at(a.cleared), ended_because: ENDED[a.reason] ?? a.reason }),
      ...(a.cleared == null && { seen_by_owner: a.acked != null, ...(a.snoozed > now() && { owner_wants_quiet_until: at(a.snoozed) }) }),
    };
  };
  return { ...head, open: open.slice(0, MOST_ALERTS).map(say), ...(open.length > MOST_ALERTS && { more_open: open.length - MOST_ALERTS }), ...(project && { ended: alertsOver(project.id, 20).map(say) }) };
}
const ENDED = { archived: 'the project was archived', over: 'the problem was over', limit: 'the limit was changed', removed: 'it is not watched any more', source: 'the project switched between Simulation and live hardware' };

const IN_CHARGE = { stop: 'the emergency stop', limit: 'a limit', program: 'a schedule or rule', idle: 'schedules and rules: none of them wants it on now' };
function inCharge(o) {
  if (o.manualLeftMs && !['stop', 'limit'].includes(o.by)) return `set by ${o.manualBy ? 'an AI connection' : 'the owner'}, for another ${Math.ceil(o.manualLeftMs / 60_000)} min`;
  if (o.by === 'idle' && !o.automatic) return 'nobody: it is being switched off';
  return IN_CHARGE[o.by] ?? 'no schedule, rule or limit. It keeps the value that it was given last';
}

const DAYS = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
/** Schedules, rules, limits and the emergency stop, with the names of what they use. */
export function automationFor(project, token) {
  const v = automationView(project), { head, at } = timesFor(project, token), name = new Map(namesIn(project).map((c) => [c.key, c.label]));
  const called = (key) => name.get(key) ?? key;
  return {
    ...head, source: sourceName(project),
    emergency_stop: v.stop ? { on: true, meaning: 'Every output is told to stay at its safe value until the owner releases the stop in the app.', reason: v.offReason } : { on: false },
    ...(v.broken && { problem: 'The saved schedules and limits cannot be read. The owner sees more on the Automation tab.' }),
    schedules_and_rules_run: v.enabled, ...(!v.enabled && { why_not: v.offReason ?? 'The owner has not switched them on.' }), note: 'Schedules and rules run in Simulation only.',
    schedules_and_rules: v.doc.programs.map((p) => ({ ...p, output_name: called(p.output), ...(p.sensor && { sensor_name: called(p.sensor) }), ...(p.days && { days: p.days.map((d) => DAYS[d]) }), ...(v.faults[p.id] && { problem: v.faults[p.id] }) })),
    ...(v.proposals.length && { suggested: v.proposals.map((x) => ({ ...x.program, ...(x.program.days && { days: x.program.days.map((d) => DAYS[d]) }), suggested_by: x.by.slice(3), suggested_at: at(x.created), state: x.problem ? `It can't be used any more: ${x.problem}` : 'waits until the owner has checked and saved it' })) }),
    limits: Object.fromEntries(Object.entries(v.doc.limits).map(([key, L]) => [key, { name: called(key), ...L }])),
    ...(v.unprotected.length && { controllers_that_do_not_confirm_the_limits: v.unprotected }),
    outputs: Object.fromEntries(Object.entries(v.outputs).map(([key, o]) => [key, {
      name: called(key), safe_value: o.safe, controlled_by: inCharge(o), ...(o.name && { schedule_or_rule: o.name }), ...(o.reason && { reason: o.reason }),
      ...(o.refused && { may_not_run_now: o.refused }), ...(o.todayMs && { ran_today_seconds: Math.round(o.todayMs / 1000) }),
    }])),
    newest_events: v.log.slice(0, 20).map(({ ts, ...row }) => ({ time: at(ts), ...row })),
  };
}
