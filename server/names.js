// SPDX-License-Identifier: AGPL-3.0-or-later
// How the hub calls sensors and outputs in what the owner reads.
import { told } from '../public/js/names.js';
import { col } from './store.js';
import { linksOf } from './telemetry.js';

/** The channels as the owner sees them: those that share a name also say where they come from. */
export const namesIn = (project) => told(project.channels, [...linksOf(project.id), ...col.nodes.all().filter((n) => n.projectId === project.id)]);

/** Reasons are kept and compared with the key of an output, because its name can change. This puts the names in: "ph_down" becomes “pH down”. */
export function spoken(project, text) {
  if (!text?.includes('"')) return text;
  const names = new Map(namesIn(project).map((c) => [c.key, c.label]));
  return text.replace(/"([a-z][a-z0-9_]{0,39})"/g, (all, key) => (names.has(key) ? `“${names.get(key)}”` : all));
}
