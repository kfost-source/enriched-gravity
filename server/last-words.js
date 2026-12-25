// SPDX-License-Identifier: AGPL-3.0-or-later
// What each source last said about an on/off sensor (word.js). Alerts of live hardware go by it. A source is a reading of a link, whose
// field keeps the word, or a controller, which keeps its own in `words`. The sensor warns while any of them can be in the state that
// warns. A word goes only when its source says another one, or when the owner removes the source or takes the sensor from it.
import { col, dispensable } from './store.js';
import { log } from './log.js';
import { warnStates } from './schema.js';
import { canBe, hear, letGo, spoken, wasOlder, wordOf, wordsIn } from './word.js';

const onOff = (c) => c.kind === 'sensor' && c.type === 'boolean';
const fieldId = (link, f, device) => `${link.id} ${f.name}${device ? `\n${device}` : ''}`; // no name has a line break

/** Every word about a sensor in the design: [{ key, id, name, word, in: [collection, document] }] @param even those that have said nothing, or were let go */
function all(project, even = false) {
  const keys = new Set(project.channels.filter(onOff).map((c) => c.key)), out = [];
  for (const l of col.links.all()) if (l.projectId === project.id) for (const f of l.fields) if (keys.has(f.channel)) for (const [device, word] of wordsIn(f)) {
    if (even || spoken(word)) out.push({ key: f.channel, id: fieldId(l, f, device), name: `${(l.node && col.nodes.get(l.node)?.name) || l.name} (${f.label || f.name}${device ? `, ${word.name || device}` : f.words ? ', unnamed device' : ''})`, word, in: [col.links, l] });
  }
  for (const n of col.nodes.all()) if (n.projectId === project.id) for (const [key, word] of Object.entries(n.words || {})) {
    if (keys.has(key) && (even || spoken(word))) out.push({ key, id: n.id, name: n.name, word, in: [col.nodes, n] });
  }
  return out;
}

/** { channel: [{ id, name, n, on, off, unsure }] }: the states that each source can mean. */
export function wordsOf(project) {
  const out = Object.create(null);
  for (const { key, id, name, word } of all(project)) (out[key] ??= []).push({ id, name, n: word.n ?? 0, on: canBe(word, true), off: canBe(word, false), unsure: !!word.unsure });
  return out;
}

/* ---------- saving ---------- */

const unsaved = new Map(); // id -> [collection, document] with a word that has to be saved, and could not be
export const isUnsaved = (doc) => unsaved.has(doc.id);
/** @param must whether a power cut must not take it back */
export function save(where, doc, must) {
  doc.saved = Date.now();
  try {
    if (must) where.put(doc.id, doc);
    else dispensable(() => where.put(doc.id, doc));
    unsaved.delete(doc.id);
  } catch (e) {
    if (!unsaved.has(doc.id)) log.error('save_failed', 'What equipment said could not be saved. The hub goes on trying.', { error: e }); // the readings are not held up by it
    if (must) unsaved.set(doc.id, [where, doc]);
  }
}
/** Called every few seconds. */
export function saveAgain() {
  for (const [id, [where]] of [...unsaved]) {
    const doc = where.get(id);
    if (doc) save(where, doc, true);
    else unsaved.delete(id);
  }
}

/** After a change of the design: a word that nobody watched until now may be the only one for hours. */
export function saveWords(project) {
  for (const [doc, where] of new Map(all(project).map(({ in: [where, doc] }) => [doc, where]))) save(where, doc, true);
}

/** A controller reports a sensor itself. Returns whether this is news, and whether it has to be saved at once. */
export function hearController(node, c, value, known) {
  const words = (node.words ??= {}), w = Object.hasOwn(words, c.key) ? words[c.key] : (words[c.key] = {});
  const news = hear(w, value, known);
  w.value = value;
  const { low, high } = warnStates(c);
  return { news, must: news && (low || high) };
}

/** The owner says that this source is gone, or has nothing to do with the sensor any more. If it speaks again, that counts. Returns whether there was one. */
export function forget(project, key, id) {
  const x = all(project).find((y) => y.key === key && y.id === id);
  if (!x) return false;
  letGo(x.word);
  save(...x.in, true);
  return true;
}

/* ---------- after a start ---------- */

export function mindOlder() {
  for (const l of col.links.all()) if (l.fields.map(wasOlder).some(Boolean)) save(col.links, l, true); // each of them, not only the first
}

/**
 * An alert names the words it began with. One that has not come as far on the disk was lost, so its source may still mean what the
 * alert says. Returns the alerts that have no source any more. @param alerts { project, subject, kind, opened, by: [{ id, n }] or null }
 */
export function doubt(alerts) {
  const left = [];
  for (const a of alerts) {
    const project = col.projects.get(a.project), c = project?.channels.find((x) => x.key === a.subject && onOff(x));
    if (!c) continue;
    const words = all(project, true).filter((x) => x.key === c.key), state = Number(a.kind === 'high'), changed = new Map();
    // Older versions kept no number and no source. Then, only this once, the times have to do.
    if (!a.by) for (const { word, in: [where, doc] } of words) {
      if (word.n !== undefined || !spoken(word) || canBe(word, !!state) || a.opened <= (word.t ?? 0)) continue;
      word.unsure = true;
      changed.set(doc, where);
    }
    if (!a.by) for (const n of col.nodes.all()) if (n.projectId === project.id && n.channels?.includes(c.key) && !Object.hasOwn(n.words || {}, c.key)) {
      (n.words ??= {})[c.key] = { value: state, n: 0, unsure: true }; // it brought the sensor, so it may be the one that warned
      changed.set(n, col.nodes);
    }
    let sources = a.by ? 0 : 1;
    for (const { id, n } of a.by || []) {
      let found = words.find((x) => x.id === id);
      if (!found) for (const l of col.links.all()) for (const f of l.fields) {
        const start = `${l.id} ${f.name}\n`;
        if (l.projectId !== project.id || f.channel !== c.key || !`${id}\n`.startsWith(start)) continue;
        found = { word: wordOf(f, id.length > start.length ? { id: id.slice(start.length) } : undefined, () => true)[0], in: [col.links, l] };
      }
      const node = found ? null : col.nodes.get(id);
      if (!found && !node) continue;
      const word = found?.word ?? ((node.words ??= {})[c.key] = { value: state }), [where, doc] = found?.in ?? [col.nodes, node];
      if (found && (word.n ?? 0) >= n) {
        if (spoken(word)) sources++; // otherwise it was let go
        continue;
      }
      sources++;
      if (!spoken(word)) word.value = state;
      word.n = n;
      word.unsure = true;
      changed.set(doc, where);
    }
    for (const [doc, where] of changed) save(where, doc, true);
    if (!sources) left.push(a);
  }
  return left;
}
