// SPDX-License-Identifier: AGPL-3.0-or-later
// Choosing the colours of the app, as a part of the Appearance card. js/colors.js works out the rest from them.
import { h, icon } from '../dom.js';

const ROWS = [
  ['accent', 'Accent', 'Buttons, checkmarks, links and what is chosen'],
  ['good', 'On and good', 'Switches that are on, and what works as it should'],
  ['bg', 'Background', 'Behind everything'],
  ['card', 'Cards and menu', 'The areas that hold text and buttons'],
  ['text', 'Text', 'Quieter text follows it'],
];

/** "F80", "#ff8800" and the like as "#ff8800"; anything else is null. */
export function readHex(text) {
  const [, hex] = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/.exec(text.trim().toLowerCase()) || [];
  return hex ? `#${hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex}` : null;
}

/** 'alarm' for a red, 'warning' for a yellow, or null. Grays are neither. */
export function looksLike(color) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16)), most = Math.max(r, g, b), range = most - Math.min(r, g, b);
  if (most < 90 || range < most * 0.45) return null;
  const hue = (60 * (most === r ? (g - b) / range : most === g ? 2 + (b - r) / range : 4 + (r - g) / range) + 360) % 360;
  if (hue < 12 || hue > 345) return 'alarm';
  return hue > 38 && hue < 62 ? 'warning' : null;
}

export function colorChoices() {
  const { contrast, DEFAULTS } = window.egPalette;
  const choose = (key, color) => {
    const { theme, chosen } = window.egColors.get();
    if (color && color !== DEFAULTS[theme][key]) chosen[key] = color;
    else delete chosen[key];
    window.egColors.set(chosen);
  };
  const which = h('p.muted.small');
  const rows = ROWS.map(([key, name, text]) => {
    const pick = h('input.swatch', { type: 'color', 'aria-label': name, 'data-color': key, on: { input: () => choose(key, pick.value) } });
    const code = h('input.input.hex', { type: 'text', 'aria-label': `${name}, as a code`, spellcheck: 'false', autocomplete: 'off', maxlength: 7, on: {
      change: () => { const color = readHex(code.value); if (color) choose(key, color); else { draw(); note.textContent = 'A color code has 6 characters, such as #3b82f6. Nothing was changed.'; } },
    } });
    const back = h('button.btn.sm.ghost', { type: 'button', 'aria-label': `${name}: back to the default color`, on: { click: () => { choose(key, null); pick.focus(); } } }, 'Default');
    const note = h('p.small.color-note', { role: 'status' });
    return { key, pick, code, back, note, el: h('div.color-row', pick, h('div.grow', h('b', name), h('p.muted.small', text)), code, back, note) };
  });
  const all = h('button.btn.sm', { type: 'button', on: { click: () => { window.egColors.set({}); rows[0].pick.focus(); } } }, icon('refresh', 14), 'All default colors');
  const look = h('div.color-look', { 'aria-hidden': 'true', inert: true },
    h('span.btn.primary', 'Button'), h('span.check', h('input', { type: 'checkbox', checked: true, tabindex: -1 }), 'Chosen'), h('a', 'Link'),
    h('span.chip.ok', h('span.dot'), 'On'), h('span.chip.warn', 'Warning'), h('span.chip.bad', 'Alarm'));

  function draw() {
    if (!el.isConnected && el.dataset.seen) return window.removeEventListener('eg:theme', draw);
    el.dataset.seen = '1';
    const { theme, chosen, shown } = window.egColors.get();
    which.textContent = `These are the colors of the ${theme} look. The ${theme === 'dark' ? 'light' : 'dark'} look has its own.`;
    for (const { key, pick, code, back, note } of rows) {
      const color = chosen[key] ?? DEFAULTS[theme][key];
      if (pick.value !== color) pick.value = color;
      code.value = color;
      back.classList.toggle('unused', !chosen[key]);
      const like = chosen[key] && ['accent', 'good'].includes(key) && looksLike(color);
      const said = like ? `This is close to the color of ${like === 'alarm' ? 'alarms' : 'warnings'}, so those stand out less.`
        : contrast(color, shown[key]) > 1.08 ? `Shown ${contrast(shown[key], '#000000') > contrast(color, '#000000') ? 'lighter' : 'darker'} than you chose, so that all text stays readable.` : '';
      if (note.textContent !== said) note.textContent = said;
    }
    all.classList.toggle('hidden', !Object.keys(chosen).length);
  }
  const el = h('div.colors', h('h3', 'Your own colors'), which, h('div.color-rows', rows.map((r) => r.el)), look, all,
    h('p.muted.small', 'Dashboards and the twin keep their own colors. Warnings, alarms and the emergency stop stay yellow and red.'));
  draw();
  window.addEventListener('eg:theme', draw);
  return el;
}
