// SPDX-License-Identifier: AGPL-3.0-or-later
// Signed-out screens: first-run setup, sign in, and waiting for device approval.
import { h, s, clear, icon, field, copyText, keepCodes } from '../dom.js';
import { api } from '../api.js';
import { TAGLINE } from '../catalog.js';
import { qrMatrix, qrPath } from '../qr.js';
import { chosenRestore } from '../restored.js';

/** A text as a scannable code, first of all the enrolment link. Drawn locally: nothing is fetched and nothing leaves the page. */
export function qrFigure(text, name = 'QR code for your authenticator app', caption = 'Scan with your authenticator app') {
  try {
    const q = qrMatrix(text), side = q.size + 8; // four light modules of quiet zone on every side
    return h('figure.qr',
      s('svg', { viewBox: `0 0 ${side} ${side}`, role: 'img', 'aria-label': name, 'shape-rendering': 'crispEdges' },
        s('rect', { width: side, height: side, fill: '#ffffff' }),
        s('path', { d: qrPath(q), fill: '#000000' })),
      h('figcaption', caption));
  } catch {
    return null; // the key below still works
  }
}

function hero() {
  return h('section.gate-hero',
    h('div.brand', 'Enriched Gravity'),
    h('div',
      h('h1', 'Your systems.', h('br'), h('span', 'Your own hub.')),
      h('p.tagline', TAGLINE)),
    h('div.gate-points',
      h('div', h('b', 'Yours alone'), 'One owner, approved devices only. Nothing is hosted for anyone else.'),
      h('div', h('b', 'Open and repairable'), 'Free software, open hardware, standard parts you can fix.'),
      h('div', h('b', 'Simulate, then build'), 'A live digital twin before you buy a single fitting.')));
}

const input = (attrs) => h('input.input', attrs);

