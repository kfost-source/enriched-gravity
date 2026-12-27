// SPDX-License-Identifier: AGPL-3.0-or-later
// DOM helpers. The UI never uses innerHTML or inline handlers: every piece of
// text reaches the page through textContent, so stored data cannot become markup
// (the CSP's require-trusted-types-for enforces this in supporting browsers).

const SVG_NS = 'http://www.w3.org/2000/svg';

function append(el, kids) {
  for (const k of kids) {
    if (k === null || k === undefined || k === false) continue;
    if (Array.isArray(k)) append(el, k);
    else el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  }
  return el;
}

/** h('div.card.tight', { on: { click }, style: { width: '10px' }, title: 'x' }, ...children) */
export function h(spec, props, ...kids) {
  const [tag, ...classes] = spec.split('.');
  const el = document.createElement(tag || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (props instanceof Node || typeof props === 'string' || typeof props === 'number' || Array.isArray(props)) {
    kids.unshift(props);
    props = null;
  }
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
    else if (k === 'style') for (const [p, val] of Object.entries(v)) el.style.setProperty(p, val);
    else if (k === 'class') el.classList.add(...String(v).split(' ').filter(Boolean));
    else if (k === 'text') el.textContent = v;
    else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected') el[k] = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  return append(el, kids);
}

export function s(tag, attrs, ...kids) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v !== null && v !== undefined && v !== false) el.setAttribute(k, String(v));
  return append(el, kids);
}

export const clear = (el) => {
  el.replaceChildren();
  return el;
};

