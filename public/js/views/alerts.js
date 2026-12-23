// SPDX-License-Identifier: AGPL-3.0-or-later
// Alerts: what needs attention now, what is snoozed, and what happened before.
import { h, clear, icon, blank, toast, busy, errorState, ago, dateTime, hubNow } from '../dom.js';
import { api } from '../api.js';

const num = (v) => String(+Number(v).toFixed(2));
const unit = (a) => (a.unit ? ` ${a.unit}` : '');
/** One alert in words: [title, detail]. `over` puts it in the past. */
export function words(a, over = false) {
  const is = over ? 'was' : 'is';
  const worst = a.unit || a.kind === 'end' ? `Reached ${num(a.value)}${unit(a)}; the limit is ${num(a.bound)}${unit(a)}.` : `Outside its limit of ${num(a.bound)}.`;
  return {
    low: [`${a.label} ${is} too low`, worst],
    high: [`${a.label} ${is} too high`, worst],
    end: [`${a.label} ${is} at the end of its scale`, `It ${over ? 'read' : 'reads'} ${num(a.value)}${unit(a)}, the most this sensor can show. Check the sensor and its wiring.`],
    silent: [`${a.label} ${over ? 'was' : 'is'} silent`, `Last reading ${dateTime(a.value)}. Its controller ${is} online, so check the sensor and its wiring.`],
    offline: [`Controller “${a.label}” ${is} offline`, `Last heard from ${dateTime(a.value)}. Check its power and network.`],
  }[a.kind] || [a.label, ''];
}
export const isSnoozed = (a) => a.snoozed > hubNow();
/** Counted on the menu: real, not snoozed, not yet seen. */
export const needsAttention = (a) => !a.simulated && !a.acked && !isSnoozed(a);

function lasted(ms) {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  if (min < 2880) return `${Math.round(min / 60)} hour${min < 90 ? '' : 's'}`;
  return `${Math.round(min / 1440)} days`;
}
const REASON = { over: 'Back to normal', removed: 'Ended: the channel, its limit or the controller was removed', source: 'Ended: the project switched between simulation and hardware' };

export function alertsView(main, refresh) {
  let alive = true, sig = '', before = null;
  const now = h('section.col'), later = h('section.col'), past = h('div.table-wrap'), rows = h('tbody');
  const more = h('button.btn.sm.hidden', { type: 'button', on: { click: busy(() => loadPast()) } }, 'Show older');

  const act = (fn, done) => busy(async () => {
    try {
      await fn();
      toast(done, 'ok');
    } catch (e) {
      if (e.code !== 'unauthenticated') toast(e.code === 'offline' ? 'Not changed: the hub cannot be reached.' : e.message, 'bad');
    }
    for (const d of main.querySelectorAll('details[open]')) d.open = false; // an open menu holds back the redraw
    await refresh().catch(() => {});
  });
  function card(a) {
    const [title, text] = words(a), quiet = isSnoozed(a);
    const snooze = (minutes, done) => act(() => api.post(`/api/alerts/${a.id}/snooze`, { minutes }), done);
    const pick = h('details.snooze', h('summary.btn.sm', 'Snooze'), h('div.row.wrap', [[60, '1 hour'], [480, '8 hours'], [1440, '1 day'], [10080, '1 week']].map(([m, label]) =>
      h('button.btn.sm', { type: 'button', on: { click: snooze(m, `Snoozed for ${label}`) } }, label))));
    return h('article.card.flat.alert', { class: needsAttention(a) ? 'new' : '', 'data-id': a.id },
      icon(a.kind === 'offline' || a.kind === 'silent' ? 'offline' : 'alert'),
      h('div.grow', h('h3', title), h('p', text),
        h('p.small.muted', h('a', { href: `#/p/${a.project}/${a.kind === 'offline' ? 'hardware' : 'dashboard'}` }, a.projectName), ` · Since ${dateTime(a.opened)} (${ago(a.opened)})`),
        h('div.row.wrap', a.simulated ? h('span.chip.aqua', 'Simulation') : null, a.acked ? h('span.chip', icon('check', 13), `Acknowledged ${ago(a.acked)}`) : null, quiet ? h('span.chip', `Snoozed until ${dateTime(a.snoozed)}`) : null)),
      h('div.alert-acts', a.acked ? null : h('button.btn.sm.primary', { type: 'button', on: { click: act(() => api.post(`/api/alerts/${a.id}/acknowledge`), 'Acknowledged') } }, 'Acknowledge'),
        quiet ? h('button.btn.sm', { type: 'button', on: { click: snooze(0, 'Snooze ended') } }, 'End snooze') : pick));
  }
  function draw(open) {
    if (!alive || !open) return;
    const next = JSON.stringify(open.map((a) => [a.id, a.acked, a.snoozed, isSnoozed(a), a.value, ago(a.opened)]));
    if (next === sig || now.querySelector('details[open]')) return; // not under the owner's hands
    const known = new Set((sig ? JSON.parse(sig) : []).map((x) => x[0]));
    const ended = [...known].some((id) => !open.some((a) => a.id === id));
    sig = next;
    const active = open.filter((a) => !isSnoozed(a)).sort((a, b) => a.simulated - b.simulated || !!a.acked - !!b.acked || b.id - a.id), quiet = open.filter(isSnoozed);
    clear(now).append(...(active.length ? active.map(card) : [h('div.card', blank({ ic: 'check', title: quiet.length ? 'Nothing else needs attention' : 'Nothing needs attention', text: 'Readings are inside their limits and every controller that has connected is reporting.' }))]));
    clear(later).append(...(quiet.length ? [h('h2.mt-lg', 'Snoozed'), ...quiet.map(card)] : []));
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
      h('p', 'Raised when a reading stays outside its limits or a sensor or controller goes quiet. They show only here, inside the app: nothing is sent to your phone or email, and an alert never switches anything off.'))),
    now, later, h('h2.mt-lg', 'History'), h('section.card.mt', past, more));
  loadPast(true);
  return { key: 'alerts', onAlerts: draw, destroy: () => (alive = false) };
}
