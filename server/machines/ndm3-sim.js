// SPDX-License-Identifier: AGPL-3.0-or-later
// A simulated Nutrient Dosing Machine V3 (github.com/kfost-source/nutrient-dosing-machine, v3.11.0).
//
// It follows the order, times and amounts of a recording of the machine's own controller program
// running on the machine's own simulator, and reports its state in the machine's own format
// (screen.h: h, state, zone, level, ec, ph1, zones, stock, alarms, ...), plus `out`: what every
// pump and valve is doing. It is a model for the screen, not a copy of the controller: it holds
// none of the machine's safety functions and must never be used to run a real machine.

export const STATES = [
  'IDLE', 'FILL', 'SRC_CHECK', 'TITRATE', 'ACID', 'AIR', 'DOSE_A', 'MIX_A', 'DOSE_B', 'MIX_B', 'DOSE_C', 'MIX_C',
  'TRIM_EC', 'VERIFY', 'DELIVER', 'VALVE_TEST', 'RINSE_FILL', 'RINSE_OUT', 'DUMP', 'HOLD', 'SAFE', 'WAND', 'CAL', 'PARK',
  'SAFETEST', 'FLUSH', 'CLEAN', 'SETUP',
];
const STOCK_LOW = { id: 2, level: 1, zone: 0, title: 'Stock is low', cause: 'Less than two batches are left in the tank or bottle shown.', fix: 'Follow the light on top of the machine and refill it.' };

// Tap water, and what it takes: read off the recording.
const WATER = { ec: 0.25, ph: 7.35 };
const FILL_KG_MIN = 6, CONC_L_MIN = 2.5, WATER_L_MIN = 5, STOCK_KG_L = 1.1, REST_KG = 0.1, SHARE = 3;
const FULL = [8, 8, 8, 4.2, 0.9, 0, 0.9];
// Zone: goal, highest allowed strength, tank in litres, most litres a day, how full at the start.
const ZONES = [[1.5, 1.9, 160, 90, 0.52], [1.5, 1.82, 60, 20, 0.53], [2.4, 3.05, 300, 200, 0.55], [1.8, 2.0, 220, 140, 0.57], [2.0, 3.0, 90, 50, 0.58], [1.6, 2.0, 400, 300, 0.6]];

const between = (x, table) => {
  let i = 1;
  while (i < table.length - 1 && x > table[i][0]) i++;
  const [x0, y0] = table[i - 1], [x1, y1] = table[i];
  return y0 + (y1 - y0) * Math.min(1, Math.max(0, (x - x0) / (x1 - x0)));
};
const FIRST_TITRATION = [[0, 7.35], [60, 7.07], [120, 6.78], [240, 6.37], [420, 5.86], [600, 5.43], [780, 4.79], [870, 4.31]];
const LATER_TITRATION = [[0, 7.08], [30, 5.83], [90, 5.6], [150, 5.33], [210, 5], [270, 4.73], [330, 4.34]];

/**
 * @param options.seconds  how far into its first day the machine starts
 * @param options.unlinked zone numbers (1 to 8) without a sensor kit
 * @param options.locked   the machine's own screen lock: true refuses every request
 * @param options.random   source of the small jitter of the probes
 */
