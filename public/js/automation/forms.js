// SPDX-License-Identifier: AGPL-3.0-or-later
// Dialogs for schedules, rules, limits and manual mode.
import { h, clear, field, icon, segmented, select } from '../dom.js';
import { formDialog, number, read } from '../plants/forms.js';
import { amount, dayNames } from './words.js';

/** "Off" when no safe value is set, as in server/limits.js: the value closest to 0. */
const restValue = (c) => (c.type === 'boolean' ? 0 : Math.min(c.max, Math.max(c.min, 0)));
const UNITS = [[1, 'seconds'], [60, 'minutes'], [3600, 'hours']];
/** A length of time: a number and its unit. `get()` gives seconds, or undefined when left empty. */
function duration(label, sec, hint) {
  const unit = [3600, 60, 1].find((u) => sec && sec % u === 0) ?? 60;
  const n = number({ min: 0, value: sec === undefined ? '' : sec / unit, 'aria-label': label });
  const u = select(UNITS.map(([v, l]) => [String(v), l]), String(unit));
  u.setAttribute('aria-label', `${label}: unit`);
  return {
    el: h('div.field', h('span', label), h('div.row.time-row', n, u), hint ? h('span.hint', hint) : null),
    get: () => {
      const v = read(n, label);
      return v === null ? undefined : Math.round(v * Number(u.value));
    },
  };
}

