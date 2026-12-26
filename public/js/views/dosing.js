// SPDX-License-Identifier: AGPL-3.0-or-later
// The Dosing tab: what dosing is doing and why, its plan, a preview, the probes and the log.
// Loaded only when the tab is opened. Only projects with a dosing plan show the tab.
import { h, clear, icon, nameOf, toast, confirmDialog, dateTime, hubNow } from '../dom.js';
import { api } from '../api.js';
import { namesIn } from '../names.js';
import { trendChart } from '../plants/trend.js';
import { calibrationDialog, planDialog, pumpName } from '../dosing/forms.js';

const sheets = ['plants', 'automation'].filter((n) => ![...document.querySelectorAll('link')].some((l) => l.getAttribute('href') === `/css/${n}.css`)).map((n) => new Promise((done) => {
  document.head.append(h('link', { rel: 'stylesheet', href: '/css/' + n + '.css', on: { load: done, error: done } }));
}));
const DAY = 86_400_000;
const num = (v, digits = 1) => (Number.isFinite(v) ? v.toFixed(digits) : 'no reading');
const when = (t) => new Date(t).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });

export async function dosingTab(body, getProject, values) {
  const project = getProject(), base = `/api/projects/${project.id}`;
  const channels = () => namesIn(getProject());
  const label = (k) => channels().find((c) => c.key === k)?.label ?? k;
  const host = body.appendChild(h('div', h('p.muted', 'Loading…')));
  const parts = [h('div'), h('div'), h('div'), h('div')], [now, previewBox, probes, logBox] = parts;
  let d, asked = 0, answered = 0, batches = [], gone = false, shown = null, drawn = [], live = [];
  const say = (e) => e.code !== 'cancelled' && toast(e.message, 'bad');
  const pumps = () => (d.plan ? [...['acid', 'base'].filter((r) => d.plan[r]).map((r) => [pumpName(r), d.plan[r]]), ...d.plan.feeds.map((f, i) => [pumpName('feed', i), f])] : []);

  /** Send a request. An answer that a newer one has overtaken is not shown. */
  async function ask(send) {
    const mine = ++asked, r = await send;
    if (mine > answered) {
      answered = mine;
      take(r.dosing ?? r);
    }
    return r;
  }
  function take(next) {
    if (gone) return;
    const samePlan = d && d.base === next.base && d.previewed === next.previewed;
    if (!next.previewed) shown = null;
    d = next;
    draw(!samePlan);
  }
  const refresh = async () => ask(api.get(`${base}/dosing`, { background: true }));
  async function run(what, data, ok) {
    try {
      await ask(api.post(`${base}/dosing/${what}`, data));
      if (ok) toast(ok, 'ok');
    } catch (e) {
      say(e);
    }
  }

  /* ---------- the plan ---------- */
  async function edit() {
    try {
      const a = await api.get(`${base}/automation`), from = d.base;
      const open = batches.filter((b) => b.finished === null);
      if (!open.length) return toast('Add a batch under "Plant records" first. Its pH and EC ranges are the targets.', 'bad');
      let isLimitSaved = false;
      planDialog({ plan: d.plan, channels: channels(), batches: open, limits: a.doc.limits, save: async (plan, limits) => {
        const doc = { ...a.doc, limits: { ...a.doc.limits, ...limits } };
        if (JSON.stringify(doc) !== JSON.stringify(a.doc)) {
          const r = await api.put(`${base}/automation`, { base: a.base, doc });
          if (a.enabled && !r.enabled) toast('Automation is off now, because limits changed. Preview it and switch it on again.');
          Object.assign(a, r); // in case the plan is refused and saved again
          isLimitSaved = true;
        }
        try {
          await ask(api.put(`${base}/dosing`, { base: from, plan }));
        } catch (e) {
          if (isLimitSaved) e.message += ' The plan is not saved. The limits of its pumps are.';
          throw e;
        }
        toast('Saved. Next: run a preview.', 'ok');
      } });
    } catch (e) {
      say(e);
    }
  }
  async function remove() {
    if (!(await confirmDialog('Delete the dosing plan?', 'Nothing is dosed any more. The log, the calibrations and the limits of the pumps stay.', 'Delete'))) return;
    try {
      await ask(api.put(`${base}/dosing`, { base: d.base, plan: null }));
    } catch (e) {
      say(e);
    }
  }

  /* ---------- now ---------- */
  const caution = () => h('p.small.warn-text', icon('alert', 14), ' Only tried with a simulated tank, never with a real pump, probe or liquid. It works in Simulation only.');
  function status() {
    if (!d.plan) {
      const hasBatch = batches.some((b) => b.finished === null);
      return h('section.card', h('h2', 'Dosing'), d.broken ? h('p.warn-text', 'The saved plan cannot be read, so nothing is dosed. Make a new one, or restore a backup.') : null,
        h('p.muted', 'Small pumps keep the pH and EC of a tank in range, one small dose at a time. You need a pH, an EC and a level sensor, a pump that mixes the tank, and one on/off pump for each liquid.'),
        hasBatch ? null : h('p', 'The wanted ranges come from a batch, so start one first. Then come back here and make a plan.'), caution(),
        h('div.row.wrap.mt', hasBatch ? h('button.btn.primary', { type: 'button', on: { click: edit } }, 'Make a plan') : h('a.btn.primary', { href: `#/p/${project.id}/plants` }, 'Go to Plant records'), d.broken ? h('button.btn', { type: 'button', on: { click: remove } }, 'Delete the plan') : null));
    }
    const s = d.status, { stopped, stopId } = d;
    const next = !d.simulation ? 'This project is on live hardware. Dosing works in Simulation only.' : d.isStopOn ? 'The emergency stop is on. Dosing can be switched on once you have released it.' : d.unfit ? d.unfit : d.plan.batch === 'b_none' ? 'Next: add a batch under Plant records, and choose it in the plan. Its ranges are the targets.' : !d.previewed ? 'Next: run a preview below. Then you can switch it on.' : 'The preview is done. You can switch it on.';
    return h('section.card', { class: stopped ? 'estop-card' : '' }, h('div.row.between.wrap', h('div.grow',
      h('div.row', h('h2', 'Dosing'), h('span.chip', { class: d.enabled ? 'ok' : '' }, h('span.dot'), d.enabled ? 'On' : 'Off')),
      h('p', { role: 'status' }, stopped ? h('b', 'Stopped until you have looked. ') : null, stopped || (d.enabled ? s?.text || 'Starting.' : next)),
      stopped && !d.enabled ? h('p.muted', next) : null,
      d.unsaved ? h('p.small.warn-text', 'The hub cannot save the state of dosing. Is the disk full?') : null,
      d.offReason && !d.enabled ? h('p.small.faint', `Last switched off: ${d.offReason}`) : null, caution()),
    h('div.row.wrap', stopped ? h('button.btn', { type: 'button', on: { click: async () => {
      if (await confirmDialog('Continue dosing?', `${stopped} Only continue after you have looked at the tank, the pumps and the probes. The amounts of the last 24 hours still count.`, 'I have looked, continue')) await run('continue', { stopId }, d.enabled ? 'Dosing may go on' : 'Done. Dosing is still off.');
    } } }, 'Continue') : null,
    d.enabled ? h('button.btn', { type: 'button', on: { click: () => run('off', {}, 'Dosing is off') } }, 'Switch off')
      : h('button.btn.primary', { type: 'button', disabled: !d.simulation || d.isStopOn || !d.previewed || !!d.unfit, on: { click: () => run('on', {}, 'Dosing is on') } }, 'Switch on'))));
  }
  function planCard() {
    const { plan: p, targets } = d, t = targets || {}, batch = batches.find((b) => b.id === p.batch);
    const reading = (k, digits) => {
      const el = h('dd'), range = t[k];
      const show = () => {
        const v = values[p.sensors[k]], off = !range || !Number.isFinite(v) ? null : v > range[1] ? 'too high' : v < range[0] ? 'too low' : null;
        el.replaceChildren(`${num(v, digits)}${range ? `, wanted ${range[0]} to ${range[1]}` : ', no range now'}`, ...(off ? [' ', h('span.chip.warn', off)] : []));
      };
      live.push(show);
      show();
      return el;
    };
    return h('section.card.mt-lg', h('div.row.between.wrap', h('h2', 'Tank and pumps'), h('div.row', h('button.btn.sm', { type: 'button', on: { click: edit } }, 'Edit plan'),
      h('button.btn.sm.ghost', { type: 'button', 'aria-label': 'Delete the dosing plan', on: { click: remove } }, icon('trash', 15)))),
    h('dl.kv.mt', h('dt', 'pH'), reading('ph', 2), h('dt', 'EC'), reading('ec', 2), h('dt', 'Mixer'), h('dd', label(p.mixer)), h('dt', 'Targets from'), h('dd', batch ? [batch.name, batch.finished === null ? null : ', which is finished. Choose another batch in the plan.'] : p.batch === 'b_none' ? 'no batch yet. Choose one in the plan.' : 'a batch that is gone. Choose another one in the plan.')),
    h('h3.mt', 'Given in the last 24 hours'),
    h('ul.plain', pumps().map(([name, x]) => {
      const u = d.used[x.output] || { ml: 0, of: x.dailyMl }, bar = h('i');
      bar.style.setProperty('width', `${Math.min(100, (u.ml / u.of) * 100)}%`);
      return h('li.auto-out', h('div.grow', h('div.row.between.wrap', h('b', nameOf(channels().find((c) => c.key === x.output) ?? { label: x.output })), h('span.num.small', `${u.ml} of at most ${u.of} mL`)), h('div.small.faint', `${name}, ${x.doseMl} mL in one dose`), h('div.progress.mt', bar)));
    })), h('p.hint', 'Time in which the hub is off does not count. When nobody knows how much a dose gave, the most it could be is counted.'));
  }

  /* ---------- preview ---------- */
  function drawPreview() {
    drawn.forEach((c) => c.destroy());
    drawn = [];
    clear(previewBox);
    if (!d.plan) return;
    const button = h('button.btn', { type: 'button', class: d.previewed ? '' : 'primary', disabled: !!d.unfit || d.plan.batch === 'b_none', on: { click: async () => {
      button.disabled = true;
      button.textContent = 'Simulating…';
      try {
        const { preview, dosing } = await ask(api.post(`${base}/dosing/preview`, {}));
        await refresh(); // other answers may have come while it ran
        if (gone) return;
        shown = dosing.previewed && d.previewed && d.base === dosing.base ? preview : null;
        if (!shown) toast('The plan or its limits changed meanwhile. Run the preview again.', 'bad');
        draw(true);
      } catch (e) {
        say(e);
        if (!gone) drawPreview();
      }
    } } }, icon('play', 15), 'Run a preview');
    previewBox.append(h('section.card.mt-lg', h('h2', 'Preview'), h('p.muted', 'Plays one day of this plan in a simulated tank that begins outside its ranges. The tank is made up, so this does not find the right doses for yours.'), h('div.mt', button), shown ? result(shown) : null));
  }
  function result(r) {
    const chart = (i, title, range) => {
      const c = trendChart({ title: `${title}, simulated`, points: r.trace.map((x) => [x[0], x[i]]), range, rangeText: `${range[0]} to ${range[1]}`, format: (v) => v.toFixed(2) });
      drawn.push(c);
      return c.el;
    };
    const doses = r.events.filter((e) => e.type === 'dose'), stop = r.events.find((e) => e.type === 'stopped');
    return h('div.mt', h('div.trends', chart(1, 'pH', r.targets.ph), chart(2, 'EC', r.targets.ec)),
      stop ? h('div.notice.warn.mt', h('div', h('b', `It would stop at ${when(stop.t)}. `), stop.why)) : null,
      Object.keys(r.never).length ? h('div.notice.warn.mt', h('div', h('b', 'Not really tried. '), Object.entries(r.never).map(([k, why]) => `${label(k)} was held back all day: ${why}.`).join(' '))) : null,
      Object.keys(r.usedUp).length ? h('div.notice.mt', h('div', Object.entries(r.usedUp).map(([what, t]) => `The amount of ${what} for 24 hours was used up at ${when(t)}, so it could not go on with that.`).join(' '))) : null,
      h('p.mt', `${doses.length === 1 ? 'One dose' : `${doses.length} doses`} in this day: `, Object.entries(r.given).map(([k, ml]) => `${label(k)} ${ml} mL`).join(', '), '.'), h('p.small.faint', `At the end: ${r.end}`));
  }

  /* ---------- probes and log ---------- */
  function drawProbes() {
    clear(probes);
    if (!d.plan) return;
    probes.append(h('section.card.mt-lg', h('h2', 'Probes'), h('p.muted', 'Without a calibration that is recent enough, nothing is dosed.'), h('ul.plain.mt', ['ph', 'ec'].map((k) => {
      const c = d.calibration[k], name = k === 'ph' ? 'pH' : 'EC', due = c && c.ts + d.plan.calibrateDays * DAY;
      const late = !c || due <= hubNow();
      return h('li.auto-out', h('div.grow', h('b', `${name} probe`), h('div.small', { class: late ? 'warn-text' : 'muted' }, !c ? 'Not calibrated yet' : late ? `Due since ${dateTime(due)}` : `Next calibration by ${dateTime(due)}`),
        c ? h('div.small.faint', `Last: ${dateTime(c.ts)}, ${c.note}${c.before === null || c.after === null ? '' : `, it read ${c.before} before and ${c.after} after`}`) : null),
      h('button.btn.sm', { type: 'button', 'aria-label': `Enter calibration of the ${name} probe`, on: { click: () => calibrationDialog({ probe: k, save: async (data) => { await ask(api.post(`${base}/dosing/calibrations`, data)); toast('Saved', 'ok'); } }) } }, 'Enter calibration'));
    }))));
  }
  function line(e) {
    const read = (v) => (v ? `pH ${num(v.ph, 2)}, EC ${num(v.ec, 2)}` : '');
    if (e.type === 'dose') return `${label(e.output)}: ${e.most ? 'at most ' : ''}${e.ml} mL${e.how === 'complete' ? '' : e.how === 'stopped' ? ', nobody knows exactly how much' : `, cut short: ${e.how}`}`;
    if (e.type === 'result') return `After mixing: ${read(e.after)}. Before: ${read(e.before)}`;
    if (e.type === 'stopped') return `Stopped: ${e.why}`;
    if (e.type === 'by_hand') return `${label(e.output)} was run by hand`;
    if (e.type === 'restored') return 'Older data was restored. The amounts for 24 hours count as used up';
    return e.type === 'continued' ? 'You continued' : e.type;
  }
  function draw(all) {
    if (!host.contains(now)) {
      clear(host).append(...parts);
      all = true;
    }
    const at = document.activeElement, name = host.contains(at) && !previewBox.contains(at) ? at.getAttribute('aria-label') || at.textContent : null;
    live = [];
    clear(now).append(...[status(), d.plan ? planCard() : null].filter(Boolean));
    if (all) drawPreview();
    drawProbes();
    clear(logBox);
    if (d.plan || d.log.length) logBox.append(h('section.card.mt-lg', h('h2', 'What happened'), d.log.length ? h('ul.plain.auto-log.mt', d.log.map((e) => h('li', h('span.num.muted', dateTime(e.ts)), ` ${line(e)}`))) : h('p.muted.mt', 'Every dose, its result and every stop is listed here.')));
    if (name && !document.querySelector('.modal')) [...host.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || b.textContent) === name)?.focus({ preventScroll: true });
  }

  let soon = 0;
  const later = () => {
    soon ||= setTimeout(() => {
      soon = 0;
      if (document.querySelector('.modal')) return later(); // not under an open dialog
      refresh().catch(() => {});
    }, 500);
  };
  const poll = setInterval(() => document.visibilityState === 'visible' && !document.querySelector('.modal') && refresh().catch(() => {}), 15_000);
  try {
    [, batches] = await Promise.all([Promise.all(sheets), api.get(`${base}/batches`).then((r) => r.batches, () => [])]);
    await refresh();
  } catch (e) {
    clear(host).append(h('p.error', e.message));
  }
  return {
    refresh: later,
    onValues: () => live.forEach((f) => f()),
    destroy() {
      gone = true;
      clearInterval(poll);
      clearTimeout(soon);
      drawn.forEach((c) => c.destroy());
    },
  };
}
