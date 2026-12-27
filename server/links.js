// SPDX-License-Identifier: AGPL-3.0-or-later
// Links: a secret address of the hub that equipment sends readings to. Almost anything can call a web
// address, so this is how a hub on a web server gets data from devices it knows nothing about.
//
// A link only ever brings readings in. It gives nothing back that is private, cannot command an output,
// and cannot add anything to the project: what arrives is remembered as a list of names, and the owner
// picks from it what becomes a sensor on the dashboard. Controllers with outputs use the signed
// protocol in telemetry.js instead.
import { mustBeActive } from './archive.js';
import { flatten, offered, readings, suggest, MAX_FIELDS } from './link-format.js';
import { log } from './log.js';
import { col, audit, transaction } from './store.js';
import * as S from './security.js';
import { HttpError } from './security.js';
import { addChannels, keyInUse, keyUsedOnce } from './channels.js';
import { broadcast, ingest, ingestOld, isNews, linkView, recall, setLinks } from './telemetry.js';
import { isUnsaved, save, saveAgain } from './last-words.js';
import { canBe, hear, letGo, spoken, turned, wordOf } from './word.js';
import { warnStates } from './schema.js';
import { sourceGone } from './alerts.js';

const now = S.now;
const MINUTE = 60_000, HOUR = 60 * MINUTE;
const MAX_LINKS = 20;
const LEAST = 2 * MINUTE, MOST = 26 * HOUR; // how long a reading may be missing before it counts as gone

const sensorOf = (project, key) => project.channels.find((c) => c.key === key && c.kind === 'sensor');

/**
 * How long this reading may stay away: four times its usual gap, in steps, so that open pages are not told
 * about every small change. A switch or a door speaks only when something happens.
 */
export function quietAfter(field) {
  if (field.type === 'boolean') return MOST;
  if (!field.gap) return 3 * HOUR; // heard once: nobody knows yet how often it comes
  let ms = LEAST;
  while (ms < field.gap * 4 && ms < MOST) ms *= 2;
  return Math.min(ms, MOST);
}

/** What arrived, for the owner's list. */
function view(link) {
  const project = col.projects.get(link.projectId);
  return {
    ...linkView(link),
    connector: link.connector,
    full: link.fields.length >= MAX_FIELDS,
    fields: link.fields.map((f) => ({ name: f.name, value: f.value ?? null, unit: f.unit, type: f.type, t: f.t ?? null, channel: sensorOf(project, f.channel)?.key ?? null, suggest: suggest(f), ...(f.type === 'boolean' && !link.node && { from: Object.entries(f.words ?? {}).filter(([id, w]) => id && spoken(w)).map(([id, w]) => w.name || id), unnamed: !f.words || spoken(f.words[''] ?? {}) }) })),
  };
}

/** Take in one message, which arrived at t. Returns how many readings reached the project. */
function receive(link, project, found, t = now()) {
  const byName = new Map(link.fields.map((f) => [f.name, f])), values = {}, old = {};
  let news = false, must = isUnsaved(link);
  const setBack = link.lastSeen > t; // the clock was, since the last message: the times from before mean nothing now
  for (const [name, r] of found) {
    let f = byName.get(name);
    if (!f) {
      if (link.fields.length >= MAX_FIELDS) continue;
      link.fields.push((f = { name, type: r.type }));
      byName.set(name, f);
      news = true;
    }
    const at = r.t === undefined ? t : r.t, sensor = f.channel && sensorOf(project, f.channel); // when it was measured; null: nobody knows
    if (sensor && at !== t) old[f.channel] = { v: r.value, t: at };
    // On or off: the state that arrives last is the last one, whatever the clocks say. It may be the only word for hours, so it is saved before the answer goes out.
    const onOff = f.type === 'boolean' || sensor?.type === 'boolean', other = onOff && at !== null && turned(f, r.value);
    // Each device keeps its own word, or the "dry" of one would end the leak of another.
    for (const { value, device } of [...(onOff && r.others?.values() || []), r]) {
      const [word, shared] = onOff || f.words ? wordOf(f, device, (w) => (sensor && warnStates(sensor).low ? canBe(w, false) : canBe(w, true))) : [f, false];
      if (hear(word, value, at !== null && !shared) && onOff) must = true;
      if (word !== f) word.value = value;
    }
    if (r.device) f.from = r.device.id;
    else delete f.from;
    if (!other && at !== t && !isNews(f.value === undefined || setBack ? null : { v: f.value, t: f.t ?? null }, { v: r.value, t: at })) continue;
    if (f.t && at > f.t && !setBack) f.gap = f.gap ? f.gap * 0.7 + Math.min(at - f.t, f.gap * 10) * 0.3 : at - f.t;
    if (r.type !== f.type && !f.channel) f.type = r.type;
    for (const k of ['unit', 'label']) if (r[k] && r[k] !== f[k]) { f[k] = r[k]; news = true; }
    f.value = r.value;
    f.t = at;
    if (sensor && at === t) values[f.channel] = r.value;
  }
  const back = !link.node && !linkView(link).online;
  link.lastSeen = t;
  // Simulation and live readings never mix. The names are still remembered, so that everything can be set up first.
  const accepted = project.sim?.enabled ? 0 : (Object.keys(values).length && ingest(project, values, {}, t, !!link.node)) + ingestOld(project, old);
  if (must || news || back || !(t - (link.saved || 0) < MINUTE)) save(col.links, link, must);
  if (back) broadcast(project.id, 'nodes', {});
  return accepted;
}

