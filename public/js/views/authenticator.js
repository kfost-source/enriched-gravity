// SPDX-License-Identifier: AGPL-3.0-or-later
// A new phone, or a lost one: another authenticator in place of the present one, in three dialogs.
import { h, field, keepCodes, modal } from '../dom.js';
import { api } from '../api.js';
import { enrol } from './auth.js';

const codeInput = (attrs) => h('input.input', { autocomplete: 'one-time-code', autocapitalize: 'none', spellcheck: 'false', ...attrs });

/** @param done called once it counts */
export function replaceAuthenticator(done) {
  const err = h('p.error', { role: 'alert' });
  const password = h('input.input', { type: 'password', autocomplete: 'current-password' }), code = codeInput({ maxlength: 20, placeholder: '6-digit code or recovery code' });
  const { card } = modal({ title: 'Replace your authenticator', error: err, body: h('div.col.gap-lg.mt',
    h('p.muted', 'For a new phone, or when the old one is lost. The present one stays valid until the new one has shown a code.'),
    field('Password', password), field('Code from the present authenticator, or a recovery code', code, 'A recovery code is used up by this, also if you stop halfway.')),
  actions: [{ label: 'Cancel' }, { label: 'Continue', kind: 'primary', run: async (close) => {
    err.textContent = '';
    try {
      const r = await api.post('/api/auth/authenticator/begin', { password: password.value, code: code.value });
      close();
      scan({ ...r, last: r.recoveryLeft === 0 && code.value.replace(/\s/g, '').length > 6 }, done);
    } catch (e) {
      err.textContent = e.message;
      if (e.code === 'bad_code') code.select();
    }
  } }] });
  onEnter(card);
}

function scan(r, done) {
  const err = h('p.error', { role: 'alert' }), code = codeInput({ inputmode: 'numeric', maxlength: 6, placeholder: '000000' });
  code.classList.add('code');
  const { card } = modal({ title: 'Add the new authenticator', wide: true, keep: true, error: err, body: h('div.col.gap-lg.mt',
    h('p.muted', 'Scan this with the authenticator app on your new phone. Then enter the code it shows for this hub.'), enrol(r),
    field('6-digit code from the new entry', code),
    h('div.notice', h('div', h('b', 'Backups from before keep the old way in. '), 'After restoring one, sign in with the authenticator or the recovery codes from that time. So keep the old entry and the old codes as long as you keep such a backup, or make a new backup afterwards.')),
    r.last ? h('div.notice.warn', h('div', h('b', 'That was your last recovery code. '), 'If you stop here, make new recovery codes on the Security page right away.')) : null,
    h('p.small.muted', 'With this step you are signed out everywhere else, devices that wait for approval have to ask again, and you get new recovery codes. AI connections and controllers stay connected.')),
  actions: [{ label: 'Cancel' }, { label: 'Replace', kind: 'primary', run: async (close) => {
    err.textContent = '';
    try {
      const { recoveryCodes } = await api.post('/api/auth/authenticator/complete', { id: r.id, code: code.value });
      close();
      modal({ title: 'Your new authenticator counts now', keep: true, body: h('div.col.gap-lg.mt',
        h('p.muted', 'These are your new recovery codes, shown only now. The ones from before no longer work.'),
        h('div.codes', recoveryCodes.map((c) => h('span', c))), keepCodes(recoveryCodes)), actions: [{ label: 'I saved them', kind: 'primary' }] });
      done();
    } catch (e) {
      err.textContent = e.code === 'offline' ? 'No answer from the hub. Press “Replace” again, with the same code. Keep both entries in the app until then.' : e.message;
      if (e.code === 'counts_already') done();
      if (e.code !== 'offline') code.select();
    }
  } }] });
  onEnter(card);
}

const onEnter = (card) => card.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || !e.target.matches('input')) return;
  e.preventDefault();
  card.querySelector('.actions .primary').click();
});
