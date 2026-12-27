// SPDX-License-Identifier: AGPL-3.0-or-later
// Alerts: what needs attention now, what is snoozed, and what happened before.
import { h, clear, icon, blank, toast, busy, errorState, ago, dateTime, hubNow, modal, select, stacked } from '../dom.js';
import { api, remembered } from '../api.js';
import { isQuiet, needsOwnLook, waits, words as say } from '../alert-words.js';

/** One alert in words, with times as this browser writes them. */
export const words = (a, over) => say(a, over, dateTime);
export const isSnoozed = (a) => a.snoozed > hubNow();
/** Counted on the menu: real or waiting for the owner, not snoozed, not yet seen. */
export const needsAttention = (a) => !isQuiet(a) && (!a.simulated || waits(a)) && !a.acked && !isSnoozed(a);

function lasted(ms) {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  if (min < 2880) return `${Math.round(min / 60)} hour${min < 90 ? '' : 's'}`;
  return `${Math.round(min / 1440)} days`;
}
const REASON = { over: 'Back to normal', limit: 'Ended: its limit was changed', removed: 'Ended: the channel, its limit or the controller was removed', archived: 'Ended: the project was archived', source: 'Ended: the project switched between simulation and hardware' };

export function alertsView(main, refresh) {
  let messages = null, about = '', project = ''; // project: the one whose history is shown, or '' for all
  let alive = true, sig = '', before = null, shown = [], together = [];
  const lost = h('div.notice.warn.hidden', { role: 'status' }, icon('offline'), 'The hub cannot be reached, so this list may be out of date.');
  const all = h('div.row', { style: { 'margin-bottom': '12px' } }), now = h('section.col'), later = h('section.col'), outside = h('div'), past = h('div.table-wrap'), rows = h('tbody');
  // One button for good, so that the keyboard stays on it while the list below changes.
  const allText = h('span'), allButton = all.appendChild(h('button.btn.sm', { type: 'button', on: { click: () => askAll(together) } }, icon('check', 15), allText));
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
  /** A list to look at first. It stays as it is while it is open, so an alert that comes meanwhile is not acknowledged unseen. */
  function askAll(list) {
    const err = h('p.error', { role: 'alert' }), others = shown.length - list.length;
    modal({ title: `Acknowledge ${list.length} alerts?`, error: err, body: h('div.col.gap-lg',
      h('p.muted', 'They stay in the list until their cause is over, but no longer count in the menu, and the hub does not remind you of them again.'),
      h('ul.ack-list', list.map((a) => h('li', h('b', words(a)[0]), h('span.small.muted', ` ${a.projectName}`), a.simulated ? h('span.chip.aqua', { style: { 'margin-left': '8px' } }, 'Simulation') : null))),
      others ? h('p.small.muted', 'Not in this list: what is acknowledged or snoozed already, what waits for you, and warnings of on/off sensors such as leak detectors. Those need a look of their own.') : null),
    actions: [{ label: 'Cancel' }, { label: 'Acknowledge these', kind: 'primary', run: async (close) => {
      err.textContent = '';
      try {
        let n = 0;
        for (let i = 0; i < list.length; i += 200) {
          const r = await api.post('/api/alerts/seen', { alerts: list.slice(i, i + 200).map(({ id, detail, value, bound, recovering, snoozed }) => ({ id, detail, value, bound, recovering, snoozed })) });
          n += r.acknowledged + r.already;
        }
        close();
        toast(n === list.length ? `${n} alerts acknowledged` : `${n} acknowledged. The others are over, or have changed since: look at the list again.`, 'ok');
      } catch (e) {
        err.textContent = e.code === 'offline' ? 'Not certain: the hub cannot be reached. Try again.' : e.message;
      }
      await refresh().catch(() => {});
      if (alive && document.activeElement === document.body) now.querySelector('.alert')?.focus({ preventScroll: true }); // the button is gone
    } }] });
  }
  function card(a) {
    const [title, text] = words(a), quiet = isSnoozed(a);
    if (a.kind === 'date') return h('article.card.flat.alert.new', { 'data-id': a.id, tabindex: '-1' }, icon('alert'), h('div.grow', h('h3', title), h('p', text)),
      h('div.alert-acts', h('button.btn.sm.primary', { type: 'button', on: { click: act(() => api.post('/api/clock/confirm', { now: a.value }), 'Date confirmed') } }, 'The date is right')));
    if (a.kind === 'notify-off') return h('article.card.flat.alert.new', { 'data-id': a.id, tabindex: '-1' }, icon('alert'), h('div.grow', h('h3', title), h('p', text)),
      h('div.alert-acts', h('button.btn.sm', { type: 'button', on: { click: act(() => api.post(`/api/notify/${a.subject}/off`), 'It stays off') } }, 'Leave it off')));
    if (a.kind === 'notify') return h('article.card.flat.alert.new', { 'data-id': a.id, tabindex: '-1' }, icon('alert'), h('div.grow', h('h3', title), h('p', text)));
    const snooze = (minutes, done) => act(() => api.post(`/api/alerts/${a.id}/snooze`, { minutes, ...(a.sources && { sources: a.sources }) }), done);
    const pick = h('details.snooze', h('summary.btn.sm', 'Snooze'), h('div.row.wrap', [[60, '1 hour'], [480, '8 hours'], [1440, '1 day'], [10080, '1 week']].map(([m, label]) =>
      h('button.btn.sm', { type: 'button', on: { click: snooze(m, `Snoozed for ${label}`) } }, label))));
    // A source that is gone for good never says that all is well again.
    const gone = !a.simulated && a.sources?.length ? h('details.snooze', h('summary.btn.sm', 'Is it gone?'), h('div.col', h('p.small', 'Only if it was removed or moved for good: the hub then forgets what it said last. Look at the place first. If it reports again, that counts.'), h('div.row.wrap', a.sources.map((s) =>
      h('button.btn.sm', { type: 'button', on: { click: act(() => api.post(`/api/alerts/${a.id}/forget`, { source: s.id }), `Forgotten what “${s.name}” said`, true) } }, `Forget “${s.name}”`))))) : null;
    return h('article.card.flat.alert', { class: needsAttention(a) ? 'new' : '', 'data-id': a.id, tabindex: '-1' },
      icon(a.kind === 'offline' || a.kind === 'silent' ? 'offline' : 'alert'),
      h('div.grow', h('h3', title), h('p', text),
        a.recovering ? h('p.small', 'Better now. The alert ends once this has lasted a little while.') : null,
        h('p.small.muted', h('a.in-text', { href: `#/p/${a.project}/${a.kind === 'offline' ? 'hardware' : ['dosing', 'off', 'pump', 'wait'].includes(a.kind) && a.subject !== 'schedules' ? 'dosing' : ['stop', 'limited', 'unprotected', 'off'].includes(a.kind) ? 'automation' : `dashboard?show=${encodeURIComponent(a.subject)}`}` }, a.projectName), ` · Since ${dateTime(a.opened)} (`, h('span', { 'data-ago': a.opened }, ago(a.opened)), ')'),
        h('div.row.wrap', a.simulated ? h('span.chip.aqua', 'Simulation') : null, a.acked ? h('span.chip', icon('check', 13), h('span', 'Acknowledged ', h('span', { 'data-ago': a.acked }, ago(a.acked)))) : null, quiet ? h('span.chip', `Snoozed until ${dateTime(a.snoozed)}`) : null)),
      h('div.alert-acts', a.kind === 'off' && a.subject !== 'plan' ? h('button.btn.sm', { type: 'button', on: { click: act(() => api.post(`/api/projects/${a.project}/${a.subject === 'dosing' ? 'dosing' : 'automation'}/off`), 'It stays off', true) } }, 'Leave it off') : null, a.acked ? null : h('button.btn.sm.primary', { type: 'button', on: { click: act(() => api.post(`/api/alerts/${a.id}/acknowledge`, { sources: a.sources }), 'Acknowledged') } }, 'Acknowledge'),
        quiet ? h('button.btn.sm', { type: 'button', on: { click: snooze(0, 'Snooze ended') } }, 'End snooze') : pick, gone));
  }
  function draw(open, failed = false) {
    if (!alive) return;
    lost.classList.toggle('hidden', !failed);
    if (!open) return;
    for (const el of main.querySelectorAll('[data-ago]')) el.textContent = ago(Number(el.dataset.ago));
    const said = JSON.stringify(open.filter((a) => a.kind.startsWith('notify')).map((a) => a.id));
    if (said !== about) { about = said; messages?.load(false); } // the places below have changed, too
    const next = JSON.stringify(open.map((a) => [a, isSnoozed(a)]));
    if (next === sig || main.querySelector('.alert details[open]')) return; // not under the owner's hands
    const ended = shown.some((id) => !open.some((a) => a.id === id));
    shown = open.map((a) => a.id);
    sig = next;
    const held = document.activeElement?.closest?.('.alert'), label = document.activeElement?.textContent;
    const active = open.filter((a) => !isSnoozed(a)).sort((a, b) => (b.kind === 'pump') - (a.kind === 'pump') || isQuiet(a) - isQuiet(b) || a.simulated - b.simulated || !!a.acked - !!b.acked || b.id - a.id), quiet = open.filter(isSnoozed);
    const onAll = document.activeElement === allButton;
    together = active.filter((a) => !a.acked && !needsOwnLook(a));
    allText.textContent = `Acknowledge ${together.length} at once`;
    if (together.length < 2) all.remove();
    else if (!all.isConnected) now.before(all);
    clear(now).append(...(active.length ? [h('h2.sr-only', 'Open'), ...active.map(card)] : [h('div.card', blank({ ic: 'check', title: quiet.length ? 'Everything open is snoozed' : 'No alert is open' }))]));
    clear(later).append(...(quiet.length ? [h('h2.mt-lg', 'Snoozed'), ...quiet.map(card)] : []));
    if (held) {
      const again = main.querySelector(`.alert[data-id="${held.dataset.id}"]`);
      ([...(again?.querySelectorAll('button, summary, a') || [])].find((b) => b.textContent === label) || again)?.focus({ preventScroll: true });
    }
    if (onAll && !all.isConnected) now.querySelector('.alert')?.focus({ preventScroll: true });
    if (ended) loadPast(true);
  }
  async function loadPast(restart = false) {
    const of = project;
    try {
      const r = await api.get(`/api/alerts/history?before=${restart || !before ? '' : before}${of && `&project=${encodeURIComponent(of)}`}`, { background: restart });
      if (!alive || of !== project) return; // another project was chosen meanwhile
      if (restart || !before) clear(rows);
      before = r.alerts.at(-1)?.id ?? before;
      rows.append(...r.alerts.map((a) => h('tr',
        h('td', h('b', words(a, true)[0]), a.simulated ? h('span.chip.aqua', { style: { 'margin-left': '8px' } }, 'Simulation') : null, h('div.small.faint', a.projectName)),
        h('td', dateTime(a.opened)), h('td', lasted(a.cleared - a.opened)), h('td', h('span', REASON[a.reason] || 'Ended'), a.acked ? h('div.small.faint', `Acknowledged ${dateTime(a.acked)}`) : null))));
      more.classList.toggle('hidden', !r.more);
      clear(past).append(rows.children.length ? stacked(h('table.table', h('thead', h('tr', h('th', 'Alert'), h('th', 'Started'), h('th', 'Lasted'), h('th', 'How it ended'))), rows)) : h('p.muted', project ? 'No alert of this project has ended yet.' : 'No alert has ended yet.'));
    } catch (e) {
      if (alive && of === project && !rows.children.length && e.code !== 'unauthenticated') clear(past).append(errorState(e, () => loadPast(true)));
    }
  }
  const choose = h('div');
  function offerProjects(list) {
    if (!alive || !list || list.length < 2) return;
    const names = [...list].sort((a, b) => a.name.localeCompare(b.name)).map((p) => [p.id, p.archived ? `${p.name} (archived)` : p.name]), pick = select([['', 'All projects'], ...names], project, (v) => {
      project = v;
      before = null;
      clear(rows);
      loadPast(true);
    });
    pick.setAttribute('aria-label', 'Project');
    clear(choose).append(pick);
  }
  main.append(
    h('header.page-head', h('div', h('span.eyebrow', 'Alerts'), h('h1', { style: { 'margin-top': '6px' } }, 'What needs attention'),
      h('p', 'Raised when a reading stays outside its limits, a sensor or controller goes quiet, a limit holds back an output, the emergency stop is on, or something that the hub stopped waits for you. To set the limits of a reading, press the gear on its card on the project’s dashboard, if it has one, and fill in “Warn below” or “Warn above”, or choose the state of an on/off sensor that should warn you. Alerts show here, inside the app. Below you can have the hub send you a message as well. An alert never switches anything off.'))),
    lost, now, later, outside, h('div.row.between.wrap.mt-lg', h('h2', 'History'), choose), h('section.card.mt', past, more));
  loadPast(true);
  const known = remembered('/api/projects')?.projects;
  if (known) offerProjects(known);
  else api.get('/api/projects', { background: true }).then((r) => offerProjects(r.projects)).catch(() => {});
  import('./notify.js').then((m) => { if (alive) messages = m.outsideSection(outside, refresh); }, (e) => { if (alive) outside.append(errorState(e)); });
  return { key: 'alerts', onAlerts: draw, destroy: () => { alive = false; messages?.destroy(); } };
}