/** The value an output gets: on or off, or a number. */
function valueInput(c, value, label = 'Set it to') {
  if (c.type === 'boolean') {
    let v = value ?? 1;
    return { el: h('div.field', h('span', label), segmented([['1', 'On'], ['0', 'Off']], String(v), (x) => (v = Number(x)))), get: () => v };
  }
  const n = number({ min: c.min, max: c.max, step: c.step || 'any', value: value ?? c.max });
  return { el: field(`${label}${c.unit ? ` (${c.unit})` : ''}`, n, `${amount(c, c.min)} to ${amount(c, c.max)}`), get: () => need(read(n, label), label) };
}
const need = (v, label) => {
  if (v === null || v === undefined) throw new Error(`${label}: enter a value.`);
  return v;
};
const newId = () => `p${[...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
const nameInput = (p, placeholder) => h('input.input', { maxlength: 60, value: p?.name ?? '', placeholder });

/** @param about for a suggestion: who made it, and why */
export function scheduleDialog({ program: p, outputs, limits, save, zone, about }) {
  let output = outputs.find((c) => c.key === p?.output) || outputs[0];
  const name = nameInput(p, 'e.g. Run the circulation pump');
  const valueBox = h('div');
  let value;
  const safe = (c) => limits[c.key]?.safe ?? restValue(c);
  const drawValue = (v) => clear(valueBox).append((value = valueInput(output, v ?? (output.type === 'boolean' ? 1 - safe(output) : undefined))).el);
  drawValue(p?.value);
  const days = new Set(p?.days ?? [1, 2, 3, 4, 5, 6, 7]);
  const dayBox = h('div.seg.day-seg', { role: 'group', 'aria-label': 'Days' }, dayNames.map((d, i) => {
    const b = h('button', { type: 'button', 'aria-pressed': String(days.has(i + 1)), on: { click: () => {
      days.has(i + 1) ? days.delete(i + 1) : days.add(i + 1);
      b.setAttribute('aria-pressed', String(days.has(i + 1)));
    } } }, d);
    return b;
  }));
  const from = h('input.input', { type: 'time', value: p?.from ?? '06:00' }), to = h('input.input', { type: 'time', value: p?.to ?? '22:00' });
  let pulses = !!p?.everySec;
  const runs = duration('Run for', p?.forSec ?? 600), every = duration('Every', p?.everySec ?? 3600);
  const pulseBox = h('div.form-grid', { class: pulses ? '' : 'hidden' }, runs.el, every.el);
  formDialog({
    title: about ? 'Check this schedule' : p ? 'Edit schedule' : 'New schedule', label: 'Save',
    body: [
      about,
      field('Name', name),
      h('div.form-grid', field('Output', select(outputs.map((c) => [c.key, c.label]), output.key, (k) => { output = outputs.find((c) => c.key === k); drawValue(); })), valueBox),
      h('div.field', h('span', 'Days'), dayBox),
      h('div.form-grid', field('From', from), field('Until', to, 'Earlier than the start means the next day. The same time means 24 hours.')),
      zone ? h('p.hint', `These times are in the time zone of the project, ${zone}.`) : null,
      h('div.field', h('span', 'During that time'), segmented([['all', 'Run all the time'], ['pulse', 'Run in turns']], pulses ? 'pulse' : 'all', (v) => { pulses = v === 'pulse'; pulseBox.classList.toggle('hidden', !pulses); })),
      pulseBox,
    ],
    save: () => save({
      id: p?.id ?? newId(), name: need(name.value.trim() || null, 'Name'), on: p?.on ?? true, output: output.key, value: value.get(), type: 'schedule',
      days: [...days].sort(), from: from.value, to: to.value, ...(pulses ? { everySec: need(every.get(), 'Every'), forSec: need(runs.get(), 'Run for') } : {}),
    }),
  });
}

/** Which target range of a batch fits a sensor. */
function measureOf(c) {
  const name = `${c.key} ${c.name ?? c.label}`; // not where it comes from
  if (c.unit === '%' && /humid/i.test(name)) return 'humidity';
  if (c.unit !== '°C') return null;
  return /water|reservoir|nutrient|solution|tank/i.test(name) ? 'water_temp' : 'air_temp';
}

export function ruleDialog({ program: p, outputs, sensors, limits, batches, save, about }) {
  let output = outputs.find((c) => c.key === p?.output) || outputs[0], sensor = sensors.find((c) => c.key === p?.sensor) || sensors[0];
  const name = nameInput(p, 'e.g. Cool the workshop');
  const valueBox = h('div'), condition = h('div.col.gap-lg');
  const safe = (c) => limits[c.key]?.safe ?? restValue(c);
  let value, when, getCondition;
  const drawValue = (v) => clear(valueBox).append((value = valueInput(output, v ?? (output.type === 'boolean' ? 1 - safe(output) : undefined))).el);
  function drawCondition(q) {
    clear(condition);
    if (sensor.type === 'boolean') {
      when = q?.when ?? 'on';
      condition.append(h('div.field', h('span', `While ${sensor.label} is`), segmented([['on', sensor.labels?.[1] ?? 'On'], ['off', sensor.labels?.[0] ?? 'Off']], when, (v) => (when = v))));
      getCondition = () => ({ when });
      return;
    }
    when = q?.when ?? 'above';
    const u = sensor.unit ? ` (${sensor.unit})` : '';
    const measure = measureOf(sensor), usable = measure ? batches.filter((b) => b.finished === null) : [];
    let follow = !!q?.target;
    const start = number({ value: q?.start ?? '' }), stop = number({ value: q?.stop ?? '' }), band = number({ value: q?.target?.band ?? '' });
    let batch = q?.target?.batch ?? usable[0]?.id;
    const own = h('div'), theirs = h('div.form-grid',
      field('Batch', select([...usable.map((b) => [b.id, b.name]), ...(q?.target && !usable.some((b) => b.id === batch) ? [[batch, batch === 'b_none' ? 'Choose a batch' : 'A batch that is finished or gone']] : [])], batch, (v) => (batch = v)), 'Follows the target range of the stage it is in.'),
      field(`Stop this far inside the range${u}`, band));
    const words = () => {
      const up = when === 'above';
      clear(own).append(h('div.form-grid', field(`Start when it ${up ? 'rises' : 'falls'} to${u}`, start), field(`Stop when it ${up ? 'falls' : 'rises'} to${u}`, stop, `${up ? 'Lower' : 'Higher'} than the start, so that it does not switch all the time.`)));
      own.classList.toggle('hidden', follow);
      theirs.classList.toggle('hidden', !follow);
    };
    words();
    condition.append(h('div.field', h('span', 'Run it when the reading is'), segmented([['above', 'Too high'], ['below', 'Too low']], when, (v) => { when = v; words(); })));
    if (usable.length || follow) condition.append(h('div.field', h('span', 'Compared with'), segmented([['own', 'My own values'], ['batch', 'A batch’s target range']], follow ? 'batch' : 'own', (v) => { follow = v === 'batch'; words(); })));
    condition.append(own, theirs);
    getCondition = () => (follow
      ? { when, target: { batch, measure, band: need(read(band, 'Stop this far inside'), 'Stop this far inside the range') } }
      : { when, start: need(read(start, 'Start'), 'Start'), stop: need(read(stop, 'Stop'), 'Stop') });
  }
  drawValue(p?.value);
  drawCondition(p);
  formDialog({
    title: about ? 'Check this rule' : p ? 'Edit rule' : 'New rule', label: 'Save',
    body: [
      about,
      field('Name', name),
      field('Sensor', select(sensors.map((c) => [c.key, c.label]), sensor.key, (k) => { sensor = sensors.find((c) => c.key === k); drawCondition(); }), 'pH and EC are not offered: dosing needs extra protection and has its own page.'),
      condition,
      h('div.form-grid', field('Output', select(outputs.map((c) => [c.key, c.label]), output.key, (k) => { output = outputs.find((c) => c.key === k); drawValue(); })), valueBox),
    ],
    save: () => save({ id: p?.id ?? newId(), name: need(name.value.trim() || null, 'Name'), on: p?.on ?? true, output: output.key, value: value.get(), type: 'rule', sensor: sensor.key, ...getCondition() }),
  });
}

export function limitsDialog({ output: c, limits: L = {}, channels, save, zone }) {
  const maxOn = duration('Longest run', L.maxOnSec, 'Then it takes a break. Leave empty for no limit.'), rest = duration('Break after that', L.restSec, 'It must be off this long without a pause. 1 minute if left empty.');
  const daily = duration('Most per day', L.maxDailySec, `Starts over at midnight${zone ? ` in the time zone ${zone}` : ''}. Leave empty for no limit.`);
  const minOn = duration('Shortest run', L.minOnSec, 'For schedules and rules.'), minOff = duration('Shortest pause', L.minOffSec, 'After every stop, for example to protect a compressor.');
  const safeDefault = restValue(c);
  const safe = valueInput(c, L.safe ?? safeDefault, 'Safe value');
  const list = h('div.col');
  const others = channels.filter((x) => x.key !== c.key);
  const locks = [];
  function addLock(x) {
    let sensor = others.find((s) => s.key === x?.sensor) || others[0], get;
    const box = h('div');
    const draw = (q) => {
      clear(box);
      if (sensor.type === 'boolean') {
        let block = q?.block ?? 'off';
        box.append(h('div.field', h('span', 'it is'), segmented([['off', sensor.labels?.[0] ?? 'Off'], ['on', sensor.labels?.[1] ?? 'On']], block, (v) => (block = v))));
        get = () => ({ sensor: sensor.key, block });
        return;
      }
      const u = sensor.unit ? ` (${sensor.unit})` : '';
      let block = q?.block ?? 'below';
      const at = number({ value: q?.at ?? '' }), again = number({ value: q?.clear ?? '' });
      box.append(h('div.col', h('div.field', h('span', 'it is'), segmented([['below', 'Too low'], ['above', 'Too high']], block, (v) => (block = v))),
        h('div.form-grid', field(`Block at${u}`, at), field(`Allow again at${u}`, again))));
      get = () => ({ sensor: sensor.key, block, at: need(read(at, 'Block at'), 'Block at'), clear: need(read(again, 'Allow again at'), 'Allow again at') });
    };
    draw(x);
    const entry = { get: () => get() };
    const el = h('fieldset.stage-edit', h('div.row.between', h('span.small.muted', 'Must not run while'),
      h('button.btn.sm.ghost', { type: 'button', 'aria-label': 'Remove this condition', on: { click: () => { locks.splice(locks.indexOf(entry), 1); el.remove(); more(); } } }, icon('trash', 14))),
    field('Sensor or output', select(others.map((s) => [s.key, s.label]), sensor.key, (k) => { sensor = others.find((s) => s.key === k); draw(); })), box);
    locks.push(entry);
    list.append(el);
    more();
  }
  const add = h('button.btn.sm', { type: 'button', on: { click: () => addLock() } }, icon('plus', 14), 'Add a condition');
  const more = () => add.classList.toggle('hidden', locks.length >= 5 || !others.length);
  for (const x of L.interlocks || []) addLock(x);
  more();
  formDialog({
    title: `Limits for ${c.label}`, label: 'Save limits', wide: true,
    body: [
      h('p.muted', 'Limits hold for everybody: schedules, rules, your own buttons and AI connections. They work as soon as you save them. Making a limit weaker needs your authenticator code.'),
      h('div.form-grid', maxOn.el, rest.el, daily.el, minOn.el, minOff.el),
      h('h3', 'Conditions'), list, h('div', add),
      h('h3', 'When nothing may run'), safe.el,
      h('p.hint', 'The output goes to this value on an emergency stop, when a limit is reached and when a sensor it needs fails. For equipment that must keep going, such as a circulation pump or a cooling fan, that may be on. No limit will then switch it off.'),
    ],
    save: () => {
      const maxOnSec = maxOn.get(), s = safe.get();
      // The ordinary "off" need not be written down. It stays where it was, unless it would be the only thing left.
      const next = { maxOnSec, restSec: maxOnSec === undefined ? undefined : rest.get(), maxDailySec: daily.get(), minOnSec: minOn.get(), minOffSec: minOff.get(), safe: s === safeDefault && L.safe !== s ? undefined : s, interlocks: locks.length ? locks.map((x) => x.get()) : undefined };
      const set = Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined));
      if (s === safeDefault && Object.keys(set).length === 1) delete set.safe;
      return save(Object.keys(set).length ? set : null);
    },
  });
}

export function manualDialog({ output: c, current, save }) {
  const value = valueInput(c, current ?? 0);
  let minutes = 30;
  formDialog({
    title: `${c.label} by hand`, label: 'Set it',
    body: [value.el, h('div.field.seg-wrap', h('span', 'For'), segmented([['5', '5 min'], ['30', '30 min'], ['120', '2 hours'], ['720', '12 hours'], ['1440', '24 hours']], '30', (v) => (minutes = Number(v)))),
      h('p.hint', 'After that, the schedules and rules take over again. Limits still hold.')],
    save: () => save(value.get(), minutes),
  });
}
