// SPDX-License-Identifier: AGPL-3.0-or-later
// Dialogs for plant tracking: start or edit a batch, edit its stages, write in the log.
import { h, clear, icon, field, modal, segmented, select, toast } from '../dom.js';
import { api } from '../api.js';
import { KINDS, LABELS, TARGET_KEYS, toDateInput, fromDateInput, endOfDateInput, toTimeInput } from './units.js';

export const number = (props) => h('input.input', { type: 'number', step: 'any', inputmode: 'decimal', ...props });

/** A dialog with a form: Enter saves, problems show inside it, and a slow save cannot run twice. */
export function formDialog({ title, body, label, wide, save }) {
  const err = h('p.error', { role: 'alert' });
  let busy = false, closed = false;
  const run = async (close) => {
    if (busy) return;
    busy = true;
    err.textContent = '';
    try {
      await save();
      if (!closed) close(true); // Escape may have been faster
    } catch (e) {
      err.textContent = e.message;
    }
    busy = false;
  };
  const m = modal({ title, wide, onClose: () => (closed = true), body: h('div.col.gap-lg.mt', body), error: err, actions: [{ label: 'Cancel' }, { label, kind: 'primary', run }] });
  m.card.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.target.tagName !== 'INPUT') return;
    e.preventDefault();
    run(m.close);
  });
  return m;
}

/** Reads a number input. Browsers report '' for half-typed text such as "5.", so ask instead of guessing. */
export function read(input, label) {
  if (input.validity.badInput) throw new Error(`${label}: that is not a number.`);
  return input.value === '' ? null : Number(input.value);
}

export function batchDialog({ base, catalog, batch, onSaved }) {
  let plant = batch?.plant ?? catalog[0].id;
  const chosen = () => catalog.find((c) => c.id === plant);
  const name = h('input.input', { maxlength: 80, value: batch?.name ?? '', placeholder: chosen().name });
  const variety = h('input.input', { maxlength: 80, value: batch?.variety ?? '', placeholder: 'e.g. Genovese' });
  const place = h('input.input', { maxlength: 80, value: batch?.place ?? '', placeholder: 'e.g. Top shelf, left tray' });
  const plants = number({ min: 1, step: 1, inputmode: 'numeric', value: batch?.plants ?? '' });
  const started = h('input.input', { type: 'date', max: toDateInput(Date.now()), value: toDateInput(batch?.started ?? Date.now()) });
  const startShown = started.value;
  const notes = h('textarea.input', { rows: 3, maxlength: 4000, value: batch?.notes ?? '' });
  const stageBox = h('div');
  let stage;
  const drawStages = () => {
    stage = chosen().stages[0].id;
    clear(stageBox).append(field('Where are they now?', select(chosen().stages.map((x) => [x.id, x.name]), stage, (v) => (stage = v)), 'Already growing? Pick the stage they are in today.'));
  };
  if (!batch) drawStages();
  formDialog({
    title: batch ? 'Edit batch' : 'Start a batch',
    label: batch ? 'Save' : 'Start batch',
    body: [
      batch ? null : h('p.muted', 'A batch is a group of plants started together. You get a plan of stages with target ranges, and can change every number later.'),
      h('div.form-grid',
        batch ? null : field('Plant', select(catalog.map((c) => [c.id, c.name]), plant, (v) => { plant = v; name.placeholder = chosen().name; drawStages(); })),
        field('Name', name), field('Variety (optional)', variety), field('Number of plants (optional)', plants), field('Where (optional)', place), field('Started on', started), batch ? null : stageBox),
      field('Notes (optional)', notes),
    ],
    save: async () => {
      const body = { name: name.value || (batch ? batch.name : chosen().name), variety: variety.value, place: place.value, plants: read(plants, 'Number of plants'), notes: notes.value };
      if (!started.value) throw new Error('Enter the date you started them.');
      // An untouched date is left out: a new batch starts now by the hub's clock, an old one stays as it is.
      if (started.value !== startShown) body.started = fromDateInput(started.value);
      const r = batch ? await api.patch(`${base}/batches/${batch.id}`, body) : await api.post(`${base}/batches`, { ...body, plant, stage });
      onSaved(r.batch);
    },
  });
}

