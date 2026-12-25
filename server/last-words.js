// SPDX-License-Identifier: AGPL-3.0-or-later
// What a link last said about an on/off sensor. A leak or a door may speak only once, when it changes, so its last word holds until
// the next one, however long that takes. Alerts go by it. No date or time of day is ever compared here, as clocks are set: words of
// one source count in the order in which they arrive, and those of two sources by a stopwatch. In doubt, a sensor warns.
//
// A field of a link keeps, besides its value:
//   alert   the number of the newest alert when it last spoke. An alert with a higher number began after that word
//   unsure  either state is possible: a word is of unknown age, or was lost before it was saved, or nobody knows which came last
//   past    "on" or "off": a controller has reported the sensor itself since, and that is what it said
import { col, db, dispensable } from './store.js';
import { uptime } from './clock.js';

const newest = db.prepare('SELECT MAX(id) AS id FROM alerts');
export const newestAlert = () => newest.get().id ?? 0;

const START = uptime(), NEAR = 2000; // an age comes in whole seconds, and takes a moment to arrive
const measured = new Map(); // "link field" -> when the newest word about its sensor was measured, in uptime(); null: nobody knows
const idOf = (link, f) => `${link.id} ${f.name}`;
/** When something of this age was measured. The age is null if nobody knows it, and 0 for now. */
const momentOf = (age) => (age === null ? null : uptime() - age);

/** How does a word of this age compare with the newest one so far? "newer", "older" or "unsure". */
function order(id, age) {
  if (age === 0) return 'newer';
  const m = momentOf(age), known = measured.get(id);
  if (m === null || known === null) return 'unsure';
  if (known === undefined) return m > START + NEAR ? 'newer' : 'unsure'; // what is known is from before the hub started
  return Math.abs(m - known) <= NEAR ? 'unsure' : m > known ? 'newer' : 'older';
}

const isOn = (v) => Number(v) !== 0;
const spoken = (f) => f.value !== undefined && f.value !== null;
const onOff = (project, key) => project?.channels.some((c) => c.key === key && c.kind === 'sensor' && c.type === 'boolean');
const counts = (project, f) => !!f.channel && spoken(f) && !f.past && onOff(project, f.channel);

/** Is this the other state than the last one? */
export const turned = (f, value) => !spoken(f) || isOn(f.value) !== isOn(value);

/** A word has arrived, new or repeated. Call it before the value of the field changes. @param age in ms, null if nobody knows. Returns whether it has to be saved at once. */
export function hear(link, f, value, age, alert) {
  const id = idOf(link, f), other = turned(f, value), { past, unsure } = f, when = order(id, age), known = measured.get(id);
  if (past) {
    // Only what it says anew counts, not what it repeats, or measured before the controller did.
    if (when === 'older' || (!other && when !== 'newer')) return other;
    delete f.past;
    if (when === 'unsure' && (past === 'on') !== isOn(value)) f.unsure = true;
    else delete f.unsure;
  } else if (age === null) {
    if (other && spoken(f)) f.unsure = true;
  } else if (other || when === 'newer' || known == null) delete f.unsure; // a word that is only repeated ends no doubt that another source raised
  if (other || when === 'newer' || (known == null && age !== null)) measured.set(id, momentOf(age));
  f.alert = alert;
  return other || past !== f.past || unsure !== f.unsure;
}

/** A word that is a number, for now: if its sensor becomes an on/off sensor, adopt() makes it a word like the others. */
export function hearNumber(link, f, age) {
  measured.set(idOf(link, f), momentOf(age));
  delete f.alert;
  delete f.past;
  delete f.unsure;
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

/** A controller reports sensors itself: Map(channel -> { v, age }). Returns those for which this is newer than what a link said. */
export function outdate(project, words) {
  const newer = new Set();
  for (const l of col.links.all()) {
    if (l.projectId !== project.id) continue;
    let changed = false;
    for (const f of l.fields) {
      const x = words.get(f.channel);
      if (!x || !spoken(f) || !onOff(project, f.channel)) continue;
      const when = order(idOf(l, f), x.age), state = isOn(x.v) ? 'on' : 'off';
      if (when === 'newer') {
        newer.add(f.channel);
        measured.set(idOf(l, f), momentOf(x.age));
        if (f.past === state) continue;
        f.past = state;
        delete f.unsure;
        changed = true;
      } else if (when === 'unsure' && !f.past && !f.unsure && turned(f, x.v)) changed = f.unsure = true;
    }
    if (changed) save(l);
  }
  return newer;
}

/** After a change of the design: words that were taken for numbers may be the last ones of an on/off sensor now, and are saved as such. */
export function adopt(project) {
  for (const l of col.links.all()) {
    if (l.projectId !== project.id) continue;
    const fresh = l.fields.filter((f) => f.alert === undefined && counts(project, f));
    if (!fresh.length) continue;
    for (const f of fresh) f.alert = newestAlert();
    col.links.put(l.id, l);
  }
}

/** At the start of the hub: an alert that began after the word on the disk shows that there was a later one, which was not saved. */
export function doubt(alerts) {
  // Older versions kept no number. Then, only this once, the times have to do.
  const after = (a, f) => (f.alert === undefined ? a.opened > (f.t ?? 0) : a.id > f.alert);
  for (const l of col.links.all()) {
    const project = col.projects.get(l.projectId);
    const lost = l.fields.filter((f) => !f.unsure && counts(project, f) && alerts.some((a) => a.project === l.projectId && a.subject === f.channel && !a.simulated && after(a, f) && a.kind === (isOn(f.value) ? 'low' : 'high')));
    if (!lost.length) continue;
    for (const f of lost) f.unsure = true;
    save(l);
  }
}