function setupPanel(done) {
  const panel = h('div');
  const err = h('p.error', { role: 'alert' });
  let setupToken = '';
  const steps = (n) => h('div.steps', [1, 2, 3].map((i) => h('i', { class: i <= n ? 'on' : '' })));
  const run = (btn, fn) => async (e) => {
    e.preventDefault();
    err.textContent = '';
    btn.disabled = true;
    try {
      await fn();
    } catch (ex) {
      err.textContent = ex.message;
    }
    btn.disabled = false;
  };

  /** A new step begins at its heading, also on a phone, where the first field is further down. */
  const begin = () => {
    const title = panel.querySelector('h2');
    title.tabIndex = -1;
    title.focus({ preventScroll: true });
    panel.scrollIntoView({ block: 'start' });
  };

  function step1() {
    const token = input({ autocomplete: 'off', spellcheck: 'false', required: true, placeholder: 'XXXXX-XXXXX-XXXXX-XXXXX' });
    const user = input({ autocomplete: 'username', required: true, minlength: 3, maxlength: 40 });
    const pw = input({ type: 'password', autocomplete: 'new-password', required: true, minlength: 12 });
    const pw2 = input({ type: 'password', autocomplete: 'new-password', required: true });
    const btn = h('button.btn.primary.block', { type: 'submit' }, 'Continue');
    clear(panel).append(h('span.eyebrow', 'First-run setup · 1 of 3'), h('h2.mt', 'Make this hub yours'), steps(1),
      h('form.col.gap-lg', { on: { submit: run(btn, async () => {
        if (pw.value.length < 12) throw new Error('Use at least 12 characters for the password.');
        if (pw.value !== pw2.value) throw new Error('The two passwords do not match.');
        setupToken = token.value.trim();
        const r = await api.post('/api/setup/begin', { setupToken, username: user.value.trim(), password: pw.value });
        step2(r, user.value.trim());
      }) } },
        field('Setup token', token, 'It proves that the hub is yours. The window where you started the hub shows it, and it is also in the file setup-token.txt in the hub\'s data folder.'),
        field('Username', user),
        field('Password', pw, 'At least 12 characters. A long passphrase works well.'),
        field('Repeat password', pw2),
        err, btn),
      h('p.hint.mt', 'There is exactly one account. Once it exists, setup closes permanently.'));
    token.focus();
  }

  function step2(r) {
    const code = h('input.input.code', { inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, required: true, placeholder: '000000' });
    const name = input({ maxlength: 60, placeholder: 'e.g. Workshop laptop' });
    const btn = h('button.btn.primary.block', { type: 'submit' }, 'Verify and finish');
    clear(panel).append(h('span.eyebrow', 'First-run setup · 2 of 3'), h('h2.mt', 'Add your authenticator'), steps(2),
      h('form.col.gap-lg', { on: { submit: run(btn, async () => {
        const out = await api.post('/api/setup/complete', { setupToken, code: code.value.trim(), deviceName: name.value });
        step3(out.recoveryCodes);
      }) } },
        h('p.muted', 'Sign-in always needs a 6-digit code from an authenticator app on your phone. If you have none yet: Ente Auth (Android and iPhone) and Aegis (Android) are free and open source, and any other app for TOTP codes works too. Scan the code with the app. If you are doing this on the phone itself, press “Open in the app”, or copy the key.'),
        enrol(r),
        field('Current 6-digit code', code),
        field('Name this device', name, 'This browser becomes your first trusted device.'),
        err, btn));
    begin();
  }

  function step3(codes) {
    const ack = h('input', { type: 'checkbox' });
    const btn = h('button.btn.primary.block', { type: 'button', disabled: true, on: { click: done } }, 'Go to my hub');
    ack.addEventListener('change', () => (btn.disabled = !ack.checked));
    clear(panel).append(h('span.eyebrow', 'First-run setup · 3 of 3'), h('h2.mt', 'Save your recovery codes'), steps(3),
      h('div.col.gap-lg',
        h('p.muted', 'Each code works once, in place of the authenticator code, and also approves the device you use it on. They are shown only now.'),
        h('div.codes', codes.map((c) => h('span', c))),
        keepCodes(codes),
        h('label.check', ack, h('span', 'I have stored these codes somewhere safe.')),
        btn));
    begin();
  }

  step1();
  return panel;
}

/** What to scan or type into an authenticator app. @param r { totpSecret, otpauth } */
export const enrol = (r) => h('div.enrol',
  qrFigure(r.otpauth),
  h('div.col',
    h('span.eyebrow', 'Or enter this key'),
    h('div.secret', r.totpSecret.match(/.{1,4}/g).join(' ')),
    h('div.row.wrap', h('button.btn.sm', { type: 'button', on: { click: () => copyText(r.totpSecret, 'Key copied') } }, icon('copy', 14), 'Copy key'),
      h('a.btn.sm', { href: r.otpauth }, icon('device', 14), 'Open in the app')),
    h('p.hint', 'This key was made at random just now, and the picture is drawn here in your browser. Treat both like a password: anyone who has them can produce your sign-in codes.')));

function pendingPanel(info, done) {
  const panel = h('div');
  const status = h('p.muted.small', 'Waiting for approval…');
  let asking = false, gone = 0, refused = 0;
  const timer = setInterval(async () => {
    if (asking) return; // the answer to the one before is still on its way
    asking = true;
    try {
      const r = await api.get('/api/auth/device-status');
      if (r.status === 'trusted') {
        await api.post('/api/auth/continue').catch((e) => {
          // Another page of this browser was first, or it took too long. The hub knows what comes next: the app or the sign-in.
          // Asked twice, so that the other page usually has its answer by then.
          if (e.status !== 401 || ++refused < 2) throw e;
        });
        clearInterval(timer);
        done();
      } else if (r.status === 'pending') gone = 0;
      else if (++gone === 2) { // once can also mean that another page is just being signed in
        clearInterval(timer);
        status.textContent = 'This request expired or was declined. Reload to sign in again.';
      }
    } catch {
      /* no answer, or the hub is busy: ask again */
    }
    asking = false;
  }, 3000);
  const instead = () => {
    clearInterval(timer);
    clear(panel).append(loginPanel(done, info));
  };
  panel.append(h('div.col.gap-lg',
    h('span.eyebrow', 'New device'), h('h2', 'Approve this device'),
    h('p.muted', 'Your password and code were correct, but this device is not on your trusted list yet. On a device that is already signed in, open Security → Devices and enter this code:'),
    h('div.bigcode', info.approvalCode),
    status,
    h('div', h('p.hint', 'No trusted device at hand? One of your recovery codes approves this device directly.'),
      h('button.btn.mt', { type: 'button', on: { click: instead } }, 'Use a recovery code'))));
  return panel;
}

