// SPDX-License-Identifier: AGPL-3.0-or-later
// What the app shows when it opens and the hub cannot be reached: the last readings saved on this
// device, always marked with their age. Nothing here can send a command.
import { h, clear, icon, logo, blank, toast, ago, clock, dateTime, hubNow, withUnit } from '../dom.js';
import { removeCopy } from '../offline.js';
import { projectView } from './project.js';

const DAY = 86_400_000;
/** "3:12:40 PM (2 hours ago)", with the date once it is no longer from today. */
const when = (t) => `${hubNow() - t < DAY && new Date(t).getDate() === new Date(hubNow()).getDate() ? clock(t) : dateTime(t)} (${ago(t)})`;
const newest = (p) => Math.max(0, ...Object.values(p.values).map((x) => x.t));

function card(p) {
  const t = newest(p), shown = p.channelDefs.filter((c) => c.kind === 'sensor' && p.values[c.key]).slice(0, 4);
  return h('a.card.pcard', { href: `#/p/${p.id}/dashboard` },
    h('span.eyebrow', p.tierName), h('h2', p.name),
    h('div.row.wrap', h('span.chip', { class: p.sim ? 'aqua' : '' }, h('span.dot'), p.sim ? 'Simulation' : 'Live hardware'), h('span.chip.warn', t ? `Last reading ${ago(t)}` : 'No readings')),
    h('dl.kv.old', shown.flatMap((c) => [h('dt', c.label), h('dd', withUnit(c, p.values[c.key].v))])));
}

/** `retry(byHand)` tries to reach the hub and returns false if it is still out of reach. */
export function offlineView(root, copy, retry) {
  const projects = copy.projects, find = (id) => projects.find((p) => p.id === id);
  const age = h('span'), nav = h('nav.nav.primary', { 'aria-label': 'Main' }), main = h('main.main'), page = h('div');
  let view = null, timer = 0, delay = 5000, gone = false;
  const again = h('button.btn.sm', { type: 'button', on: { click: () => attempt(true) } }, icon('refresh', 14), 'Try again');
  const bar = h('div.notice.warn.offline-bar', { role: 'status' }, icon('offline'), h('div.grow', h('b', 'Not connected to the hub. '), age, h('span', ' Controls are off until it is back.')), again);

  const here = () => (location.hash || '#/').replace(/\?.*$/, '').split('/');
  function drawAge() {
    const [, a, id] = here(), p = a === 'p' && find(id), t = p ? newest(p) : Math.max(0, ...projects.map(newest));
    age.textContent = t ? `Showing readings from ${when(t)}.` : 'No readings are saved on this device.';
  }
  function route() {
    const [, a, id, tab] = here(), p = a === 'p' && find(id);
    if (p && view?.key === `p/${id}` && ['twin', 'dashboard', undefined].includes(tab)) view.setTab(tab || 'twin');
    else {
      view?.destroy();
      view = null;
      clear(page);
      window.scrollTo(0, 0);
      if (p && ['twin', 'dashboard', undefined].includes(tab)) view = projectView(page, id, tab || 'twin', p, p);
      else if (!a) {
        page.append(h('header.page-head', h('div', h('h1', 'Last known readings'), h('p', 'Saved on this device while it was connected. Everything here may have changed since.')),
          h('button.btn', { type: 'button', on: { click: forget } }, icon('trash', 15), 'Remove saved readings')),
        projects.length ? h('section.grid.mt', projects.map(card)) : h('div.card', blank({ ic: 'offline', title: 'Nothing is saved', text: 'Readings are shown here after the app has been open while connected to the hub.' })));
      } else page.append(h('div.card', blank({ ic: 'offline', title: 'This screen needs the hub', text: 'It opens again when the connection is back.', action: h('a.btn', { href: '#/' }, 'Last known readings') })));
    }
    clear(nav).append(...[['#/', 'grid', 'Readings'], ...projects.map((x) => [`#/p/${x.id}`, x.sim ? 'cube' : 'chip', x.name])].map(([href, ic, label]) => {
      const on = href === '#/' ? !a : a === 'p' && href === `#/p/${id}`;
      return h('a', { href, class: on ? 'active' : '', ...(on ? { 'aria-current': 'page' } : {}) }, icon(ic), h('span.lbl', label));
    }));
    drawAge();
  }
  async function forget() {
    await removeCopy();
    projects.length = 0;
    history.replaceState(null, '', '#/');
    route();
    toast('The readings saved on this device were removed.', 'ok');
  }
  async function attempt(byHand) {
    clearTimeout(timer);
    if (gone) return;
    again.disabled = true;
    const back = await retry(byHand);
    again.disabled = false;
    if (back || gone) return;
    if (byHand) toast('The hub still cannot be reached.', 'bad');
    delay = byHand ? 5000 : Math.min(delay * 1.5, 60_000);
    timer = setTimeout(attempt, delay);
  }
  const soon = () => { if (!document.hidden) attempt(); };
  // A page left open must not outlive the sign-in its readings belong to.
  const ticking = setInterval(() => { if (Date.now() < copy.until) return drawAge(); clearInterval(ticking); if (projects.length) forget(); }, 10_000);

  clear(root).append(h('div.shell.offline', h('aside.side', h('a.brand', { href: '#/', style: { color: 'inherit', 'text-decoration': 'none' } }, logo(), h('span', 'Enriched Gravity')), nav), main));
  main.append(bar, page);
  route();
  timer = setTimeout(attempt, delay);
  window.addEventListener('hashchange', route);
  window.addEventListener('online', soon);
  document.addEventListener('visibilitychange', soon);
  return {
    destroy() {
      gone = true;
      clearTimeout(timer);
      clearInterval(ticking);
      window.removeEventListener('hashchange', route);
      window.removeEventListener('online', soon);
      document.removeEventListener('visibilitychange', soon);
      view?.destroy();
    },
  };
}