/**
 * The program at the equipment tells which sensors it has found, by name only: readings from a door or a motion sensor
 * stay at home until the owner picks them. Returns what goes into the reply: the names that were picked, and
 * whether to send the list (again). An output cannot be offered, and the program ignores a name it did not offer.
 */
function fromNode(node, project, body) {
  if (body.found === undefined && body.readings === undefined) return {};
  let link = col.links.find((l) => l.node === node.id);
  if (body.found !== undefined) {
    const list = offered(body.found), old = new Map((link?.fields || []).map((f) => [f.name, f]));
    const fields = [...list].map(([name, f]) => { const was = old.get(name); return was?.channel ? { ...was, ...f, type: was.type } : { ...was, ...f }; });
    // What was picked stays in the list while it is away.
    for (const [name, f] of old) if (f.channel && !list.has(name)) fields.unshift(f);
    // Too many: those go that nobody picked, the last ones first.
    for (let i = fields.length - 1; i >= 0 && fields.length > MAX_FIELDS; i--) if (!fields[i].channel) fields.splice(i, 1);
    if (!link || JSON.stringify(fields) !== JSON.stringify(link.fields)) {
      const id = link?.id ?? `l_${S.rid(9)}`;
      link = col.links.put(id, { id, node: node.id, projectId: project.id, name: node.name, connector: 'program', created: now(), lastSeen: null, ...link, fields });
      broadcast(project.id, 'nodes', {});
    }
  }
  if (!link) return { picked: [], find: true };
  const picked = link.fields.filter((f) => f.channel && sensorOf(project, f.channel));
  const t = now(), said = readings(body.readings, t), mine = new Map(picked.filter((f) => said.has(f.name)).map((f) => [f.name, said.get(f.name)]));
  if (mine.size) receive(link, project, mine, t); // the same time, or a reading from now would look like an old one
  return { picked: picked.map((f) => f.name) };
}
setLinks({ quietAfter, fromNode, sourceGone });

/**
 * Links go together with their controller or project. A version of the hub from before links, started on the same data,
 * leaves them behind, and nobody could remove them afterwards.
 */
export function startLinks() {
  const left = col.links.all().filter((l) => !col.projects.get(l.projectId) || (l.node && !col.nodes.get(l.node)));
  if (!left.length) return;
  try {
    transaction(() => left.forEach((l) => col.links.del(l.id)));
  } catch (e) {
    log.warn('links_not_removed', 'Links of a controller or project that is gone could not be removed. The next start tries again.', { error: e }); // the hub starts all the same
  }
}

/** Its address must not work again, whichever backup is restored: see carryLinks() in backup.js. Call it in the transaction that ends it. */
function endAddress(link, next = null) {
  if (link.hash) col.meta.put('ended', { id: 'ended', links: { ...col.meta.get('ended')?.links, [link.hash]: next } });
}

