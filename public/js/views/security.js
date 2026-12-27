// SPDX-License-Identifier: AGPL-3.0-or-later
// Security centre: trusted devices, sessions, recovery codes, password, audit trail.
import { h, clear, icon, skeletonCards, field, toast, modal, confirmDialog, keepCodes, toggle, ago, dateTime, busy, select, stacked } from '../dom.js';
import { api } from '../api.js';
import { keeping, setKeeping } from '../offline.js';
import { devicesWithSignIns } from '../sign-ins.js';
import { backupSection } from './backup.js';
import { replaceAuthenticator } from './authenticator.js';

/** What the log calls an event, in words. The log itself keeps its own names. */
const EVENTS = { // every event the hub writes, see test/event-names.test.js
  ai_control: 'AI control switched on or off', authenticator_begun: 'New authenticator started', authenticator_changed: 'Authenticator replaced', automation_changed: 'Automation changed', automation_off: 'Automation switched off', automation_on: 'Automation switched on', automation_reset: 'Automation started over',
  backup_created: 'Backup made', backup_deleted: 'Backup deleted', backup_downloaded: 'Backup downloaded', backup_failed: 'Backup failed', backup_restored: 'Backup restored', restore_prepared: 'Restore prepared', restore_failed: 'Restore failed', restore_cancelled: 'Restore cancelled', restore_undone: 'Restore undone',
  batch_created: 'Batch started', batch_deleted: 'Batch deleted', command: 'Output set', data_exported: 'Data downloaded', date_confirmed: 'Date confirmed', design_updated: 'Design changed', dashboard_hidden: 'Hidden on the dashboard', data_source: 'Simulation or live hardware chosen',
  device_pending: 'New device asked to sign in', device_revoked: 'Device revoked', device_trusted: 'Device approved', emergency_stop: 'Emergency stop pressed', emergency_stop_released: 'Emergency stop released',
  dosing_continued: 'Dosing continued', dosing_off: 'Dosing switched off', dosing_on: 'Dosing switched on', dosing_plan_changed: 'Dosing plan changed', dosing_plan_deleted: 'Dosing plan deleted',
  link_created: 'Address for equipment made', link_readings: 'Readings of equipment chosen', source_forgotten: 'The last word of a source forgotten', link_removed: 'Equipment removed', link_renewed: 'New address for equipment made',
  login: 'Signed in', login_failed: 'Sign-in failed', login_throttled: 'Sign-in slowed down after too many tries', logout: 'Signed out', session_ended: 'Sign-in ended', machine_request: 'Request to the machine', node_created: 'Controller added', node_removed: 'Controller removed',
  home_opened: 'Opened to the home network', home_closed: 'Closed to the home network',
  messages_added: 'Place for messages added', messages_changed: 'Messages changed', messages_off: 'Messages switched off', messages_on: 'Messages switched on', messages_removed: 'Place for messages removed', messages_test: 'Test message sent',
  oauth_approved: 'AI connection approved', oauth_client_refused: 'AI app refused', oauth_client_registered: 'AI app asked to connect', oauth_connected: 'AI connected', oauth_denied: 'AI connection refused', oauth_refresh_retry: 'AI asked for its access again', oauth_refresh_reuse: 'AI connection ended, because an old key was used',
  oauth_registration_flood: 'Too many AI apps asked to connect', output_limits_refused: 'AI not allowed to change outputs', pairing_opened: 'Pairing code made', pairing_window: 'Pairing window',
  password_changed: 'Password changed', password_check_failed: 'Wrong password entered', photo_deleted: 'Photo deleted', probe_calibrated: 'Probe calibrated', project_archived: 'Project archived', project_unarchived: 'Project taken out of the archive', project_created: 'Project created', project_copied: 'Project copied', project_deleted: 'Project deleted', proposal_made: 'AI suggested a schedule or rule', proposal_dismissed: 'Suggestion of an AI dismissed', recovery_codes_regenerated: 'New recovery codes made',
  setup_complete: 'Owner account created', stepup_failed: 'Wrong authenticator code entered', token_created: 'Access token created', token_revoked: 'AI connection removed', token_changed: 'AI connection changed', watch_refused: 'AI not allowed to change sensors',
};
const eventName = (name) => EVENTS[name] ?? (name.startsWith('mcp:') ? `AI used ${name.slice(4).replaceAll('_', ' ')}` : null) ?? (name[0].toUpperCase() + name.slice(1)).replaceAll('_', ' ');

