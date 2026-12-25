// SPDX-License-Identifier: AGPL-3.0-or-later
// What a link last said about an on/off sensor. A leak or a door may speak only once, when it changes, so its last word holds until
// the next one, however long that takes. Alerts go by it. No two times are ever compared here: clocks are set, and equipment sleeps.
// In doubt, a sensor warns.
//
// A field of a link keeps, besides its value:
//   alert   the number of the newest alert when it last spoke. An alert with a higher number began after that word
//   unsure  either state is possible: the newest word is of unknown age, or one was lost before it was saved
//   past    a controller has reported the sensor itself since, so this word does not count
import { col, db, dispensable } from './store.js';

const newest = db.prepare('SELECT MAX(id) AS id FROM alerts');
export const newestAlert = () => newest.get().id ?? 0;

const isOn = (v) => Number(v) !== 0;
const spoken = (f) => f.value !== undefined && f.value !== null;
const onOff = (project, key) => project?.channels.some((c) => c.key === key && c.kind === 'sensor' && c.type === 'boolean');
const counts = (project, f) => !!f.channel && spoken(f) && !f.past && onOff(project, f.channel);

/** Is this the other state than the last one? */
export const turned = (f, value) => !spoken(f) || isOn(f.value) !== isOn(value);

/** A word has arrived, new or repeated. Call it before the value of the field changes. @param t null: nobody knows how old it is. Returns whether it has to be saved at once. */
export function hear(f, value, t, alert) {
  const { past, unsure } = f, other = turned(f, value);
  if (t !== null) delete f.unsure;
  else if (other && spoken(f)) f.unsure = true;
  delete f.past;
  f.alert = alert;
  return other || !!past || unsure !== f.unsure;
}

/** The states that each on/off sensor of a project can be in, going by the links: { channel: { on, off } }. */
export function wordsOf(project) {
  const out = Object.create(null);
  for (const l of col.links.all()) if (l.projectId === project.id) for (const f of l.fields) {
    if (!counts(project, f)) continue;
    const w = (out[f.channel] ??= { on: false, off: false });
    if (f.unsure || isOn(f.value)) w.on = true;
    if (f.unsure || !isOn(f.value)) w.off = true;
  }
  return out;
}

const save = (link) => dispensable(() => col.links.put(link.id, link));

/** A controller has reported these sensors itself. */
export function outdate(project, keys) {
  for (const l of col.links.all()) {
    if (l.projectId !== project.id) continue;
    const old = l.fields.filter((f) => keys.has(f.channel) && counts(project, f));
    if (!old.length) continue;
    for (const f of old) f.past = true;
    save(l);
  }
}

/** At the start of the hub: an alert that began after the word on the disk shows that there was a later one, which was not saved. */
export function doubt(alerts) {
  for (const l of col.links.all()) {
    const project = col.projects.get(l.projectId);
    const lost = l.fields.filter((f) => !f.unsure && counts(project, f) && alerts.some((a) => a.project === l.projectId && a.subject === f.channel && !a.simulated && a.id > (f.alert ?? 0) && a.kind === (isOn(f.value) ? 'low' : 'high')));
    if (!lost.length) continue;
    for (const f of lost) f.unsure = true;
    save(l);
  }
}
