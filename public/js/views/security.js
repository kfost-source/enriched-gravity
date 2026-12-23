// SPDX-License-Identifier: AGPL-3.0-or-later
// Security centre: trusted devices, sessions, recovery codes, password, audit trail.
import { h, clear, icon, skeletonCards, field, toast, modal, confirmDialog, copyText, toggle, ago, dateTime } from '../dom.js';
import { api } from '../api.js';
import { keeping, setKeeping } from '../offline.js';
import { backupSection } from './backup.js';

export async function securityView(main) {
  const wrap = h('div', h('div.col.gap-lg', skeletonCards(3)));
  main.append(
    h('header.page-head', h('div', h('span.eyebrow', 'Security'), h('h1', { style: { 'margin-top': '6px' } }, 'Who and what can reach your systems'),
      h('p', 'One owner, an explicit list of trusted devices, and a record of everything that changes access.'))),
    wrap,
    h('section.card.mt', h('div.row.between.top',
      h('div.grow', h('h2', 'Keep the last readings on this device'),
        h('p.muted', { style: { 'margin-top': '6px' } }, 'Lets this browser show the last known readings when the hub cannot be reached. It keeps project names, the model and the latest value of each channel, not briefs, plant records, keys or passwords. They are removed when you sign out. Anyone who can use this browser profile could read them, so turn this off on a shared computer.')),
      toggle(keeping(), async (on, btn) => {
        try {
          await setKeeping(on);
          btn.setAttribute('aria-checked', String(on));
        } catch {
          toast('This browser did not allow the change.', 'bad');
        }
      }, 'Keep the last readings on this device'))),
    backupSection());

  async function draw(background = false) {
    const d = await api.get('/api/security', { background });
    if (background && inUse()) return;
    const act = (fn) => async () => {
      try {
        const r = await fn();
        if (r?.self) return window.dispatchEvent(new Event('eg:signed-out'));
        await draw();
      } catch (e) {
        if (e.code !== 'cancelled') toast(e.message, 'bad');
      }
    };

    /* ----- posture ----- */
    const p = d.posture;
    const check = (ok, title, text) => h('div.row.top', h('span.chip', { class: ok ? 'ok' : 'warn' }, icon(ok ? 'check' : 'alert', 13), ok ? 'OK' : 'Check'), h('div', h('b', title), h('div.small.muted', text)));
    const posture = h('section.card', h('span.eyebrow', 'Posture'), h('h2', { style: { margin: '6px 0 14px' } }, 'How this instance is protected'),
      h('div.col.gap-lg',
        check(p.https, 'Encrypted transport', p.https ? `Served only over HTTPS at ${p.origin}, with HSTS.` : `Loopback development mode at ${p.origin}. The server refuses to start on a network address without HTTPS.`),
        check(true, 'Single owner, two factors', 'One account; password (scrypt) plus an authenticator code on every sign-in. Setup is closed.'),
        check(true, 'Trusted devices only', 'A correct password and code are not enough on a new device: it must be approved from one you already trust.'),
        check(true, 'Locked-down browser surface', 'Strict Content-Security-Policy (no inline or third-party scripts), no framing, same-origin API with CSRF tokens, HttpOnly SameSite=Strict cookies.'),
        check(true, 'AI and hardware are least-privilege', 'Agents send validated data, never code. Nodes sign every request. Commands are range-checked and expire.'),
        check(d.recoveryLeft >= 3, 'Recovery codes', `${d.recoveryLeft} unused code${d.recoveryLeft === 1 ? '' : 's'} left.`)),
      h('p.hint.mt', `Sessions end after ${p.idleMinutes} minutes idle or ${p.maxDays} days. Sensitive actions ask for a fresh authenticator code.`));

    /* ----- devices ----- */
    const pending = d.devices.filter((x) => x.status === 'pending');
    const approve = (dev) => {
      const code = h('input.input.code', { maxlength: 7, placeholder: 'ABC-123', autocomplete: 'off', autocapitalize: 'characters' });
      const err = h('p.error');
      modal({ title: `Approve “${dev.name}”?`, body: h('div.col', h('p.muted', 'Type the code shown on the new device. If you are not looking at that device right now, do not approve it: decline, then change your password.'), code, err),
        actions: [{ label: 'Cancel' }, { label: 'Approve device', kind: 'primary', run: async (close) => {
          try {
            await api.post(`/api/devices/${dev.id}/approve`, { code: code.value });
            close();
            toast(`“${dev.name}” is now trusted`, 'ok');
            draw();
          } catch (e) {
            err.textContent = e.message;
          }
        } }] });
    };
    const rename = (dev) => {
      const name = h('input.input', { maxlength: 60, value: dev.name });
      modal({ title: 'Rename device', body: field('Name', name), actions: [{ label: 'Cancel' }, { label: 'Save', kind: 'primary', run: async (close) => { await api.patch(`/api/devices/${dev.id}`, { name: name.value }); close(); draw(); } }] });
    };
    const devices = h('section.card.mt',
      h('span.eyebrow', 'Devices'), h('h2', { style: { margin: '6px 0 14px' } }, 'Trusted device list'),
      pending.length ? h('div.col', pending.map((dev) => h('div.notice.warn', icon('device'), h('div.grow', h('b', `“${dev.name}” wants to sign in`), h('div.small.muted', `${dev.ip} · ${dev.ua}`)),
        h('div.row', h('button.btn.sm.primary', { type: 'button', on: { click: () => approve(dev) } }, 'Review'), h('button.btn.sm.danger', { type: 'button', on: { click: act(() => api.post(`/api/devices/${dev.id}/revoke`)) } }, 'Decline'))))) : null,
      h('div.table-wrap.mt', h('table.table', h('thead', h('tr', h('th', 'Device'), h('th', 'Status'), h('th', 'Last active'), h('th', 'Added'), h('th', h('span.sr-only', 'Actions')))),
        h('tbody', d.devices.filter((x) => x.status !== 'pending').map((dev) => h('tr',
          h('td', h('b', dev.name), dev.current ? h('span.chip.ok', { style: { 'margin-left': '8px' } }, 'This device') : null, h('div.small.faint', `${dev.ip} · ${dev.ua}`)),
          h('td', dev.status === 'trusted' ? h('span.chip.ok', 'Trusted') : h('span.chip.bad', 'Revoked')),
          h('td', ago(dev.lastSeen)), h('td', dateTime(dev.created)),
          h('td', h('div.row', dev.status === 'trusted'
            ? [h('button.btn.sm', { type: 'button', on: { click: () => rename(dev) } }, 'Rename'),
              h('button.btn.sm.danger', { type: 'button', on: { click: async () => { if (await confirmDialog(`Revoke “${dev.name}”?`, dev.current ? 'This is the device you are using: you will be signed out and it will need approval again.' : 'It is signed out immediately and will need approval again.', 'Revoke')) act(() => api.post(`/api/devices/${dev.id}/revoke`))(); } } }, 'Revoke')]
            : h('button.btn.sm', { type: 'button', on: { click: act(() => api.del(`/api/devices/${dev.id}`)) } }, 'Forget')))))))),
      h('p.hint.mt', 'To add a device: sign in on it, then approve it here by typing the code it displays.'));

    /* ----- sessions ----- */
    const names = new Map(d.devices.map((x) => [x.id, x.name]));
    const sessions = h('section.card.mt', h('span.eyebrow', 'Sessions'), h('h2', { style: { margin: '6px 0 14px' } }, 'Active sign-ins'),
      h('div.table-wrap', h('table.table', h('thead', h('tr', h('th', 'Device'), h('th', 'Started'), h('th', 'Last active'), h('th', 'Address'), h('th', h('span.sr-only', 'Actions')))),
        h('tbody', d.sessions.map((sn) => h('tr', h('td', names.get(sn.deviceId) || 'Unknown', sn.current ? h('span.chip.ok', { style: { 'margin-left': '8px' } }, 'Current') : null),
          h('td', dateTime(sn.created)), h('td', ago(sn.lastSeen)), h('td.mono.small', sn.ip),
          h('td', h('button.btn.sm', { type: 'button', on: { click: act(() => api.del(`/api/sessions/${sn.id}`)) } }, 'End'))))))));

    /* ----- credentials ----- */
    const changePassword = () => {
      const cur = h('input.input', { type: 'password', autocomplete: 'current-password' });
      const next = h('input.input', { type: 'password', autocomplete: 'new-password', minlength: 12 });
      const err = h('p.error');
      modal({ title: 'Change password', body: h('div.col.gap-lg', field('Current password', cur), field('New password', next, 'At least 12 characters. All other sessions are signed out.'), err),
        actions: [{ label: 'Cancel' }, { label: 'Change password', kind: 'primary', run: async (close) => {
          try {
            await api.post('/api/auth/password', { current: cur.value, next: next.value });
            close();
            toast('Password changed', 'ok');
            draw();
          } catch (e) {
            err.textContent = e.message;
          }
        } }] });
    };
    const newCodes = async () => {
      if (!(await confirmDialog('Generate new recovery codes?', 'Your current codes stop working immediately.', 'Generate', 'primary'))) return;
      try {
        const r = await api.post('/api/auth/recovery-codes');
        modal({ title: 'New recovery codes (shown once)', body: h('div.col.gap-lg', h('div.codes', r.recoveryCodes.map((c) => h('span', c))),
          h('button.btn.sm', { type: 'button', on: { click: () => copyText(r.recoveryCodes.join('\n'), 'Recovery codes copied') } }, icon('copy', 14), 'Copy all')), actions: [{ label: 'I saved them', kind: 'primary' }] });
        draw();
      } catch (e) {
        if (e.code !== 'cancelled') toast(e.message, 'bad');
      }
    };
    const creds = h('section.card.mt', h('span.eyebrow', 'Credentials'), h('h2', { style: { margin: '6px 0 14px' } }, 'Password and recovery'),
      h('div.row.wrap', h('button.btn', { type: 'button', on: { click: changePassword } }, icon('key', 15), 'Change password'), h('button.btn', { type: 'button', on: { click: newCodes } }, icon('refresh', 15), 'New recovery codes')));

    /* ----- audit ----- */
    const audit = h('section.card.mt', h('span.eyebrow', 'Audit trail'), h('h2', { style: { margin: '6px 0 14px' } }, 'Recent security events'),
      h('div.table-wrap', { tabindex: 0, role: 'region', 'aria-label': 'Recent security events' }, h('table.table', h('thead', h('tr', h('th', 'When'), h('th', 'Who'), h('th', 'Event'), h('th', 'Detail'), h('th', 'Address'))),
        h('tbody', d.audit.map((a) => h('tr', h('td.small', { title: dateTime(a.ts) }, ago(a.ts)), h('td', a.actor), h('td.mono.small', a.action), h('td.small.muted', a.detail), h('td.mono.small.faint', a.ip)))))));

    // Keep the keyboard where it was, if the same button is still in the same place.
    const all = () => [...wrap.querySelectorAll('button')], was = all(), at = was.indexOf(document.activeElement);
    clear(wrap).append(posture, devices, sessions, creds, audit);
    const now = all();
    if (at >= 0 && now.length === was.length && now[at].textContent === was[at].textContent) now[at].focus({ preventScroll: true });
  }

  // Refresh in the background, but never under the owner's hands.
  const inUse = () => document.hidden || document.querySelector('.overlay') || (wrap.contains(document.activeElement) && document.activeElement.matches('input, textarea, select')) || (wrap.contains(getSelection().anchorNode) && !getSelection().isCollapsed);
  await draw();
  const timer = setInterval(() => !inUse() && draw(true).catch(() => {}), 15000);
  return { destroy: () => clearInterval(timer) };
}
