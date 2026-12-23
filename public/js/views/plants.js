// SPDX-License-Identifier: AGPL-3.0-or-later
// The Plants tab: every batch at a glance, and one batch with its stage, targets and grow log.
// Loaded only when the tab is opened.
import { h, clear, icon, toast, confirmDialog, dateTime, hubNow } from '../dom.js';
import { api } from '../api.js';
import { LABELS, TARGET_KEYS, unitsFor, day, dayNumber, plural } from '../plants/units.js';
import { batchDialog, stagesDialog, logDialog, stageDialog, finishDialog, KINDS } from '../plants/forms.js';
import { trendChart } from '../plants/trend.js';
import { photosCard } from '../plants/photos.js';
import { historyPage, exportUrl } from '../plants/history.js';

const styled = new Promise((done) => {
  document.head.append(h('link', { rel: 'stylesheet', href: '/css/plants.css', on: { load: done, error: done } }));
});

/** Which live sensor measures what. Channels are free-form, so go by unit and name. */
function sensorFor(key, channels) {
  const named = (rx) => (c) => rx.test(`${c.key} ${c.label}`);
  const match = {
    ph: (c) => /^ph$/i.test(c.unit) || /^ph$/i.test(c.key),
    ec: (c) => /^ms\/cm$/i.test(c.unit),
    water_temp: (c) => c.unit === '°C' && named(/water|reservoir|nutrient|solution|tank/i)(c),
    air_temp: (c) => c.unit === '°C' && named(/air|indoor|room|tent/i)(c),
    humidity: (c) => c.unit === '%' && named(/humid/i)(c),
  }[key];
  return match && channels.find((c) => c.kind === 'sensor' && match(c));
}

