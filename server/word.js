// SPDX-License-Identifier: AGPL-3.0-or-later
// The last word of one source about an on/off sensor: { value, n, unsure }. A leak or a door may speak only once, when it changes,
// so its word holds until the next one of the same source, however long that takes. Two sources are never compared, nor two times.
//   n       counts how often the source has said the other state. It is saved, so nobody has to ask which word was the later one
//   unsure  either state is possible: the newest word is of unknown age, or a word was lost
// This file opens no database, as backup.js and older-copy.js use it, too.

const isOn = (v) => Number(v) !== 0;
export const spoken = (w) => w.value !== undefined && w.value !== null;
/** Is this the other state than the last one? */
export const turned = (w, value) => !spoken(w) || isOn(w.value) !== isOn(value);
export const canBe = (w, on) => spoken(w) && (!!w.unsure || isOn(w.value) === on);

/** The source has said something, new or repeated. The value itself is left to the caller. @param known whether anybody knows how old it is. Returns whether that changed anything. */
export function hear(w, value, known) {
  const other = turned(w, value), { unsure } = w;
  if (known) delete w.unsure;
  else if (other && spoken(w)) w.unsure = true;
  if (other) w.n = (w.n ?? 0) + 1;
  return other || unsure !== w.unsure;
}

/* ---------- several devices behind one reading ---------- */

const MOST_DEVICES = 50;
export const REST = '\n'; // no id has a line break
/** The words about a reading of a link, by device: as soon as a message names its device, each keeps its own, in `words`. '' is for messages that name none, REST for all devices beyond the most that are kept apart. */
export const wordsIn = (f) => (f.words ? Object.entries(f.words) : [['', f]]);
const copyOf = ({ value, n, unsure }) => ({ value, n: n ?? 0, ...(unsure && { unsure }) });
/** Where this device keeps its word. `from` in the field is the device that spoke last. @param warns (word) => whether it is needed for an alert. Returns [word, shared]; shared: too many devices, so nobody can tell whose it is */
export function wordOf(f, device, warns) { // `warns` of a reading that nobody has picked is not asked for its first word
  if (!device && !f.words) return [f, false];
  if (!f.words) {
    f.words = {};
    // What it said until now: from the same device, or from a version that did not ask. Otherwise nobody knows from which.
    if (spoken(f)) f.words[f.from === device.id || (f.n === undefined && !(f.channel && warns(f))) ? device.id : ''] = copyOf(f);
    delete f.n;
    delete f.unsure;
  }
  const { id, name } = device ?? { id: '' };
  if (!Object.hasOwn(f.words, id)) {
    if (id && id !== REST && Object.keys(f.words).length >= MOST_DEVICES) {
      const spare = Object.keys(f.words).find((k) => k && k !== REST && (!spoken(f.words[k]) || !warns(f.words[k])));
      if (spare === undefined) return [(f.words[REST] ??= { name: 'other devices' }), true];
      delete f.words[spare];
    }
    f.words[id] = {};
  }
  if (name && name !== id) f.words[id].name = name;
  return [f.words[id], false];
}
/** The owner says that this source is gone, or it brings the sensor no more. `n` stays, so that a power cut in between does not bring it back. */
export function letGo(w) {
  for (const k of ['value', 'unsure', 't']) delete w[k];
}

/* ---------- other data in place of today's ---------- */

/** For data that is put in place of today's, such as a restored backup: what the source has said since holds. Without that, nobody knows. */
export function carry(then, today) {
  if (!today || !(spoken(today) || today.n >= (then.n ?? 0))) return spoken(then) ? { ...then, unsure: true } : then;
  return { ...then, value: today.value, t: today.t, n: today.n, unsure: today.unsure };
}
function carryWords(then = {}, today = {}) {
  const all = { ...today, ...then };
  for (const id of Object.keys(all)) all[id] = carry(all[id], Object.hasOwn(today, id) ? today[id] : undefined);
  return all;
}
function carryField(then, today) {
  const f = carry(then, today);
  if (!then.words && !today?.words) return f;
  if (!then.words) return withWords(f, today.words, today); // they go on from the word in `then`
  const apart = (x) => (x ? x.words ?? (spoken(x) ? { '': copyOf(x) } : {}) : undefined);
  return withWords(f, carryWords(apart(then), apart(today)), today ?? then);
}
function withWords({ n, unsure, from: _, ...f }, words, { from }) {
  return { ...f, words, ...(from !== undefined && { from }) };
}
/** An older version of the hub ran in between: it kept only the newest value, and did not ask from which device. Returns whether that was so. */
export function wasOlder(f) {
  const last = f.words?.[f.from ?? ''];
  if (!last || !spoken(last) || !spoken(f) || isOn(last.value) === isOn(f.value)) return false;
  for (const w of Object.values(f.words)) if (spoken(w)) w.unsure = true;
  f.words[''] = { value: f.value, n: (f.words['']?.n ?? 0) + 1 };
  delete f.from;
  return true;
}

const docs = (db, col) => new Map(db.prepare('SELECT id, data FROM docs WHERE col = ?').all(col).map((r) => [r.id, JSON.parse(r.data)]));
export const everyWord = (db) => ({ links: docs(db, 'links'), nodes: docs(db, 'nodes') });
/** All words in a database, by those of today. Without any, all of them are in doubt. */
export function carryAll(db, today = { links: new Map(), nodes: new Map() }) {
  const put = db.prepare('UPDATE docs SET data = ? WHERE col = ? AND id = ?'), then = everyWord(db);
  for (const [id, link] of then.links) {
    const said = new Map((today.links.get(id)?.fields || []).map((f) => [f.name, f]));
    put.run(JSON.stringify({ ...link, fields: (link.fields || []).map((f) => carryField(f, said.get(f.name))) }), 'links', id);
  }
  for (const [id, node] of then.nodes) put.run(JSON.stringify({ ...node, words: carryWords(node.words, today.nodes.get(id)?.words) }), 'nodes', id);
}
