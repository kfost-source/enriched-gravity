// SPDX-License-Identifier: AGPL-3.0-or-later
// What the owner relies on: which sensors and outputs there are, what they are called, and when they warn.
// An AI connection may add to it, but not change it. On live hardware it is refused. In Simulation it may redesign
// freely, so what the owner had set up is remembered, and the owner is asked before the project goes live.
import { keysKept } from './design-history.js';
import { validateChannels, warnStates } from './schema.js';
import { sha256 } from './security.js';

const isSensor = (c) => c.kind === 'sensor';
const RANGE = { unit: 'unit', min: 'lowest value', max: 'highest value', step: 'step', precision: 'decimals' };
const FACTS = ['key', 'label', 'kind', 'type', ...Object.keys(RANGE), 'group', 'labels', 'warnLow', 'warnHigh', 'warnAfterSec'];
const factsOf = (c) => Object.fromEntries(FACTS.filter((k) => c[k] != null).map((k) => [k, c[k]]));
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const byKey = (list) => new Map(list.map((c) => [c.key, c]));

/** When it warns, in words. An on/off sensor with limits that no state can cross never does. */
function warningOf(c) {
  if (!isSensor(c)) return 'none';
  if (c.type !== 'boolean') return [c.warnLow != null && `below ${c.warnLow}`, c.warnHigh != null && `above ${c.warnHigh}`].filter(Boolean).join(' and ') || 'none';
  const { low, high } = warnStates(c), states = [low && 'off', high && 'on'].filter(Boolean).join(' or ');
  return states ? `while ${states} for ${c.warnAfterSec ?? 10} s` : 'none';
}

/** What became of the names of its states. There can be a hundred, so only the first ones are written out. */
function namesOf(was, is) {
  const quoted = (x) => (x === undefined ? 'nothing' : `“${x}”`), changed = Array.from({ length: Math.max(was.length, is.length) }, (_, i) => i).filter((i) => was[i] !== is[i]);
  return `${changed.slice(0, 3).map((i) => `state ${i} now ${quoted(is[i])}, was ${quoted(was[i])}`).join('; ')}${changed.length > 3 ? ` and ${changed.length - 3} more states` : ''}`;
}

/**
 * What of `before` is gone or different in `after`: [{ key, label, what }], with the values. A stricter or a first
 * warning counts, too: one that is always there gets acknowledged, and then says nothing when it matters.
 */
export function differences(before, after) {
  const next = byKey(after), out = [];
  for (const a of before) {
    const b = next.get(a.key), what = [], say = (name, is, was) => { if (is !== was) what.push(`${name} now ${is}, was ${was}`); };
    if (!b || b.kind !== a.kind || b.type !== a.type) what.push('removed');
    else {
      if (b.label !== a.label) what.push(`now called “${b.label}”`);
      say('warning', warningOf(b), warningOf(a));
      for (const [k, name] of Object.entries(RANGE)) say(name, String(b[k] ?? 'none') || 'none', String(a[k] ?? 'none') || 'none');
      say('group', `“${b.group ?? ''}”`, `“${a.group ?? ''}”`);
      if (!same(a.labels, b.labels)) what.push(namesOf(a.labels ?? [], b.labels ?? []));
    }
    if (what.length) out.push({ key: a.key, label: a.label, what: what.join('; ') });
  }
  return out;
}

export const inWords = (list) => list.map((x) => `${x.label} (${x.key}): ${x.what}`).join('. ');

/**
 * Sensors and outputs that `after` leaves out or changes in any way, but for how a sensor is simulated.
 * @param all counts that as well, and those that are new
 */
export function touched(before, after, all) {
  const plain = ({ sim, initial, ...c }) => JSON.stringify(Object.entries(all ? { ...c, sim, initial } : isSensor(c) ? c : { ...c, initial })
    .filter(([, v]) => v != null).sort(([a], [b]) => (a < b ? -1 : 1)));
  const next = byKey(after), had = byKey(before);
  // One that was saved by an older version is written a little differently when it is sent again.
  const again = ({ sim, ...c }) => { try { return plain(validateChannels([c])[0]); } catch { return null; } };
  const out = before.filter((c) => {
    const is = next.has(c.key) && plain(next.get(c.key));
    return !is || (is !== plain(c) && (all || is !== again(c)));
  });
  return all ? [...out, ...after.filter((c) => !had.has(c.key))] : out;
}

const MOST_GONE = 200;
/** Of those that were removed, the newest, and all that an earlier design could bring back. The oldest stand first. */
function withoutOldest(p, all) {
  let tooMany = all.filter((c) => c.gone).length - MOST_GONE;
  if (tooMany <= 0) return all;
  const back = keysKept(p);
  for (const c of p.channels) back.add(c.key);
  return all.filter((c) => !c.gone || back.has(c.key) || tooMany-- <= 0);
}
const knownIn = (p) => byKey(p.watched ?? p.channels.map(factsOf));
/**
 * The owner has seen all of it. One that is not there any more stays known with `gone`: it may come back with "Undo", and
 * then as an AI connection had left it.
 */
export function allSeen(p, channels = p.channels) {
  const now = new Set(channels.map((c) => c.key));
  return withoutOldest(p, [...channels.map(factsOf), ...(p.watched ?? []).filter((c) => !now.has(c.key)).sort((a, b) => !!b.gone - !!a.gone).map((c) => ({ ...c, gone: true }))]);
}

/**
 * What the owner knows after changing the channels to `after`: exactly what was changed. The rest stays as it was.
 * @param back after going back to an earlier design, which may be one of an AI connection: { ai: whether it made any that are
 *   kept, byHand: whether only changes by hand were undone }
 */
export function seenByOwner(p, after, back) {
  const known = knownIn(p), old = byKey(p.channels), next = byKey(after);
  for (const key of old.keys()) {
    const seen = known.get(key);
    if (next.has(key) || !seen || (back?.ai && !back.byHand)) continue;
    known.delete(key); // to the end: the oldest go first
    known.set(key, { ...seen, gone: true });
  }
  for (const c of after) {
    const was = old.get(c.key), { gone, ...seen } = known.get(c.key) ?? {};
    if (!seen.key) {
      if (!was || !same(factsOf(was), factsOf(c))) known.set(c.key, factsOf(c));
    } else if (!was) known.set(c.key, back?.ai ? seen : factsOf(c));
    else {
      for (const k of FACTS) if (!back?.ai && !same(was[k], c[k])) seen[k] = c[k];
      known.set(c.key, factsOf(seen));
    }
  }
  return withoutOldest(p, [...known.values()]);
}

/** What is different in `channels` from what the owner knows. */
export function unlikeKnown(p, channels) {
  const now = new Set(channels.map((c) => c.key));
  return differences((p.watched ?? []).filter((c) => !c.gone || now.has(c.key)), channels);
}
/** The same for Simulation as it is now. */
export const takenAway = (p) => (p.sim?.enabled ? unlikeKnown(p, p.channels) : []);
/** Stands for exactly these differences, also for what their words leave out. The owner's answer brings it back. */
export const takenAwayPrint = (p) => sha256(JSON.stringify([takenAway(p), p.watched ?? null, p.channels.map(factsOf)]));
