// SPDX-License-Identifier: AGPL-3.0-or-later
// "Outside the app", on the Alerts page: where the hub sends messages, and what is in them. Loaded with that page only.
import { h, clear, icon, ago, busy, confirmDialog, copyText, errorState, field, modal, segmented, select, toast } from '../dom.js';
import { api } from '../api.js';
import { message } from '../alert-words.js';
import { PROVIDERS } from '../mail-providers.js';

const LAST = {
  refused: 'The server refused it. Check the address, the topic and the token.',
  unanswered: 'The server took it, but it, or a proxy in front of it, gave no answer in time. The message may have arrived.',
  unreached: 'The server was not reached, or its certificate is not right.',
  login: 'The mail server did not accept the user name and password. Many providers need an app password. If you changed it, remove this and add it again.',
  sender: 'The mail server does not send from this address with this sign-in.',
  recipient: 'The mail server did not accept the address that the message goes to, or does not let this sign-in send from your address.',
  'login-later': 'The mail server did not accept the sign-in for now. Check the user name and password if this goes on.',
  later: 'The mail server cannot take messages at the moment.',
  noway: 'The mail server offers no sign-in that the hub knows (PLAIN or LOGIN), so it was not given the password.',
  letter: 'The mail server did not take the message. It may hold it for spam, or not be a mail server on port 465.',
  blocked: 'The address leads to a place where the hub never sends messages.',
  private: 'The name now leads into your own network, which you have not confirmed. Remove it and add it again.',
  mixed: 'The name now leads into your own network and to the internet at the same time. Remove it and add an address that leads to one of the two.',
  changed: 'The name leads to another computer than the one you confirmed. If that is right, remove it and add it again.',
  plain: 'On the internet, messages only go to https:// addresses.',
  failed: 'The hub could not make the message. Remove it and add it again.',
};
const AGAIN = ['unanswered', 'unreached', 'login-later', 'later'];
const DETAIL = [['0', 'Only that something needs attention'], ['1', 'Also what it is'], ['2', 'Also readings and reasons']];
const REMIND = [['0', 'Never'], ['60', 'Every hour'], ['360', 'Every 6 hours'], ['1440', 'Every day']];
const EXAMPLE = { due: [{ kind: 'high', project: 'x', projectName: 'Pump station', subject: 't', label: 'Tank temperature', value: 31.2, bound: 28, unit: '°C', simulated: false }] };
const why = (type, code) => (type === 'email' && code === 'refused' ? LAST.letter : LAST[code]) || LAST.failed;
const failed = (e) => { if (e.code !== 'cancelled' && e.code !== 'unauthenticated') toast(e.message, 'bad'); };
const say = (text, state) => h('span.chip', { class: state }, text);
const example = ({ detail, named }) => h('div.codeblock', { style: { 'white-space': 'pre-wrap' } }, message(EXAMPLE, { detail, named }).text);

/** The choices about what is sent, with an example that follows them. */
function choices(o) {
  const shown = h('div', example(o)), draw = () => clear(shown).append(example(o));
  const box = (key, label, hint) => h('label.check', h('input', { type: 'checkbox', checked: o[key], on: { change: (e) => { o[key] = e.target.checked; draw(); } } }), h('span', label, hint ? h('div.small.muted', hint) : null));
  return h('div.col.gap-lg',
    field('What the message says', select(DETAIL, String(o.detail), (v) => { o.detail = Number(v); draw(); })),
    box('named', 'Name the project', 'Otherwise it only says “in a project”.'),
    h('div.field', h('span', 'Such a message reads'), shown),
    field('Remind me while an alert is open', select(REMIND, String(o.remind), (v) => (o.remind = Number(v))), 'Only until you acknowledge or snooze it.'),
    box('over', 'Also tell me when an alert is over'),
    box('quiet', 'Also quiet alerts', 'When dosing has waited more than a day for you, for example for a calibration.'));
}

