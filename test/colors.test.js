// SPDX-License-Identifier: AGPL-3.0-or-later
// The owner's own colours: whatever is chosen, words stay readable, and dashboards, twins and the stop are left alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { ROOT } from '../tools/lib/hub.js';

const read = (file) => fs.readFileSync(path.join(ROOT, 'public', file), 'utf8');
const window = {};
vm.runInNewContext(read('js/colors.js'), { window });
const { DEFAULTS, KEYS, palette, contrast, mix } = window.egPalette;
const css = read('css/app.css');
const block = (start) => { const from = css.indexOf(start); assert.ok(from >= 0, start); return Object.fromEntries([...css.slice(from, css.indexOf('\n}', from)).matchAll(/^ {2}(--[\w-]+|color-scheme): ([^;]+);/gm)].map((m) => [m[1], m[2]])); };
const OWN_LOOK = { dark: ':root, .twin, .widgets, .hmi {', light: ":root[data-theme='light'], :root[data-theme='light'] :is(.twin, .widgets, .hmi) {" };
const TOKENS = { dark: block(OWN_LOOK.dark), light: { ...block(OWN_LOOK.dark), ...block(OWN_LOOK.light) } };

test('the default colours are the same in the script and in the style sheet', () => {
  for (const [theme, d] of Object.entries(DEFAULTS)) {
    const t = TOKENS[theme];
    assert.deepEqual([d.accent, d.accent, d.bg, d.card, d.text, d.good, d.amber, d.danger, d.stop, ...d.over],
      ['--accent', '--accent-fill', '--bg', '--card', '--text', '--good', '--amber', '--danger', '--stop', '--panel-2', '--panel-3', '--well', '--strip-back'].map((k) => t[k]), theme);
  }
});

test('nothing chosen changes nothing', () => {
  for (const theme of ['dark', 'light']) assert.deepEqual(Object.keys(palette(theme, {}).set), []);
});

test('dashboards and twins declare every colour that a choice can change', () => {
  for (const theme of ['dark', 'light']) {
    for (const token of Object.keys(palette(theme, { accent: '#123456', bg: '#223344', text: '#eeeeee', good: '#00ff00' }).set)) assert.ok(token in block(OWN_LOOK[theme]) || token === '--panel', `${theme}: ${token}`);
  }
});

test('the emergency stop itself keeps its red', () => {
  assert.ok(!('--stop' in palette('dark', { accent: '#0000ff', bg: '#d92d2d', card: '#d92d2d' }).set));
  assert.equal(palette('dark', { bg: '#aa2222' }).set['--stop-line'], '#ffffff', 'on red it gets an edge');
});

test('all words are readable, whatever is chosen', () => {
  const steps = ['00', '55', 'aa', 'ff'], some = steps.flatMap((r) => steps.flatMap((g) => steps.map((b) => `#${r}${g}${b}`)));
  some.push('#777777', '#808080', '#d92d2d', '#f5c542');
  const rgba = (v) => { const [r, g, b, a] = v.match(/[\d.]+/g).map(Number); return [`#${[r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('')}`, a]; };
  const look = (theme, chosen) => {
    const t = { ...TOKENS[theme], ...palette(theme, chosen).set }, grounds = ['--bg', '--card', '--panel', '--panel-2', '--panel-3', '--well', '--strip-back'].map((k) => t[k]);
    const on = (wash) => { const [c, a] = rgba(t[wash]); return grounds.map((g) => mix(g, c, a)); };
    const least = (word, list, min = 4.5) => { for (const g of list) assert.ok(contrast(t[word], g) >= min - 0.02, `${theme} ${JSON.stringify(chosen)}: ${word} ${t[word]} on ${g} is ${contrast(t[word], g).toFixed(2)}`); };
    least('--on-accent', [t['--accent-fill'], t['--accent-hover']]);
    const { bg, card, text } = chosen;
    if (chosen.accent || bg || card) { least('--accent', [...grounds, ...on('--hot-wash')]); least('--series', grounds, 3); }
    if (chosen.good || bg || card) { least('--good', grounds); least('--good-on-tint', on('--ok-wash')); }
    if (text || bg || card) for (const w of ['--text', '--text-2', '--muted', '--faint']) least(w, [...grounds, ...on('--warn-wash'), ...on('--bad-wash')]);
    if (bg || card) { least('--amber', [...grounds, ...on('--warn-wash')]); least('--danger', [...grounds, ...on('--bad-wash')]); }
    if (bg || card) assert.ok(contrast(t['--stop'], t['--bg']) >= 3 || contrast(t['--stop-line'], t['--bg']) >= 3, `${theme} ${bg}: the emergency stop stands out`);
  };
  for (const theme of ['dark', 'light']) {
    for (const color of some) for (const key of KEYS) look(theme, { [key]: color });
    for (const bg of some) for (const accent of ['#000000', '#ffffff', '#ff0000', '#0055ff']) look(theme, { bg, accent });
    // Other combinations at random, but always the same.
    let n = 7;
    const any = () => { n = (n * 48271) % 2147483647; return `#${(n % 0x1000000).toString(16).padStart(6, '0')}`; };
    for (let i = 0; i < 300; i++) look(theme, { accent: any(), bg: any(), card: any(), text: any(), good: any() });
  }
});

test('what is saved on the device is used only when it is a colour', () => {
  const start = (saved) => {
    const style = new Map(), stored = new Map([['eg-colors', saved]]);
    const root = { dataset: {}, style: { setProperty: (k, v) => style.set(k, v), removeProperty: (k) => style.delete(k) } };
    const w = { egPalette: window.egPalette, addEventListener() {}, dispatchEvent() {} };
    vm.runInNewContext(read('js/theme.js'), { window: w, document: { documentElement: root, querySelector: () => null }, matchMedia: () => ({ matches: false, addEventListener() {} }), Event: class {},
      localStorage: { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v) } });
    return { w, style, stored };
  };
  for (const saved of ['', 'null', '[]', '{', '7', '{"dark":7}', '{"dark":{"accent":"url(x)","bg":7,"stop":"#00ff00"}}']) assert.equal(start(saved).style.size, 0, saved);
  const { w, style, stored } = start('{"dark":{"accent":"#3b82f6"},"light":{"accent":"#aa00aa"}}');
  assert.equal(style.get('--accent-fill'), '#3b82f6');
  w.egTheme.set('light');
  assert.equal(style.get('--accent-fill'), '#aa00aa', 'the light look has its own');
  w.egColors.set({});
  assert.equal(style.size, 0, 'the default colours are back');
  assert.deepEqual(JSON.parse(stored.get('eg-colors')), { dark: { accent: '#3b82f6' }, light: {} });
});
