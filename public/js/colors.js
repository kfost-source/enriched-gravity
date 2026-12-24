// SPDX-License-Identifier: AGPL-3.0-or-later
// The owner's own colours, chosen on the Settings page. From a few chosen colours this works out every token at the
// top of css/app.css that hangs on them, and keeps all words readable, whatever is chosen. Dashboards, twins,
// warnings, alarms and the emergency stop have colours that nobody can choose. A classic script, because
// js/theme.js needs it before the first paint.
(() => {
  /** The same values as in css/app.css; test/colors.test.js compares them. */
  const DEFAULTS = {
    dark: { accent: '#ff8a4c', bg: '#111111', card: '#171717', text: '#ffffff', good: '#4ecca3', amber: '#f5c542', danger: '#ff6161', stop: '#d92d2d',
      over: ['#1f1f1f', '#262626', '#121212', '#1c1c1c'] },
    light: { accent: '#b84a10', bg: '#f4f4f5', card: '#ffffff', text: '#17171a', good: '#0d7a57', amber: '#7d5c00', danger: '#bf2626', stop: '#c92525',
      over: ['#ffffff', '#ececee', '#f7f7f8', '#e2e2e6'] },
  };
  const KEYS = ['accent', 'bg', 'card', 'text', 'good'];
  const WHITE = '#ffffff', BLACK = '#000000';
  const WORDS = 4.5, LINES = 3, ROOM = 9; // contrast: of words, of lines, and what a ground leaves for the words on it

  const parts = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
  const mix = (a, b, share) => {
    const x = parseInt(a.slice(1), 16), y = parseInt(b.slice(1), 16);
    let n = 0;
    for (const at of [16, 8, 0]) { const v = (x >> at) & 255; n |= Math.round(v + (((y >> at) & 255) - v) * share) << at; }
    return `#${n.toString(16).padStart(6, '0')}`;
  };
  const clear = (c, share) => `rgba(${parts(c).join(', ')}, ${share})`;
  const LINEAR = Array.from({ length: 256 }, (_, v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  const light = (c) => { const n = parseInt(c.slice(1), 16); return 0.2126 * LINEAR[n >> 16] + 0.7152 * LINEAR[(n >> 8) & 255] + 0.0722 * LINEAR[n & 255]; };
  const contrast = (a, b) => { const [x, y] = [light(a), light(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const better = (c) => (contrast(c, WHITE) >= contrast(c, BLACK) ? WHITE : BLACK);
  /** `c`, or the nearest shade of it on the way to `end` that stands out enough from all that `grounds` names for it. */
  const until = (c, end, grounds, least) => {
    for (let i = 0; i < 50; i++) {
      const now = mix(c, end, i / 50);
      if (grounds(now).every((g) => contrast(now, g) >= least)) return now;
    }
    return end;
  };

  /** `chosen` holds only what the owner chose. Returns the tokens to set, and the colours as they are really shown. */
  function palette(theme, chosen) {
    const base = DEFAULTS[theme], want = { ...base, ...chosen }, set = {}, shown = { ...want };
    const ground = !!(chosen.bg || chosen.card);
    const ink = ground ? better(want.bg) : theme === 'dark' ? WHITE : BLACK; // the end of the scale that words are on
    let grounds = [base.bg, base.card, ...base.over];
    if (ground) {
      const away = ink === WHITE ? BLACK : WHITE;
      const bg = shown.bg = until(want.bg, away, () => [ink], ROOM), card = shown.card = until(want.card, away, () => [ink], ROOM);
      const over = [mix(card, ink, 0.035), mix(card, ink, 0.07), mix(card, bg, 0.5), mix(bg, ink, 0.05)];
      grounds = [bg, card, ...over];
      Object.assign(set, {
        '--bg': bg, '--panel': card, '--card': card, '--glass': card, '--panel-2': over[0], '--panel-3': over[1], '--well': over[2], '--strip-back': over[3],
        '--line': mix(card, ink, 0.08), '--line-2': mix(card, ink, 0.17), '--line-3': mix(card, ink, 0.32), '--aqua-line': mix(card, ink, 0.17),
        '--aqua-wash': clear(ink, 0.04), '--shine': clear(ink, 0.05), '--thumb': ink,
        '--stop-line': contrast(base.stop, bg) >= LINES ? base.stop : ink,
        'color-scheme': ink === WHITE ? 'dark' : 'light',
      });
    }
    /** Readable on every ground, also under a tint of the colour itself, as in a chip. */
    const words = (c, share) => until(c, ink, (now) => [...grounds, ...grounds.map((g) => mix(g, now, share))], WORDS);
    const amber = ground ? words(want.amber, 0.13) : want.amber, danger = ground ? words(want.danger, 0.1) : want.danger;
    const good = ground || chosen.good ? words(want.good, 0.1) : want.good, accent = ground || chosen.accent ? words(want.accent, 0.12) : want.accent;
    const tinted = (...tints) => [...grounds, ...tints.flatMap(([t, share]) => grounds.map((g) => mix(g, t, share)))];
    if (ground) {
      Object.assign(set, {
        '--amber': amber, '--warn-wash': clear(amber, 0.1), '--warn-line': clear(amber, 0.5),
        '--danger': danger, '--bad-wash': clear(danger, 0.1), '--bad-line': clear(danger, 0.45),
      });
    }
    if (ground || chosen.accent) {
      const fill = want.accent, on = better(fill), alarms = tinted([amber, 0.13], [danger, 0.1]);
      Object.assign(set, {
        '--accent-fill': fill, '--on-accent': on, '--accent-hover': mix(fill, on === WHITE ? BLACK : WHITE, 0.16),
        '--accent': accent, '--accent-dim': accent, '--series': until(fill, ink, () => grounds, LINES),
        '--hot-wash': clear(accent, 0.12), '--hot-line': clear(accent, 0.45), '--focus': clear(accent, 0.22),
        '--link-on-tint': until(accent, ink, () => alarms, WORDS),
      });
    }
    if (ground || chosen.good) {
      shown.good = good;
      Object.assign(set, { '--good': good, '--good-on-tint': good, '--ok-wash': clear(good, 0.1), '--ok-line': clear(good, 0.35) });
    }
    if (ground || chosen.text) {
      const under = tinted([accent, 0.12], [amber, 0.13], [danger, 0.1], [good, 0.1]), read = (c) => until(c, ink, () => under, WORDS);
      const text = shown.text = read(want.text), quiet = (share) => read(mix(text, shown.bg, share));
      Object.assign(set, { '--text': text, '--text-2': quiet(0.16), '--muted': quiet(0.35), '--faint': quiet(0.45) });
    }
    return { set, shown };
  }

  window.egPalette = { DEFAULTS, KEYS, palette, contrast, mix };
})();
