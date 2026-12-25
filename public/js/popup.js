// SPDX-License-Identifier: AGPL-3.0-or-later
// Two small things that open next to a button: a line that says what it is for, and a list to choose from.
import { h, icon } from './dom.js';

const GAP = 8, EDGE = 8;

/** Put a box next to an element, beside it or below it, and always inside the window. */
function place(box, el, beside) {
  const a = el.getBoundingClientRect(), w = box.offsetWidth, tall = box.offsetHeight;
  let x = beside ? a.right + GAP : a.left, y = beside ? a.top + (a.height - tall) / 2 : a.bottom + GAP;
  if (!beside && y + tall > innerHeight - EDGE && a.top - GAP - tall > EDGE) y = a.top - GAP - tall;
  x = Math.max(EDGE, Math.min(x, innerWidth - w - EDGE));
  y = Math.max(EDGE, Math.min(y, innerHeight - tall - EDGE));
  box.style.setProperty('left', `${Math.round(x)}px`);
  box.style.setProperty('top', `${Math.round(y)}px`);
}
const beside = (el) => !!el.closest('.side') && innerWidth > 860 && window.egMenu.get() !== 'tabs' && !(el.matches('.brand') && window.egMenu.get() === 'full'); // the logo has room below it

/* ---------- what is this for? Anything with `data-tip` answers ---------- */
const tip = h('div.tip-box.hidden', { id: 'tip-box', role: 'tooltip' });
let on = null, timer = 0, held = false, pinned = false; // pinned: opened with a press, so it stays until the next one

function hide() {
  clearTimeout(timer);
  pinned = false;
  if (!on) return;
  on.removeAttribute('aria-describedby');
  on = null;
  tip.classList.add('hidden');
}
function show(el) {
  hide();
  if (!el.isConnected || !el.dataset.tip) return;
  on = el;
  if (!tip.isConnected) document.body.append(tip);
  tip.textContent = el.dataset.tip;
  tip.classList.toggle('long', el.dataset.tip.length > 120);
  tip.classList.remove('hidden');
  el.setAttribute('aria-describedby', tip.id);
  place(tip, el, beside(el));
}
/** What a button says about itself changed, or the button is gone: the line beside it follows at once. */
export function tipChanged() {
  if (!on) return;
  if (!on.isConnected || !on.dataset.tip) return hide();
  if (tip.textContent === on.dataset.tip) return;
  tip.textContent = on.dataset.tip;
  place(tip, on, beside(on));
}
const target = (e) => (e.target instanceof Element ? e.target.closest('[data-tip]') : null);

document.addEventListener('pointerover', (e) => {
  if (e.pointerType === 'touch' || pinned) return;
  const el = target(e);
  if (el === on && el) return;
  const soon = on ? 60 : 450; // moving along a row of buttons shows the next one at once
  hide();
  if (el) timer = setTimeout(show, soon, el);
});
document.addEventListener('pointerleave', () => pinned || hide());
// With a finger: hold to read it, and holding does not press. Except the emergency stop: however it is
// pressed, it stops, and nothing gets in its way.
const always = (el) => !!el?.closest('.estop');
document.addEventListener('pointerdown', (e) => {
  const el = target(e);
  if (pinned && el === on) return; // the press that closes it again
  hide();
  held = false;
  if (e.pointerType === 'touch' && el && !always(el)) timer = setTimeout(() => { held = true; show(el); }, 500);
});
for (const ev of ['pointerup', 'pointercancel']) {
  document.addEventListener(ev, (e) => {
    if (e.pointerType !== 'touch') return;
    clearTimeout(timer);
    if (held) timer = setTimeout(hide, 2500);
  });
}
document.addEventListener('contextmenu', (e) => { if (held && target(e)) e.preventDefault(); });
document.addEventListener('click', (e) => {
  if (held && target(e)) { e.preventDefault(); e.stopPropagation(); }
  held = false;
}, true);
document.addEventListener('focusin', (e) => { const el = target(e); if (el?.matches(':focus-visible')) show(el); });
document.addEventListener('focusout', hide);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hide(); });
window.addEventListener('scroll', hide, true);
window.addEventListener('hashchange', hide);

