// SPDX-License-Identifier: AGPL-3.0-or-later
// What the plants tab knows about a stretch of time on a sensor chart: log entries, and the
// target range of what is growing now. Loaded only when a chart is opened.
import { api } from '../api.js';
import { KINDS, TARGET_KEYS, unitsFor, sensorFor, entryText } from './units.js';

/** @returns { marks: [{ t, icon, name, text }], more, targets: [{ id, name, stage, since, range }] } */
export async function loadMarks(projectId, ch, system, from, to) {
  const { marks = [], more = false, growing = [] } = await api.get(`/api/projects/${projectId}/marks?from=${Math.floor(from)}&to=${Math.ceil(to)}`);
  const units = unitsFor(system), key = TARGET_KEYS.find((k) => sensorFor(k, [ch]));
  return {
    more,
    marks: marks.map((e) => {
      const [icon, name] = KINDS[e.kind];
      const what = e.kind === 'stage' ? e.note : [entryText(e, units), e.note].filter(Boolean).join(' · ');
      return { t: e.ts, icon, name, text: [what, e.batchName ?? 'Whole system'].filter(Boolean).join(' · ') };
    }),
    targets: growing.filter((b) => key && b.targets[key]).map((b) => ({ ...b, range: b.targets[key] })).sort((a, b) => b.since - a.since),
  };
}