/** @param refresh fetches the list of open alerts again: one of them can be about these messages */
export function outsideSection(host, refresh) {
  let alive = true, state = null;
  const list = h('div.col');
  const change = (fn, done) => busy(async () => {
    try {
      await fn();
      if (done) toast(done, 'ok');
      await load();
    } catch (e) {
      failed(e);
      if (e.code !== 'cancelled') await load(); // some of it can have happened
    }
  });

  async function load(again = true) {
    try {
      state = await api.get('/api/notify', { background: true });
      if (alive) draw();
      if (alive && again) refresh().catch(() => {});
    } catch (e) {
      if (alive && !state && e.code !== 'unauthenticated') clear(list).append(errorState(e, () => load(false)));
    }
  }
  function card(d) {
    const kind = { ntfy: 'ntfy', email: 'E-mail' }[d.type] ?? 'Webhook';
    const last = d.last && (d.last.code ? h('p.small', icon('alert', 13), ' ', why(d.type, d.last.code), d.enabled && AGAIN.includes(d.last.code) ? ' The hub tries again.' : '', ' (', ago(d.last.at), ')') : h('p.small.muted', 'Last message delivered ', ago(d.last.at), '.'));
    return h('article.card.flat', { 'data-id': d.id },
      h('div.row.between.wrap.top',
        h('div.grow', h('h3', { style: { 'overflow-wrap': 'anywhere' } }, `${kind}: ${d.to ?? d.host}`), h('div.row.wrap.mt', d.enabled ? say('On', 'ok') : say('Off'), d.lan ? say('In your network') : null, d.plain ? say('Not encrypted', 'warn') : null, d.failing ? say('Not arriving', 'warn') : null)),
        h('div.row.wrap',
          h('button.btn.sm', { type: 'button', on: { click: change(async () => {
            const r = (await api.post(`/api/notify/${d.id}/test`)).destination.last;
            toast(r.code ? why(d.type, r.code) : 'Delivered to the server. It should arrive in a moment.', r.code ? 'bad' : 'ok');
          }) } }, 'Send a test'),
          d.enabled ? h('button.btn.sm', { type: 'button', on: { click: change(() => api.post(`/api/notify/${d.id}/off`), 'Switched off') } }, 'Switch off')
            : h('button.btn.sm.primary', { type: 'button', on: { click: () => switchOn(d) } }, 'Switch on'),
          h('button.btn.sm', { type: 'button', on: { click: () => edit(d) } }, 'Change'),
          h('button.btn.sm.danger', { type: 'button', on: { click: async () => { if (await confirmDialog('Remove this?', `The hub forgets ${d.host} with its ${d.type === 'email' ? 'addresses and password' : 'topic, address and token'}.`, 'Remove')) await api.del(`/api/notify/${d.id}`).then(() => load()).catch(failed); } } }, 'Remove'))),
      d.why === 'restored' ? h('p.small.mt', 'It is off because a backup was restored. Switch it on again if this hub should send messages.')
        : d.why === 'earlier' ? h('p.small.mt', 'It is off because you had switched it off earlier. The database of this hub did not know that yet.') : null,
      h('p.small.muted.mt', `${DETAIL[d.detail][1]}. ${d.remind ? `Reminder: ${REMIND.find(([m]) => Number(m) === d.remind)[1].toLowerCase()}.` : 'No reminders.'}${d.type === 'email' ? ` Sent through ${d.host}.` : ''}`), last);
  }
  function draw() {
    const held = list.contains(document.activeElement) ? [document.activeElement.closest('[data-id]')?.dataset.id, document.activeElement.textContent] : null;
    const full = state.destinations.length >= state.most;
    clear(list).append(...state.destinations.map(card), h('div.row.wrap',
      h('button.btn', { type: 'button', disabled: full, on: { click: () => add('ntfy') } }, icon('plus', 15), 'To my phone (ntfy)'),
      h('button.btn', { type: 'button', disabled: full, on: { click: () => add('webhook') } }, icon('plus', 15), 'To a webhook'),
      h('button.btn', { type: 'button', disabled: full, on: { click: () => addMail() } }, icon('plus', 15), 'By e-mail'),
      full ? h('span.hint', `${state.most} at most.`) : null));
    if (held) [...list.querySelectorAll('button')].find((b) => b.closest('[data-id]')?.dataset.id === held[0] && b.textContent === held[1])?.focus({ preventScroll: true });
  }

  function switchOn(d) {
    modal({
      title: 'Switch on messages?', wide: true,
      body: h('div.col.gap-lg',
        h('p', 'For a new alert, the hub sends a message like this to ', h('b.mono', d.to ?? d.host), d.type === 'email' ? [', through ', h('b.mono', d.host)] : '', d.type === 'ntfy' ? ', together with the topic' : '', d.token ? ' and your token' : '', ':'), example(d),
        d.host === 'ntfy.sh' ? h('div.notice.warn', icon('alert'), h('span', 'ntfy.sh is a public server. Whoever runs it can read these messages, and so can anybody who knows the topic.')) : null,
        d.type === 'email' ? h('div.notice.warn', icon('alert'), h('span', 'E-mail is only encrypted on its way. Your provider, and the one of whoever gets it, can read these messages.')) : null,
        d.plain ? h('div.notice.warn', icon('alert'), h('span', 'This address is not encrypted. Others in your network could read the messages and the token.')) : null,
        h('p.muted', 'Like any visitor, the hub also shows that server its internet address. Alerts that are open already are not sent', d.remind ? ' at once, but you get reminders of them' : '', '. One that is snoozed is sent when its snooze ends.')),
      actions: [{ label: 'Cancel' }, { label: 'Switch on', kind: 'primary', run: async (close) => {
        try {
          await api.post(`/api/notify/${d.id}/on`);
          close();
          toast('Switched on', 'ok');
          await load();
        } catch (e) {
          failed(e);
        }
      } }],
    });
  }
  const chosen = ({ detail, named, over, quiet, remind }) => ({ detail, named, over, quiet, remind });
  function edit(d) {
    const o = chosen(d);
    modal({ title: `Messages to ${d.to ?? d.host}`, wide: true, body: h('div.col.gap-lg', choices(o), h('p.hint', d.type === 'email' ? 'To change an address or the password, remove it and add it again.' : 'To change the address, the topic or the token, remove it and add it again.')),
      actions: [{ label: 'Cancel' }, { label: 'Save', kind: 'primary', run: async (close) => {
        try {
          await api.put(`/api/notify/${d.id}`, o);
          close();
          toast('Saved', 'ok');
          await load();
        } catch (e) {
          failed(e);
        }
      } }] });
  }

  /** @returns the answer of the hub, or null if the owner did not confirm the address, or closed the window */
  async function create(body, isClosed) {
    for (;;) {
      try {
        return await api.post('/api/notify', body);
      } catch (e) {
        if (e.code !== 'private_address') throw e;
        if (isClosed()) return null;
        // The yes is for the addresses shown here. If the name leads elsewhere by then, the hub asks again.
        if (!(await confirmDialog('Is this your own server?', `${e.message} Only go on if you know this computer. The hub will send its messages to exactly this address, and nowhere else in your network.`, 'Yes, it is mine', 'primary'))) return null;
        body.lan = e.addresses;
      }
    }
  }
  /** The "Add" of both windows. @param body gives what is sent to the hub @param done is called with its answer */
  function adding(body, done, error) {
    let sending = false, closed = false;
    return {
      error, onClose: () => (closed = true),
      actions: [{ label: 'Cancel' }, { label: 'Add', kind: 'primary', run: async (close) => {
        if (sending) return;
        sending = true;
        error.textContent = '';
        try {
          const r = await create(body(), () => closed);
          if (!r) return;
          const late = closed;
          close();
          if (alive) await load();
          if (!done?.(r)) toast(late ? 'It was added before you closed the window. Remove it if you do not want it.' : 'Added. Send a test, then switch it on.', 'ok');
        } catch (e) {
          if (e.code !== 'cancelled') error.textContent = e.message;
        } finally {
          sending = false;
        }
      } }],
    };
  }
  const fresh = () => ({ detail: 0, named: true, over: false, quiet: false, remind: 0 });

  function addMail() {
    const o = fresh(), input = (type, placeholder, more = {}) => h('input.input', { type, placeholder, maxlength: 254, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', ...more });
    const from = input('email', 'name@example.org'), to = input('email', 'The same address'), password = input('password', '', { maxlength: 300 });
    const server = input('text', 'smtp.example.org', { maxlength: 253, inputmode: 'url' }), login = input('text', 'Your address');
    const where = h('div.col.gap-lg');
    let p = PROVIDERS[0];
    const drawWhere = () => clear(where).append(
      p ? h('p.hint', p.hint, ' ', h('a.in-text', { href: p.help, target: '_blank', rel: 'noreferrer' }, `Help from ${p.name}`)) : field('Mail server', server, 'It has to take mail on port 465, encrypted from the start (SSL/TLS), with a valid certificate.'),
      field('Your address there', from),
      ...(p ? [] : [field('User name (optional)', login, 'Only if it is not your address.')]),
      field(p?.password ?? 'Password', password, 'It is kept encrypted and not shown again. It can open your mailbox, so an app password that you can take back is better than your usual one.'));
    drawWhere();
    modal({
      title: 'Messages by e-mail', wide: true,
      body: h('div.col.gap-lg',
        h('p.muted', 'The hub signs in to your own mailbox and sends from there.'),
        field('Provider', select([...PROVIDERS.map((x) => [x.id, x.name]), ['', 'Another one']], p.id, (v) => { p = PROVIDERS.find((x) => x.id === v); drawWhere(); })),
        where, field('Send to (optional)', to, 'Mail to yourself may arrive without a sound. An address that your phone watches is best.'), choices(o)),
      ...adding(() => {
        const user = !p && login.value.trim(), goes = to.value.trim();
        // App passwords are shown in groups with spaces between them, which do not belong to them.
        return { type: 'email', host: p?.host ?? server.value.trim(), from: from.value.trim(), ...(goes ? { to: goes } : {}), ...(user ? { login: user } : {}), password: p?.password === 'App password' ? password.value.replace(/\s/g, '') : password.value, ...o };
      }, null, h('p.error', { role: 'alert' })),
    });
  }

  function add(type) {
    const o = fresh(), ntfy = type === 'ntfy';
    let own = !ntfy;
    const address = h('input.input', { maxlength: 1000, inputmode: 'url', placeholder: ntfy ? 'https://ntfy.example.org' : 'https://example.org/hook', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' });
    const token = h('input.input', { type: 'password', maxlength: 300, autocomplete: 'off' }), error = h('p.error', { role: 'alert' });
    const where = h('div.col.gap-lg');
    const drawWhere = () => clear(where).append(...(own ? [
      field(ntfy ? 'Address of your ntfy server' : 'Address', address, ntfy ? null : 'The hub sends a small JSON message there: app, id, type, title and text. Only the name of the server is shown again; the whole address is kept encrypted.'),
      field('Token (optional)', token, 'Sent as “Authorization: Bearer”. It is kept encrypted and not shown again.'),
    ] : [h('div.notice.warn', icon('alert'), h('span', h('b', 'ntfy.sh is a public server. '), 'Whoever runs it can read your messages, and keeps them for a while. Anybody who knows the topic can read them too, so the hub makes up a long random one. An ntfy server of your own keeps them with you.'))]));
    drawWhere();
    modal({
      title: ntfy ? 'Messages to your phone' : 'Messages to a webhook', wide: true,
      body: h('div.col.gap-lg',
        ntfy ? h('p.muted', h('a.in-text', { href: 'https://ntfy.sh', target: '_blank', rel: 'noreferrer' }, 'ntfy'), ' is a free, open source app for Android and iPhone that shows messages sent to a topic.') : h('p.muted', 'For your own program or home automation that can be called at an address.'),
        ntfy ? segmented([['public', 'ntfy.sh'], ['own', 'My own server']], 'public', (v) => { own = v === 'own'; drawWhere(); }) : null,
        where, choices(o)),
      ...adding(() => ({ type, address: own ? address.value.trim() : 'https://ntfy.sh', ...(own && token.value ? { token: token.value.trim() } : {}), ...o }), (r) => {
        if (r.topic) subscribe(r, own);
        return r.topic;
      }, error),
    });
  }
  function subscribe({ destination: d, topic }, own) {
    const server = `${d.plain ? 'http' : 'https'}://${d.host}`;
    const copy = (text) => h('div.row.top', h('pre.codeblock.grow', { tabindex: 0 }, text), h('button.btn.sm', { type: 'button', 'aria-label': 'Copy', on: { click: () => copyText(text) } }, icon('copy', 14)));
    modal({
      title: 'Now on your phone', wide: true, keep: true,
      body: h('div.col.gap-lg',
        h('div.notice.warn', icon('key'), h('span', 'The topic works like a password: whoever knows it can read your messages. It is shown only now.')),
        h('ol', { style: { margin: 0, 'padding-left': '20px', display: 'grid', gap: '12px' } },
          h('li', 'Install the ntfy app.'),
          h('li', 'In the app, add a subscription with this topic:', h('div.mt', copy(topic))),
          own ? h('li', 'Choose “use another server” there and enter:', h('div.mt', copy(server))) : null,
          h('li', 'Come back here, press “Send a test”, and then “Switch on”.')),
        own ? h('p.hint', 'For messages without delay on an iPhone, your server needs the setting “upstream-base-url”. The ntfy documentation explains what it passes on.') : null),
      actions: [{ label: 'I have it', kind: 'primary' }],
    });
  }

  clear(host).append(h('h2.mt-lg', 'Outside the app'),
    h('section.card.mt', h('div.col.gap-lg',
      h('p.muted', 'The hub can tell you about a new alert while the app is closed. Nothing is sent until you add a place here and switch it on. Alerts of a simulation are only sent when something waits for you.'),
      h('div.notice.warn', icon('alert'), h('span', h('b', 'No message is not a sign that all is well. '), 'When the hub, its power or its internet connection is down, it cannot send anything. A message can also come late or get lost. Use an alarm of its own for anything that must not fail.')),
      list)));
  load(false);
  return { load, destroy: () => (alive = false) };
}