/** Whoever restores a backup comes here next, and the sign-in may be an older one. */
function restoring() {
  return chosenRestore() === null ? '' : h('div.notice.mt', { role: 'status' }, icon('refresh'), h('div', h('b', 'You chose to go back to a backup.'),
    h('div.small.muted', 'If the hub has restarted since, sign in with the password and the authenticator you had when the backup was made. A browser that the backup does not know needs a recovery code from then instead of the authenticator code. If it has not restarted yet, sign in as usual.')));
}

/** @param waiting the request of this device, when its owner uses a recovery code instead of waiting for the approval */
function loginPanel(done, waiting) {
  const panel = h('div');
  const err = h('p.error', { role: 'alert' });
  const user = input({ autocomplete: 'username', required: true, maxlength: 80 });
  const pw = input({ type: 'password', autocomplete: 'current-password', required: true, maxlength: 256 });
  const code = h('input.input', { autocomplete: waiting ? 'off' : 'one-time-code', required: true, maxlength: 20, placeholder: waiting ? 'One of the codes from the setup' : '6-digit code or recovery code' });
  const name = input({ maxlength: 60, placeholder: 'Only needed on a new device' });
  const btn = h('button.btn.primary.block', { type: 'submit' }, icon('lock', 16), 'Sign in');
  const submit = async (e) => {
    e.preventDefault();
    err.textContent = '';
    btn.disabled = true;
    try {
      const r = await api.post('/api/auth/login', { username: user.value, password: pw.value, code: code.value, deviceName: name.value });
      if (r.status === 'device_pending') clear(panel).append(pendingPanel(r, done));
      else return done(r);
    } catch (ex) {
      err.textContent = ex.message;
      code.value = '';
    }
    btn.disabled = false;
  };
  const back = () => {
    const again = pendingPanel(waiting, done);
    clear(panel).append(again);
    again.querySelector('button').focus();
  };
  panel.append(h('span.eyebrow', waiting ? 'New device' : 'Your own hub'), h('h2.mt', waiting ? 'Sign in with a recovery code' : 'Sign in'), restoring(),
    location.pathname === '/oauth/authorize' ? h('p.notice.mt', 'An app wants to connect to this hub. After you sign in, you see which one, and decide.') : '',
    h('form.col.gap-lg.mt-lg', { on: { submit } },
      field('Username', user), field('Password', pw), waiting ? field('Recovery code', code, 'It works once, and approves this device.') : field('Authenticator code', code),
      waiting ? '' : field('Device name (optional)', name), err, btn, waiting ? h('button.btn.block', { type: 'button', on: { click: back } }, 'Back to the approval code') : ''),
    h('p.hint.mt', 'Only the owner of this instance can sign in, and only from devices the owner has approved.'));
  setTimeout(() => user.focus());
  return panel;
}

export function gateView(state, done) {
  const body = state.setupRequired ? setupPanel(done) : state.pendingDevice ? pendingPanel(state.pendingDevice, done) : loginPanel(done);
  return h('main.gate', hero(), h('section.gate-panel', h('div', body)));
}