const ABOUT = 'Gravity pulls disconnected objects into orbit around a shared center, and this app is designed to do the same for your automated systems. It enriches that connection with live dashboards and digital twins that show you what everything is doing in real time.';
/** The name of the app. Pointing at it or pressing it tells what the name stands for. */
export function brand() {
  const b = h('button.brand', { type: 'button', 'aria-label': 'Enriched Gravity', 'data-tip': ABOUT, on: { click: () => {
    if (pinned && on === b) return hide();
    show(b);
    pinned = true;
  } } }, h('span.lbl', 'Enriched Gravity'), h('span.short', { 'aria-hidden': 'true' }, 'EG'));
  return b;
}

/* ---------- a list that opens from a button ---------- */
/** `button` opens and closes `list`, whose links or buttons are the choices. */
export function dropdown(button, list) {
  const el = h('div.drop', button, list);
  const items = () => [...list.querySelectorAll('a:not(.hidden), button:not(.hidden)')];
  const isOpen = () => !list.classList.contains('hidden');
  const outside = (e) => { if (!el.contains(e.target)) close(); };
  const close = (back) => {
    if (!isOpen()) return;
    list.classList.add('hidden');
    button.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside, true);
    window.removeEventListener('resize', follow);
    window.removeEventListener('scroll', follow);
    if (back) button.focus({ preventScroll: true });
  };
  const follow = () => place(list, button, beside(button));
  const open = () => {
    hide();
    list.classList.remove('hidden');
    button.setAttribute('aria-expanded', 'true');
    follow();
    document.addEventListener('pointerdown', outside, true);
    window.addEventListener('resize', follow);
    window.addEventListener('scroll', follow);
  };
  list.classList.add('drop-list', 'hidden');
  button.setAttribute('aria-expanded', 'false');
  button.addEventListener('click', () => (isOpen() ? close() : open()));
  list.addEventListener('click', (e) => { if (e.target.closest('a, button')) close(list.contains(document.activeElement)); });
  el.addEventListener('focusout', (e) => { if (e.relatedTarget && !el.contains(e.relatedTarget)) close(); });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isOpen()) { e.stopPropagation(); return close(true); }
    if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
    e.preventDefault();
    if (!isOpen()) open();
    const all = items(), at = all.indexOf(document.activeElement), step = e.key === 'ArrowDown' ? 1 : -1;
    all[at < 0 ? (step > 0 ? 0 : all.length - 1) : (at + step + all.length) % all.length]?.focus();
  });
  return { el, close };
}

export const MENUS = [
  ['full', 'menuFull', 'Side menu', 'The menu stays open on the left, with names.'],
  ['icons', 'menuIcons', 'Icons only', 'A narrow menu on the left. Point at an icon to read its name.'],
  ['tabs', 'menuTabs', 'Tabs on top', 'Screens and projects as tabs along the top, like in a web browser.'],
];
/** The button in the menu that changes where the menu is. */
export function menuButton() {
  const button = h('button.btn.sm.ghost', { type: 'button', 'aria-label': 'Change the menu', 'data-tip': 'Change the menu: open, icons only, or tabs on top.' });
  const list = h('div', { role: 'group', 'aria-label': 'Menu' }, MENUS.map(([key, ic, label]) => h('button', { type: 'button', 'data-menu-mode': key, on: { click: () => window.egMenu.set(key) } }, icon(ic, 18), label)));
  const draw = (e) => {
    if (e && !button.isConnected) return window.removeEventListener('eg:menu', draw); // this menu is gone
    const now = window.egMenu.get();
    button.replaceChildren(icon(MENUS.find(([k]) => k === now)[1], 17));
    for (const b of list.children) b.setAttribute('aria-pressed', String(b.dataset.menuMode === now));
  };
  draw();
  window.addEventListener('eg:menu', draw);
  return dropdown(button, list).el;
}
