// SPDX-License-Identifier: AGPL-3.0-or-later
// A pretend nutrient tank with dosing pumps, to try the rules of dosing.js. Its numbers are plausible,
// not measured: do not use it to find doses for a real tank.
const K1 = 10 ** -6.35, K2 = 10 ** -10.33, KW = 1e-14;

/** pH of water with this alkalinity and dissolved carbonate, both in mol/L. */
export function phOf(alkalinity, carbonate) {
  let low = 2, high = 12;
  for (let i = 0; i < 40; i++) {
    const ph = (low + high) / 2, h = 10 ** -ph, d = h * h + K1 * h + K1 * K2;
    const alk = carbonate * (K1 * h + 2 * K1 * K2) / d + KW / h - h;
    if (alk < alkalinity) low = ph;
    else high = ph;
  }
  return (low + high) / 2;
}

/** The alkalinity at which water with this much carbonate has this pH. */
export function alkalinityFor(ph, carbonate) {
  let low = -0.01, high = 0.05;
  for (let i = 0; i < 40; i++) {
    const middle = (low + high) / 2;
    if (phOf(middle, carbonate) < ph) low = middle;
    else high = middle;
  }
  return (low + high) / 2;
}

/**
 * A tank for the pumps of a plan. Nobody knows how strong the owner's liquids are, so it takes strengths that suit the doses of
 * the plan. That is why it can show what the rules do, and not whether a dose is right.
 */
export function tankFor(plan, { ph = 7, ec = 1 } = {}) {
  const strength = (p) => plan.litres * 0.1 / p.doseMl; // mol/L: one dose changes the alkalinity by 0.1 mmol/L
  const pumps = Object.fromEntries(plan.feeds.map((f) => [f.output, { mlPerSec: f.mlPerSec, ec: 0.05 * plan.litres / f.doseMl }]));
  if (plan.acid) pumps[plan.acid.output] = { mlPerSec: plan.acid.mlPerSec, acid: strength(plan.acid) };
  if (plan.base) pumps[plan.base.output] = { mlPerSec: plan.base.mlPerSec, base: strength(plan.base) };
  const carbonate = 0.0012;
  return new Tank(pumps, { litres: plan.litres, carbonate, alkalinity: alkalinityFor(ph, carbonate), ec });
}

export class Tank {
  /** @param pumps { key: { mlPerSec, acid?, base? (mol/L), ec? (mS/cm from 1 mL in 1 L) } } */
  constructor(pumps, { litres = 100, alkalinity = 0.001, carbonate = 0.0012, ec = 1.4, eatEc = 0.004, eatPh = 0.000002 } = {}) {
    Object.assign(this, { pumps, litres, alkalinity, carbonate, ec, eatEc, eatPh });
    this.waiting = []; // liquid that has not mixed in yet
    this.given = Object.fromEntries(Object.keys(pumps).map((k) => [k, 0])); // mL that really came out
    this.fault = {}; // stuck: key, empty: key, phOff: number, frozen: { ph, ec }
    this.probe = { ph: phOf(alkalinity, carbonate), ec };
  }

  get ph() {
    return phOf(this.alkalinity, this.carbonate);
  }

  /** @param on { key: 0 or 1 } @returns what each pump really does */
  step(ms, on, mixing = true) {
    const doing = {};
    for (const [key, p] of Object.entries(this.pumps)) {
      doing[key] = this.fault.stuck === key || (on[key] ? 1 : 0) ? 1 : 0;
      if (!doing[key] || this.fault.empty === key) continue;
      const ml = ms / 1000 * p.mlPerSec;
      this.given[key] += ml;
      this.waiting.push({ alk: ((p.base || 0) - (p.acid || 0)) * ml / 1000, ec: (p.ec || 0) * ml });
    }
    // With the mixer on, most of a dose is spread out after about five minutes.
    const share = mixing ? 1 - Math.exp(-ms / 90_000) : 0;
    for (const w of this.waiting) {
      this.alkalinity += w.alk * share / this.litres;
      this.ec += w.ec * share / this.litres;
      w.alk *= 1 - share;
      w.ec *= 1 - share;
    }
    this.waiting = this.waiting.filter((w) => Math.abs(w.alk) > 1e-9 || w.ec > 1e-6);
    const hours = ms / 3_600_000;
    this.ec = Math.max(0, this.ec - this.eatEc * hours);
    this.alkalinity += this.eatPh * hours;
    const lag = 1 - Math.exp(-ms / 20_000);
    this.probe.ph += (this.ph - this.probe.ph) * lag;
    this.probe.ec += (this.ec - this.probe.ec) * lag;
    return doing;
  }

  read() {
    return this.fault.frozen || { ph: Math.round((this.probe.ph + (this.fault.phOff || 0)) * 100) / 100, ec: Math.round(this.probe.ec * 100) / 100 };
  }
}
