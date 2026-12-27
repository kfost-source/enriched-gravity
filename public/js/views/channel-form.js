// SPDX-License-Identifier: AGPL-3.0-or-later
// Add, change or remove a sensor or an output by hand. Loaded when first used.
import { h, field, icon, modal, segmented, select, takenNote } from '../dom.js';
import { api } from '../api.js';
import { freeName, takenNames } from '../names.js';
import { safeValue, span, warnsIn } from '../widgets.js';
import { whose } from '../connect-recipes.js';
import { undoToast } from './design-changes.js';

const UNITS = ['%', '°C', '°F', 'W', 'V', 'A', 'L', 'L/min', 'bar', 'kPa', 'Pa', 'rpm', 'm/s', 'mm', 'cm', 'g', 'kg', 'ppm', 'pH', 'mS/cm', 'lx', 'dB'];
/** Pairs of names for on and off, in this order. */
const PAIRS = [['Open', 'Closed'], ['Closed', 'Open'], ['Wet', 'Dry'], ['Detected', 'Clear'], ['Running', 'Not running'], ['Unlocked', 'Locked'], ['Home', 'Away'], ['Problem', 'OK'], ['Full', 'Not full'], ['Empty', 'Not empty']];
let lists = 0;

/** The name a controller uses, made from the name people use. */
export function keyFrom(name, taken, fallback) {
  const plain = name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+|_+$/g, '').slice(0, 36).replace(/_+$/, '') || fallback;
  let key = plain;
  for (let n = 2; taken.has(key) || key in {}; n++) key = `${plain}_${n}`;
  return key;
}

/** Says why something was refused, and offers what helps: a fresh look at the project, or switching the output off. */
function refusals(err, { reload, off }) {
  return async (e, latest) => {
    if (e.code === 'design_changed') { // it says "try once more", so that has to work once it is said
      await reload().catch(() => {});
      latest();
    }
    err.replaceChildren(e.message);
    if (e.code !== 'output_not_off' || !off) return;
    err.append(' ', offButton(err, off));
  };
}

/** Says "off" also for an output that looks off already, when no controller has confirmed it. */
function offButton(err, off) {
  const b = h('button.btn.sm', { type: 'button' }, 'Switch it off now');
  b.addEventListener('click', () => {
    const sent = off(); // the time of the press is taken at once
    b.disabled = true;
    sent.then((r) => err.replaceChildren(r.status === 'acked' ? 'It is off. Try again.' : '“Off” is sent. Wait until the dashboard says that it is applied, then try again.'), (x) => err.replaceChildren(x.message)).finally(() => (b.disabled = false));
  });
  return b;
}

/**
 * @param kind    'sensor' or 'actuator'
 * @param project gives the project as it is known now
 * @param reload  gets it from the hub again
 * @param done    called after it was saved
 * @param old     the one to change, or none to add one
 * @param off     switches `old` off, as on the dashboard
 * @param found   what a controller sends already, to add that: { key, type }
 */
