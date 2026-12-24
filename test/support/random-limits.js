// SPDX-License-Identifier: AGPL-3.0-or-later
// Random limits, readings and commands, with what server/limits.js decides for each. The clients in
// hardware/ must decide the same: test/board_limits_test.py compares them.
import { newState, noteSent, refusal, safeOf, step, takeOver } from '../../server/limits.js';
import { validateAutomation } from '../../server/automation-format.js';

const channels = [
  ['level', 'sensor', 'number', 0, 100],
  ['leak', 'sensor', 'boolean', 0, 1],
  ['pump', 'actuator', 'boolean', 0, 1],
  ['vent', 'actuator', 'number', 0, 100],
  ['heat', 'actuator', 'number', -5, 20],
].map(([key, kind, type, min, max]) => ({ key, label: key, unit: '', kind, type, min, max }));
const outputs = channels.filter((c) => c.kind === 'actuator');

export function randomCases(count, seed = 7) {
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
  const pick = (list) => list[int(0, list.length - 1)];
  const maybe = (p, make) => (rnd() < p ? make() : undefined);
  const value = (c) => (c.type === 'boolean' ? int(0, 1) : int(c.min, c.max));

  const condition = (c) => {
    const s = pick(channels.filter((x) => x !== c));
    if (s.type === 'boolean') return { sensor: s.key, block: pick(['on', 'off']) };
    const low = int(s.min, s.max - 1), high = int(low + 1, s.max);
    return rnd() < 0.5 ? { sensor: s.key, block: 'below', at: low, clear: high } : { sensor: s.key, block: 'above', at: high, clear: low };
  };
  const randomLimits = () => {
    const limits = {};
    for (const c of outputs) {
      if (rnd() > 0.8) continue;
      const l = { safe: maybe(0.4, () => value(c)), maxOnSec: maybe(0.5, () => int(1, 200)), maxDailySec: maybe(0.4, () => int(1, 400)), minOffSec: maybe(0.4, () => int(0, 90)) };
      if (l.maxOnSec) l.restSec = maybe(0.5, () => int(1, 120));
      l.interlocks = maybe(0.5, () => Array.from({ length: int(1, 3) }, () => condition(c)));
      limits[c.key] = l;
    }
    return JSON.parse(JSON.stringify(limits)); // without the undefined ones
  };

  const cases = [];
  while (cases.length < count) {
    let doc;
    try {
      const sensors = rnd() < 0.3 ? { level: { maxAgeSec: int(5, 90), min: int(0, 5), max: int(80, 100) } } : {};
      doc = validateAutomation({ version: 1, timeZone: 'UTC', sensors, limits: randomLimits(), programs: [] }, channels);
    } catch {
      continue; // limits that contradict each other
    }
    const state = newState(), values = { level: 50, leak: 0, pump: 0, vent: 0, heat: -5 }, ages = {}, steps = [];
    let day = 10, away = 0, stop = false;
    for (let i = 0; i < 60; i++) {
      const ms = pick([0, 200, 1000, 2000, 10_000, 29_000, 30_000, 31_000, 60_000, 100_000, int(0, 30_000), int(0, 30_000), rnd() < 0.2 ? 30_000_000 : 5000]);
      const readings = {};
      for (const c of channels) {
        ages[c.key] = (ages[c.key] ?? 0) + ms;
        if (rnd() < 0.75) {
          ages[c.key] = 0;
          if (rnd() < 0.3) values[c.key] = c.type === 'boolean' ? int(0, 1) : pick([value(c), c.min, c.max, c.min + 0.1, c.max + 1]);
        }
        if (rnd() > (c.kind === 'actuator' ? 0.5 : 0.03)) readings[c.key] = [values[c.key], rnd() < 0.01 ? -1000 : ages[c.key]];
      }
      if (rnd() < 0.04) day += pick([-1, 1, 1]);
      if (rnd() < 0.05) stop = !stop;
      if (rnd() < 0.05) away = away ? pick([0, 0, -200]) : pick([-400, -400, 500]); // the date is wrong for a while
      const date = new Date(Date.UTC(2026, 2, day + away)).toISOString().slice(0, 10);
      const given = Object.fromEntries(Object.entries(readings).map(([k, [v, age]]) => [k, { v, age }]));
      const decided = step(doc, channels, state, { elapsed: ms, at: { date, weekday: 1, sec: 0 }, readings: given, stop });
      const due = {}, refused = {}, sent = [];
      for (const c of outputs) {
        const out = decided.outputs[c.key], wish = value(c), why = refusal(doc, c, state, wish, stop);
        refused[c.key] = [wish, why];
        if (out) due[c.key] = [out.value, out.reason ?? 'it was stopped, and nobody has set it since'];
        const tell = out ? rnd() < 0.7 && [safeOf(doc, c), false] : why === null && rnd() < 0.3 && [wish, true];
        if (!tell) continue;
        sent.push([c.key, ...tell]);
        noteSent(state, c.key, tell[0]);
        if (tell[1]) takeOver(state, c.key);
        if (rnd() < 0.7) values[c.key] = tell[0];
      }
      steps.push({ ms, date, readings, stop, due, refused, sent });
    }
    const set = {
      version: 1, project: 'p', revision: 1, stop: false, timeZone: 'UTC', sensors: doc.sensors,
      limits: Object.fromEntries(outputs.map((c) => [c.key, { ...doc.limits[c.key], safe: safeOf(doc, c) }])), // the hub says what is safe
      channels: channels.filter((c) => c.kind === 'actuator' || doc.sensors[c.key]).map(({ key, kind, type, min, max }) => ({ key, kind, type, min, max })),
    };
    cases.push({ set, steps });
  }
  return cases;
}
