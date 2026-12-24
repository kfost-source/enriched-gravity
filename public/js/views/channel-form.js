// SPDX-License-Identifier: AGPL-3.0-or-later
// Add a sensor or an output by hand. Loaded when first used.
import { h, field, icon, modal, segmented, select, toast } from '../dom.js';
import { api } from '../api.js';
import { safeValue } from '../widgets.js';

const UNITS = ['%', '°C', '°F', 'W', 'V', 'A', 'L', 'L/min', 'bar', 'kPa', 'Pa', 'rpm', 'm/s', 'mm', 'cm', 'g', 'kg', 'ppm', 'pH', 'mS/cm', 'lx', 'dB'];
let lists = 0;

/** The name a controller uses, made from the name people use. */
export function keyFrom(name, taken, fallback) {
  const plain = name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+|_+$/g, '').slice(0, 36).replace(/_+$/, '') || fallback;
  let key = plain;
  for (let n = 2; taken.has(key) || key in {}; n++) key = `${plain}_${n}`;
  return key;
}

/**
 * @param kind    'sensor' or 'actuator'
 * @param project gives the project as it is known now
 * @param reload  gets it from the hub again
 * @param done    called after it was added
 */
export function addChannel(kind, { project, reload, done }) {
  const sensor = kind === 'sensor', id = `list-${++lists}`;
  let type = sensor ? 'number' : 'boolean', { revision } = project(), ownKey = false, busy = false;
  const taken = new Set(project().channelDefs.map((c) => c.key));
  const number = (attrs = {}) => h('input.input', { type: 'number', step: 'any', inputmode: 'decimal', ...attrs });
  const datalist = (name, values) => h('datalist', { id: `${id}-${name}` }, values.map((v) => h('option', { value: v })));
  const name = h('input.input', { maxlength: 60, autocomplete: 'off', placeholder: sensor ? 'e.g. Tank level' : 'e.g. Circulation pump' });
  const unit = h('input.input', { maxlength: 12, autocomplete: 'off', list: `${id}-units`, placeholder: 'e.g. %' });
  const min = number({ value: '0' }), max = number({ value: '100' }), step = number({ value: '1', min: 0 });
  const usual = number({ placeholder: 'The middle' }), usualOn = select([['0', 'Off'], ['1', 'On']], '0');
  const warnLow = number({ placeholder: 'No warning' }), warnHigh = number({ placeholder: 'No warning' });
  const group = h('input.input', { maxlength: 40, autocomplete: 'off', list: `${id}-groups`, placeholder: sensor ? 'Sensors' : 'Controls' });
  const key = h('input.input.mono', { maxlength: 40, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' });
  const err = h('p.error', { role: 'alert' });
  const offText = h('p.small.muted');
  const row = (...fields) => h('div.form-grid', fields);
  const val = (el) => (el.value.trim() === '' ? undefined : el.valueAsNumber);

  const range = h('div.col.gap-lg', row(field('Unit', unit), field('Lowest', min), field('Highest', max), sensor ? null : field('Step', step)),
    sensor ? row(field('Warn below (optional)', warnLow), field('Warn above (optional)', warnHigh)) : null);
  const usualField = h('div'), usualHint = 'Shown in Simulation, a little up and down, until a controller sends real readings.';
  const draw = () => {
    range.classList.toggle('hidden', type === 'boolean');
    if (sensor) return usualField.replaceChildren(type === 'number' ? field('Usual value (optional)', usual, usualHint) : field('Usual state', usualOn, 'Shown in Simulation, until a controller sends real readings.'));
    const lo = val(min), hi = val(max), off = type === 'boolean' ? 0 : lo < hi ? safeValue({ type, min: lo, max: hi }) : null;
    offText.textContent = `It starts ${off === null ? 'at its “off” value' : type === 'boolean' || off === 0 ? 'off' : `at ${off}${unit.value.trim() ? ` ${unit.value.trim()}` : ''}, its “off” value`}, and nothing is sent until you switch it. An emergency stop sets the same value. You can change what “off” means, and set limits, on the Automation tab.`;
  };
  for (const el of [min, max, unit]) el.addEventListener('input', draw);
  name.addEventListener('input', () => { if (!ownKey) key.value = keyFrom(name.value, taken, sensor ? 'sensor' : 'output'); });
  key.addEventListener('input', () => { ownKey = key.value !== ''; });
  key.value = keyFrom('', taken, sensor ? 'sensor' : 'output');

  const wrong = (text, el) => { err.textContent = text; el?.focus(); };
  const save = async (close) => {
    if (busy) return;
    err.textContent = '';
    if (!name.value.trim()) return wrong('Give it a name.', name);
    if (!/^[a-z][a-z0-9_]*$/.test(key.value)) return wrong('The key begins with a small letter and has only a to z, 0 to 9 and _.', key);
    const channel = { key: key.value, label: name.value.trim(), kind, type, ...(group.value.trim() && { group: group.value.trim() }) };
    if (type === 'number') {
      // A number field that holds something else reads as empty, so ask the browser.
      const bad = [min, max, ...(sensor ? [usual, warnLow, warnHigh] : [step])].find((el) => el.validity.badInput);
      if (bad) return wrong('This is not a number.', bad);
      Object.assign(channel, { unit: unit.value.trim(), min: val(min), max: val(max) });
      if (channel.min === undefined || channel.max === undefined || channel.max <= channel.min) return wrong('The highest value has to be above the lowest.', channel.min === undefined ? min : max);
      if (sensor) Object.assign(channel, { usual: val(usual), warnLow: val(warnLow), warnHigh: val(warnHigh) });
      else {
        channel.step = val(step);
        if (!(channel.step > 0)) return wrong('The step has to be more than 0.', step);
      }
    } else if (sensor) channel.usual = Number(usualOn.value);
    busy = true;
    try {
      await api.post(`/api/projects/${project().id}/channels`, { revision, channel });
      close();
      toast(`“${channel.label}” added`, 'ok');
      done();
    } catch (e) {
      wrong(e.message);
      if (e.code === 'key_used') {
        taken.add(key.value);
        key.value = keyFrom(key.value.replace(/_\d+$/, ''), taken, 'channel');
        ownKey = true;
        err.textContent += ` “${key.value}” may be free.`;
      } else if (e.code === 'design_changed') {
        await reload().catch(() => {});
        ({ revision } = project());
      }
    } finally {
      busy = false;
    }
  };

  draw();
  const types = segmented(sensor ? [['number', 'A number'], ['boolean', 'On or off']] : [['boolean', 'On or off'], ['number', 'A range']], type, (v) => { type = v; draw(); });
  types.setAttribute('aria-label', sensor ? 'What it measures' : 'How it is set');
  const dialog = modal({ title: sensor ? 'Add a sensor' : 'Add an output', wide: true, body: h('div.col.gap-lg.mt', { on: { input: () => { err.textContent = ''; } } },
    field('Name', name),
    h('div', types),
    range, sensor ? usualField : offText,
    row(field('Group on the dashboard (optional)', group), field('Key', key, 'Your controller uses this name. It cannot be changed later.')),
    !sensor && project().aiControl ? h('div.notice.warn', icon('alert'), h('div', 'AI control is on in this project, so an AI connection with permission may switch this output, too.')) : null,
    datalist('units', UNITS), datalist('groups', [...new Set(project().channelDefs.map((c) => c.group))]), err),
  actions: [{ label: 'Cancel' }, { label: sensor ? 'Add sensor' : 'Add output', kind: 'primary', run: save }] });
  dialog.card.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('input')) { e.preventDefault(); save(dialog.close); } });
}
