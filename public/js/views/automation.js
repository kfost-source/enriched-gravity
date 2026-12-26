// SPDX-License-Identifier: AGPL-3.0-or-later
// The Automation tab: schedules, rules and limits, their preview, and what is happening now.
// Loaded only when the tab is opened.
import { h, ago, blank, clear, icon, field, nameOf, select, toast, toggle, confirmDialog } from '../dom.js';
import { api } from '../api.js';
import { namesIn } from '../names.js';
import { amount, countdown, describe, describeLimits, duration, projectClock } from '../automation/words.js';
import { factsOf } from '../automation/facts.js';
import { limitsDialog, manualDialog, ruleDialog, scheduleDialog } from '../automation/forms.js';
import { drawPreview } from '../automation/preview.js';

const sheets = ['plants', 'automation'].filter((n) => ![...document.querySelectorAll('link')].some((l) => l.getAttribute('href') === `/css/${n}.css`)).map((n) => new Promise((done) => {
  document.head.append(h('link', { rel: 'stylesheet', href: '/css/' + n + '.css', on: { load: done, error: done } }));
}));

const isDosing = (c) => /^(ph|ec|orp|ms\/cm|[µμu]s\/cm)$/i.test(c.unit.trim()) || /^(ph|ec|orp)(_|$)|_(ph|ec|orp)$/.test(c.key);

