// SPDX-License-Identifier: AGPL-3.0-or-later
// The limits that a dosing pump needs before the hub accepts a plan with it. server/dosing.js checks them.

/** The lowest level at which dosing may be allowed: a tenth of what the sensor can show. */
export const lowestLevel = (level) => level.min + (level.max - level.min) / 10;

/**
 * The limits of one pump, changed only where the plan needs something else.
 * @param plan  the dosing plan  @param pump { output, mlPerSec, doseMl, dailyMl }  @param L its limits now, if it has any
 * @param level the channel of the level sensor  @param stopAt no dose below this level
 */
export function limitsFor(plan, pump, L = {}, level, stopAt) {
  const sec = pump.doseMl / pump.mlPerSec, daily = Math.floor((pump.dailyMl + pump.doseMl) / pump.mlPerSec);
  const isMixer = (x) => x.sensor === plan.mixer && x.block === 'off';
  const levels = levelsOf(L, level.key), others = (L.interlocks || []).filter((x) => !levels.includes(x) && !isMixer(x));
  const was = levels.sort((a, b) => b.at - a.at)[0], gap = was ? Math.max(...levels.map((x) => x.clear)) - was.at : (level.max - level.min) / 20;
  return {
    ...L, safe: 0,
    maxOnSec: L.maxOnSec >= sec + 12 && L.maxOnSec <= 2 * sec + 25 ? L.maxOnSec : Math.ceil(sec + 12),
    restSec: Math.max(60, L.restSec ?? 60),
    maxDailySec: Math.min(daily, L.maxDailySec ?? daily),
    interlocks: [{ sensor: plan.mixer, block: 'off' }, { sensor: level.key, block: 'below', at: stopAt, clear: Math.min(level.max, stopAt + gap) }, ...others],
  };
}
export const levelsOf = (L, key) => (L?.interlocks || []).filter((x) => x.sensor === key && x.block === 'below');

/** What gets weaker for one output, in words. The owner has to agree to each. */
export function weakened(before, after, level) {
  if (!before) return [];
  const list = [];
  if (before.maxOnSec < after.maxOnSec) list.push(`longest run ${after.maxOnSec} s instead of ${before.maxOnSec} s`);
  const top = (L, f) => Math.max(-Infinity, ...levelsOf(L, level.key).map((x) => x[f])), unit = level.unit ? ` ${level.unit}` : '';
  if (top(before, 'at') > top(after, 'at')) list.push(`no run below ${top(after, 'at')}${unit} instead of ${top(before, 'at')}${unit}`);
  else if (top(before, 'clear') > top(after, 'clear')) list.push(`runs again from ${top(after, 'clear')}${unit} instead of ${top(before, 'clear')}${unit}`);
  if (before.safe) list.push('its safe value is off instead of on');
  return list;
}
