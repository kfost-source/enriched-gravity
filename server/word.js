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

/** For data that is put in place of today's, such as a restored backup: what the source has said since holds. Without that, nobody knows. */
export function carry(then, today) {
  if (!today || !spoken(today)) return spoken(then) ? { ...then, unsure: true } : then;
  return { ...then, value: today.value, t: today.t, n: today.n, unsure: today.unsure };
}

const docs = (db, col) => new Map(db.prepare('SELECT id, data FROM docs WHERE col = ?').all(col).map((r) => [r.id, JSON.parse(r.data)]));
export const wordsIn = (db) => ({ links: docs(db, 'links'), nodes: docs(db, 'nodes') });
/** All words in a database, by those of today. Without any, all of them are in doubt. */
export function carryAll(db, today = { links: new Map(), nodes: new Map() }) {
  const put = db.prepare('UPDATE docs SET data = ? WHERE col = ? AND id = ?'), then = wordsIn(db);
  for (const [id, link] of then.links) {
    const said = new Map((today.links.get(id)?.fields || []).map((f) => [f.name, f]));
    put.run(JSON.stringify({ ...link, fields: (link.fields || []).map((f) => carry(f, said.get(f.name))) }), 'links', id);
  }
  for (const [id, node] of then.nodes) {
    const said = today.nodes.get(id)?.words || {}, words = { ...said, ...node.words };
    for (const key of Object.keys(words)) words[key] = carry(words[key], said[key]);
    put.run(JSON.stringify({ ...node, words }), 'nodes', id);
  }
}
