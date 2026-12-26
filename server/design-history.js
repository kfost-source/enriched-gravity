// SPDX-License-Identifier: AGPL-3.0-or-later
// The state of a design before each change, so that the owner can go back to it (design-back.js). A row holds only the
// parts that its change replaced: a part that is null was still the same after it, so it is found in a later row or in
// the project as it is now. Nothing here is ever given to an AI connection: earlier designs belong to the owner alone.
import crypto from 'node:crypto';
import { db } from './store.js';
import * as S from './security.js';

export const KEEP = 20; // of the owner's changes, and as many of the AI connections'
const MOST_BYTES = 4 * 1024 * 1024; // for each of the two, per project
const PARTS = ['channels', 'scene', 'guide'];

const q = {
  add: db.prepare('INSERT INTO design_changes (project, ts, actor, how, what, channels, scene, guide, bytes, fresh) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  list: db.prepare('SELECT id, ts, actor, how, what, gone FROM design_changes WHERE project = ? ORDER BY id DESC'),
  from: db.prepare('SELECT id, actor, how, what, gone, channels, scene, guide, fresh FROM design_changes WHERE project = ? AND id >= ? ORDER BY id'),
  sizes: db.prepare("SELECT id, actor = 'owner' AS own, bytes FROM design_changes WHERE project = ? ORDER BY id DESC"),
  row: db.prepare('SELECT * FROM design_changes WHERE id = ?'),
  guides: db.prepare('SELECT id, guide FROM design_changes WHERE project = ? AND id < ? AND guide IS NOT NULL ORDER BY id DESC'),
  older: db.prepare('SELECT * FROM design_changes WHERE project = ? AND id < ? ORDER BY id DESC LIMIT 1'),
  newer: db.prepare('SELECT id FROM design_changes WHERE project = ? AND id > ? ORDER BY id LIMIT 1'),
  channels: db.prepare('SELECT channels FROM design_changes WHERE project = ? AND channels IS NOT NULL'),
  merge: db.prepare('UPDATE design_changes SET channels = coalesce(channels, :channels), scene = coalesce(scene, :scene), guide = coalesce(guide, :guide), fresh = :fresh WHERE id = :id'),
  ticks: db.prepare('UPDATE design_changes SET guide = ? WHERE id = ?'),
  // 1: the owner made the change that went, 2: an AI connection. The first one counts, because it made the state that this row keeps.
  gap: db.prepare('UPDATE design_changes SET gone = CASE WHEN gone THEN gone ELSE ? END WHERE id = ?'),
  drop: db.prepare('DELETE FROM design_changes WHERE id = ?'),
};

const kindOf = (c) => `${c.kind} ${c.type}`;
/** What a sensor or output is, as far as its history goes. */
const natureOf = (c) => `${kindOf(c)} ${c.unit}`;

/**
 * Sensors and outputs that this change brings in, or makes into something else: { key: [nature] }. A new unit has a "~"
 * before it: it is still the same sensor, so that alone is no reason against going back, unless the key was given anew.
 */
function freshIn(before, after) {
  const was = new Map(before.map((c) => [c.key, c])), out = {};
  for (const c of after) {
    const old = was.get(c.key);
    if (!old || kindOf(old) !== kindOf(c)) out[c.key] = [natureOf(c)];
    else if (old.unit !== c.unit) out[c.key] = [`~${natureOf(c)}`];
  }
  return out;
}
/**
 * The number of the next design. It is a time, so that after an older copy of the data was put back, no design gets a number that
 * a page or an AI connection has read with another one before. If the clock is behind, chance makes that unlikely.
 */
export function nextRevision(p) {
  const ahead = p.revision - S.now();
  return ahead < 0 ? S.now() : p.revision + (ahead > 60_000 ? crypto.randomInt(1, 100_000) : 1);
}

/** Has the key of `c` stood for something else, by what is known of it since? */
export const wasOther = (natures, c) => !!natures && [...natures].some((n) => n[0] !== '~') && [...natures].some((n) => n.replace('~', '') !== natureOf(c));

/**
 * Keys to which an AI connection would give another meaning with these channels, so that a design of the owner that is
 * kept could not come back: its history would be mixed with something else.
 */
export function wouldClose(p, channels) {
  const add = Object.entries(freshIn(p.channels, channels)), rows = q.from.all(p.id, 0), natures = new Map(), out = new Set();
  let state = p.channels;
  for (let i = rows.length; ; i--) {
    // The owner made this state, or changed it. So may the one that made a state have been, if its row is gone.
    if (i === 0 || rows[i - 1].actor === 'owner' || rows[i]?.actor === 'owner' || rows[i]?.gone === 1) {
      const mine = new Map(state.map((c) => [c.key, c]));
      for (const [key, more] of add) {
        const c = mine.get(key), before = natures.get(key) ?? [];
        if (c && !wasOther(new Set(before), c) && (wasOther(new Set([...before, ...more]), c) || more.some((n) => n[0] !== '~' && !n.startsWith(`${kindOf(c)} `)))) out.add(key);
      }
    }
    if (i === 0) return [...out];
    for (const [key, more] of Object.entries(JSON.parse(rows[i - 1].fresh))) natures.set(key, [...(natures.get(key) ?? []), ...more]);
    if (rows[i - 1].channels !== null) state = JSON.parse(rows[i - 1].channels);
  }
}

/** Every key that the kept changes know of, also of what is gone. */
export function keysKept(p) {
  const keys = new Set();
  for (const r of q.from.all(p.id, 0)) for (const key of [...Object.keys(JSON.parse(r.fresh)), ...JSON.parse(r.channels ?? '[]').map((c) => c.key)]) keys.add(key);
  return keys;
}

/**
 * Keeps what the project is now, before `next` replaces parts of it. Call it in the transaction that saves the change,
 * and before the project is updated.
 * @param next { channels?, scene?, guide? } @param how 'hand', 'design' or 'back' @param what the change in words
 * @returns the number of the change, or null if it changes nothing
 */
export function keepBefore(p, next, { ts, actor = 'owner', how, what }) {
  const old = PARTS.map((k) => (next[k] === undefined || JSON.stringify(next[k]) === JSON.stringify(p[k]) ? null : JSON.stringify(p[k])));
  if (old.every((x) => x === null)) return null;
  // What comes back was checked against its history already, so it is not a new one.
  const fresh = next.channels && how !== 'back' ? freshIn(p.channels, next.channels) : {};
  const id = Number(q.add.run(p.id, ts, actor, how, what.slice(0, 400), ...old, Buffer.byteLength(old.join('')), JSON.stringify(fresh)).lastInsertRowid);
  prune(p.id, next.channels ?? p.channels);
  return id;
}

/**
 * The oldest go first. An AI connection cannot push the owner's changes out: the two are counted apart, and what a row
 * takes over from one that goes does not count for it. Of several changes of AI connections in a row, the first one is
 * the way back to the owner's own design, so it goes last.
 */
function prune(project, now) {
  const seen = [{ n: 0, bytes: 0 }, { n: 0, bytes: 0 }], out = [], rows = q.sizes.all(project);
  const isFirst = (i) => !rows[i].own && (i === rows.length - 1 || !!rows[i + 1].own);
  for (const r of [...rows.filter((_, i) => i === 0 || isFirst(i)), ...rows.filter((_, i) => i > 0 && !isFirst(i))]) {
    const s = seen[r.own];
    s.n++;
    s.bytes += r.bytes;
    if (s.n > KEEP || (s.bytes > MOST_BYTES && s.n > 1)) out.push(r.id);
  }
  for (const id of out) drop(project, id, now);
}

/** The last tick of a step is the one that counts. So each goes to the next older guide that has this step. */
function passTicks({ project, id, guide: later }) {
  const done = new Map(JSON.parse(later).steps.map((s) => [s.id, s.done]));
  for (const row of q.guides.all(project, id)) {
    const guide = JSON.parse(row.guide), here = guide.steps.filter((s) => done.has(s.id));
    if (here.some((s) => s.done !== done.get(s.id))) q.ticks.run(JSON.stringify({ ...guide, steps: guide.steps.map((s) => (done.has(s.id) ? { ...s, done: done.get(s.id) } : s)) }), row.id);
    for (const s of here) done.delete(s.id);
    if (!done.size) break;
  }
}

/** Takes one row out. What it knew goes to the one before it, so that the way back to that one stays right. */
function drop(project, id, now) {
  const row = q.row.get(id), older = q.older.get(project, id), newer = q.newer.get(project, id);
  if (older) {
    const fresh = JSON.parse(older.fresh), more = Object.entries(JSON.parse(row.fresh));
    if (more.length) {
      // Only keys that an earlier state could bring back matter. So this cannot grow without end.
      const known = new Set(now.map((c) => c.key));
      for (const { channels } of q.channels.all(project)) for (const c of JSON.parse(channels)) known.add(c.key);
      for (const [key, natures] of more) if (known.has(key)) fresh[key] = [...new Set([...(fresh[key] || []), ...natures])];
    }
    if (row.guide && older.guide) passTicks(row); // otherwise the older one takes the guide over, ticks and all
    q.merge.run({ id: older.id, channels: row.channels, scene: row.scene, guide: row.guide, fresh: JSON.stringify(fresh) });
  }
  if (newer) q.gap.run(row.actor === 'owner' ? 1 : 2, newer.id);
  q.drop.run(id);
}

/** Newest first. gone: changes before this one are no longer kept. */
export const changesOf = (project) => q.list.all(project).map((r) => ({ ...r, gone: !!r.gone }));

/**
 * The design as it was before the change `id`, or null if that is not kept.
 * fresh: what each key has stood for since, where it was given anew. steps: those of all guides since, the newest last, for their ticks.
 */
export function before(p, id) {
  const rows = q.from.all(p.id, id);
  if (rows[0]?.id !== id) return null;
  const design = Object.fromEntries(PARTS.map((k) => {
    const row = rows.find((r) => r[k] !== null);
    return [k, row ? JSON.parse(row[k]) : p[k]];
  }));
  const fresh = new Map();
  for (const r of rows) for (const [key, natures] of Object.entries(JSON.parse(r.fresh))) fresh.set(key, new Set([...(fresh.get(key) || []), ...natures]));
  return { ...design, how: rows[0].how, what: rows[0].what, fresh, steps: rows.flatMap((r) => (r.guide === null ? [] : JSON.parse(r.guide).steps)) };
}
