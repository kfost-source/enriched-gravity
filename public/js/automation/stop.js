// SPDX-License-Identifier: AGPL-3.0-or-later
// The emergency stop button at the top of the pages of every project with outputs. It stays in sight when the page is scrolled,
// and within reach while a dialog is open.
import { h, clear, icon, toast, withinReach } from '../dom.js';
import { api } from '../api.js';
import { tipChanged } from '../popup.js';

document.head.append(h('link', { rel: 'stylesheet', href: '/css/automation.css' }));

export function stopButton(id, onChange) {
  const button = h('span.estop'), el = h('span.estop-place', button);
  // One button for as long as the page is open, of which only the words change: were it replaced between press and release, the press would be lost.
  const words = document.createTextNode('');
  const press = h('button.btn.sm.danger', { type: 'button', on: { click: stop, pointerdown: down, pointerup: up, contextmenu: (e) => e.preventDefault() } }, icon('alert', 14), words);
  let stopped = null, asked = 0, dialog = null, sending = 0, held = -Infinity;
  /** Once its place at the top is out of sight, it floats in the corner. */
  function follow() {
    const look = getComputedStyle(document.documentElement), top = parseFloat(look.getPropertyValue('--bar')) + parseFloat(look.getPropertyValue('--strip')) || 0;
    const place = el.getBoundingClientRect(), away = !dialog && place.height > 0 && place.top < top;
    if (away === button.classList.contains('away')) return;
    if (!dialog) keepRoom(away && place);
    button.classList.toggle('away', away);
  }
  addEventListener('scroll', follow, { passive: true });
  addEventListener('resize', follow);
  /** Its place stays as large as it was, so that nothing on the page moves. */
  function keepRoom(size) {
    el.style.setProperty('min-width', size ? `${size.width}px` : '');
    el.style.setProperty('min-height', size ? `${size.height}px` : '');
  }
  /** The dialog makes room for it, if there is something to stop. */
  const arrange = () => dialog?.parentElement.classList.toggle('has-stop', !button.classList.contains('hidden'));
  /** Into the dialog that opened, or back to the page. */
  function sit(place) {
    if (place === dialog) return;
    if (!dialog) keepRoom(el.getBoundingClientRect());
    dialog?.parentElement?.classList.remove('has-stop');
    dialog = place;
    (place ?? el).append(button);
    arrange();
    draw();
    if (!place) keepRoom(null);
    follow();
  }
  function draw() {
    const focused = button.contains(document.activeElement);
    // In a dialog there is no link: it would leave the page, and what was typed with it. Pressing it again stops again.
    const link = stopped && !dialog && !sending;
    words.data = sending ? 'Stopping…' : stopped ? 'Stopped' : 'Emergency stop';
    press.dataset.tip = sending ? 'On its way to the hub. You can press again.' : stopped ? 'The emergency stop is on. Close this window to release it under Automation.' : 'Switches every output of this project to its safe value now';
    if (!link && press.parentElement === button) return tipChanged();
    clear(button).append(link
      ? h('a.btn.sm.danger', { href: `#/p/${id}/automation`, 'data-tip': 'The emergency stop is on. Open Automation to release it.' }, icon('alert', 14), 'Stopped: release')
      : press);
    tipChanged();
    if (focused) button.firstChild.focus({ preventScroll: true });
  }
  // A phone may send no click after a long press, so there the button acts when the finger leaves it.
  let since = 0;
  function down(e) { since = e.pointerType === 'touch' ? e.timeStamp : 0; }
  function up(e) {
    const r = e.currentTarget.getBoundingClientRect(), inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    if (since && e.timeStamp - since > 400 && inside) stop(e);
    since = 0;
  }
  async function stop(e) {
    if (e.type === 'click' && e.timeStamp - held < 400) return; // the click that follows a long press
    if (e.type === 'pointerup') held = e.timeStamp;
    sending++; // it can be pressed again meanwhile, and then it is sent again
    draw();
    try {
      const late = new Promise((_, no) => setTimeout(() => no(new Error('The hub did not answer in time.')), 10_000));
      const a = await Promise.race([api.post(`/api/projects/${id}/stop`), late]);
      asked++;
      stopped = a.stop;
      sending--;
      toast(`Emergency stop: every output was told to go to its safe value.${a.unsaved ? ' It could not be saved, so do not restart the hub now.' : ''}`, 'bad');
      draw();
    } catch (err) {
      sending--;
      draw();
      toast(`The stop did not get through: ${err.message} Switch the power off by hand.`, 'bad');
      return;
    }
    onChange?.();
  }
  /** Ask the hub, for example when another browser pressed or released it. */
  async function refresh() {
    const mine = ++asked;
    const a = await api.get(`/api/projects/${id}/automation`, { background: true }).catch(() => null);
    if (!a || mine !== asked || a.stop === stopped) return;
    stopped = a.stop;
    draw();
  }
  /** The hub said so by itself. */
  function set(value) {
    if (typeof value !== 'boolean') return refresh();
    asked++; // an answer that is still on its way is older
    if (value === stopped) return;
    stopped = value;
    draw();
  }
  draw(); // usable at once, whatever the hub answers later
  refresh();
  const leave = withinReach(sit);
  /** Only where there is something to stop. */
  const show = (on) => { for (const x of [el, button]) x.classList.toggle('hidden', !on); arrange(); };
  return { el, show, refresh, set, follow, destroy() { leave(); sit(null); removeEventListener('scroll', follow); removeEventListener('resize', follow); } };
}