export async function automationTab(body, getProject, values, onStopChange, press, machine, addOutput) {
  const project = getProject(), base = `/api/projects/${project.id}`;
  const channels = () => namesIn(getProject());
  const channel = (k) => channels().find((c) => c.key === k);
  const outputs = () => channels().filter((c) => c.kind === 'actuator');
  const host = body.appendChild(h('div', h('p.muted', 'Loading…')));
  const now = h('div'), list = h('div'), previewBox = h('div'), logBox = h('div');
  let a, batches = [], gone = false, got = 0, shown = null, timers = [], chips = [], whatIf = false;
  let set = {}, silent = '';

  const say = (e) => e.code !== 'cancelled' && toast(e.message, 'bad');
  async function run(what, body_, ok) {
    try {
      take(await api.post(`${base}/${what}`, body_));
      if (ok) toast(ok, 'ok');
    } catch (e) {
      say(e);
    }
  }
  function take(next) {
    if (gone) return;
    a = next;
    got = performance.now();
    draw();
  }
  async function refresh() {
    const next = await api.get(`${base}/automation`, { background: true });
    take(next);
  }
  /** The zone that times are meant in. Until there is anything that uses one, it is the zone of this device. */
  const zoneOf = () => (a.doc.programs.length || Object.keys(a.doc.limits).length ? a.doc.timeZone : Intl.DateTimeFormat().resolvedOptions().timeZone);
  /** Save a changed document. Throws, so that a dialog can show the reason. */
  async function save(patch, ok, suggested) {
    const zone = zoneOf();
    const was = a.enabled;
    try {
      take(await api.put(`${base}/automation`, { base: a.base, doc: { ...a.doc, timeZone: zone, ...patch }, ...suggested }));
    } catch (e) {
      if (e.code === 'automation_changed') await refresh();
      throw e;
    }
    toast(was && !a.enabled ? 'Saved. Automation is off until you preview it and switch it on again.' : (typeof ok === 'function' ? ok() : ok) || (patch.programs && !a.simulation ? 'Saved. It does not run on live hardware yet.' : 'Saved'), was && !a.enabled ? '' : 'ok');
  }
  const putProgram = (p) => save({ programs: a.doc.programs.some((x) => x.id === p.id) ? a.doc.programs.map((x) => (x.id === p.id ? p : x)) : [...a.doc.programs, p] });

  /* ---------- now ---------- */
  /** No outputs, and none before either: there is nothing to set up or to look back at. */
  const nothing = () => !a.broken && !a.stop && !outputs().length && !a.doc.programs.length && !a.log.length && !a.proposals.length;
  function status() {
    if (a.broken) {
      return h('section.card.estop-card', h('div.row.between.wrap', h('div.grow', h('h2', 'The saved automation settings cannot be read'), h('p.muted', 'The hub no longer knows your limits, so it has stopped this project. You can switch outputs off, but nothing can be started. The damaged settings are kept. A backup of the hub may still have good ones. Or start over with empty settings: you then set your limits again, and release the emergency stop when you are ready.')),
        h('button.btn', { type: 'button', on: { click: async () => { if (await confirmDialog('Start over?', 'The damaged limits, schedules and rules are deleted for good, and so is every safe value. The emergency stop stays on until you release it. Check the safe values under Limits before that.', 'Start over')) await run('automation/reset', {}, 'Settings are empty now. Set your limits before you release the stop.'); } } }, 'Start over')));
    }
    if (a.stop) {
      return h('section.card.estop-card', h('div.row.between.wrap', h('div.grow', h('h2', 'Emergency stop is on'), h('p.muted', 'Every output was told to go to its safe value, and nothing can be started. Check your system before you release it. Automation stays off afterwards.'), a.unsaved ? h('p.small.warn-text', 'The stop could not be saved, so a restart of the hub would forget it. Is the disk full? The hub keeps trying.') : null),
        h('button.btn', { type: 'button', on: { click: async () => { await run('stop/release', {}, 'Released. Nothing was started.'); onStopChange?.(); } } }, 'Release')));
    }
    if (nothing()) {
      return h('section.card', blank(machine ? { ic: 'bolt', title: 'The machine runs by itself', text: 'Its own controller decides when to mix, check and deliver. There is nothing to schedule here.', action: h('a.btn', { href: `#/p/${project.id}/dashboard` }, 'See what it is doing') }
        : { ic: 'bolt', title: 'Nothing to switch yet', text: 'Schedules, rules and limits are for outputs such as a pump or a fan, and this project has none. ' + (addOutput ? 'Add one here, or ask your AI to design them.' : 'Ask your AI to design them, or paste a design on the AI tab.'), action: h('div.row.wrap', { style: { 'justify-content': 'center' } }, addOutput ? h('button.btn.primary', { type: 'button', on: { click: addOutput } }, icon('plus', 14), 'Add output') : null, h('a.btn', { href: `#/p/${project.id}/ai` }, 'Go to the AI tab')) }));
    }
    const programs = a.doc.programs.filter((p) => p.on);
    const text = a.enabled ? 'Your schedules and rules are running, in Simulation.'
      : !a.simulation ? 'Schedules and rules only run in Simulation for now. Live hardware follows once the controller can enforce the limits by itself. The hub already applies limits and the emergency stop.'
        : !programs.length ? (a.doc.programs.length ? 'All of your schedules and rules are off. Look at each one, and switch on those you want.' : 'Add a schedule or a rule to begin. Nothing runs until you switch it on.')
          : !a.previewed ? 'Next: run a preview below to see what would happen. Then you can switch it on.'
            : 'The preview is done. You can switch it on.';
    const button = a.enabled
      ? h('button.btn', { type: 'button', on: { click: () => run('automation/off', {}, 'Automation is off') } }, 'Switch off')
      : h('button.btn.primary', { type: 'button', disabled: !a.simulation || !a.previewed || !programs.length, on: { click: () => run('automation/on', {}, 'Automation is on') } }, 'Switch on');
    return h('section.card', h('div.row.between.wrap', h('div.grow', h('div.row', h('h2', 'Automation'), h('span.chip', { class: a.enabled ? 'ok' : '' }, h('span.dot'), a.enabled ? 'On' : 'Off')),
      h('p.muted', text), a.simulation ? h('p.small.faint', 'Schedules and rules only run in Simulation for now. They do not switch live hardware yet. Limits and the emergency stop already do.') : null, a.unprotected.length && Object.keys(a.doc.limits).length ? h('p.small.warn-text', `Not confirmed by: ${a.unprotected.join(', ')}. These controllers may not enforce the hub's limits by themselves. The limits count there only while the hub is connected.`) : null, a.offReason && !a.enabled ? h('p.small.faint', `Last switched off: ${a.offReason}`) : null), button));
  }

  function outputRow(c) {
    const o = a.outputs[c.key], L = a.doc.limits[c.key], v = values[c.key];
    const why = h('span.muted');
    if (o.manualLeftMs !== null) {
      const tick = () => (why.textContent = `By hand, automatic again in ${countdown(o.manualLeftMs - (performance.now() - got))}`);
      tick();
      timers.push(tick);
    } else why.textContent = o.by === 'stop' ? 'Emergency stop' : o.by === 'limit' ? `Held back: ${o.reason}` : o.by === 'program' ? o.reason ? `Running a little longer, so that it does not switch too often` : `Set by “${o.name}”` : o.automatic ? o.reason ? `Waiting: ${o.reason}` : 'Waiting for its next turn' : o.refused ? `May not run: ${o.refused}` : 'Not automatic';
    const lines = describeLimits(L, c, channel);
    const chip = h('span.chip');
    const show = () => {
      const x = values[c.key];
      chip.classList.toggle('ok', x !== undefined && x !== o.safe);
      chip.textContent = x === undefined ? 'No reading' : amount(c, x);
    };
    show();
    chips.push(show);
    const ran = !L ? '' : a.simulation ? ` · Ran ${duration(o.todayMs / 1000)} today` : o.todayMs ? ` · Counted as on for ${duration(o.todayMs / 1000)} today` : '';
    return h('li.auto-out', h('div.grow', h('div.row.wrap', h('b', nameOf(c)), chip), h('div.small', why),
      h('div.small.faint', a.broken ? 'Limits unknown' : lines.length ? lines.join(' · ') : 'No limits', ran)),
    h('div.row.wrap', o.manualLeftMs !== null ? h('button.btn.sm', { type: 'button', 'aria-label': `${c.label}: back to automatic`, on: { click: () => run('automation/manual', { channel: c.key }, 'Automatic again') } }, 'Back to automatic')
      : o.automatic ? h('button.btn.sm', { type: 'button', 'aria-label': `${c.label}: set by hand`, on: { click: () => manualDialog({ output: c, current: v, save: async (value, minutes) => {
        const pressed = press();
        if (pressed.pressed === undefined && value !== o.safe) throw new Error('Not sent: still connecting to the hub. Try again in a moment.');
        const send = (more) => api.post(`${base}/automation/manual`, { channel: c.key, value, minutes, ...pressed, ...more });
        try {
          take(await send());
        } catch (e) {
          if (e.code !== 'over_day_amount') throw e;
          take(await (await import('../dosing/ask.js')).askAndSend(e, () => send({ ...press(), source: pressed.source, overDay: pressed.pressed })));
        }
      } }) } }, 'By hand') : null,
    a.broken ? null : h('button.btn.sm', { type: 'button', 'aria-label': `Limits for ${c.label}`, on: { click: () => limitsDialog({ output: c, limits: L, channels: channels(), zone: projectClock(zoneOf()).name, save: (next) => { const limits = { ...a.doc.limits, [c.key]: next }; if (!next) delete limits[c.key]; return save({ limits }, () => (a.unprotected.length ? `Limits saved in the hub. Not confirmed yet by: ${a.unprotected.join(', ')}` : 'Limits saved. They hold from now on.')); } }) } }, 'Limits')));
  }

  function programRow(p) {
    const fault = a.enabled && p.on ? a.faults[p.id] : null;
    const edit = () => (p.type === 'schedule' ? scheduleDialog : ruleDialog)({ program: p, outputs: outputs(), sensors: sensors(), limits: a.doc.limits, batches, save: putProgram });
    const usable = channel(p.output) && (p.type === 'schedule' || channel(p.sensor));
    // The switch means "include it". It is green only while it really runs.
    const idle = p.on && !a.enabled ? a.simulation ? 'Not running: automation is off.' : 'Not running: schedules and rules do not switch live hardware yet.' : null;
    return h('li.auto-out', { class: idle ? 'idle' : '' }, toggle(p.on, (on) => putProgram({ ...p, on }).catch((e) => { say(e); draw(); }), `${p.name} is on`),
      h('div.grow', h('b', p.name), h('div.small.muted', describe(p, channel, batches)), fault ? h('div.small.warn-text', `Not running: ${fault}`) : idle ? h('div.small.faint', idle) : null),
      h('div.row', usable ? h('button.btn.sm.ghost', { type: 'button', 'aria-label': `Edit ${p.name}`, on: { click: edit } }, icon('cog', 15)) : null,
        h('button.btn.sm.ghost', { type: 'button', 'aria-label': `Delete ${p.name}`, on: { click: async () => {
          if (await confirmDialog('Delete this?', `“${p.name}” will be removed.`, 'Delete')) await save({ programs: a.doc.programs.filter((x) => x.id !== p.id) }, 'Deleted').catch(say);
        } } }, icon('trash', 15))));
  }
  /** What an AI connection suggests. It is text from outside: shown as it is, and only the owner's "Save" makes a schedule of it. */
  function proposalRow(x) {
    const p = x.program, from = x.by.slice(3) || 'an AI connection', other = p.type === 'schedule' && x.zone !== zoneOf() ? `Its times were meant for the time zone ${x.zone.replaceAll('_', ' ')}. Once saved, they count in ${zoneOf().replaceAll('_', ' ')}.` : null;
    const about = () => h('div', h('p.muted', `Suggested by ${from}. Check every value before you save it. Only its reason is in quotes:`), h('p.small.faint', `“${x.reason}”`), other ? h('p.warn-text.mt', other) : null);
    // What the dialog shows is what counts: the hub refuses it if its output or sensor was changed meanwhile.
    const check = () => {
      const { channelDefs } = getProject();
      (p.type === 'schedule' ? scheduleDialog : ruleDialog)({ program: p, outputs: outputs(), sensors: sensors(), limits: a.doc.limits, batches, zone: projectClock(zoneOf()).name, about: about(), save: (made) => save({ programs: [...a.doc.programs, made] }, 'Saved. Run a preview before you switch it on.', { proposal: { id: x.id, shown: factsOf(channelDefs, made) } }) });
    };
    const usable = !x.problem && outputs().some((c) => c.key === p.output) && (p.type === 'schedule' || sensors().some((c) => c.key === p.sensor));
    return h('li.auto-out', h('div.grow', h('div.row.wrap', h('b', p.name), h('span.chip', `From ${from}`), h('span.small.faint', ago(x.created))), x.ended ? h('div.small.warn-text', 'This connection was removed since, or may not design any more.') : null, x.problem ? null : h('div.small.muted', describe(p, channel, batches)), h('div.small.faint', `Its reason: “${x.reason}”`), other ? h('div.small.warn-text', other) : null, usable ? null : h('div.small.warn-text', `It does not fit this project any more.${x.problem ? ` ${x.problem}` : ''}`)),
      h('div.row.wrap', usable ? h('button.btn.sm', { type: 'button', 'aria-label': `Check ${p.name}`, on: { click: check } }, 'Check') : null,
        h('button.btn.sm.ghost', { type: 'button', 'aria-label': `Dismiss ${p.name}`, on: { click: async () => {
          try {
            take(await api.del(`${base}/automation/proposals/${x.id}`));
            toast('Dismissed', 'ok');
          } catch (e) {
            say(e);
          }
        } } }, 'Dismiss')));
  }
  const suggestions = () => (a.proposals.length ? h('section.card.mt-lg', h('h2', 'Suggestions'), h('p.muted', 'An AI connection suggests these. None of them runs. Check one and save it to make it yours, or dismiss it.'), h('ul.plain.mt', a.proposals.map(proposalRow))) : null);
  const sensors = () => channels().filter((c) => c.kind === 'sensor' && !isDosing(c));

  /* ---------- preview ---------- */
  function drawPreviewCard() {
    const watched = channels().filter((c) => a.doc.sensors[c.key]);
    const result = h('div.mt');
    const button = h('button.btn', { type: 'button', class: a.previewed ? '' : 'primary', disabled: !a.doc.programs.some((p) => p.on), on: { click: async () => {
      button.disabled = true;
      button.textContent = 'Simulating…';
      try {
        const start = Object.fromEntries(Object.entries(set).filter(([, v]) => v !== ''));
        const r = await api.post(`${base}/automation/preview`, { set: Object.fromEntries(Object.entries(start).map(([k, v]) => [k, Number(v)])), silent: silent || null });
        shown = { r: r.preview, print: a.base };
        previewFor = null; // draw it even if the same settings were previewed before
        take(r.automation);
        previewBox.querySelector('button')?.focus();
      } catch (e) {
        say(e);
        drawPreviewCard();
      }
    } } }, icon('play', 15), 'Run a preview');
    clear(previewBox).append(h('section.card.mt-lg', h('h2', 'Preview'),
      h('p.muted', 'Plays a day of these settings against the simulator, or a week if a schedule skips days. It is a rehearsal with simple physics, not a forecast for your system.'),
      watched.length ? h('details', { open: whatIf, on: { toggle: (e) => (whatIf = e.currentTarget.open) } }, h('summary', 'What if…'), h('div.form-grid.mt',
        watched.filter((c) => c.type !== 'boolean').map((c) => field(`${c.label} starts at${c.unit ? ` (${c.unit})` : ''}`, h('input.input', { type: 'number', step: 'any', min: c.min, max: c.max, value: set[c.key] ?? '', placeholder: 'As it is now', on: { input: (e) => (set[c.key] = e.target.value) } }))),
        field('A sensor stops working half way', select([['', 'None'], ...watched.map((c) => [c.key, c.label])], silent, (v) => (silent = v))))) : null,
      h('div.mt', button), result));
    drawn?.destroy();
    drawn = null;
    if (shown?.print === a.base) drawn = drawPreview(result, shown.r, { channel, programs: a.doc.programs, timeZone: a.doc.timeZone });
    previewFor = a.base + a.previewed;
  }
  let drawn = null, previewFor = null;

  /* ---------- page ---------- */
  function draw() {
    if (!host.contains(now)) clear(host).append(now, list, previewBox, logBox);
    const at = document.activeElement, label = host.contains(at) && !previewBox.contains(at) ? at.getAttribute('aria-label') || at.textContent : null;
    timers = [];
    chips = [];
    if (nothing()) {
      clear(now).append(status());
      for (const box of [list, previewBox, logBox]) clear(box);
      previewFor = null;
      return;
    }
    clear(now).append(status(), ...[suggestions()].filter(Boolean), outputs().length ? h('section.card.mt-lg', h('h2', 'Outputs'), h('ul.plain.mt', outputs().map(outputRow))) : h('div.card.mt-lg', h('p.muted', 'This project has no outputs yet.')));
    const add = (dialog, extra) => dialog({ outputs: outputs(), limits: a.doc.limits, batches, zone: projectClock(zoneOf()).name, save: putProgram, ...extra });
    clear(list).append(h('section.card.mt-lg', h('div.row.between.wrap', h('h2', 'Schedules and rules'),
      outputs().length && !a.broken ? h('div.row.wrap', h('button.btn.sm', { type: 'button', on: { click: () => add(scheduleDialog) } }, icon('plus', 14), 'Schedule'),
        sensors().length ? h('button.btn.sm', { type: 'button', on: { click: () => add(ruleDialog, { sensors: sensors() }) } }, icon('plus', 14), 'Rule') : null) : null),
    !a.simulation ? h('p.small.warn-text.mt', 'These do not switch live hardware yet. You can prepare them here and try them in Simulation, which shows made-up values instead of your real ones.') : null,
    a.doc.programs.length ? h('ul.plain.mt', a.doc.programs.map(programRow)) : h('p.muted.mt', 'A schedule switches something by the clock. A rule follows a sensor.'),
    a.doc.programs.length ? h('p.small.faint.mt', `Times are in the time zone ${a.doc.timeZone.replaceAll('_', ' ')}.`) : null));
    if (previewFor !== a.base + a.previewed) drawPreviewCard();
    const zone = projectClock(zoneOf(), a.log.length ? a.log.map((x) => x.ts) : undefined);
    clear(logBox).append(h('section.card.mt-lg', h('h2', 'What happened'), a.log.length && zone.name ? h('p.small.faint', `Times are in the time zone of the project, ${zone.name}.`) : null, a.log.length ? h('ul.plain.auto-log.mt', a.log.map((x) => {
      const c = channel(x.output);
      return h('li', h('span.num.muted', zone.long(x.ts)), ` ${c?.label ?? x.output}: ${c ? amount(c, x.value) : x.value}`, h('span.muted', ` (${{ program: x.reason, limit: `limit: ${x.reason}`, stop: 'emergency stop', manual: 'by hand', idle: x.reason || 'nothing asks for it' }[x.cause] ?? x.cause})`));
    })) : h('p.muted.mt', 'Every switch made by a schedule, a rule or a limit is listed here.')));
    const canDose = !getProject().dosing && channels().some((c) => c.kind === 'sensor' && /(^|_)ph($|_)/i.test(c.key)) && channels().some((c) => c.kind === 'actuator' && c.type === 'boolean');
    if (canDose) logBox.append(h('p.small.muted.mt', 'Small pumps that keep pH and EC in range have a page of their own: ', h('a.in-text', { href: `#/p/${project.id}/dosing` }, 'Dosing'), '.'));
    if (label && !document.querySelector('.modal')) [...host.querySelectorAll('button, a')].find((e) => (e.getAttribute('aria-label') || e.textContent) === label)?.focus({ preventScroll: true });
  }

  const beat = setInterval(() => timers.forEach((t) => t()), 1000);
  // Running times move without an event.
  const poll = setInterval(() => document.visibilityState === 'visible' && !document.querySelector('.modal') && refresh().catch(() => {}), 15_000);
  let soon = 0, asked = -Infinity;
  const later = () => {
    // At most once a second, however many events arrive, and not under an open dialog.
    soon ||= setTimeout(() => {
      soon = 0;
      if (document.querySelector('.modal')) return later();
      asked = performance.now();
      refresh().catch(() => {});
    }, Math.max(150, 1000 - (performance.now() - asked)));
  };
  try {
    [, batches] = await Promise.all([Promise.all(sheets), api.get(`${base}/batches`).then((r) => r.batches, () => [])]);
    await refresh();
  } catch (e) {
    clear(host).append(h('p.error', e.message));
  }
  return {
    refresh: later,
    onValues: () => chips.forEach((f) => f()),
    destroy() {
      gone = true;
      clearInterval(beat);
      clearInterval(poll);
      clearTimeout(soon);
      drawn?.destroy();
    },
  };
}