const ICONS = {
  grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  plus: 'M12 5v14M5 12h14',
  shield: 'M12 3l8 3v6c0 4.5-3.2 8-8 9-4.8-1-8-4.5-8-9V6zM9 12l2 2 4-4',
  spark: 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.7 2.3L22 19l-2.3.7L19 22l-.7-2.3L16 19l2.3-.7z',
  cube: 'M12 3l8 4.5v9L12 21l-8-4.5v-9zM12 12l8-4.5M12 12v9M12 12L4 7.5',
  gauge: 'M4 16a8 8 0 1 1 16 0M12 16l4-5M3 20h18',
  list: 'M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01',
  chip: 'M8 8h8v8H8zM5 5h14v14H5zM9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3',
  cog: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM19 12l2-1-1-3-2.2.4-1.5-1.5L16.7 4.7l-3-1-1 2h-1.4l-1-2-3 1 .4 2.2-1.5 1.5L4 8l-1 3 2 1v1.4l-2 1 1 3 2.2-.4 1.5 1.5-.4 2.2 3 1 1-2h1.4l1 2 3-1-.4-2.2 1.5-1.5 2.2.4 1-3-2-1z',
  out: 'M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10',
  check: 'M5 12.5l4.5 4.5L19 7',
  x: 'M6 6l12 12M18 6L6 18',
  copy: 'M9 9h10v11H9zM5 15V4h10',
  share: 'M12 15V4M8 8l4-4 4 4M5 12v8h14v-8',
  alert: 'M12 4l9 16H3zM12 10v5M12 17.5v.5',
  lock: 'M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3',
  device: 'M4 5h16v11H4zM2 19h20',
  key: 'M14.5 9.5a4 4 0 1 0-3.3 3.9L13 15h2v2h2v2h3v-3l-5.8-5.8c.2-.5.3-1.1.3-1.7zM8 8h.01',
  trash: 'M5 7h14M9 7V4h6v3M7 7l1 13h8l1-13',
  arrow: 'M5 12h14M13 6l6 6-6 6',
  back: 'M19 12H5M11 6l-6 6 6 6',
  minus: 'M5 12h14',
  leaf: 'M5 19c0-9 5-14 15-14 0 10-5 15-14 15M5 19l8-8',
  bolt: 'M13 3L5 13h6l-1 8 8-10h-6z',
  drop: 'M12 3c4 4.5 6 7.5 6 10.5a6 6 0 0 1-12 0C6 10.5 8 7.5 12 3z',
  wrench: 'M15 4a5 5 0 0 0-4.7 6.7L4 17l3 3 6.3-6.3A5 5 0 0 0 20 9l-3 3-3-1-1-3 3-3a5 5 0 0 0-1-1z',
  play: 'M7 5l12 7-12 7z',
  scale: 'M4 20h16M6 20l2-9h8l2 9M12 11V8M7 4h10v4H7z',
  door: 'M6 3h12v18H6zM14.5 12h.01',
  wave: 'M3 12c2-4 4-4 6 0s4 4 6 0 4-4 6 0',
  eye: 'M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8',
  moon: 'M20 14.5A8.5 8.5 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5z',
  auto: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 3v18M12 7h5.5M12 11h8.5M12 15h7.5',
  chart: 'M4 4v16h16M8 15l4-5 3 3 5-7',
  down: 'M6 9.5l6 6 6-6',
  save: 'M12 4v11M7 10.5l5 5 5-5M5 20h14',
  menuFull: 'M3 5h18v14H3zM10 5v14M5.500 9h2M5.500 12h2M5.500 15h2',
  menuIcons: 'M3 5h18v14H3zM7 5v14M5 9h.01M5 12h.01M5 15h.01',
  menuTabs: 'M3 5h18v14H3zM3 10h18M9 5v5M15 5v5',
  offline: 'M3 3l18 18M5 12.5a10 10 0 0 1 4-2.6M8.5 16a5 5 0 0 1 6-.8M2 9a15 15 0 0 1 4.5-3M11 5a15 15 0 0 1 11 4M15 10.3a10 10 0 0 1 4 2.2M12 20h.01',
  refresh: 'M4 12a8 8 0 0 1 14-5.3L20 5v5h-5M20 12a8 8 0 0 1-14 5.3L4 19v-5h5',
};
// Filled pictures for the main navigation.
const SOLID = {
  home: 'M12 2.8L2.8 10.4V21h6.7v-6.2h5V21h6.7V10.4z',
  alarm: 'M12 2.6L22.600 21.400H1.400zM11 9.500v6h2v-6zM11 17v2h2v-2z',
  add: 'M12 2.5a9.5 9.5 0 1 0 0 19 9.5 9.5 0 0 0 0-19zM11 7h2v4h4v2h-4v4h-2v-4H7v-2h4z',
  agent: 'M11 2.5l2.2 6.3 6.3 2.2-6.3 2.2L11 19.5l-2.2-6.3L2.5 11l6.3-2.2zM19 15.5l1 2.5 2.5 1-2.5 1-1 2.5-1-2.5-2.5-1 2.5-1z',
  gear: 'M10.200 2h3.600l.6 2.700 1.900.8 2.300-1.500 2.500 2.500-1.500 2.300.8 1.900 2.700.6v3.600l-2.700.6-.8 1.900 1.500 2.300-2.500 2.500-2.300-1.500-1.900.8-.6 2.700h-3.600l-.6-2.700-1.900-.8-2.300 1.500-2.500-2.500 1.500-2.300-.8-1.900-2.700-.6v-3.600l2.700-.6.8-1.900-1.500-2.300 2.500-2.500 2.300 1.500 1.900-.8zM12 8.600a3.400 3.400 0 1 0 0 6.800 3.400 3.400 0 0 0 0-6.800z',
  guard: 'M12 2.3l8.600 3.3v6.2c0 4.900-3.400 8.900-8.600 9.900-5.2-1-8.600-5-8.600-9.900V5.600zM11 15.2l5.3-5.3-1.5-1.5-3.800 3.800-1.800-1.800-1.5 1.5z',
};
export function icon(name, size = 18) {
  if (SOLID[name]) return s('svg', { class: 'icon', width: size, height: size, viewBox: '0 0 24 24', fill: 'currentColor', 'fill-rule': 'evenodd', 'aria-hidden': 'true' }, s('path', { d: SOLID[name] }));
  return s('svg', { class: 'icon', width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' },
    s('path', { d: ICONS[name] || ICONS.grid }));
}

/* ---------- toasts and modals ---------- */

let toastHost;
/** @param action { label, run } a button in it, for example "Undo". It then stays longer, and the next one with a button takes its place. */
export function toast(message, kind = '', action = null) {
  if (!toastHost) toastHost = document.body.appendChild(h('div.toasts', { role: 'status', 'aria-live': 'polite', style: { 'pointer-events': 'none' } }) /* never in the way of a button under it */);
  for (const old of [...toastHost.children]) if (old.textContent === message) old.remove(); // said again, it is said once
  const t = h('div.toast', { class: kind }, message);
  if (action) {
    for (const old of toastHost.querySelectorAll('.with-action')) old.remove();
    t.className += ' with-action row between';
    t.style.pointerEvents = 'auto';
    t.replaceChildren(h('span', message), h('button.btn.sm', { type: 'button', on: { click: () => { t.remove(); action.run(); } } }, action.label));
  }
  toastHost.append(t);
  setTimeout(() => t.remove(), action ? 10_000 : kind === 'bad' ? 7000 : 3800);
}

// The dialogs that are open, the topmost last. One thing may be needed whatever is open: the emergency
// stop of the page. The topmost dialog holds it for as long as it is open.
const dialogs = [];
let reach = null;
const seat = () => reach?.(dialogs.at(-1)?.querySelector('.reach') ?? null);
/** `sit(place)` is called with the place in the topmost dialog, or with null when none is open. Returns how to end it. */
export function withinReach(sit) {
  reach = sit;
  seat();
  return () => { if (reach === sit) reach = null; };
}

/**
 * The buttons stay in sight at the lower edge, however long the dialog is, and `error` beside them.
 * @param keep only its buttons close it, also not the Back button: it shows something that cannot be shown again
 */
export function modal({ title, body, actions = [], error, onClose, wide, keep = false }) {
  const opener = document.activeElement;
  let hidden = [];
  const close = (result) => {
    if (!dialogs.includes(overlay)) return; // closed already, for example with Escape while an answer was on its way
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('hashchange', onLeave);
    window.removeEventListener('eg:signed-out', onLeave);
    dialogs.splice(dialogs.indexOf(overlay), 1);
    seat(); // before the dialog goes, so that nothing in its place goes with it
    overlay.remove();
    for (const el of hidden) el.inert = false;
    if (opener?.isConnected) opener.focus?.({ preventScroll: true });
    onClose?.(result);
  };
  const onKey = (e) => !keep && e.key === 'Escape' && dialogs.at(-1) === overlay && close();
  /** A second press while the first is being worked on does nothing. */
  const once = ({ run }) => {
    let going = false;
    return async () => {
      if (!run) return close();
      if (going) return;
      going = true;
      try { await run(close); } finally { going = false; }
    };
  };
  // A dialog never outlives the page it belongs to (back button, sign-out on another tab).
  const onLeave = (e) => (!keep || e.type !== 'hashchange') && close();
  const card = h('div.card.modal', { style: wide ? { width: 'min(760px, 100%)' } : null },
    h('h2', title), body,
    h('div.actions', error, actions.map((a) => h(`button.btn${a.kind ? '.' + a.kind : ''}`, { type: 'button', on: { click: once(a) } }, a.label))));
  // All of it is the dialog, not only the card, so that a screen reader finds the emergency stop in it as well.
  const reachPlace = h('div.reach');
  /** Beside the emergency stop: somebody missed it, and did not mean to close the dialog. */
  const near = (e) => { const r = reachPlace.getBoundingClientRect(); return r.width > 0 && e.clientX > r.left - 60 && e.clientX < r.right + 60 && e.clientY > r.top - 60 && e.clientY < r.bottom + 60; };
  const overlay = h('div.overlay', { role: 'dialog', 'aria-modal': 'true', 'aria-label': title, on: { mousedown: (e) => !keep && e.target === overlay && !near(e) && close() } }, card, reachPlace);
  document.addEventListener('keydown', onKey);
  window.addEventListener('hashchange', onLeave);
  window.addEventListener('eg:signed-out', onLeave);
  // Everything behind the dialog is inert: no focus, no clicks, hidden from assistive technology.
  hidden = [...document.body.children].filter((el) => !el.inert && !el.classList.contains('toasts'));
  for (const el of hidden) el.inert = true;
  document.body.append(overlay);
  toastHost?.querySelectorAll('.ok').forEach((t) => t.remove()); // good news from before must not cover its buttons
  dialogs.push(overlay);
  seat();
  (card.querySelector('input, textarea, select') || card.querySelector('button'))?.focus();
  return { close, card };
}

export function confirmDialog(title, text, label = 'Confirm', kind = 'danger') {
  return new Promise((resolve) => {
    modal({ title, body: h('p.muted', text), onClose: (r) => resolve(r === true), actions: [{ label: 'Cancel' }, { label, kind, run: (close) => close(true) }] });
  });
}

export async function copyText(text, what = 'Copied') {
  try {
    await navigator.clipboard.writeText(text);
    toast(what, 'ok');
  } catch {
    toast('Copy failed: select the text and copy it manually.', 'bad');
  }
}

/** Two ways to keep recovery codes: copy them, or save them as a file that can be printed. The file says what it is, for whoever finds it later. */
export function keepCodes(codes) {
  const text = codes.join('\n');
  const save = () => {
    const url = URL.createObjectURL(new Blob([[`Recovery codes for Enriched Gravity at ${location.origin}`, `Made on ${dateTime(Date.now())}`, '',
      'Keep this secret. Together with the password, any one of these codes opens the account.', 'It stands in for the code from the authenticator app and also approves a new device.', 'Each code works once. Making new codes on the Security page ends all of these.', '', ...codes, ''].join('\r\n')], { type: 'text/plain' }));
    const a = h('a', { href: url, download: 'recovery-codes.txt' });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };
  return h('div.col', h('div.row.wrap', h('button.btn.sm', { type: 'button', on: { click: () => copyText(text, 'Recovery codes copied') } }, icon('copy', 14), 'Copy all'),
    h('button.btn.sm', { type: 'button', on: { click: save } }, icon('save', 14), 'Save as a file')),
    h('p.hint', 'Print the file, or move it to a password manager or a USB stick. Do not leave it in the downloads folder: together with your password, a code opens this account.'));
}

/* ---------- loading, empty and error states ---------- */

const bar = (width, height, top = 0) => h('span.skel', { style: { width, height: `${height}px`, 'margin-top': `${top}px` } });
/** Grey stand-ins with the size of the cards that are on their way. */
export const skeletonCards = (n, cls = '') => Array.from({ length: n }, () => h('div.card.flat.skeleton', { class: cls, 'aria-hidden': 'true' }, bar('45%', 12), bar('65%', 26, 8), bar('100%', 34, 14)));
export const loadingNote = (text) => h('p.sr-only', { role: 'status' }, text);

/** What to show instead of content: nothing here yet, or something went wrong. */
export function blank({ ic = 'cube', title, text, action, role }) {
  return h('div.blank', { role }, icon(ic, 26), h('h2', title), text ? h('p', text) : null, action);
}
export function errorState(e, retry) {
  const offline = e.code === 'offline';
  return blank({
    ic: offline ? 'offline' : 'alert', role: 'alert',
    title: offline ? 'Cannot reach the hub' : 'This did not load',
    text: offline ? 'Check that the hub is running and that this device is connected to it.' : e.message,
    action: retry ? h('button.btn', { type: 'button', on: { click: retry } }, icon('refresh', 15), 'Try again') : null,
  });
}
/** The first thing the Tab key reaches: past the menu, to `main`. Links are addresses of pages here, so it is a button. */
export const skipTo = (main) => h('button.btn.skip', { type: 'button', on: { click: () => {
  main.tabIndex = -1; // only for now, so that a click in the page does not select all of it
  main.addEventListener('blur', () => main.removeAttribute('tabindex'), { once: true });
  main.focus({ preventScroll: true });
  window.scrollTo(0, 0);
} } }, 'Skip to the page');

/** Wrap a button's work so it reacts at once and cannot be pressed twice. */
export const busy = (fn) => async (e) => {
  const b = e.currentTarget;
  if (b.classList.contains('busy')) return;
  b.classList.add('busy');
  b.setAttribute('aria-busy', 'true');
  try {
    await fn(e);
  } finally {
    b.classList.remove('busy');
    b.removeAttribute('aria-busy');
  }
};

/* ---------- form bits ---------- */

/**
 * A list with columns. On the phone each row becomes a block of its own: the first cell is its heading, and
 * the others stand below with the name of their column. It stays a table for a screen reader there, too.
 * Call it again after adding rows.
 */
export function stacked(table) {
  const heads = [...table.tHead.rows[0].cells];
  table.classList.add('stack');
  const role = (els, name) => { for (const el of els) el.setAttribute('role', name); };
  role([table], 'table');
  role([table.tHead, ...table.tBodies], 'rowgroup');
  role(table.rows, 'row');
  role(heads, 'columnheader');
  for (const r of [...table.tBodies].flatMap((b) => [...b.rows])) {
    role(r.cells, 'cell');
    for (const [i, c] of [...r.cells].entries()) if (i && !heads[i].querySelector('.sr-only')) c.dataset.label = heads[i].textContent;
  }
  return table;
}
/** A part of a form that is folded away until it is wanted. `mark` is a short text that says what it holds. */
export function part(title, mark, about, ...body) {
  return h('details.card.part', h('summary', icon('down', 16), h('h3', title), mark), h('div.part-body', about ? h('p.muted', about) : null, body));
}

/** Says that a name is taken and offers another, which nobody has to use. @param use (name) => takes it @param isAlone or one of many, which must not all be read out */
export function takenNote(use, isAlone = true) {
  const el = h('div.row.wrap.small.taken.hidden', { role: isAlone ? 'status' : null });
  let shown = null;
  return { el, set(name, free) {
    if (free && shown === `${name}\n${free}`) return;
    shown = free && `${name}\n${free}`;
    el.classList.toggle('hidden', !free);
    clear(el).append(...(free ? [h('span.muted', `Another one is called “${name}”. You can keep the name: each then says where it comes from.`), h('button.btn.sm', { type: 'button', on: { click: () => use(free) } }, `Call it “${free}”`)] : []));
  } };
}
/** A sensor or output from names.js: its name, and in small letters where it comes from if another one is called the same. */
export const nameOf = (c) => [c.name ?? c.label, c.from ? h('span.from', c.from) : null];
export function field(label, control, hint) {
  return h('label.field', label, control, hint ? h('span.hint', hint) : null);
}
export function select(options, value, onChange) {
  return h('select.input', { on: { change: (e) => onChange?.(e.target.value) } }, options.map(([v, label]) => h('option', { value: v, selected: v === value }, label)));
}
export function toggle(checked, onChange, label) {
  const b = h('button.switch', { type: 'button', role: 'switch', 'aria-checked': String(!!checked), 'aria-label': label, on: { click: () => onChange(b.getAttribute('aria-checked') !== 'true', b) } });
  return b;
}
export function segmented(options, value, onChange) {
  const el = h('div.seg', { role: 'group' });
  const set = (v) => [...el.children].forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === v)));
  for (const [v, label] of options) el.append(h('button', { type: 'button', 'data-v': v, on: { click: () => { set(v); onChange(v); } } }, label));
  set(value);
  el.set = set;
  return el;
}