export async function plantsTab(body, getProject, values, times) {
  const id = getProject().id;
  const base = `/api/projects/${id}`;
  const home = `#/p/${id}/plants`;
  const chosen = () => location.hash.split('?')[0].split('/')[4];
  let selected = chosen();
  const units = unitsFor(getProject().settings.units);
  const host = body.appendChild(h('div', h('p.muted', 'Loading…')));
  let gone = false;
  let charts = [];
  let live = null; // redraws the live column
  let older = 0; // extra pages of the log that are open

  const fresh = (c) => values[c.key] !== undefined && hubNow() - (times[c.key] || 0) < 60_000;
  /** What can be copied into the log: simulated values must never end up there as a real water test. */
  const sensors = () => getProject().sim ? {} : Object.fromEntries(['ph', 'ec', 'water_temp'].flatMap((k) => {
    const c = sensorFor(k, getProject().channelDefs);
    return c && fresh(c) ? [[k, values[c.key]]] : [];
  }));

  const stageOf = (b) => b.stages.find((s) => s.id === b.stage);
  function stageLine(b) {
    const st = stageOf(b), n = dayNumber(b.stageStarted);
    const over = n > st.days;
    return [
      h('div.row.between.small', h('b', st.name), h('span.muted', over ? `Day ${n}, usually ${plural(st.days, 'day')}` : `Day ${n} of about ${st.days}`)),
      h('div.progress', { style: { 'margin-top': '7px' } }, h('i', { style: { width: `${Math.min(100, (n / st.days) * 100)}%` } })),
    ];
  }
  const subtitle = (b) => [b.variety, b.plants && plural(b.plants, 'plant'), b.place].filter(Boolean).join(' · ');
  const harvestText = (b) => (b.harvestG ? units.text('weight_g', b.harvestG) : b.harvests ? plural(b.harvests, 'harvest') : '–');

  /** Replace the page without losing the keyboard's place: back to the same control, or the heading. */
  function redraw(...content) {
    const at = document.activeElement, had = host.contains(at) && at !== host;
    const label = had && (at.getAttribute('aria-label') || at.textContent);
    clear(host).append(...content);
    if (had) ([...host.querySelectorAll('button, a')].find((e) => (e.getAttribute('aria-label') || e.textContent) === label) ?? host.querySelector('h2'))?.focus({ preventScroll: true });
  }
  const go = (to) => {
    if (!gone) location.hash = to;
  };

  /* ---------- all batches ---------- */
  async function listView() {
    const { batches, catalog } = await api.get(`${base}/batches`);
    if (gone || selected) return;
    const start = () => batchDialog({ base, catalog, onSaved: (b) => go(`${home}/${b.id}`) });
    const active = batches.filter((b) => b.finished === null), finished = batches.filter((b) => b.finished !== null);
    const card = (b) => {
      const st = stageOf(b);
      const chips = ['ph', 'ec'].filter((k) => b.latest[k]).map((k) => {
        const j = units.judge(k, b.latest[k].v, st.targets[k]);
        return h('span.chip', { class: j.cls, title: `Logged ${dateTime(b.latest[k].t)}` }, `${k === 'ph' ? 'pH' : 'EC'} ${units.text(k, b.latest[k].v)}${j.word && `, ${j.word}`}`);
      });
      return h('a.card.pcard', { href: `${home}/${b.id}` },
        h('div', h('div.row.between', h('h2', b.name), h('span.chip', `Day ${dayNumber(b.started)}`)), h('p.muted.small', { style: { 'margin-top': '4px' } }, subtitle(b) || catalog.find((c) => c.id === b.plant)?.name)),
        h('div', stageLine(b)),
        h('div.row.wrap', { style: { 'margin-top': 'auto' } }, chips.length ? chips : h('span.small.faint', 'No water test logged yet')));
    };
    redraw(
      h('div.row.between.wrap', h('h2', { tabindex: -1 }, 'Growing now'), h('div.row.wrap',
        h('a.btn', { href: `${home}/history` }, icon('gauge', 16), 'History'),
        h('button.btn', { type: 'button', on: { click: () => logDialog({ base, batches, units, sensors, onSaved: () => listView().catch(problem) }) } }, icon('list', 16), 'Add to log'),
        h('button.btn.primary', { type: 'button', on: { click: start } }, icon('plus', 16), 'Start a batch'))),
      active.length ? h('section.grid.mt', active.map(card))
        : h('div.card.mt.plants-empty', icon('leaf', 34), h('h2', finished.length ? 'Nothing growing right now' : 'What are you growing?'),
          h('p.muted', 'Start a batch to follow plants from seed to harvest: stages, target ranges, feeding, pH, EC and harvests in one place.')),
      finished.length ? h('section.mt-lg', h('h2', 'Finished'), h('div.card.mt.table-wrap', h('table.table',
        h('thead', h('tr', h('th', 'Batch'), h('th', 'Started'), h('th', 'Finished'), h('th', 'Length'), h('th', 'Harvest'))),
        h('tbody', finished.map((b) => h('tr', h('td', h('a', { href: `${home}/${b.id}` }, b.name)), h('td', day(b.started)), h('td', day(b.finished)), h('td.num', plural(dayNumber(b.started, b.finished), 'day')), h('td.num', harvestText(b)))))))) : '');
  }

  /* ---------- one batch ---------- */
  async function batchView() {
    const wanted = selected, url = `${base}/batches/${wanted}`;
    const [detail, { batches }] = await Promise.all([api.get(url), api.get(`${base}/batches`)]);
    for (let i = 0; i < older && detail.more && !gone && wanted === selected; i++) {
      const page = await api.get(`${url}/log?before=${detail.more}`);
      detail.entries.push(...page.entries);
      detail.more = page.more;
    }
    if (gone || wanted !== selected) return;
    const { batch: b, trend } = detail;
    const st = stageOf(b), open = b.finished === null;
    const again = () => batchView().catch(problem);
    const patch = async (change, done) => {
      try {
        await api.patch(url, change);
        toast(done, 'ok');
        await batchView();
      } catch (e) {
        problem(e);
      }
    };
    const remove = async () => {
      if (!(await confirmDialog(`Delete "${b.name}"?`, 'This deletes the batch, its photos and everything logged for it. It cannot be undone. If the plants are simply done, use Finish instead.', 'Delete batch'))) return;
      try {
        await api.del(url);
        if (wanted === selected) go(home);
      } catch (e) {
        problem(e);
      }
    };
    const log = (entry) => logDialog({ base, batches, batch: b, units, sensors, entry, onSaved: again });
    const button = (label, ic, run, cls = '') => h(`button.btn${cls}`, { type: 'button', on: { click: run } }, icon(ic, 16), label);

    // Targets, with what was last logged and what the sensors say now.
    const liveCells = [];
    const reading = (cell, v, range, key, when) => {
      const j = units.judge(key, v, range);
      clear(cell).append(h('span.num', units.text(key, v)), j.word ? h('span.chip', { class: j.cls }, j.word) : '', when ? h('div.small.faint', when) : '');
    };
    const targets = TARGET_KEYS.filter((k) => st.targets[k] || b.latest[k]).map((k) => {
      const logged = h('td', { role: 'cell' }, '–'), now = h('td', { role: 'cell' }, '–');
      if (b.latest[k]) reading(logged, b.latest[k].v, st.targets[k], k, day(b.latest[k].t));
      const c = sensorFor(k, getProject().channelDefs);
      if (c) liveCells.push(() => (fresh(c) ? reading(now, values[c.key], st.targets[k], k) : (now.textContent = '–')));
      return h('tr', { role: 'row' }, h('th', { scope: 'row', role: 'rowheader' }, LABELS[k]), h('td.num', { role: 'cell' }, st.targets[k] ? units.range(k, st.targets[k]) : 'Not set'), logged, now);
    });
    live = () => liveCells.forEach((f) => f());
    live();

    charts.forEach((c) => c.destroy());
    charts = ['ph', 'ec', 'water_temp'].filter((k) => trend[k].length > 1).map((k) => {
      const show = (v) => Number(units.toInput(k, v));
      const unit = units.unit(k);
      return trendChart({ title: unit ? `${LABELS[k]}, ${unit}` : LABELS[k], points: trend[k].map(([t, v]) => [t, show(v)]), range: open && st.targets[k] ? st.targets[k].map(show) : null, rangeText: st.targets[k] && units.range(k, st.targets[k]), format: (v) => [v.toLocaleString(), unit].filter(Boolean).join(' ') });
    });

    const at = b.stages.findIndex((s) => s.id === b.stage);
    const plan = h('ol.stage-list', b.stages.map((s, i) => h('li', { class: i < at ? 'done' : i === at ? 'now' : '', 'aria-current': i === at ? 'step' : null }, h('b', s.name),
      h('span.small.muted', i === at && open ? `Since ${day(b.stageStarted)}` : `About ${plural(s.days, 'day')}`))));

    redraw(
      h('a.small', { href: home }, '← All plants'),
      h('div.row.between.wrap.top', { style: { 'margin-top': '8px' } },
        h('div', h('h2.batch-name', { tabindex: -1 }, b.name), h('p.muted', { style: { 'margin-top': '4px' } }, [subtitle(b), `started ${day(b.started)}`].filter(Boolean).join(' · '))),
        h('div.row.wrap',
          open ? button('Add to log', 'plus', () => log(), '.primary') : h('span.chip', `Finished ${day(b.finished)} after ${plural(dayNumber(b.started, b.finished), 'day')}`),
          open ? button('Change stage', 'arrow', () => stageDialog({ base, batch: b, onSaved: again })) : null,
          button('Edit', 'cog', () => batchDialog({ base, catalog: [{ id: b.plant, name: b.name, stages: b.stages }], batch: b, onSaved: again })))),
      h('div.two.mt-lg',
        h('div.col.gap-lg',
          open ? h('section.card', h('div.row.between.wrap', h('h2', 'Targets for this stage'), button('Edit plan', 'cog', () => stagesDialog({ base, batch: b, units, onSaved: again }), '.sm')),
            targets.length ? h('div.table-wrap.mt', h('table.table.targets', { role: 'table' }, // the phone layout would otherwise drop the table meaning
              h('thead', { role: 'rowgroup' }, h('tr', { role: 'row' }, ['Measurement', 'Target', 'Last logged', getProject().sim ? 'Simulated now' : 'Sensor now'].map((t) => h('th', { scope: 'col', role: 'columnheader' }, t)))),
              h('tbody', { role: 'rowgroup' }, targets))) : h('p.muted.mt', 'No target ranges set for this stage.')) : null,
          charts.length ? h('section.card', h('h2', 'Readings over time'), h('div.trends.mt', charts.map((c) => c.el))) : null,
          photosCard({ base, batch: b, photos: detail.photos, changed: again }),
          logCard(detail, url, log, again, batches)),
        h('aside.col.gap-lg',
          h('section.card.tight', h('span.eyebrow', open ? 'Stage' : 'Last stage'), open ? h('div.mt', stageLine(b)) : null, plan),
          h('section.card.tight', h('dl.kv', h('dt', 'Age'), h('dd', plural(dayNumber(b.started, b.finished ?? undefined), 'day')), h('dt', 'Harvested'), h('dd', harvestText(b)))),
          b.notes ? h('section.card.tight', h('span.eyebrow', 'Notes'), h('p.pre.small', { style: { 'margin-top': '8px' } }, b.notes)) : null,
          h('div.row.wrap', open ? button('Finish batch', 'check', () => finishDialog({ base, batch: b, onSaved: again }), '.sm') : button('Reopen', 'refresh', () => patch({ finished: null }, 'Batch reopened'), '.sm'),
            button('Delete', 'trash', remove, '.sm.danger')))));
  }

  function logCard(first, url, edit, again, batches) {
    const list = h('ol.log');
    const more = h('button.btn.sm.mt', { type: 'button' }, 'Show older entries');
    let cursor = first.more, lastDay = null;
    const names = new Map(batches.map((x) => [x.id, x.name]));
    const line = (e) => {
      const amount = e.amount !== undefined ? `${e.amount.toLocaleString()} ${e.amount_unit}` : '';
      return [
        e.product, amount,
        e.volume_l !== undefined && `${units.text('volume_l', e.volume_l)} of water`,
        e.weight_g !== undefined && units.text('weight_g', e.weight_g),
        e.ph !== undefined && `pH ${units.num('ph', e.ph)}`,
        e.ec !== undefined && `EC ${units.text('ec', e.ec)}`,
        e.water_temp !== undefined && `water ${units.text('water_temp', e.water_temp)}`,
      ].filter(Boolean).join(' · ');
    };
    const remove = async (e) => {
      if (!(await confirmDialog('Delete this entry?', e.batch ? 'It is removed from the log for good.' : 'This entry is for the whole system, so it disappears from every batch.', 'Delete entry'))) return;
      try {
        await api.del(`${base}/log/${e.id}`);
        again();
      } catch (err) {
        problem(err);
      }
    };
    const add = (entries) => {
      for (const e of entries) {
        const label = day(e.ts);
        if (label !== lastDay) list.append(h('li.log-day', (lastDay = label)));
        const [ic, name] = KINDS[e.kind], stage = e.kind === 'stage', which = `${name.toLowerCase()}, ${dateTime(e.ts)}`;
        list.append(h('li.log-entry', h('span.log-icon', icon(ic, 16)),
          h('div.grow', h('div.row.wrap', h('b', stage ? `Moved to ${e.note}` : name), h('span.small.faint', new Date(e.ts).toLocaleTimeString(undefined, { timeStyle: 'short' })), e.batch ? null : h('span.chip', 'Whole system')),
            stage ? null : h('div.log-numbers', line(e)), !stage && e.note ? h('p.pre.small', e.note) : null),
          h('div.row.log-tools', stage ? null : h('button.btn.sm.ghost', { type: 'button', 'aria-label': `Edit ${which}`, title: 'Edit', on: { click: () => edit(e) } }, icon('cog', 14)),
            h('button.btn.sm.ghost', { type: 'button', 'aria-label': `Delete ${which}`, title: 'Delete', on: { click: () => remove(e) } }, icon('trash', 14)))));
      }
      more.classList.toggle('hidden', !cursor);
    };
    more.addEventListener('click', async () => {
      more.disabled = true;
      try {
        const page = await api.get(`${url}/log?before=${cursor}`);
        cursor = page.more;
        older += 1;
        add(page.entries);
      } catch (e) {
        problem(e);
      }
      more.disabled = false;
    });
    add(first.entries);
    return h('section.card', h('div.row.between.wrap', h('h2', 'Grow log'), first.entries.length ? h('a.btn.sm', { href: exportUrl(base, 'log', 1, first.batch.id), download: '' }, 'Download CSV') : null), first.entries.length ? list : h('p.muted.mt', 'Nothing logged yet. Add a water test, a feeding or a note.'), more);
  }

  const problem = (e) => toast(e.message, 'bad');
  async function show() {
    const wanted = (selected = chosen());
    live = null;
    older = 0;
    charts.forEach((c) => c.destroy());
    charts = [];
    try {
      if (selected === 'history') {
        const page = historyPage({ base, home, channels: getProject().channelDefs });
        charts = [page];
        redraw(page.el);
      } else await (selected ? batchView() : listView());
    } catch (e) {
      if (!gone && wanted === selected) failed(e);
    }
  }
  function failed(e) {
    clear(host).append(h('div.card', h('h2', e.status === 404 ? 'That batch no longer exists' : 'Could not load your plants'), h('p.muted.mt', e.status === 404 ? 'It may have been deleted.' : e.message), h('a.btn.mt', { href: selected ? home : `#/p/${id}` }, selected ? 'All plants' : 'Back to the project')));
  }
  // Moving between batches stays inside this tab, whether or not the app redraws the project page.
  const onHash = () => {
    if (location.hash.startsWith(home) && chosen() !== selected) {
      window.scrollTo(0, 0);
      show();
    }
  };
  window.addEventListener('hashchange', onHash);
  // Readings also have to disappear when nothing arrives any more.
  const timer = setInterval(() => live?.(), 5000);
  await styled;
  if (!gone) await show();
  return {
    onValues: () => live?.(),
    onSource: show, // the page names the source, and its readings came from the old one
    destroy() {
      gone = true;
      clearInterval(timer);
      window.removeEventListener('hashchange', onHash);
      charts.forEach((c) => c.destroy());
    },
  };
}