export function registerLinks(route) {
  setInterval(saveAgain, 10_000).unref();
  const projectOf = (id) => {
    const p = col.projects.get(id);
    if (!p) throw new HttpError(404, 'not_found');
    return p;
  };
  const linkOf = (ctx) => {
    const l = col.links.get(ctx.params.id);
    if (!l) throw new HttpError(404, 'not_found');
    return l;
  };
  const linksOf = (pid) => col.links.all().filter((l) => l.projectId === pid && !l.node), allOf = (pid) => col.links.all().filter((l) => l.projectId === pid);

  route('GET', '/api/projects/:id/links', { auth: 'session' }, (ctx) => ({ links: allOf(projectOf(ctx.params.id).id).map(view) }));

  route('POST', '/api/projects/:id/links', { auth: 'sudo' }, (ctx) => {
    const p = projectOf(ctx.params.id);
    mustBeActive(p);
    if (linksOf(p.id).length >= MAX_LINKS) throw new HttpError(400, 'too_many_links', `A project can have up to ${MAX_LINKS} links. Remove one that you no longer use.`);
    const secret = S.rid(32), id = `l_${S.rid(9)}`;
    const link = { id, projectId: p.id, name: S.cleanText(ctx.body.name, 60, 'Equipment'), connector: S.cleanText(ctx.body.connector, 40, ''), hash: S.sha256(secret), created: now(), lastSeen: null, fields: [] };
    transaction(() => {
      col.links.put(id, link);
      audit('owner', 'link_created', `${p.name}: "${link.name}"`, ctx.ip);
    });
    broadcast(p.id, 'nodes', {});
    return { link: view(link), secret }; // shown once; the hub keeps only its hash
  });

  route('POST', '/api/links/:id/secret', { auth: 'sudo', emptyOk: true }, (ctx) => {
    const link = linkOf(ctx), secret = S.rid(32);
    if (link.node) throw new HttpError(400, 'not_a_link', 'A controller has a key of its own.');
    transaction(() => {
      endAddress(link, S.sha256(secret));
      col.links.update(link.id, { hash: S.sha256(secret) });
      audit('owner', 'link_renewed', `"${link.name}"`, ctx.ip);
    });
    return { link: view(link), secret };
  });

  route('DELETE', '/api/links/:id', { auth: 'sudo', emptyOk: true }, (ctx) => {
    const link = linkOf(ctx);
    if (link.node) throw new HttpError(400, 'not_a_link', 'Remove the controller instead.');
    transaction(() => {
      endAddress(link);
      col.links.del(link.id);
      audit('owner', 'link_removed', `"${link.name}"`, ctx.ip);
    });
    sourceGone(link.projectId, link.fields.map((f) => f.channel));
    broadcast(link.projectId, 'nodes', {});
    return { ok: true };
  });

  /**
   * add: [{ name, to }] shows a reading in a sensor the project has, and [{ name, label, unit, min, max }] in a new one.
   * remove: [name] ends that. The sensor and its history stay.
   */
  route('POST', '/api/links/:id/fields', { auth: 'session' }, (ctx) => {
    const link = linkOf(ctx), p = projectOf(link.projectId);
    const { add = [], remove = [] } = ctx.body;
    if (!Array.isArray(add) || !Array.isArray(remove) || add.length + remove.length > MAX_FIELDS) throw new HttpError(400, 'bad_value');
    const added = [], keys = new Set(), goes = new Map();
    /** A group for each device with several readings, or the one that the owner has moved its other sensors to. */
    const groupOf = ({ device }) => {
      const its = device ? link.fields.filter((x) => x.device === device) : [], now = new Set(its.map((x) => sensorOf(p, x.channel)?.group).filter(Boolean));
      return now.size === 1 ? [...now][0] : its.length > 1 ? device : link.name.slice(0, 40);
    };
    for (const a of add) {
      const f = link.fields.find((x) => x.name === a?.name);
      if (!f) throw new HttpError(400, 'unknown_reading', 'That reading has not arrived on this link.');
      if (goes.has(f.name)) throw new HttpError(400, 'bad_value', 'A reading is in the list twice.');
      if (a.to !== undefined) {
        const c = sensorOf(p, a.to);
        if (!c) throw new HttpError(400, 'unknown_channel', 'The project has no such sensor.');
        if ((c.type === 'boolean') !== (f.type === 'boolean')) throw new HttpError(400, 'wrong_type', `${c.label} is ${c.type === 'boolean' ? 'an on/off sensor' : 'a number'}, and this reading is not.`);
        if ([...goes.values()].includes(c.key)) throw new HttpError(400, 'bad_value', `Two readings cannot both go to ${c.label}.`);
        goes.set(f.name, c.key);
        continue;
      }
      const base = suggest(f), c = { ...base, key: undefined, kind: 'sensor', group: groupOf(f) };
      for (const k of ['label', 'unit', 'min', 'max']) if (a[k] !== undefined && (f.type !== 'boolean' || k === 'label')) c[k] = a[k];
      // A free key, however alike the names are, and not one from before: the history of a removed sensor stays its own.
      let key = base.key;
      for (let n = 2; keys.has(key) || keyInUse(p, key) || keyUsedOnce(p, key); n++) key = `${base.key.slice(0, 36)}_${n}`;
      keys.add((c.key = key));
      added.push(c);
      goes.set(f.name, key);
    }
    const taken = new Set(goes.values()), changed = new Set(); // sensors that get their readings from somewhere else now, or from nowhere
    const without = (f) => { const { channel: _, ...rest } = f; changed.add(f.channel); return rest; };
    const goesTo = (f, to) => {
      if (f.channel === to) return f;
      if (f.channel) changed.add(f.channel);
      changed.add(to);
      return { ...f, channel: to };
    };
    const write = () => {
      // One sensor, one origin: whatever brought it before no longer does.
      for (const l of allOf(p.id)) {
        const fields = l.fields.map((f) => {
          if (l === link && goes.has(f.name)) return goesTo(f, goes.get(f.name));
          return taken.has(f.channel) || (l === link && remove.includes(f.name)) ? without(f) : f;
        });
        if (fields.some((f, i) => f !== l.fields[i])) col.links.update(l.id, { fields });
      }
      // A controller that is still there goes on saying what it knows.
      for (const n of col.nodes.all()) if (n.projectId === p.id && [...taken].some((key) => changed.has(key) && n.words?.[key])) {
        const words = structuredClone(n.words);
        for (const [key, w] of Object.entries(words)) if (taken.has(key) && changed.has(key)) letGo(w);
        col.nodes.update(n.id, { words });
      }
      if (goes.size || remove.length) audit('owner', 'link_readings', `${p.name}: "${link.name}", ${goes.size} added, ${remove.length} removed`, ctx.ip);
    };
    if (added.length) addChannels(p, added, ctx.ip, write); // checks every field
    else transaction(write);
    // Show what is known at once, with its own time: some devices speak only a few times a day.
    sourceGone(p.id, [...changed]);
    if (!p.sim?.enabled) for (const f of link.fields) if (goes.has(f.name) && f.t && f.t <= now()) ingest(p, { [f.channel]: f.value }, {}, f.t);
    recall(p);
    broadcast(p.id, 'nodes', {});
    return { link: view(link), revision: p.revision };
  });

  // Equipment -> hub. The secret in the address is all there is, so it is looked up before the body is taken in, and again
  // afterwards: a body can take a while to arrive, and by then the owner may have removed the link or renewed its address.
  const linkAt = (ctx) => {
    const hash = S.sha256(ctx.params.secret);
    const link = col.links.find((l) => l.hash && S.safeEqual(l.hash, hash));
    if (!link || !col.projects.get(link.projectId)) throw new HttpError(404, 'unknown_link', 'This address is not in use. Make a new one in the hub.');
    return link;
  };
  const known = (ctx) => {
    if (!S.rateLimit(`link:${linkAt(ctx).id}`, 300, MINUTE)) throw new HttpError(429, 'rate_limited', 'At most 300 messages a minute.');
  };
  const take = (ctx) => {
    const link = linkAt(ctx), project = projectOf(link.projectId);
    const found = flatten(ctx.raw, ctx.query);
    const accepted = found.size ? receive(link, project, found) : 0;
    if (isUnsaved(link)) throw new HttpError(503, 'not_saved', 'The hub has the reading, but could not save it. Send it again.'); // it may be the only word for hours
    return { ok: true, readings: found.size, accepted, mode: project.sim?.enabled ? 'simulation' : 'live' };
  };
  route('POST', '/api/in/:secret', { auth: 'open', limit: 64 * 1024, before: known, anyType: true }, take);
  route('PUT', '/api/in/:secret', { auth: 'open', limit: 64 * 1024, before: known, anyType: true }, take);
  // Some devices, such as Shelly, can only open an address, with the readings after the question mark.
  route('GET', '/api/in/:secret', { auth: 'open', before: known }, take);
}