export function createNdm3({ seconds = 0, unlinked = [], locked = false, random = Math.random } = {}) {
  let t = 0, state = 'IDLE', since = 0, zone = -1, level = REST_KG, ec = WATER.ec, ph = WATER.ph, goal = 0, final = 0, dose = 0;
  let batches = 0, alk = -1, limit = 9, outEc = WATER.ec, outPh = WATER.ph, waterTank = 3.4, inlet = false, titration = FIRST_TITRATION, from = {}, lowSince = null, day = 0;
  let asked = -1;
  const stock = [...FULL], log = [], wand = { tank: -1, goal: 0, done: 0, why: '' };
  const zones = Array.from({ length: 8 }, (_, i) => {
    const [goalEc, max, tank, cap, full] = ZONES[i] || [1.5, 1.8, 100, 100, 0.62];
    return { on: i < 6, link: !unlinked.includes(i + 1), goal: goalEc, now: goalEc + 0.24, max, tank, cap, litres: tank * full, today: 0, fed: 0 };
  });
  const enter = (next) => {
    state = next;
    since = 0;
    from = { ec, ph, level };
  };
  const shake = (v, by) => v + (random() - 0.5) * 2 * by;
  const low = () => stock.map((v, i) => i < 3 && v < 0.8);

  /** The emptiest crop that may still get water today, and how much. */
  function request() {
    if (low().some(Boolean)) return false;
    let best = null;
    for (const [i, z] of zones.entries()) {
      if (!z.on) continue;
      const full = z.litres / z.tank, litres = Math.min(57, z.cap - z.today, Math.max(0, 0.9 - full) * z.tank);
      // Without a sensor kit it can't see the tank: 24 L, at the owner's request or else every 12 hours at the earliest, after the others.
      // At least 12 L, and at most 6 L more than the zone may have in a day.
      if (!z.link) {
        if (z.today + 12 > z.cap + 6) continue;
        if (asked === i || (!best && t - z.fed >= 12 * 3600)) best = { i, full: asked === i ? -1 : 1, litres: Math.min(24, z.cap - z.today + 6) };
        if (asked === i) break;
        continue;
      }
      if (full < 0.7 && litres >= 12 && (!best || full < best.full)) best = { i, full, litres };
    }
    asked = -1;
    if (!best) return false;
    zone = best.i;
    final = best.litres;
    goal = final / SHARE;
    // Litres of each stock: the goal is reached after thinning three to one.
    dose = 0.163 * zones[zone].goal * (final / 57);
    return true;
  }

  function step(dt) {
    t += dt;
    since += dt;
    const min = dt / 60;
    if (Math.floor(t / 86400) !== day) {
      day = Math.floor(t / 86400);
      for (const z of zones) z.today = 0;
    }
    for (const z of zones) if (z.on) z.litres = Math.max(z.tank * 0.15, z.litres - (z.cap * 0.62 * dt) / 86400);
    // The small water tank refills by itself behind the air gap.
    const drawn = state === 'FILL' || state === 'RINSE_FILL' ? FILL_KG_MIN : state === 'DELIVER' && since > 5 ? WATER_L_MIN : state === 'WAND' ? 3 : 0;
    if (waterTank < 2.9) inlet = true;
    if (waterTank > 3.5 || (!drawn && waterTank > 3.4)) inlet = false;
    waterTank = Math.max(0.5, waterTank + (inlet ? 9 : 0) * min - drawn * min);

    const thin = (kg, water) => { // plain water joins what is in the tank
      const f = water / (kg + water);
      ec += (WATER.ec - ec) * f;
      ph += (WATER.ph - ph) * f;
    };
    const pour = (i, perLitre, next) => {
      const l = Math.min((5 / 1000) * dt, dose - from.given);
      from.given += l;
      stock[i] = Math.max(0, stock[i] - l);
      level += l * STOCK_KG_L;
      ec += l * perLitre * (19 / goal);
      if (from.given >= dose - 1e-6) enter(next);
    };
    switch (state) {
      case 'IDLE':
        if (level > REST_KG) level = Math.max(REST_KG, level - 6 * min);
        if (since < 28) break;
        if (low().some(Boolean)) {
          if (lowSince === null) {
            lowSince = t;
            log.unshift({ h: round(t / 3600, 2), zone: 0, id: 2, title: STOCK_LOW.title, level: 1 });
          } else if (t - lowSince > 1200) {
            wand.tank = stock.findIndex((v, i) => i < 3 && v < 2);
            wand.goal = round(FULL[wand.tank] - stock[wand.tank], 1);
            wand.done = 0;
            enter('WAND');
          }
        } else {
          lowSince = null;
          if (request()) enter('FILL');
        }
        break;
      case 'WAND': // the owner refills one stock tank after the other
        if (since < 8) break;
        wand.done = Math.min(wand.goal, wand.done + 3 * min);
        stock[wand.tank] = Math.min(FULL[wand.tank], stock[wand.tank] + 3 * min);
        if (wand.done < wand.goal) break;
        wand.tank = stock.findIndex((v, i) => i < 3 && v < 2);
        if (wand.tank >= 0) {
          wand.goal = round(FULL[wand.tank] - stock[wand.tank], 1);
          wand.done = 0;
          enter('WAND');
        } else {
          for (let i = 3; i < 7; i++) stock[i] = FULL[i];
          lowSince = null;
          wand.goal = wand.done = 0;
          enter('IDLE');
        }
        break;
      case 'FILL': {
        const target = goal * 1.0135 - 3 * dose * STOCK_KG_L - 0.07 * (goal / 19);
        const kg = Math.min(FILL_KG_MIN * min, target - level);
        thin(level, kg);
        level += kg;
        if (level >= target - 0.001) enter('SRC_CHECK');
        break;
      }
      case 'SRC_CHECK':
        if (since >= 30) enter('TITRATE');
        break;
      case 'TITRATE':
        ph = between(since, titration);
        stock[3] = Math.max(0, stock[3] - (0.03 * dt) / titration.at(-1)[0]);
        if (since >= titration.at(-1)[0]) {
          alk = 1.52;
          titration = LATER_TITRATION;
          enter('ACID');
        }
        break;
      case 'ACID': {
        const f = Math.min(1, since / 60);
        ph = from.ph + (2.57 - from.ph) * (1 - (1 - f) ** 3);
        ec = from.ec + (1.17 - from.ec) * f;
        stock[3] = Math.max(0, stock[3] - (0.05 * (goal / 19) * dt) / 60);
        level += (0.05 * (goal / 19) * dt) / 60;
        if (f === 1) enter('AIR');
        break;
      }
      case 'AIR':
        ec += (1.19 - ec) * Math.min(1, dt / 20);
        if (since >= 300) { enter('DOSE_A'); from.given = 0; }
        break;
      case 'DOSE_A': pour(0, 7.5, 'MIX_A'); break;
      case 'MIX_A': if (since >= 60) { enter('DOSE_B'); from.given = 0; } break;
      case 'DOSE_B':
        ph += (0.0026 * dt * 19) / goal;
        pour(1, 2.7, 'MIX_B');
        break;
      case 'MIX_B': if (since >= 58) { enter('DOSE_C'); from.given = 0; } break;
      case 'DOSE_C': pour(2, 6.8, 'MIX_C'); break;
      case 'MIX_C': if (since >= 62) enter('VERIFY'); break;
      case 'VERIFY':
        if (since < 30) break;
        limit = (zones[zone].goal + 0.23) * 1.1;
        enter('DELIVER');
        break;
      case 'DELIVER': {
        if (since < 5) break;
        const z = zones[zone], kg = Math.min(level - 0.2, CONC_L_MIN * min), strong = z.goal >= 1.8;
        level -= kg;
        z.litres = Math.min(z.tank * 0.95, z.litres + kg * SHARE);
        z.now += (z.goal + 0.23 - z.now) * Math.min(1, (kg * SHARE) / z.tank);
        outEc += (z.goal + 0.23 - outEc) * Math.min(1, dt / 8);
        outPh += ((strong ? 5.53 : 5.2) - outPh) * Math.min(1, dt / 12);
        stock[strong ? 6 : 3] = Math.max(0, stock[strong ? 6 : 3] - ((strong ? 0.82 : 0.29) * min) / 1000);
        if (level > 0.201) break;
        z.today += final;
        z.fed = t;
        batches += 1;
        enter('VALVE_TEST');
        break;
      }
      case 'VALVE_TEST': if (since >= 32) enter('RINSE_FILL'); break;
      case 'RINSE_FILL': {
        const kg = Math.min(FILL_KG_MIN * min, 2.05 - level);
        thin(level, kg);
        level += kg;
        if (level >= 2.04) enter('RINSE_OUT');
        break;
      }
      case 'RINSE_OUT':
        level = Math.max(REST_KG, level - 6 * min);
        outEc += (0.56 - outEc) * Math.min(1, dt / 10);
        outPh += (6.7 - outPh) * Math.min(1, dt / 10);
        if (level > REST_KG + 0.01) break;
        zone = -1;
        enter('IDLE');
        break;
      default:
    }
  }

  function read() {
    const D = state === 'DELIVER' && since > 5, z = zones[zone], strong = D && z.goal >= 1.8;
    const mixing = STATES.indexOf(state) >= STATES.indexOf('TITRATE') && STATES.indexOf(state) <= STATES.indexOf('VERIFY');
    const filling = state === 'FILL' || state === 'RINSE_FILL', drain = state === 'RINSE_OUT' || (level > REST_KG && state === 'IDLE' && batches > 0);
    const lights = low().map(Number), alarms = lowSince === null ? [] : [{ ...STOCK_LOW, zone: Math.max(0, lights.indexOf(1)) }];
    return {
      h: round(t / 3600, 3), speed: 1, state, zone, level: round(shake(level, 0.004), 2), goal: round(goal, 2), final: round(final, 1), strength: 1,
      ec: round(shake(ec, ec * 0.004), 2), ph1: round(shake(ph, 0.012), 2), ph2: round(shake(ph, 0.012), 2), volts: round(shake(25.2, 0.04), 1),
      batches, dumped: 0, power: 1, conc: D ? CONC_L_MIN : 0, water: D ? WATER_L_MIN : 0, base: strong ? 0.82 : 0,
      outph: round(shake(outPh, 0.01), 2), outec: round(shake(outEc, 0.004), 2), limit: round(limit, 2), alk, fine: D && !strong ? 0.29 : 0,
      stir: [0, 0, 0], panel: 35, src: Number(inlet), wand: { ...wand, done: round(wand.done, 2) }, trigger: Number(state === 'WAND' && since > 8),
      cal: [0, 0, 0, 0, 0], caldays: day, safedays: day, cleandays: day, lights, stock: stock.map((v) => round(v, 2)),
      zones: zones.map((x) => ({ on: Number(x.on), link: Number(x.link), pct: Math.round((100 * x.litres) / x.tank), ec: x.goal, now: round(x.now, 2), max: x.max, today: Math.round(x.today), cap: x.cap, blocked: 0 })),
      alarms, log: log.slice(0, 12), age: 0, sim: true, locked,
      out: {
        inlet: Number(inlet), fill: Number(filling), cv: Number(D), rv: Number(mixing || state === 'SRC_CHECK'), sv: Number(D), wv: Number(state === 'WAND'),
        drain: Number(drain), air: Number(state === 'AIR'), p1: mixing ? 80 : D ? 22 : 0, p2: filling ? 53 : D ? 44 : state === 'WAND' && since > 8 ? 40 : 0,
        tank: round(waterTank, 2), house: inlet ? 9 : 0, zones: zones.map((_, i) => Number(D && zone === i)),
        dose: [state === 'DOSE_A', state === 'DOSE_B', state === 'DOSE_C', state === 'ACID', false, strong, D && !strong].map(Number),
      },
    };
  }

  /** One line of the machine's own request format. Only the two requests the hub may ever make are known. */
  function request1(line) {
    const refuse = (why) => ({ ok: false, why });
    const m = /^(?:(ec) ([1-8]) ([0-3]\.\d{1,2})|(sendnow) ([1-8]))$/.exec(line);
    if (!m) return refuse('request not allowed');
    if (locked) return refuse('locked');
    const z = zones[Number(m[2] || m[5]) - 1];
    if (!z.on) return refuse('request not allowed');
    if (m[1]) {
      if (Number(m[3]) > z.max) return refuse('request not allowed');
      z.goal = Number(m[3]);
      return { ok: true };
    }
    if (z.link || state !== 'IDLE') return refuse('request not allowed');
    asked = zones.indexOf(z);
    return { ok: true };
  }

  for (let s = 0; s < seconds; s++) step(1);
  return {
    step(dt) { for (let left = dt; left > 0; left -= 1) step(Math.min(1, left)); },
    state: read,
    request: request1,
  };
}

const round = (v, digits) => Math.round(v * 10 ** digits) / 10 ** digits;
