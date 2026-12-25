// SPDX-License-Identifier: AGPL-3.0-or-later
// Alerts: what needs attention now, what is snoozed, and what happened before.
import { h, clear, icon, blank, toast, busy, errorState, ago, dateTime, hubNow } from '../dom.js';
import { api } from '../api.js';

const num = (v) => String(+Number(v).toFixed(2));
const unit = (a) => (a.unit ? ` ${a.unit}` : '');
/** One alert in words: [title, detail]. `over` puts it in the past. */
export function words(a, over = !!a.recovering) {
  const is = over ? 'was' : 'is';
  const worst = a.unit || a.kind === 'end' ? `Reached ${num(a.value)}${unit(a)}; the limit is ${num(a.bound)}${unit(a)}.` : `Outside its limit of ${num(a.bound)}.`;
  if (a.detail && (a.kind === 'low' || a.kind === 'high')) {
    const state = a.detail === 'On' ? 'on' : a.detail === 'Off' ? 'off' : `“${a.detail}”`; // an on/off sensor
    return [`${a.label} ${is} ${state}`, 'You are warned when it is in this state.'];
  }
  return {
    low: [`${a.label} ${is} too low`, worst],
    high: [`${a.label} ${is} too high`, worst],
    end: [`${a.label} ${is} at the end of its scale`, `It ${over ? 'read' : 'reads'} ${num(a.value)}${unit(a)}, the end of what this sensor can show. Check the sensor and its wiring.`],
    silent: [`${a.label} ${over ? 'was' : 'is'} silent`, `Last reading ${dateTime(a.value)}. Check the sensor and its wiring.`],
    offline: [`${a.subject?.startsWith('l_') ? 'Equipment' : 'Controller'} “${a.label}” ${is} offline`, `Last heard from ${dateTime(a.value)}. Check its power and network.`],
    stop: [over ? 'The emergency stop was pressed' : 'The emergency stop is on', a.detail || 'Every output is told to go to its safe value and stay there until you release the stop.'],
    dosing: [over ? 'Dosing waited for you' : 'Dosing stopped and waits for you', a.detail || ''],
    off: [`${a.label} ${over ? (a.subject === 'schedules' ? 'were' : 'was') : a.subject === 'schedules' ? 'are' : 'is'} switched off by the hub`, a.detail || ''],
    limited: [over ? `A limit held back ${a.label}` : `A limit holds back ${a.label}`, a.detail ? `Reason: ${a.detail}.` : ''],
    date: ['The date of the hub may be wrong', `The hub says it is ${dateTime(a.value)}, but its last records are from ${dateTime(a.bound)}. Until you confirm the date, no old history is deleted. If it is wrong, set the clock of the computer the hub runs on.`],
    unprotected: [`Controller “${a.label}” ${over ? 'did' : 'does'} not confirm the limits`, 'It may not enforce them by itself, so they count there only while the hub is connected.'],
  }[a.kind] || [a.label, ''];
}
export const isSnoozed = (a) => a.snoozed > hubNow();
/** Something that the hub stopped, and that goes on only once the owner has looked. This counts in Simulation, too. */
const waits = (a) => ['dosing', 'off'].includes(a.kind) || (a.kind === 'stop' && !!a.detail);
/** Counted on the menu: real or waiting for the owner, not snoozed, not yet seen. */
export const needsAttention = (a) => (!a.simulated || waits(a)) && !a.acked && !isSnoozed(a);

function lasted(ms) {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  if (min < 2880) return `${Math.round(min / 60)} hour${min < 90 ? '' : 's'}`;
  return `${Math.round(min / 1440)} days`;
}
const REASON = { over: 'Back to normal', limit: 'Ended: its limit was changed', removed: 'Ended: the channel, its limit or the controller was removed', source: 'Ended: the project switched between simulation and hardware' };