export function stagesDialog({ base, batch, units, onSaved }) {
  const list = h('div.col.gap-lg');
  let rows = batch.stages.map((s) => ({ ...s }));
  let next = 1;
  const freshId = () => {
    while (rows.some((r) => r.id === `stage-${next}`)) next += 1;
    return `stage-${next}`;
  };
  function editor(st) {
    const name = h('input.input', { maxlength: 40, value: st.name });
    const days = number({ min: 1, step: 1, inputmode: 'numeric', value: st.days });
    const inputs = Object.fromEntries(TARGET_KEYS.map((k) => {
      const at = (i) => units.toInput(k, st.targets?.[k]?.[i]);
      return [k, [0, 1].map((i) => number({ value: at(i), 'aria-label': `${LABELS[k]}, ${i ? 'highest' : 'lowest'}` }))];
    }));
    // A value nobody touched is sent back exactly as stored, not converted to °F and back.
    const shown = Object.fromEntries(TARGET_KEYS.map((k) => [k, inputs[k].map((i) => i.value)]));
    st.read = () => {
      const label = name.value.trim() || 'Stage';
      const targets = {};
      for (const k of TARGET_KEYS) {
        const pair = inputs[k].map((input) => read(input, `${label}, ${LABELS[k]}`));
        if (pair[0] === null && pair[1] === null) continue;
        if (pair.includes(null)) throw new Error(`${label}: ${LABELS[k]} needs both a lowest and a highest number, or neither.`);
        targets[k] = pair.map((v, i) => (inputs[k][i].value === shown[k][i] ? st.targets[k][i] : units.fromInput(k, v, `${label}: ${LABELS[k]}`)));
      }
      return { id: st.id, name: name.value, days: read(days, `${label}, length`), targets };
    };
    const current = st.id === batch.stage;
    return h('fieldset.stage-edit',
      h('div.row.between', h('b', current ? 'Current stage' : 'Stage'), current ? null : h('button.btn.sm.ghost', { type: 'button', 'aria-label': `Remove ${st.name || 'stage'}`, on: { click: () => { rows = rows.filter((r) => r !== st); st.el.remove(); } } }, icon('trash', 14), 'Remove')),
      h('div.form-grid', field('Name', name), field('Usual length (days)', days)),
      h('div.target-grid', TARGET_KEYS.map((k) => h('div.field', h('span', [LABELS[k], units.unit(k) && `, ${units.unit(k)}`]), h('div.row', inputs[k][0], h('span.faint', 'to'), inputs[k][1])))));
  }
  const add = (st) => list.append((st.el = editor(st)));
  rows.forEach(add);
  formDialog({
    title: 'Edit stages and targets',
    label: 'Save plan',
    wide: true,
    body: [
      h('p.muted', 'Changes apply to this batch only. Leave a pair empty if you do not track it. Your seed packet and nutrient label know best.'),
      list,
      h('button.btn.sm', { type: 'button', on: { click: () => { if (rows.length >= 10) return toast('A plan holds up to 10 stages.', 'bad'); const st = { id: freshId(), name: '', days: 14, targets: {} }; rows.push(st); add(st); st.el.querySelector('input').focus(); } } }, icon('plus', 14), 'Add a stage'),
    ],
    save: async () => onSaved((await api.patch(`${base}/batches/${batch.id}`, { stages: rows.map((r) => r.read()) })).batch),
  });
}