/** The log: first the newest of each kind, and on request all of it in its order. */
function eventLog() {
  const title = h('h2'), hint = h('p.small.muted'), rows = h('tbody'), err = h('p.error', { role: 'alert' });
  const more = h('button.btn.sm', { type: 'button', on: { click: busy(() => (all ? load() : open())) } });
  const pick = select([['', 'Everybody'], ['owner', 'You and the hub'], ['ai', 'AI connections'], ['strangers', 'Nobody signed in']], '', (v) => {
    who = v;
    before = null; // should loading fail, nothing of the others stays, and the button tries again
    clear(rows);
    more.classList.remove('hidden');
    load(true);
  });
  const picker = h('div.hidden', field('Who', pick));
  let all = false, who = '', before = null;
  const row = (a) => h('tr', h('td.small', { title: dateTime(a.ts) }, all ? dateTime(a.ts) : ago(a.ts)), h('td', a.actor), h('td.small', { title: a.action }, eventName(a.action)), h('td.small.muted', a.detail), h('td.mono.small.faint', a.ip));
  const table = h('table.table.log', h('thead', h('tr', h('th', 'When'), h('th', 'Who'), h('th', 'Event'), h('th', 'Detail'), h('th', 'Address'))), rows);
  const say = (heading, text, label) => { title.textContent = heading; hint.textContent = text; more.textContent = label; };
  say('What happened recently', 'The newest entries.', 'Show older entries');
  async function load(restart = false) {
    const of = who;
    err.textContent = '';
    try {
      const r = await api.get(`/api/security/log?who=${of}${restart || !before ? '' : `&before=${before}`}`);
      if (of !== who) return; // something else was chosen meanwhile
      if (restart) clear(rows);
      rows.append(...r.entries.map(row));
      stacked(table);
      before = r.entries.at(-1)?.id ?? null;
      more.classList.toggle('hidden', !r.more);
      if (!rows.children.length) rows.append(h('tr', h('td.muted', { colspan: 5 }, 'Nothing is written down here.')));
      return true;
    } catch (e) {
      if (of === who && e.code !== 'unauthenticated') err.textContent = e.message;
    }
  }
  async function open() {
    all = true; // from now on it is not drawn again by itself
    if (!(await load(true))) return (all = false);
    say('Everything that happened', 'Newest first. The hub keeps the last 20,000 entries of you and of AI connections, and fewer of what an AI only read and of failed sign-ins.', 'Show more');
    picker.classList.remove('hidden');
  }
  return {
    el: h('section.card.mt', h('span.eyebrow', 'Log'), h('div.row.between.wrap', { style: { margin: '6px 0 14px' } }, h('div', title, hint), picker),
      h('div.table-wrap', { tabindex: 0, role: 'region', 'aria-label': 'Security events' }, stacked(table)), err, h('div.mt', more)),
    recent(list) { if (!all) { clear(rows).append(...list.map(row)); stacked(table); } },
  };
}

