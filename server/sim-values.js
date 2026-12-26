// SPDX-License-Identifier: AGPL-3.0-or-later
// What the simulator plays for a sensor whose design does not say it, such as one picked from connected equipment.
import { warnStates } from './schema.js';

const { min, max, abs } = Math;

/** Ordinary values for a unit. The first one that fits into the sensor's range counts. */
const ORDINARY = {
  '°C': [21, 5, 30, 60], '°F': [70, 90, 140], K: [294], '%': [50], pH: [7], ppm: [500, 50, 5], hPa: [1013, 10], mbar: [1013, 10], kPa: [101, 10], Pa: [101_325, 100], bar: [2, 1], psi: [30, 5],
  V: [230, 120, 48, 24, 12, 5, 3, 1], mV: [500, 50], A: [2, 0.5], mA: [500, 20], W: [100, 10], kW: [2, 0.5], Wh: [1000, 100], kWh: [1000, 100, 10], MWh: [1], Hz: [50], lx: [500, 50], dB: [40], dBm: [-60], rpm: [1200, 100],
  'mS/cm': [1.5, 0.5], 'µS/cm': [500, 50], 'L/min': [10, 2], 'L/h': [100, 10], 'm/s': [3, 1], 'km/h': [10, 1], 'µg/m³': [10],
};

/** The value that this sensor usually shows: what the owner said, otherwise a guess. */
export function usualValue(c) {
  if (c.initial !== undefined) return c.initial;
  if (c.type === 'boolean') {
    const { low, high } = warnStates(c);
    return Number(low && !high); // the state that raises no warning
  }
  const lo = max(c.min, c.warnLow ?? c.min), hi = min(c.max, c.warnHigh ?? c.max);
  const ordinary = ORDINARY[c.unit]?.find((v) => v > lo && v < hi);
  // Without a known unit: the middle of what raises no warning.
  return ordinary ?? (hi > lo ? (lo + hi) / 2 : (c.min + c.max) / 2);
}

/** The simulation of a sensor, as in a design. */
export function simFor(c) {
  if (c.sim) return c.type === 'boolean' && c.sim.model === 'constant' && c.sim.value === undefined ? { ...c.sim, value: usualValue(c) } : c.sim;
  const base = usualValue(c);
  return c.type === 'boolean' || c.labels ? { model: 'constant', value: c.type !== 'boolean' && c.initial === undefined ? 0 : base } : { model: 'noise', base, amplitude: min((c.max - c.min) * 0.03, abs(base) * 0.02) };
}