/** @param sensors  () => {ph, ec, water_temp} live readings in stored units, only those available */
export function logDialog({ base, batches, batch, units, sensors, entry, onSaved }) {
  let kind = entry?.kind ?? 'reading';
  let target = entry ? entry.batch : (batch?.id ?? null);
  const box = h('div.col.gap-lg');
  const time = h('input.input', { type: 'datetime-local', max: toTimeInput(Date.now() + 60_000), value: toTimeInput(entry?.ts ?? Date.now()) });
  const timeShown = time.value;
  const num = Object.fromEntries(['ph', 'ec', 'water_temp', 'volume_l', 'weight_g'].map((k) => [k, number({ min: k === 'water_temp' ? null : 0, value: units.toInput(k, entry?.[k]) })]));
  const shown = Object.fromEntries(Object.entries(num).map(([k, i]) => [k, i.value]));
  const product = h('input.input', { maxlength: 120, value: entry?.product ?? '', placeholder: 'e.g. Grow A + B' });
  const amount = number({ min: 0, value: entry?.amount ?? '' });
  let amountUnit = entry?.amount_unit ?? 'ml';
  const note = h('textarea.input', { rows: 3, maxlength: 4000, value: entry?.note ?? '' });
  const numField = (k, label = LABELS[k]) => field([label, units.unit(k) && ` (${units.unit(k)})`].filter(Boolean).join(''), num[k]);
  const amountUnitSelect = select([['ml', 'ml'], ['g', 'g']], amountUnit, (v) => (amountUnit = v));
  amountUnitSelect.setAttribute('aria-label', 'Unit of the amount');

  function draw() {
    const water = (after) => h('div.form-grid', numField('ph', after ? 'pH afterwards' : 'pH'), numField('ec', after ? 'EC afterwards' : LABELS.ec), numField('water_temp'));
    const live = kind === 'reading' && !entry && Object.keys(sensors()).length > 0;
    clear(box).append(...{
      reading: () => [water(false), live ? h('button.btn.sm', { type: 'button', on: { click: () => Object.entries(sensors()).forEach(([k, v]) => { num[k].value = units.toInput(k, v); }) } }, icon('gauge', 14), 'Fill in from live sensors') : null],
      feeding: () => [h('div.form-grid', field('What did you feed?', product), h('div.field', h('span', 'How much in total?'), h('div.row', amount, amountUnitSelect))), water(true)],
      water_change: () => [h('div.form-grid', numField('volume_l')), water(true)],
      harvest: () => [h('div.form-grid', numField('weight_g'))],
      note: () => [],
    }[kind]().filter(Boolean), field(kind === 'note' ? 'Note' : 'Note (optional)', note));
    amount.setAttribute('aria-label', 'Amount');
  }
  draw();
  const active = batches.filter((b) => b.finished === null || b.id === target);
  formDialog({
    title: entry ? `Edit ${KINDS[kind][1].toLowerCase()}` : 'Add to the log',
    label: 'Save',
    body: [
      entry ? null : h('div.seg-wrap', segmented(Object.entries(KINDS).filter(([k]) => k !== 'stage').map(([k, [, label]]) => [k, label]), kind, (v) => { kind = v; draw(); })),
      h('div.form-grid',
        field('For', select([['', 'Whole system (shared tank)'], ...active.map((b) => [b.id, b.name])], target ?? '', (v) => (target = v || null))),
        field('When', time)),
      box,
    ],
    save: async () => {
      if (!time.value) throw new Error('Enter a date and time.');
      const body = { batch: target, note: note.value };
      if (time.value !== timeShown) body.ts = new Date(time.value).getTime(); // otherwise the hub's own clock counts
      const use = { reading: ['ph', 'ec', 'water_temp'], feeding: ['ph', 'ec', 'water_temp'], water_change: ['volume_l', 'ph', 'ec', 'water_temp'], harvest: ['weight_g'], note: [] }[kind];
      for (const k of use) {
        const v = read(num[k], LABELS[k]);
        if (entry && num[k].value === shown[k]) continue; // untouched: keep the stored number exactly
        body[k] = v === null ? null : units.fromInput(k, v);
      }
      if (kind === 'feeding') Object.assign(body, { product: product.value, amount: read(amount, 'Amount'), amount_unit: amountUnit });
      const r = entry ? await api.patch(`${base}/log/${entry.id}`, body) : await api.post(`${base}/log`, { ...body, kind });
      toast('Saved to the log', 'ok');
      onSaved(r.entry);
    },
  });
}

export function stageDialog({ base, batch, onSaved }) {
  const at = batch.stages.findIndex((s) => s.id === batch.stage);
  let stage = (batch.stages[at + 1] ?? batch.stages[at]).id;
  const since = () => toDateInput(stage === batch.stage ? batch.stageStarted : Date.now());
  const date = h('input.input', { type: 'date', max: toDateInput(Date.now()), min: toDateInput(batch.started), value: since() });
  formDialog({
    title: 'Change stage',
    label: 'Save',
    body: h('div.form-grid', field('Stage', select(batch.stages.map((s) => [s.id, s.id === batch.stage ? `${s.name} (now)` : s.name]), stage, (v) => { stage = v; date.value = since(); }), 'Pick the stage they are in now to correct its date.'), field('Since', date)),
    save: async () => {
      if (!date.value) throw new Error('Enter a date.');
      if (stage === batch.stage && date.value === since()) return;
      // Never before the batch itself when both are on the same day.
      const stageStarted = Math.max(fromDateInput(date.value), date.value === toDateInput(batch.started) ? batch.started : 0);
      onSaved((await api.patch(`${base}/batches/${batch.id}`, { stage, stageStarted })).batch);
    },
  });
}

/** What happens to dosing when its batch is finished or deleted. */
export const DOSED = 'The dosing plan takes its pH and EC ranges from this batch. Without it, nothing is dosed until you choose another batch in the plan.';

/** @param doses the dosing plan takes its ranges from this batch */
export function finishDialog({ base, batch, doses, onSaved }) {
  const date = h('input.input', { type: 'date', max: toDateInput(Date.now()), min: toDateInput(batch.started), value: toDateInput(Date.now()) });
  formDialog({
    title: `Finish "${batch.name}"?`,
    label: 'Finish batch',
    body: [h('p.muted', 'Use this when the plants are gone. The batch moves to Finished with its whole log, and you can reopen it.'), doses ? h('div.notice.warn', icon('alert'), h('div', DOSED)) : null, field('Last day', date)],
    save: async () => {
      if (!date.value) throw new Error('Enter a date.');
      onSaved((await api.patch(`${base}/batches/${batch.id}`, { finished: Math.max(endOfDateInput(date.value), date.value === toDateInput(batch.stageStarted) ? batch.stageStarted : 0) })).batch);
    },
  });
}