export function channelForm(kind, { project, reload, done, old, off, found }) {
  const sensor = kind === 'sensor', id = `list-${++lists}`;
  let type = old?.type ?? found?.type ?? (sensor ? 'number' : 'boolean'), { revision } = project(), ownKey = false, busy = false;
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

  const range = h('div.col.gap-lg', row(field('Unit', unit), field('Lowest', min), field('Highest', max), sensor ? null : field('Step', step)));
  const warnRow = sensor ? row(field('Warn below (optional)', warnLow), field('Warn above (optional)', warnHigh)) : null;
  const shows = select([['stat', 'A number'], ['gauge', 'A gauge'], ['level', 'A level, like a tank']], old?.widget ?? 'gauge');
  const decimals = select([...(old ? [] : [['', 'What fits the range']]), ...[0, 1, 2, 3, 4].map((n) => [String(n), n ? `${n}, such as ${(21.5432).toFixed(n)}` : 'None, such as 22'])], old ? String(old.precision ?? 1) : '');
  const looks = sensor && !old?.labels ? row(field('Show it as', shows, 'A gauge and a level go from the lowest to the highest value.'), field('Decimals', decimals, 'Only for showing it. What is saved and what warns keep all of them.')) : null;
  const usualField = h('div'), usualHint = 'Shown in Simulation, a little up and down, until a controller sends real readings.';
  // On or off: a limit of one half warns in one of the two states.
  const warned = old?.type === 'boolean' ? warnsIn(old).join('') : '';
  // How the two states are called. The device decides which one is "on"; these are only words for it.
  const pairAt = old?.labels && old.type === 'boolean' ? PAIRS.findIndex(([on, off]) => on === old.labels[1] && off === old.labels[0]) : null;
  const pair = select([['', 'On and Off'], ...PAIRS.map(([on, off], i) => [String(i), `On is “${on}”, off is “${off}”`]), ['own', 'Names of my own']], pairAt === null ? '' : pairAt < 0 ? 'own' : String(pairAt));
  const stateNamed = (hint, v) => h('input.input', { maxlength: 60, autocomplete: 'off', placeholder: hint, value: old?.type === 'boolean' ? old.labels?.[v] ?? '' : '' });
  const whenOn = stateNamed('On', 1), whenOff = stateNamed('Off', 0), ownNames = row(field('While it is on', whenOn), field('While it is off', whenOff));
  const names = () => (pair.value === '' ? null : pair.value === 'own' ? [whenOff.value.trim() || 'Off', whenOn.value.trim() || 'On'] : [...PAIRS[pair.value]].reverse());
  const name01 = [0, 1].map((v) => (names() ? names()[v] : v ? 'On' : 'Off'));
  const warnWhen = select([['', 'No warning'], ['1', name01[1]], ['0', name01[0]], ...(warned === '01' ? [['01', 'Either']] : [])], '');
  const waits = [10, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 28800, 43200, 86400];
  if (old?.warnAfterSec && !waits.includes(old.warnAfterSec)) waits.push(old.warnAfterSec);
  const warnAfter = select(waits.sort((a, b) => a - b).map((s) => [String(s), s === 10 ? 'A moment (10 seconds)' : span(s)]), '10');
  const afterField = field('For at least', warnAfter, 'A longer time has to pass without a break, so that a door may stand open for a while.');
  const sender = h('p.small.muted.hidden'); // which devices speak for it, if equipment sends it to an address
  const drawNames = () => {
    ownNames.classList.toggle('hidden', pair.value !== 'own');
    const said = names() ?? ['Off', 'On'];
    for (const el of [warnWhen, usualOn]) for (const o of el.options) if (['0', '1'].includes(o.value)) o.textContent = said[o.value];
  };
  for (const el of [pair, whenOn, whenOff]) el.addEventListener('input', drawNames);
  const onOff = h('div.col', field('What the states are called', pair, 'Only the words change. If it says “Open” while it is closed, choose the other way round.'), ownNames, row(field('Warn when it is', warnWhen), afterField), sender);
  const drawAfter = () => { afterField.classList.toggle('hidden', !warnWhen.value); sender.classList.toggle('hidden', !warnWhen.value || !sender.textContent); };
  let ownUsual = old?.sim != null || old?.initial !== undefined;
  usualOn.addEventListener('change', () => { ownUsual = true; });
  warnWhen.addEventListener('change', () => { drawAfter(); if (!ownUsual) usualOn.value = warnWhen.value === '0' ? '1' : '0'; });
  const warnings = () => (type === 'number' ? { warnLow: warnLow.value, warnHigh: warnHigh.value } : { warnLow: warnWhen.value.includes('0') ? '0.5' : '', warnHigh: warnWhen.value.includes('1') ? '0.5' : '', warnAfterSec: warnWhen.value && warnAfter.value !== '10' ? warnAfter.value : '' });
  const draw = () => {
    onOff.classList.toggle('hidden', !sensor || type !== 'boolean');
    range.classList.toggle('hidden', type === 'boolean');
    warnRow?.classList.toggle('hidden', type === 'boolean');
    looks?.classList.toggle('hidden', type === 'boolean');
    if (sensor) return usualField.replaceChildren(type === 'number' ? field('Usual value (optional)', usual, usualHint) : field('Usual state', usualOn, 'Shown in Simulation, until a controller sends real readings.'));
    const lo = val(min), hi = val(max), off = type === 'boolean' ? 0 : lo < hi ? safeValue({ type, min: lo, max: hi }) : null;
    offText.textContent = `It starts ${off === null ? 'at its “off” value' : type === 'boolean' || off === 0 ? 'off' : `at ${off}${unit.value.trim() ? ` ${unit.value.trim()}` : ''}, its “off” value`}, and nothing is sent until you switch it. An emergency stop sets the same value. You can change what “off” means, and set limits, on the Automation tab.${found ? '' : ' This adds only the button: your controller has to know the output by its key. A switch that the program at home found has to be approved there first. Then the Hardware tab offers to add it.'}`;
  };
  for (const el of [min, max, unit]) el.addEventListener('input', draw);
  // Readings are numbers without a unit, so older ones would be shown with the new one.
  const newUnit = h('p.hint', { role: 'status' });
  if (old && sensor) unit.addEventListener('input', () => {
    const is = unit.value.trim();
    newUnit.textContent = is === (old.unit ?? '') ? '' : `Nothing is converted: readings from before will also be shown ${is ? `in ${is}` : 'without a unit'}. If your equipment now sends other values, add a new sensor instead.`;
  });
  // Taken names are allowed: this only says so, once the name is written.
  const same = takenNote((free) => { name.value = free; name.dispatchEvent(new Event('input')); name.focus(); });
  const mindName = () => same.set(name.value.trim(), freeName(name.value, takenNames(project().channelDefs, old?.key)));
  name.addEventListener('input', mindName);
  name.addEventListener('input', () => { if (!ownKey) key.value = keyFrom(name.value, taken, sensor ? 'sensor' : 'output'); });
  key.addEventListener('input', () => { ownKey = key.value !== ''; });
  key.value = found?.key ?? keyFrom('', taken, sensor ? 'sensor' : 'output');
  if (found) {
    ownKey = key.readOnly = true;
    name.value = found.key.replaceAll('_', ' ').replace(/^./, (c) => c.toUpperCase());
    mindName();
  }

  const refused = refusals(err, { reload, off });
  const wrong = (text, el) => { err.textContent = text; const folded = el?.closest('details'); if (folded) folded.open = true; el?.focus(); };
  const save = async (close) => {
    if (busy) return;
    err.replaceChildren();
    if (!name.value.trim()) return wrong('Give it a name.', name);
    if (!/^[a-z][a-z0-9_]*$/.test(key.value)) return wrong('The key begins with a small letter and has only a to z, 0 to 9 and _.', key);
    const channel = { ...(!old && { key: key.value, kind, type }), label: name.value.trim(), ...(group.value.trim() && { group: group.value.trim() }) };
    if (type === 'number') {
      // A number field that holds something else reads as empty, so ask the browser.
      const bad = [min, max, ...(sensor ? [usual, warnLow, warnHigh] : [step])].find((el) => el.validity.badInput);
      if (bad) return wrong('This is not a number.', bad);
      if (!fixed) Object.assign(channel, { unit: unit.value.trim(), min: val(min), max: val(max) });
      if (fixed) { /* only its name, group and warnings */ } else if (channel.min === undefined || channel.max === undefined || channel.max <= channel.min) return wrong('The highest value has to be above the lowest.', channel.min === undefined ? min : max);
      if (looks) Object.assign(channel, { widget: shows.value, ...(decimals.value !== '' && { precision: Number(decimals.value) }) });
      if (sensor) Object.assign(channel, { ...(!simulated && !fixed && { usual: val(usual) }), warnLow: val(warnLow) ?? null, warnHigh: val(warnHigh) ?? null });
      else {
        channel.step = val(step);
        if (!(channel.step > 0)) return wrong('The step has to be more than 0.', step);
      }
    } else if (sensor) Object.assign(channel, { labels: names() }, Object.fromEntries(Object.entries(warnings()).map(([k, v]) => [k, v === '' ? null : Number(v)])), !simulated && { usual: Number(usualOn.value) });
    // Only what was changed here, so that a change made elsewhere meanwhile stays.
    const now = old && inputs();
    const news = old && Object.fromEntries(Object.keys(now).filter((k) => now[k] !== shown[k] && (k in channel || k === 'group')).map((k) => [k, channel[k] ?? null]));
    // The state and its time are one choice, so they go together.
    const parts = ['warnLow', 'warnHigh', 'warnAfterSec'];
    if (old && type === 'boolean' && parts.some((k) => k in news)) for (const k of parts) news[k] = channel[k];
    if (old && !Object.keys(news).length) return close();
    busy = true;
    try {
      const url = `/api/projects/${project().id}/channels`;
      const saved = await (old ? api.patch(`${url}/${old.key}`, { revision, channel: news }) : api.post(url, { revision, channel }));
      close();
      undoToast(`“${channel.label}” ${old ? 'changed' : 'added'}`, saved, done);
      done();
    } catch (e) {
      await refused(e, () => ({ revision } = project()));
      if (e.code === 'key_used') {
        taken.add(key.value);
        key.value = keyFrom(key.value.replace(/_\d+$/, ''), taken, 'channel');
        ownKey = true;
        err.textContent += ` “${key.value}” may be free.`;
      }
    } finally {
      busy = false;
    }
  };

  const inputs = () => ({ label: name.value, group: group.value, unit: unit.value, min: min.value, max: max.value, step: step.value, usual: type === 'number' ? usual.value : usualOn.value, ...warnings(), ...(sensor && type === 'boolean' && { labels: JSON.stringify(names()) }), ...(looks && type === 'number' && { widget: shows.value, precision: decimals.value }) });
  const fixed = !!old?.labels && old.type === 'number'; // its range comes from the names of its states
  const simulated = old?.sim && !['noise', 'constant'].includes(old.sim.model); // worked out from others
  if (old) {
    const put = (el, v) => { el.value = v ?? ''; };
    for (const [el, v] of [[name, old.label], [unit, old.unit], [min, old.min], [max, old.max], [step, old.step], [group, old.group], [warnLow, old.warnLow], [warnHigh, old.warnHigh], [usual, old.sim?.base ?? old.sim?.value]]) put(el, v);
    usualOn.value = (old.sim?.value ?? old.sim?.base ?? old.initial ?? warned === '0') ? '1' : '0'; // as in server/sim-values.js
    warnWhen.value = warned;
    warnAfter.value = String(old.warnAfterSec ?? 10);
    key.value = old.key;
    ownKey = true;
    for (const el of [unit, min, max, step]) el.disabled = fixed;
  }
  const shown = inputs();
  drawNames();
  draw();
  drawAfter();
  if (old && sensor && type === 'boolean') api.get(`/api/projects/${project().id}/links`, { background: true }).then(({ links }) => {
    const f = links.flatMap((l) => l.fields).find((x) => x.channel === old.key && x.from);
    if (f) sender.textContent = whose(f);
    drawAfter();
  }).catch(() => {}); // only a note
  const types = segmented(sensor ? [['number', 'A number'], ['boolean', 'On or off']] : [['boolean', 'On or off'], ['number', 'A range']], type, (v) => { type = v; draw(); });
  types.setAttribute('aria-label', sensor ? 'What it measures' : 'How it is set');
  const rest = [row(field('Group on the dashboard (optional)', group), old ? h('div.field', 'Key', h('p.mono', old.key), h('span.hint', 'A controller of your own uses this name.')) : field('Key', key, found ? 'Your controller uses this name.' : 'Your controller uses this name. It cannot be changed later.')),
    old ? h('div.row.wrap', off ? offButton(err, off) : null, h('button.btn.sm.danger', { type: 'button', on: { click: () => { dialog.close(); removeChannel(old, { project, reload, done, off }); } } }, icon('trash', 14), sensor ? 'Remove sensor' : 'Remove output')) : null];
  const dialog = modal({ title: old ? `Change “${old.label}”` : sensor ? 'Add a sensor' : 'Add an output', wide: true, body: h('div.col.gap-lg.mt', { on: { input: () => err.replaceChildren() } },
    h('div', field('Name', name), same.el),
    old ? null : h('div', types),
    range, newUnit, onOff, sensor ? (simulated || fixed || !project().sim ? null : usualField) : old ? h('p.small.muted', type === 'number' ? 'The range and the step can change only while it is off. What “off” means, and limits, are on the Automation tab.' : 'What “off” means, and limits, are on the Automation tab.') : offText,
    old ? [warnRow, looks, ...rest] : h('details.data', h('summary', sensor ? 'Warnings, looks, group and key' : 'Group and key'), h('div.col.gap-lg.mt', warnRow, looks, ...rest)),
    !old && !sensor && project().aiControl ? h('div.notice.warn', icon('alert'), h('div', 'AI control is on in this project, so an AI connection with permission may switch this output, too.')) : null,
    datalist('units', UNITS), datalist('groups', [...new Set(project().channelDefs.map((c) => c.group))])),
  error: err, actions: [{ label: 'Cancel' }, { label: old ? 'Save' : sensor ? 'Add sensor' : 'Add output', kind: 'primary', run: save }] });
  dialog.card.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('input')) { e.preventDefault(); save(dialog.close); } });
}

function removeChannel(old, { project, reload, done, off }) {
  const err = h('p.error', { role: 'alert' }), refused = refusals(err, { reload, off });
  let { revision } = project(), busy = false;
  modal({ title: `Remove “${old.label}”?`, body: h('div.col.mt',
    h('p.muted', old.kind === 'sensor' ? 'It leaves the dashboard, and its readings are no longer taken.' : 'It leaves the dashboard, and the hub can no longer switch it. An output can be removed only while it is off.'),
    h('p.muted', `What was recorded is kept for as long as that of the others, but only in the downloads on the History tab, no longer in its charts. So the key “${old.key}” cannot be used for another one here. You can bring this one back for a while, under “Design changes” on the Settings tab.`)),
  error: err, actions: [{ label: 'Cancel' }, { label: 'Remove', kind: 'danger', run: async (close) => {
    if (busy) return;
    busy = true;
    try {
      const saved = await api.post(`/api/projects/${project().id}/channels/${old.key}/remove`, { revision });
      close();
      undoToast(`“${old.label}” removed`, saved, done);
      done();
    } catch (e) {
      await refused(e, () => ({ revision } = project()));
    } finally {
      busy = false;
    }
  } }] });
}