/* ---------- formatting ---------- */

// Readings carry the hub's time. This device's clock may differ, so ages are worked out on the hub's.
let clockGap = 0;
export function setHubTime(t) {
  const gap = t + 500 - Date.now(); // the header is in whole seconds
  if (Math.abs(gap - clockGap) > 2000) clockGap = Math.abs(gap) > 2000 ? gap : 0;
}
export const hubNow = () => Date.now() + clockGap;

export function ago(ts) {
  if (!ts) return 'never';
  const sec = Math.max(0, (hubNow() - ts) / 1000);
  if (sec < 10) return 'just now';
  if (sec < 60) return `${Math.floor(sec)} seconds ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)} min ago`;
  const n = Math.floor(sec < 86400 ? sec / 3600 : sec / 86400);
  return `${n} ${sec < 86400 ? 'hour' : 'day'}${n === 1 ? '' : 's'} ago`;
}
export const dateTime = (ts) => new Date(ts).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
export function fmtValue(ch, v) {
  if (v === undefined || v === null) return '–';
  if (ch.labels) return ch.labels[Math.round(v)] ?? String(v);
  if (ch.type === 'boolean') return v ? 'On' : 'Off';
  const text = Number(v).toFixed(ch.precision ?? 1);
  if (Math.abs(v) < 10_000) return text;
  const [whole, rest] = text.split('.');
  return [whole.replace(/\B(?=(\d{3})+$)/g, '\u202f'), rest].filter(Boolean).join('.'); // a thin space, which no language reads as a decimal sign
}
/** The same in two parts, for a card. Seconds from an hour on, such as the time a device has been running, read better as days and hours. */
export function shownAs(ch, v) {
  if (ch.kind !== 'sensor' || ch.type !== 'number' || ch.labels || ch.unit !== 's' || !(v >= 3600)) return [fmtValue(ch, v), ch.type === 'boolean' || ch.labels ? '' : ch.unit];
  const min = Math.floor(v / 60), [big, small, names] = min >= 1440 ? [Math.floor(min / 1440), Math.floor(min / 60) % 24, ['d', 'h']] : [Math.floor(min / 60), min % 60, ['h', 'min']];
  return [`${big} ${names[0]}${small ? ` ${small} ${names[1]}` : ''}`, ''];
}
/** A reading with its unit, ready for a sentence: "5.9 pH", "On", "No reading". */
export const withUnit = (ch, v) => (v === undefined || v === null ? 'No reading' : `${fmtValue(ch, v)}${ch.type !== 'boolean' && !ch.labels && ch.unit ? ` ${ch.unit}` : ''}`);
export const clock = (ts) => new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
export const money = (n, currency = 'USD') => {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 0 }).format(n);
  } catch {
    return `${Math.round(n)} ${currency}`;
  }
};
