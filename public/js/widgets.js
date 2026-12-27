// SPDX-License-Identifier: AGPL-3.0-or-later
// Dashboard widgets: one card per channel. Sensors show a value with a trend;
// actuators add a control that sends a bounded command to the hub.
import { h, s, icon, toggle, shownAs, withUnit, ago, hubNow } from './dom.js';
import { sparkline } from './chart.js';

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const STALE_MS = 20_000;
/** The value that switches an output off, unless the owner set another safe value: the one closest to 0, as in server/limits.js. The hub accepts it always, however late and for either source. */
export const safeValue = (ch) => (ch.type === 'boolean' ? 0 : Math.min(ch.max, Math.max(ch.min, 0)));

/** What an "off" did while the hub cannot read which value is safe. */
export const OWN_SAFE = 'Each controller used its own safe value, which may not be off.';

function gauge(ch) {
  // 240° arc, r = 40, centred at (50, 50).
  const R = 40, START = 150, SWEEP = 240;
  const pt = (deg) => [50 + R * Math.cos((deg * Math.PI) / 180), 50 + R * Math.sin((deg * Math.PI) / 180)];
  const arc = (f) => {
    const [x0, y0] = pt(START), [x1, y1] = pt(START + SWEEP * f);
    return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${R} ${R} 0 ${SWEEP * f > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
  };
  const fg = s('path', { class: 'fg' });
  const el = s('svg', { class: 'gauge', viewBox: '0 0 100 84', width: 104, height: 87, 'aria-hidden': 'true' }, s('path', { d: arc(1) }), fg);
  return { el, set: (v) => fg.setAttribute('d', arc(clamp((v - ch.min) / (ch.max - ch.min), 0.001, 1))) };
}

/** How an on/off sensor calls this state, inside a sentence. */
export const stateName = (ch, v) => (ch.labels?.[v] ? `“${ch.labels[v]}”` : v ? 'on' : 'off');
/** A length of time in words. */
export const span = (sec) => (sec % 3600 === 0 ? `${sec / 3600} hour${sec === 3600 ? '' : 's'}` : sec % 60 === 0 ? `${sec / 60} minute${sec === 60 ? '' : 's'}` : `${sec} seconds`);

/** The states an on/off sensor warns in, 0 and 1: the same rule as `warnStates` in server/schema.js. */
export function warnsIn({ warnLow: lo, warnHigh: hi }) {
  const both = lo !== undefined && hi !== undefined;
  return [(both ? lo > 0 : lo !== undefined) && 0, (both ? hi < 1 : hi !== undefined) && 1].filter((v) => v !== false);
}

/** The range a sensor should stay in, in words. */
function limitText(ch) {
  const { warnLow: lo, warnHigh: hi, unit = '' } = ch;
  if (ch.type === 'boolean') {
    const states = warnsIn(ch).map((v) => stateName(ch, v));
    return states.length ? `Warns when it is ${states.join(' or ')}${ch.warnAfterSec ? ` for ${span(ch.warnAfterSec)}` : ''}` : '';
  }
  if (lo !== undefined && hi !== undefined) return `Should stay between ${lo} and ${hi} ${unit}`.trim();
  if (lo !== undefined) return `Should stay above ${lo} ${unit}`.trim();
  if (hi !== undefined) return `Should stay below ${hi} ${unit}`.trim();
  return '';
}

/**
 * @param ch       channel definition
 * @param to       { press, command, losses, off }: press() is taken at the moment of the click, and
 *                 command(key, value, press) => Promise<{status, elsewhere}> sends it (actuators only);
 *                 moved() is true for a moment after something came or went above, when only "off" is sent;
 *                 losses() is how often the connection was lost, so that a press never waits across that;
 *                 off() is the safe value the owner set; safeUnknown() tells that the hub cannot read it,
 *                 and every controller uses its own; edit(ch) opens the form to change it, where that is possible
 * @param onOpen   opens the full chart (number sensors only)
 * @param saved    the value is a saved copy, so it is old however recent it looks
 */
export function createWidget(ch, to, onOpen, saved = false) {
  const valueEl = h('span', '–'), unit = h('small', ch.type === 'boolean' ? '' : ch.unit);
  const state = h('div.state'), age = h('div.state.age'), why = h('p.small.muted.why.hidden'); // age: of an output, so that a value nobody has confirmed lately never looks certain
  const dot = h('span.dot', { role: 'img', 'aria-label': 'No reading yet', style: { color: 'var(--faint)' } });
  const gear = to.edit ? h('button.btn.sm.ghost.gear', { type: 'button', 'data-edit': ch.key, 'aria-label': `Change ${ch.label}`, 'data-tip': 'Change or remove', on: { click: () => to.edit(ch) } }, icon('cog', 14)) : null;
  const card = h('div.card.flat.widget.stale', { class: `${ch.kind}${ch.labels ? ' words' : ''}`, 'data-key': ch.key }, h('div.head', h('div', h('span', { title: `${ch.name ?? ch.label} (key: ${ch.key})` }, ch.name ?? ch.label), ch.from ? h('span.from', ch.from) : null), dot, gear));
  let last = null, lastT = 0, stale = null, spark = null, viz = null, level = null, control = null, apply = null, off = null, target = null, pendingUntil = 0;
  let refused = false; // the text says what became of the last press, and stays until the next one
  const noted = new Set(); // the commands that the hub sent news about since the last press

  if (ch.kind === 'sensor') {
    if (ch.widget === 'gauge' && ch.type === 'number') {
      viz = gauge(ch);
      card.append(h('div.body', viz.el, h('div.val', valueEl, unit)));
    } else if (ch.widget === 'level' && ch.type === 'number') {
      level = h('i');
      card.append(h('div.body', h('div.levelbar', level), h('div.val', valueEl, unit)));
    } else card.append(h('div.val', valueEl, unit));
    card.append(state, age);
    if (ch.type === 'number' && !ch.labels && onOpen) {
      spark = sparkline(ch, () => onOpen(ch));
      card.append(spark.el);
    }
  } else {
    // One at a time, so that presses arrive in the order they were made. While one is on its way only
    // the newest press waits, with its own time. "Off" never waits.
    let newest = 0, onItsWay = Promise.resolve();
    const say = (text) => { refused = true; state.textContent = text; };
    const send = async (value) => {
      const press = to.press(), turn = ++newest, before = to.losses();
      if (value !== offNow()) {
        if (to.moved?.()) { // meant for what was here before
          say('Not sent: the page has just moved. Press again if you meant this one.');
          return putBack();
        }
        if (press.pressed === undefined) {
          say('Not sent: still connecting to the hub. Try again in a moment.');
          return putBack();
        }
        state.textContent = 'Sending…';
        pendingUntil = Date.now() + 12_000;
        await onItsWay;
        if (turn !== newest) return; // a newer press replaced it
        if (to.losses() !== before) {
          say('Not sent: the connection to the hub was lost.');
          return putBack();
        }
      }
      const sent = deliver(value, press, turn);
      onItsWay = Promise.all([onItsWay, sent]);
      return sent;
    };
    const deliver = async (value, press, turn) => {
      refused = false;
      noted.clear();
      state.textContent = 'Sending…';
      pendingUntil = Date.now() + 4000;
      try {
        const r = await to.command(ch.key, value, press);
        if (turn !== newest) return;
        if (r.id && noted.has(r.id) && !r.elsewhere) return; // what became of it was faster than this answer
        state.textContent = r.elsewhere ? `This went to the ${r.elsewhere}, because the project was switched. Check the current values.` : r.status === 'acked' ? (value === offNow() && to.safeUnknown?.() ? OWN_SAFE : 'Applied') : 'Sent, waiting for the controller…';
      } catch (e) {
        if (turn !== newest) return;
        // Without an answer nobody can tell, so do not claim either.
        say(e.code === 'offline' ? 'No answer from the hub. This may or may not have been applied.' : `Not sent: ${e.message}`);
        putBack();
      }
    };
    if (ch.type === 'boolean') {
      control = toggle(false, (on, btn) => { btn.setAttribute('aria-checked', String(on)); send(on ? 1 : 0); }, ch.label);
      card.append(h('div.body', control, h('div.val', valueEl)));
    } else {
      const range = h('input.range.plain', { type: 'range', min: ch.min, max: ch.max, step: ch.step, 'aria-label': ch.label });
      apply = h('button.btn.sm.primary', { type: 'button', disabled: true, on: { click: () => { choose(); send(Number(range.value)); } } }, 'Apply');
      target = h('span.num.small.muted');
      range.addEventListener('input', () => { target.textContent = `Set to ${withUnit(ch, Number(range.value))}`; apply.disabled = false; pendingUntil = Date.now() + 15000; });
      // The slider moves in steps, which may miss the safe value, so this sends exactly that.
      off = h('button.btn.sm', { type: 'button', 'data-off': true, on: { click: () => { const v = offNow(); choose(); range.value = v; send(v); } } });
      control = range;
      card.append(h('div.val', valueEl, unit), range, h('div.row.between.wrap', off, h('div.row', target, apply)));
      nameOff();
    }
    card.append(state, age, why);
  }

  function offNow() { return to.off?.() ?? safeValue(ch); }
  /** Drop a setting that was being chosen but not applied. */
  function choose() {
    apply.disabled = true;
    target.textContent = '';
  }
  /** Say what the button does. The owner can set another safe value while the page is open. */
  function nameOff() {
    const v = offNow(), unknown = !!to.safeUnknown?.(), text = unknown ? 'Set to safe value' : v === 0 ? 'Off' : `Set to ${v}${ch.unit ? ` ${ch.unit}` : ''}`;
    if (off.textContent === text) return;
    off.textContent = text;
    off.setAttribute('aria-label', `${ch.label}: ${text}`);
    off.setAttribute('data-tip', unknown ? 'The hub cannot read its settings, so each controller uses its own safe value. That may not be off.' : v === 0 ? 'Switches this output off now.' : 'Sets this output to its safe value now, the same as an emergency stop does.');
  }
  /** A command that never took effect must not leave the control looking as if it had. */
  function putBack() {
    if (ch.type !== 'boolean' && !apply.disabled) return; // a new setting is already being chosen
    pendingUntil = 0;
    if (last !== null) show(last);
    else if (ch.type === 'boolean') control.setAttribute('aria-checked', 'false');
  }
  function show(v) {
    const [text, its] = shownAs(ch, v);
    valueEl.textContent = text;
    if (unit.textContent !== its) unit.textContent = its;
    viz?.set(v);
    if (level) level.style.setProperty('height', `${clamp(((v - ch.min) / (ch.max - ch.min)) * 100, 0, 100)}%`);
    // Do not fight the owner's hand while they are adjusting a control.
    if (control && Date.now() > pendingUntil) {
      if (ch.type === 'boolean') control.setAttribute('aria-checked', String(!!v));
      else control.value = v;
    }
    const low = ch.warnLow !== undefined && v < ch.warnLow, warn = ch.kind === 'sensor' && ch.type === 'boolean' ? warnsIn(ch).includes(v ? 1 : 0) : low || (ch.warnHigh !== undefined && v > ch.warnHigh);
    card.classList.toggle('warn', warn);
    if (ch.kind === 'sensor' && !stale) state.textContent = warn && ch.type === 'number' ? (low ? `Too low: under ${ch.warnLow} ${ch.unit}` : `Too high: over ${ch.warnHigh} ${ch.unit}`) : limitText(ch);
  }
  /** Values that have stopped arriving are greyed out, and say how old they are. */
  function freshness(now) {
    if (off) nameOff();
    const old = saved || !lastT || now - lastT > Math.max(STALE_MS, to.quiet?.() || 0);
    if (old && (saved || ch.kind === 'sensor')) state.textContent = lastT ? `Last reading ${ago(lastT)}` : last === null ? 'No reading yet' : 'Not known how old this is';
    if (!saved && ch.kind !== 'sensor') age.textContent = !old ? '' : lastT ? `Last confirmed ${ago(lastT)}` : 'Not confirmed yet';
    // A device that seldom speaks is not silent, but nobody should take its reading for one from now.
    if (ch.kind === 'sensor') age.textContent = !old && now - lastT >= 300_000 ? ago(lastT) : '';
    if (old === stale) return;
    stale = old;
    card.classList.toggle('stale', old);
    dot.style.setProperty('color', old ? 'var(--faint)' : 'var(--good)');
    dot.setAttribute('aria-label', old ? 'No recent reading' : to.sim?.() ? 'Made-up values' : 'Receiving readings');
  }

  freshness(hubNow());
  return {
    el: card,
    key: ch.key,
    update(v, t) {
      last = v;
      lastT = t;
      freshness(hubNow());
      show(v);
      if (stale) freshness(hubNow());
      if (t) spark?.add(t, v);
      else spark?.timeless();
    },
    history(points) {
      spark?.history(points);
    },
    /** Called on a timer. */
    tick: freshness,
    /** @param id the command that this is about */
    note(text, failed, id) {
      if (ch.kind !== 'actuator') return;
      noted.add(id);
      if (!text && refused) return; // an older setting was replaced, which is no news
      refused = !!failed;
      state.textContent = text;
      if (failed) putBack();
    },
    /** Why an output is as it is, when that is not the owner's doing. */
    why(text = '') {
      why.textContent = text;
      why.classList.toggle('hidden', !text);
    },
    /** While the hub is out of reach a control cannot be used, and a setting not yet applied is dropped. */
    lock(on) {
      if (!control || control.disabled === on) return;
      control.disabled = on;
      if (off) off.disabled = on;
      if (on && apply) choose();
      if (on) putBack();
      if (!saved && !refused) state.textContent = on ? 'Not connected to the hub' : '';
    },
    get time() { return lastT; },
    /** Why somebody should look at this sensor: it warns, or its readings have stopped. Null if there is no reason. */
    needs() {
      if (ch.kind !== 'sensor' || saved || !lastT) return null; // nobody knows how old it is: that is no news
      const warns = card.classList.contains('warn');
      if (!stale && !warns) return null;
      return { name: ch.label, silent: stale, value: shownAs(ch, last).filter(Boolean).join(' '), why: stale ? `Last reading ${ago(lastT)}` : ch.type === 'boolean' ? '' : state.textContent };
    },
  };
}
