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
  const sec = pump.doseMl / pump.mlPerSec, daily = Math.floor((pump.dailyMl + pump.doseMl) / pump.mlPerSec), room = (level.max - level.min) / 20;
  const isLevel = (x) => x.sensor === level.key && x.block === 'below';
  const others = (L.interlocks || []).filter((x) => !isLevel(x) && !(x.sensor === plan.mixer && x.block === 'off'));
  const was = (L.interlocks || []).find((x) => isLevel(x) && x.at === stopAt);
  return {
    ...L, safe: 0,
    maxOnSec: L.maxOnSec >= sec + 12 && L.maxOnSec <= 2 * sec + 25 ? L.maxOnSec : Math.ceil(sec + 12),
    restSec: Math.max(60, L.restSec ?? 60),
    maxDailySec: Math.min(daily, L.maxDailySec ?? daily),
    interlocks: [{ sensor: plan.mixer, block: 'off' }, was || { sensor: level.key, block: 'below', at: stopAt, clear: Math.min(level.max, stopAt + room) }, ...others],
  };
}
