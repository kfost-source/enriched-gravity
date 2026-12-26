// SPDX-License-Identifier: AGPL-3.0-or-later
// Sensors and outputs that share a name are told apart by where they come from. The hub uses this file, too.
const plain = (name) => String(name ?? '').replace(/[\u200c\u200d]/g, '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Where those with a shared name come from: Map of key -> the name of the device, or the key itself while no device is known
 * or two of one name come from devices that are called the same. A name that is there only once is not in it.
 * @param devices controllers and equipment, each with `name` and the keys of its `channels`
 */
export function origins(channels, devices = []) {
  const groups = new Map(), out = new Map(), names = new Set(channels.map((c) => plain(c.label)));
  for (const c of channels) (groups.get(plain(c.label)) || groups.set(plain(c.label), []).get(plain(c.label))).push(c.key);
  for (const keys of groups.values()) {
    if (keys.length < 2) continue;
    const { label } = channels.find((c) => c.key === keys[0]), from = keys.map((k) => devices.find((d) => d.channels?.includes(k))?.name).map((x) => plain(x) && x);
    // A device may even be called like a key, or another sensor like this one with its device.
    const says = keys.map((k, i) => from[i] && !names.has(plain(`${label} (${from[i]})`)) && from.filter((x) => plain(x) === plain(from[i])).length === 1 && !keys.some((x) => plain(x) === plain(from[i]) && x !== k));
    keys.forEach((k, i) => out.set(k, says[i] ? from[i] : k));
  }
  return out;
}

/**
 * The channels with names that tell them apart: `label` in one line of text, such as "Tank level (Shed controller)", and for a place that can
 * show the second part smaller, `name` and `from`. Only to be shown: what is sent to the hub or changed is the channel itself.
 */
export function told(channels, devices) {
  const from = origins(channels, devices);
  if (!from.size) return channels;
  const used = new Set(channels.filter((c) => !from.has(c.key)).map((c) => plain(c.label)));
  return channels.map((c) => {
    if (!from.has(c.key)) return c;
    let origin = from.get(c.key);
    // Another one may really be called like this one with its origin.
    for (let n = 1; used.has(plain(`${c.label} (${origin})`)); n++) origin = `key ${c.key}${n > 1 ? `, ${n}` : ''}`;
    const label = `${c.label} (${origin})`;
    used.add(plain(label));
    return { ...c, name: c.label, from: origin, label };
  });
}

/** The names that those with these channels already have, but for the one with the key `but`. */
export const takenNames = (channels, but) => channels.filter((c) => c.key !== but).map((c) => c.label);

/** At most `most` units of text, and no half sign at the end. */
function shortened(text, most) {
  let out = '';
  for (const sign of text) if (out.length + sign.length > most) break; else out += sign;
  return out.replace(/[\s\u200d]+$/, '');
}

/** Another name for one that is taken: "Tank level 2". Null if it is free. */
export function freeName(name, names) {
  const used = new Set(names.map(plain)), base = name.trim().replace(/\s+/g, ' ');
  if (!base || !used.has(plain(base))) return null;
  const [, words, number] = /^(.*?)(?: (\d{1,3}))?$/.exec(base), stem = shortened(words, 55);
  let n = number ? Number(number) + 1 : 2;
  while (used.has(plain(`${stem} ${n}`))) n++;
  return `${stem} ${n}`;
}

/** The channels of a project as they are shown on its pages. */
export const namesIn = (project) => told(project.channelDefs, [...(project.linkList ?? []), ...(project.nodeList ?? [])]);