export function alertsView(main, refresh) {
  let alive = true, sig = '', before = null, shown = [];
  const lost = h('div.notice.warn.hidden', { role: 'status' }, icon('offline'), 'The hub cannot be reached, so this list may be out of date.');
  const now = h('section.col'), later = h('section.col'), past = h('div.table-wrap'), rows = h('tbody');
  const more = h('button.btn.sm.hidden', { type: 'button', on: { click: busy(() => loadPast()) } }, 'Show older');

  const act = (fn, done, looksAgain = false) => busy(async () => {
    try {
      await fn();
      toast(done, 'ok');
    } catch (e) {
      if (e.code !== 'unauthenticated') toast(e.code === 'offline' ? 'Not changed: the hub cannot be reached.' : e.message, 'bad');
    }
    for (const d of main.querySelectorAll('details[open]')) d.open = false; // an open menu holds back the redraw
    await refresh().catch(() => {});
    if (looksAgain) setTimeout(() => alive && refresh().catch(() => {}), 1500); // the hub ends the alert at its next look, a second later
  });
  function card(a) {
    const [title, text] = words(a), quiet = isSnoozed(a);
    if (a.kind === 'date') return h('article.card.flat.alert.new', { 'data-id': a.id, tabindex: '-1' }, icon('alert'), h('div.grow', h('h3', title), h('p', text)),
      h('div.alert-acts', h('button.btn.sm.primary', { type: 'button', on: { click: act(() => api.post('/api/clock/confirm', { now: a.value }), 'Date confirmed') } }, 'The date is right')));
    const snooze = (minutes, done) => act(() => api.post(`/api/alerts/${a.id}/snooze`, { minutes }), done);
    const pick = h('details.snooze', h('summary.btn.sm', 'Snooze'), h('div.row.wrap', [[60, '1 hour'], [480, '8 hours'], [1440, '1 day'], [10080, '1 week']].map(([m, label]) =>
      h('button.btn.sm', { type: 'button', on: { click: snooze(m, `Snoozed for ${label}`) } }, label))));
    return h('article.card.flat.alert', { class: needsAttention(a) ? 'new' : '', 'data-id': a.id, tabindex: '-1' },
      icon(a.kind === 'offline' || a.kind === 'silent' ? 'offline' : 'alert'),
      h('div.grow', h('h3', title), h('p', text),
        a.recovering ? h('p.small', 'Better now. The alert ends once this has lasted a little while.') : null,
        h('p.small.muted', h('a.in-text', { href: `#/p/${a.project}/${a.kind === 'offline' ? 'hardware' : ['dosing', 'off'].includes(a.kind) && a.subject !== 'schedules' ? 'dosing' : ['stop', 'limited', 'unprotected', 'off'].includes(a.kind) ? 'automation' : 'dashboard'}` }, a.projectName), ` · Since ${dateTime(a.opened)} (`, h('span', { 'data-ago': a.opened }, ago(a.opened)), ')'),
        h('div.row.wrap', a.simulated ? h('span.chip.aqua', 'Simulation') : null, a.acked ? h('span.chip', icon('check', 13), h('span', 'Acknowledged ', h('span', { 'data-ago': a.acked }, ago(a.acked)))) : null, quiet ? h('span.chip', `Snoozed until ${dateTime(a.snoozed)}`) : null)),
      h('div.alert-acts', a.kind === 'off' && a.subject !== 'plan' ? h('button.btn.sm', { type: 'button', on: { click: act(() => api.post(`/api/projects/${a.project}/${a.subject === 'dosing' ? 'dosing' : 'automation'}/off`), 'It stays off', true) } }, 'Leave it off') : null, a.acked ? null : h('button.btn.sm.primary', { type: 'button', on: { click: act(() => api.post(`/api/alerts/${a.id}/acknowledge`), 'Acknowledged') } }, 'Acknowledge'),
        quiet ? h('button.btn.sm', { type: 'button', on: { click: snooze(0, 'Snooze ended') } }, 'End snooze') : pick));
  }
  function draw(open, failed = false) {
    if (!alive) return;
    lost.classList.toggle('hidden', !failed);
    if (!open) return;
    for (const el of main.querySelectorAll('[data-ago]')) el.textContent = ago(Number(el.dataset.ago));
    const next = JSON.stringify(open.map((a) => [a, isSnoozed(a)]));
    if (next === sig || main.querySelector('.alert details[open]')) return; // not under the owner's hands
    const ended = shown.some((id) => !open.some((a) => a.id === id));
    shown = open.map((a) => a.id);
    sig = next;
    const held = document.activeElement?.closest?.('.alert'), label = document.activeElement?.textContent;
    const active = open.filter((a) => !isSnoozed(a)).sort((a, b) => a.simulated - b.simulated || !!a.acked - !!b.acked || b.id - a.id), quiet = open.filter(isSnoozed);
    clear(now).append(...(active.length ? [h('h2.sr-only', 'Open'), ...active.map(card)] : [h('div.card', blank({ ic: 'check', title: quiet.length ? 'Everything open is snoozed' : 'No alert is open' }))]));
    clear(later).append(...(quiet.length ? [h('h2.mt-lg', 'Snoozed'), ...quiet.map(card)] : []));
    if (held) {
      const again = main.querySelector(`.alert[data-id="${held.dataset.id}"]`);
      ([...(again?.querySelectorAll('button, summary, a') || [])].find((b) => b.textContent === label) || again)?.focus({ preventScroll: true });
    }
    if (ended) loadPast(true);
  }
  async function loadPast(restart = false) {
    try {
      const r = await api.get(`/api/alerts/history?before=${restart || !before ? '' : before}`, { background: restart });
      if (!alive) return;
      if (restart || !before) clear(rows);
      before = r.alerts.at(-1)?.id ?? before;
      rows.append(...r.alerts.map((a) => h('tr',
        h('td', h('b', words(a, true)[0]), a.simulated ? h('span.chip.aqua', { style: { 'margin-left': '8px' } }, 'Simulation') : null, h('div.small.faint', a.projectName)),
        h('td', dateTime(a.opened)), h('td', lasted(a.cleared - a.opened)), h('td', h('span', REASON[a.reason] || 'Ended'), a.acked ? h('div.small.faint', `Acknowledged ${dateTime(a.acked)}`) : null))));
      more.classList.toggle('hidden', !r.more);
      clear(past).append(rows.children.length ? h('table.table', h('thead', h('tr', h('th', 'Alert'), h('th', 'Started'), h('th', 'Lasted'), h('th', 'How it ended'))), rows) : h('p.muted', 'No alert has ended yet.'));
    } catch (e) {
      if (alive && !rows.children.length && e.code !== 'unauthenticated') clear(past).append(errorState(e, () => loadPast(true)));
    }
  }
  main.append(
    h('header.page-head', h('div', h('span.eyebrow', 'Alerts'), h('h1', { style: { 'margin-top': '6px' } }, 'What needs attention'),
      h('p', 'Raised when a reading stays outside its limits, a sensor or controller goes quiet, a limit holds back an output, the emergency stop is on, or something that the hub stopped waits for you. To set the limits of a reading, press the gear on its card on the project’s dashboard, if it has one, and fill in “Warn below” or “Warn above”, or choose the state of an on/off sensor that should warn you. Alerts show only here, inside the app: nothing is sent to your phone or email, and an alert never switches anything off.'))),
    lost, now, later, h('h2.mt-lg', 'History'), h('section.card.mt', past, more));
  loadPast(true);
  return { key: 'alerts', onAlerts: draw, destroy: () => (alive = false) };
}