export async function securityView(main) {
  const first = h('div', h('div.col.gap-lg', skeletonCards(1))), wrap = h('div'), log = eventLog(); // the backups stand between the two
  main.append(
    h('header.page-head', h('div', h('span.eyebrow', 'Security'), h('h1', { style: { 'margin-top': '6px' } }, 'Who and what can reach your systems'),
      h('p', 'One owner, an explicit list of trusted devices, and a record of everything that changes access.'))),
    first, backupSection(), wrap, log.el,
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
      }, 'Keep the last readings on this device'))));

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
    const p = d.posture, alone = !p.https && !p.home;
    const check = (ok, title, text) => h('div.row.top', h('span.chip', { class: ok ? 'ok' : 'warn' }, icon(ok ? 'check' : 'alert', 13), ok ? 'OK' : 'Check'), h('div', h('b', title), h('div.small.muted', text)));
    const posture = h('section.card', h('span.eyebrow', 'Protection'), h('h2', { style: { margin: '6px 0 14px' } }, 'How this hub is protected'),
      h('div.col.gap-lg',
        check(true, 'Connection', p.https ? `Always encrypted (HTTPS), at ${p.origin}.` : p.home ? h('span', `This computer uses ${p.origin}, so nothing of that travels over a network. In your home network the hub also answers, always encrypted (HTTPS), at ${p.home}. `, h('a.in-text', { href: '#/online' }, 'Look at it or close it')) : h('span', `Only this computer can reach the hub, at ${p.origin}, so nothing travels over a network. From other devices it can only be reached over an encrypted address (HTTPS). `, h('a.in-text', { href: '#/online' }, 'Use it from a phone or another computer'))),
        check(true, 'One owner, two locks', 'There is one account, and every sign-in needs the password and a code from the authenticator app. No other account can be made.'),
        check(true, 'Trusted devices only', 'A correct password and code are not enough on a new device: you approve it from one you already trust.'),
        check(true, 'Protected in the browser', 'The browser runs only the hub’s own program files. Other websites cannot show this app inside theirs or act in your name.'),
        check(true, 'AI and controllers may do only what they need', 'AI agents send checked data, never program code. Controllers sign every message. A command has to be within its range, and it expires.'),
        check(d.recoveryLeft >= 3, 'Recovery codes', `${d.recoveryLeft} unused code${d.recoveryLeft === 1 ? '' : 's'} left.`)),
      h('p.hint.mt', `You are signed out after ${p.idleMinutes % 60 ? `${p.idleMinutes} minutes` : p.idleMinutes === 60 ? 'an hour' : `${p.idleMinutes / 60} hours`} without use, and after ${p.maxDays} days in any case. Important changes ask for a new code from the authenticator app.`));

    /* ----- devices ----- */
    const from = (dev) => (dev.ua === 'unknown' ? dev.ip : `${dev.ip} · ${dev.ua}`);
    const pending = d.devices.filter((x) => x.status === 'pending');
    const approve = (dev) => {
      const code = h('input.input.code', { maxlength: 7, placeholder: 'ABC-123', autocomplete: 'off', autocapitalize: 'characters' });
      const err = h('p.error');
      modal({ title: `Approve “${dev.name}”?`, body: h('div.col', h('p.muted', 'Type the code shown on the new device. If you are not looking at that device right now, do not approve it: decline, then change your password.'), code),
        error: err, actions: [{ label: 'Cancel' }, { label: 'Approve device', kind: 'primary', run: async (close) => {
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
    const rows = devicesWithSignIns(d.devices.filter((x) => x.status !== 'pending'), d.sessions);
    const signIn = (sn, name, isOnly) => h('div.sign-in', h('div.grow', h('div', `Since ${dateTime(sn.created)}`, sn.current && !isOnly ? h('span.chip.ok', 'This one') : null), h('div.small.faint', `Active ${ago(sn.lastSeen)} · ${sn.ip}`)),
      h('button.btn.sm', { type: 'button', 'aria-label': `End the sign-in of ${name} since ${dateTime(sn.created)}`, on: { click: act(() => api.del(`/api/sessions/${sn.id}`)) } }, 'End'));
    const devices = h('section.card.mt',
      h('span.eyebrow', 'Devices'), h('h2', { style: { margin: '6px 0 14px' } }, 'Devices and sign-ins'),
      pending.length ? h('div.col', pending.map((dev) => h('div.notice.warn', icon('device'), h('div.grow', h('b', `“${dev.name}” wants to sign in`), h('div.small.muted', from(dev))),
        h('div.row', h('button.btn.sm.primary', { type: 'button', on: { click: () => approve(dev) } }, 'Review'), h('button.btn.sm.danger', { type: 'button', on: { click: act(() => api.post(`/api/devices/${dev.id}/revoke`)) } }, 'Decline'))))) : null,
      h('div.table-wrap.mt', stacked(h('table.table', h('thead', h('tr', h('th', 'Device'), h('th', 'Status'), h('th', 'Signed in'), h('th', 'Added'), h('th', h('span.sr-only', 'Actions')))),
        h('tbody', rows.map(({ dev, signIns }) => (dev ? h('tr',
          h('td', h('b', dev.name), dev.current ? h('span.chip.ok', { style: { 'margin-left': '8px' } }, 'This device') : null, h('div.small.faint', from(dev))),
          h('td', dev.status === 'trusted' ? h('span.chip.ok', 'Trusted') : h('span.chip.bad', 'Revoked')),
          h('td', signIns.length ? signIns.map((sn) => signIn(sn, dev.name, signIns.length === 1)) : h('span.muted', `No, last active ${ago(dev.lastSeen)}`)), h('td', dateTime(dev.created)),
          h('td', h('div.row', dev.status === 'trusted'
            ? [h('button.btn.sm', { type: 'button', on: { click: () => rename(dev) } }, 'Rename'),
              h('button.btn.sm.danger', { type: 'button', on: { click: async () => { if (await confirmDialog(`Revoke “${dev.name}”?`, dev.current ? 'This is the device you are using: you will be signed out and it will need approval again.' : 'It is signed out immediately and will need approval again.', 'Revoke')) act(() => api.post(`/api/devices/${dev.id}/revoke`))(); } } }, 'Revoke')]
            : h('button.btn.sm', { type: 'button', on: { click: act(() => api.del(`/api/devices/${dev.id}`)) } }, 'Forget')))) : signIns.map((sn) => h('tr',
          h('td', h('b', 'Not in this list'), h('div.small.faint', 'The device of this sign-in is not listed. If you do not know it, end it and change your password.')),
          h('td', h('span.chip.warn', 'Unknown')), h('td', signIn(sn, 'a device that is not in the list')), h('td'), h('td'))))))))),
      h('p.hint.mt', alone ? ['To add a device, first ', h('a.in-text', { href: '#/online' }, 'let it reach this hub'), '. Then sign in on it, and approve it here by typing the code it displays.'] : 'To add a device: sign in on it, then approve it here by typing the code it displays.'));

    /* ----- credentials ----- */
    const changePassword = () => {
      const cur = h('input.input', { type: 'password', autocomplete: 'current-password' });
      const next = h('input.input', { type: 'password', autocomplete: 'new-password', minlength: 12 });
      const again = h('input.input', { type: 'password', autocomplete: 'new-password' });
      const err = h('p.error', { role: 'alert' });
      modal({ title: 'Change password', body: h('div.col.gap-lg', field('Current password', cur), field('New password', next, 'At least 12 characters. Everywhere else you are signed out.'), field('New password again', again)),
        error: err, actions: [{ label: 'Cancel' }, { label: 'Change password', kind: 'primary', run: async (close) => {
          err.textContent = '';
          if (next.value.length < 12) return (err.textContent = 'Use at least 12 characters for the new password.');
          if (next.value !== again.value) return (err.textContent = 'The two new passwords are not the same.');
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
        modal({ title: 'New recovery codes (shown once)', keep: true, body: h('div.col.gap-lg', h('div.codes', r.recoveryCodes.map((c) => h('span', c))),
          keepCodes(r.recoveryCodes)), actions: [{ label: 'I saved them', kind: 'primary' }] });
        draw();
      } catch (e) {
        if (e.code !== 'cancelled') toast(e.message, 'bad');
      }
    };
    const creds = h('section.card.mt', h('span.eyebrow', 'Credentials'), h('h2', { style: { margin: '6px 0 14px' } }, 'Password, authenticator and recovery'),
      h('div.row.wrap', h('button.btn', { type: 'button', on: { click: changePassword } }, icon('key', 15), 'Change password'), h('button.btn', { type: 'button', on: { click: () => replaceAuthenticator(draw) } }, icon('device', 15), 'Replace authenticator'), h('button.btn', { type: 'button', on: { click: newCodes } }, icon('refresh', 15), 'New recovery codes')));

    // Keep the keyboard where it was, if the same button is still in the same place.
    const all = () => [...wrap.querySelectorAll('button')], was = all(), at = was.indexOf(document.activeElement);
    clear(first).append(posture);
    clear(wrap).append(devices, creds);
    log.recent(d.audit);
    const now = all();
    if (at >= 0 && now.length === was.length && now[at].textContent === was[at].textContent) now[at].focus({ preventScroll: true });
  }

  // Refresh in the background, but never under the owner's hands.
  const inUse = () => document.hidden || document.querySelector('.overlay') || (wrap.contains(document.activeElement) && document.activeElement.matches('input, textarea, select')) || ([wrap, log.el].some((el) => el.contains(getSelection().anchorNode)) && !getSelection().isCollapsed);
  await draw();
  if (location.hash.endsWith('/backups')) document.getElementById('backups')?.scrollIntoView();
  const timer = setInterval(() => !inUse() && draw(true).catch(() => {}), 15000);
  return { destroy: () => clearInterval(timer) };
}
