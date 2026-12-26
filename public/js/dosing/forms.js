// SPDX-License-Identifier: AGPL-3.0-or-later
// Dialogs for the dosing plan and for calibrations.
import { h, clear, field, icon, select } from '../dom.js';
import { formDialog, number, read } from '../plants/forms.js';
import { levelsOf, limitsFor, lowestLevel, weakened } from './limits.js';

const need = (input, label) => {
  const v = read(input, label);
  if (v === null) throw new Error(`${label}: enter a number.`);
  return v;
};
const unitOf = (c) => (c?.unit ? ` (${c.unit})` : '');
export const pumpName = (role, i = 0) => ({ acid: 'pH down', base: 'pH up' }[role] || `Nutrient ${i + 1}`);

/** @param save (plan, limits) => saves both. `limits` holds only the outputs of dosing pumps. */
export function planDialog({ plan, channels, batches, limits, save }) {
  const numbers = channels.filter((c) => c.kind === 'sensor' && c.type === 'number'), outputs = channels.filter((c) => c.kind === 'actuator' && c.type === 'boolean');
  const like = (list, re) => list.find((c) => re.test(c.key) || re.test(c.name ?? c.label));
  const sensors = { ph: plan?.sensors.ph ?? like(numbers, /(^|_)ph($|_)/i)?.key, ec: plan?.sensors.ec ?? like(numbers, /(^|_)ec($|_)/i)?.key, level: plan?.sensors.level ?? like(numbers, /level/i)?.key };
  let mixer = plan?.mixer ?? like(outputs, /mix|circ|pump/i)?.key ?? outputs[0]?.key, batch = plan?.batch ?? batches[0]?.id;
  const pick = (list, value, set) => {
    const known = list.some((c) => c.key === value);
    return select([...(known ? [] : [['', 'Choose']]), ...list.map((c) => [c.key, c.label])], known ? value : '', set);
  };
  const byKey = (k) => channels.find((c) => c.key === k);

  const litres = number({ min: 5, value: plan?.litres ?? '' });
  const levelBox = h('div');
  let stopAt;
  function drawLevel(at) {
    const c = byKey(sensors.level);
    stopAt = number({ value: at ?? (c ? Math.round((c.min + (c.max - c.min) * 0.3) * 100) / 100 : '') });
    clear(levelBox).append(field(`No dose below this level${unitOf(c)}`, stopAt, c ? `At least ${Number(lowestLevel(c).toFixed(2))}.` : null));
  }
  // The strictest that any of its pumps has now.
  const levels = plan ? [plan.acid, plan.base, ...plan.feeds].filter(Boolean).flatMap((p) => levelsOf(limits[p.output], plan.sensors.level).map((x) => x.at)) : [];
  drawLevel(levels.length ? Math.max(...levels) : undefined);
  let agreed = '';

  const list = h('div.col'), rows = [];
  const feeds = () => rows.filter((r) => r.role === 'feed').length;
  const has = (role) => rows.some((r) => r.role === role);
  function addPump(role, p) {
    const ROLES = [['acid', 'pH down (acid)'], ['base', 'pH up (base)'], ['feed', 'Nutrients']];
    const row = { role, output: p?.output ?? '' };
    const rate = number({ min: 0, value: p?.mlPerSec ?? '' }), dose = number({ min: 0, value: p?.doseMl ?? '' }), daily = number({ min: 0, value: p?.dailyMl ?? '' });
    row.get = () => {
      const what = byKey(row.output)?.label;
      if (!what) throw new Error('Choose the output of every pump.');
      return { output: row.output, mlPerSec: need(rate, `${what}, millilitres in a second`), doseMl: need(dose, `${what}, one dose`), dailyMl: need(daily, `${what}, most in 24 hours`) };
    };
    row.el = h('fieldset.stage-edit', h('div.row.between', h('span.small.muted', 'Pump'),
      h('button.btn.sm.ghost', { type: 'button', 'aria-label': 'Remove this pump', on: { click: () => { rows.splice(rows.indexOf(row), 1); row.el.remove(); more(); } } }, icon('trash', 14))),
    h('div.form-grid', field('It gives', select(ROLES, role, (v) => { row.role = v; more(); })), field('Output', pick(outputs, row.output, (v) => (row.output = v))),
      field('Millilitres in one second', rate, 'Run it into a measuring cylinder and time it.'), field('One dose (mL)', dose, 'It must take 10 to 120 seconds.'), field('Most in 24 hours (mL)', daily)));
    rows.push(row);
    list.append(row.el);
    more();
  }
  const add = h('button.btn.sm', { type: 'button', on: { click: () => addPump(!has('acid') ? 'acid' : !has('base') && feeds() ? 'base' : 'feed') } }, icon('plus', 14), 'Add a pump');
  const more = () => add.classList.toggle('hidden', rows.length >= 6);
  for (const role of ['acid', 'base']) if (plan?.[role]) addPump(role, plan[role]);
  for (const f of plan?.feeds || []) addPump('feed', f);
  if (!plan) addPump('acid');

  const mix = number({ min: 2, max: 120, value: (plan?.mixSec ?? 600) / 60 }), steady = number({ min: 30, max: 600, step: 1, value: plan?.steadySec ?? 60 });
  const opposite = number({ min: 1, max: 24, value: (plan?.oppositeSec ?? 14_400) / 3600 }), most = number({ min: 1, max: 50, step: 1, value: plan?.maxDoses ?? 10 }), days = number({ min: 7, max: 90, step: 1, value: plan?.calibrateDays ?? 30 });

  formDialog({
    title: plan ? 'Edit the dosing plan' : 'New dosing plan', label: 'Save', wide: true,
    body: [
      h('p.muted', 'It keeps pH and EC in the ranges of the stage that a batch is in. Saving also sets the limits that each pump needs, on the Automation page.'),
      h('div.form-grid', field('pH sensor', pick(numbers, sensors.ph, (v) => (sensors.ph = v))), field('EC sensor', pick(numbers, sensors.ec, (v) => (sensors.ec = v))),
        field('Level sensor', pick(numbers, sensors.level, (v) => { sensors.level = v; drawLevel(); })), levelBox,
        field('Litres at that lowest level', litres, 'It only guards against doses that are far too big.'),
        field('Mixer or circulation pump', pick(outputs, mixer, (v) => (mixer = v)), 'Nothing is dosed while it is off.'),
        field('Batch', select([...(batches.some((b) => b.id === batch) ? [] : [['', 'Choose']]), ...batches.map((b) => [b.id, b.name])], batches.some((b) => b.id === batch) ? batch : '', (v) => (batch = v)), 'Its ranges are the targets.')),
      h('h3', 'Dosing pumps'), list, h('div', add),
      h('details', h('summary', 'Waiting times and limits'), h('div.form-grid.mt',
        field('Mix after a dose (minutes)', mix), field('Readings must be steady for (seconds)', steady), field('Pause between acid and base (hours)', opposite),
        field('Doses before you have to look', most), field('Calibrate the probes every (days)', days))),
    ],
    save: () => {
      for (const role of ['acid', 'base']) if (rows.filter((r) => r.role === role).length > 1) throw new Error(`There can be only one pump for ${pumpName(role)}.`);
      if (!batch) throw new Error('Choose a batch.');
      const one = (role) => rows.find((r) => r.role === role)?.get();
      const next = {
        version: 1, sensors, mixer, batch, litres: need(litres, 'Litres'), ...(one('acid') ? { acid: one('acid') } : {}), ...(one('base') ? { base: one('base') } : {}),
        feeds: rows.filter((r) => r.role === 'feed').map((r) => r.get()),
        mixSec: Math.round(need(mix, 'Mix after a dose') * 60), steadySec: need(steady, 'Readings must be steady'), oppositeSec: Math.round(need(opposite, 'Pause between acid and base') * 3600),
        maxDoses: need(most, 'Doses before you have to look'), calibrateDays: need(days, 'Calibrate the probes'),
      };
      const level = byKey(sensors.level), at = need(stopAt, 'No dose below this level');
      if (!level || !byKey(sensors.ph) || !byKey(sensors.ec)) throw new Error('Choose the three sensors.');
      if (at < lowestLevel(level) || at >= level.max) throw new Error(`No dose below this level: enter a number from ${Number(lowestLevel(level).toFixed(2))} to less than ${level.max}.`);
      const pumps = [next.acid, next.base, ...next.feeds].filter(Boolean);
      if (pumps.some((p) => !(p.mlPerSec > 0))) throw new Error('Millilitres in one second must be more than 0.');
      const needed = Object.fromEntries(pumps.map((p) => [p.output, limitsFor(next, p, limits[p.output], level, at)]));
      const weaker = Object.entries(needed).flatMap(([k, L]) => weakened(limits[k], L, level).map((text) => `${byKey(k)?.label ?? k}: ${text}`)).join('; ');
      if (weaker && weaker !== agreed) {
        agreed = weaker;
        throw new Error(`This makes limits weaker that you set before. ${weaker}. Press Save again if you want that.`);
      }
      return save(next, needed);
    },
  });
}

export function calibrationDialog({ probe, save }) {
  const name = probe === 'ph' ? 'pH' : 'EC';
  const note = h('input.input', { maxlength: 200, placeholder: probe === 'ph' ? 'e.g. pH 7 and pH 4' : 'e.g. 1.41 mS/cm' });
  const before = number({ min: 0, max: 20 }), after = number({ min: 0, max: 20 });
  formDialog({
    title: `${name} probe calibrated`, label: 'Save',
    body: [h('p.muted', 'Calibrate the probe first, the way its maker describes. Then write it down here.'), field('Solutions used', note),
      h('div.form-grid', field('It read before (optional)', before, 'In the last solution.'), field('It read after (optional)', after))],
    save: () => {
      if (!note.value.trim()) throw new Error('Say which solutions you used.');
      return save({ probe, note: note.value.trim(), before: read(before, 'Before'), after: read(after, 'After') });
    },
  });
}
