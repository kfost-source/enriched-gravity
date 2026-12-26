// SPDX-License-Identifier: AGPL-3.0-or-later
// Going online: what a public address means, the ways to get one, and a check of the hub's own.
// Nothing here changes the router, the firewall or an account. The owner does each step.
import { h, clear, icon, skeletonCards, field, toast, copyText, segmented } from '../dom.js';
import { api } from '../api.js';
import { homeSection } from './home-network.js';

const link = (href, text) => h('a.in-text', { href, target: '_blank', rel: 'noopener noreferrer' }, text);
const copyRow = (text) => h('div.row.top', h('pre.codeblock.grow', text), h('button.btn.sm', { type: 'button', 'aria-label': 'Copy', on: { click: () => copyText(text) } }, icon('copy', 14)));
const list = (tag, items) => h(tag, { style: { margin: 0, 'padding-left': '18px' } }, items.map((t) => h('li', t)));

const STEPS = { address: 'The address', name: 'The name leads somewhere', reach: 'Something answers there', certificate: 'The certificate', hub: 'It is this hub', visitors: 'The hub can tell visitors apart' };
// What is wrong, and what to do about it.
const HELP = {
  address: {
    'this-computer': ['This hub was started for this computer only.', 'Choose a way below, and start the hub with the new address.'],
    private: ['This address only works inside your own network.', 'That is enough for your own devices there. For everything else, choose a way below, and start the hub with a public name.'],
    port: ['The address has a port other than 443. Claude does not connect to one.', 'Use an address without a port if you want to connect Claude.'],
  },
  name: {
    not_found: ['Nobody knows this name yet.', 'Check the spelling. At the company that manages the name, add a record that points to your public address. A new record can take a few hours to be known everywhere.'],
    failed: ['The name could not be looked up.', 'Check that the hub’s computer is online, then try again.'],
    private: ['Seen from here, the name leads to an address inside your own network.', 'That is fine if you set your router up to answer this way. It is also normal with Tailscale on this computer, and then the check does not go through Funnel. In any other case, the record at the company that manages the name must have your public address.'],
  },
  reach: {
    refused: ['The connection was refused.', 'Check that Caddy or Tailscale is running. With your own router: check that ports 80 and 443 lead to this computer.'],
    timeout: ['Nothing answered in time.', 'A firewall or the router may be in the way, or your provider shares one public address among several customers (see “Can my connection do this?”). Some routers only answer visitors from outside, so also try with a phone.'],
    unreachable: ['There is no way to that address from here.', 'Check the internet connection of the hub’s computer and the address in the record.'],
    some: ['The name leads to several addresses, and not all of them lead to this hub.', 'Correct or remove the records that do not. Visitors may be sent to any of them.'],
    cut_off: ['The connection was cut off.', 'Look at the messages of Caddy or Tailscale. It may still be waiting for its certificate.'],
    not_https: ['Something answers, but not with HTTPS.', 'Port 443 must lead to Caddy, not directly to the hub.'],
    failed: ['The connection did not work.', 'Look at the messages of Caddy or Tailscale, then try again.'],
  },
  certificate: {
    none: ['Something answers with HTTPS, but has no certificate for this name.', 'Caddy may still be fetching it: wait a minute and check again. If it stays like this, look at Caddy’s messages. It needs ports 80 and 443 reachable from outside, and exactly this name.'],
    expired: ['The certificate has expired.', 'Caddy renews it by itself while ports 80 and 443 lead to it. Look at its messages.'],
    not_yet: ['The certificate is not valid yet.', 'The clock of one of the computers is probably wrong.'],
    wrong_name: ['The certificate belongs to another name.', 'The router’s own page may be answering, or Caddy was started with another name.'],
    self_signed: ['The certificate was made by the computer itself, so others do not accept it.', 'Use Caddy with a public name. It gets a proper one, free of charge.'],
    incomplete: ['The certificate cannot be traced to an authority this computer knows.', 'If you use your own certificate, give the full chain (often called fullchain.pem).'],
    soon: ['The certificate runs out in less than two weeks.', 'It should have been renewed by now. Look at the messages of whatever renews it.'],
  },
  hub: {
    host: ['It reaches the hub, but under another name.', 'What stands in front must pass the name on unchanged. Caddy and Tailscale do that by themselves.'],
    gateway: ['Caddy or Tailscale answers, but it does not reach the hub.', 'Check that it leads to the port this hub uses.'],
    redirect: ['The address sends visitors on to another one.', 'The hub must answer at this address itself.'],
    other: ['Something else answers at this address.', 'Port 443 may lead to another device, or to your router’s own page.'],
  },
  visitors: {
    hidden: ['Something stands in front of the hub, but the hub was not told. All visitors look like the same one, so a stranger who keeps trying passwords can lock you out.', 'Start the hub with EG_TRUST_PROXY=1.'],
    silent: ['Something in front of the hub handles HTTPS, but does not say who is visiting. All visitors look like the same one, so a stranger who keeps trying passwords can lock you out.', 'Make it set the X-Forwarded-For header, as Caddy and Tailscale do by themselves. Then start the hub with EG_TRUST_PROXY=1.'],
    claimed: ['The hub was started with EG_TRUST_PROXY=1, but nothing in front says who is visiting. A visitor could then pretend to be somebody else.', 'Start the hub without EG_TRUST_PROXY, or put Caddy in front.'],
  },
};

/** @param where 'anywhere' to begin with the public ways, as links for AI apps do */
export async function onlineView(main, where) {
  const wrap = h('div', h('div.col.gap-lg', skeletonCards(3))), house = h('div');
  const show = (v) => { house.classList.toggle('hidden', v !== 'house'); wrap.classList.toggle('hidden', v === 'house'); };
  const first = where === 'anywhere' ? where : 'house';
  main.append(
    h('header.page-head', h('div', h('a.crumb', { href: '#/ai', 'data-tip': 'Back to AI connection.' }, 'AI connection', h('span', ' / Going online')), h('h1', 'Use this hub from other devices'),
      h('p', 'From a phone or a Raspberry Pi in the same house, or from anywhere, also with Claude and ChatGPT.'))),
    h('div', { style: { 'margin-bottom': '16px' } }, segmented([['house', 'In the same house'], ['anywhere', 'From anywhere']], first, show)), house, wrap);
  show(first);
  const [d] = await Promise.all([api.get('/api/online'), homeSection(house)]);

  /* ----- first: is it needed, and what does it mean ----- */
  const need = h('section.card', h('span.eyebrow', 'First'), h('h2', { style: { margin: '6px 0 12px' } }, 'You may not need this'),
    list('ul.muted', [
      h('span', 'Claude Code on the hub’s own computer connects without it: see ', h('a.in-text', { href: '#/ai' }, 'AI connection'), '.'),
      'For your phone or a Raspberry Pi in the same house, choose “In the same house” above. That is safer, because nobody on the internet can reach the hub.',
    ]));
  const meaning = h('section.card', h('span.eyebrow', 'Safety'), h('h2', { style: { margin: '6px 0 12px' } }, 'What being public means'),
    h('p.muted', { style: { 'margin-bottom': '10px' } }, 'With a public address, your dashboard opens from anywhere, and Claude, ChatGPT and equipment elsewhere can connect. This page explains the ways and checks the result. It changes nothing by itself.'),
    list('ul.muted', [
      'Anyone on the internet can open the sign-in page and try. Names with a certificate are listed publicly, so expect strangers.',
      'They need your password, an authenticator code and an approved device. Your password and one recovery code are enough too, so keep those codes safe. Use a long password that you use nowhere else.',
      'Nobody independent has checked this software for security holes. Keep the hub, Node.js and the computer up to date.',
      'This hub can move real hardware. Leave Control off for AI connections until you want it, and give your machines limits of their own that work without the hub.',
    ]),
    d.control.length ? h('div.notice.warn.mt', icon('alert'), h('span', `These connections hold Control now: ${d.control.join(', ')}. If you do not need that yet, revoke them on the `, h('a.in-text', { href: '#/ai' }, 'AI connection'), ' page first.')) : null);

  /* ----- the ways ----- */
  let way = 'server';
  const name = h('input.input', { maxlength: 253, placeholder: 'hub.example.org', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false' });
  const steps = h('div.mt-lg');
  const PRIVATE = /\.(local|localhost|lan|home|corp|internal|test|fritz\.box)$/;
  const chosen = () => {
    const v = name.value.trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/$/, '');
    return /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(v) && !PRIVATE.test(v) ? v : null;
  };
  const restart = (host) => h('div.col',
    h('p', h('b', 'Put your machines into a safe state first.'), ' From now on the hub only answers at the new address. Controllers cannot reach it until they are given that address, and switch to their safe state.'),
    h('p', 'Stop the hub, then start it again with its new address. On Mac and Linux:'), copyRow(`EG_ORIGIN=https://${host} EG_TRUST_PROXY=1 npm start`),
    h('p', 'On Windows, in PowerShell:'), copyRow(`$env:EG_ORIGIN='https://${host}'; $env:EG_TRUST_PROXY='1'; npm start`),
    h('p', h('b', 'If the hub runs as a service'), ', put these two lines into its settings file instead, with administrator rights. On Linux that is ', h('code', '/etc/enriched-gravity/hub.env'), ', on Windows ', h('code', 'C:\\ProgramData\\Enriched Gravity\\hub.env'), '.'),
    copyRow(`EG_ORIGIN=https://${host}`), copyRow('EG_TRUST_PROXY=1'),
    h('p', 'Then run this in the folder you installed it from, also with administrator rights:'), copyRow('npm run service -- restart'),
    h('p.muted', 'Afterwards, give each controller the new address (a small MicroPython board also needs the certificate file its guide describes), and connect AI apps again. Controllers at home then depend on your router leading back to its own public address. Some do not, so test this before you rely on it.'));
  const signIn = h('span', h('b', 'Have a recovery code ready.'), ' At the new address your browser counts as a new device, and the old address no longer works to approve it. Sign in with your password and a recovery code instead of the authenticator code. If you have none left, make new ones under ', h('a.in-text', { href: '#/security' }, 'Security'), ' first.');
  const ways = {
    server: (host) => [
      h('p.muted', 'The hub runs on a server on the internet, so the dashboard opens from anywhere, also when the internet at home is down. Your equipment calls it from where it is, and nothing at home has to be opened.'),
      h('p.muted', h('b', 'Cost: '), 'a small rented server usually costs a monthly fee, and a name of your own a yearly one. The software is free.'),
      list('ol', [
        'Rent a Linux server with 1 GB of memory or more, and point your name to its public address.',
        'Let ports 80 and 443 through in the provider’s firewall.',
        h('span', 'On the server, install Git and ', link('https://docs.docker.com/engine/install/', 'Docker'), '.'),
        h('div.col', h('p', 'Then run these three lines there:'), copyRow('git clone https://github.com/kfost-source/enriched-gravity.git'), copyRow('cd enriched-gravity'), copyRow(`sh deploy/setup.sh ${host}`),
          h('p.muted', 'The last one starts the hub with its own certificate, and shows the address and a setup token.')),
        h('span', 'Open the address and create your account with the token. To take this hub’s projects and history with you, move it over instead: ', link('https://github.com/kfost-source/enriched-gravity/blob/main/docs/hosting.md#move-a-hub-that-you-already-have', 'the steps'), '.'),
      ]),
    ],
    caddy: (host) => [
      h('p.muted', 'Visitors come straight to your own computer, and nobody in between can read along. You need a name, and a router you can set up. ', link('https://caddyserver.com/docs/', 'Caddy'), ' is open source and gets the certificate by itself, free of charge.'),
      h('p.muted', h('b', 'Cost: '), 'a name of your own usually costs a yearly fee. Some routers include a free one, often called dynamic DNS.'),
      list('ol', [
        signIn,
        'Get a name and point it to your home’s public address.',
        `In your router, let ports 80 and 443 lead to this computer. Do not open port ${d.port}, the hub’s own.`,
        h('span', link('https://caddyserver.com/docs/install', 'Install Caddy'), ' on this computer.'),
        h('div.col', h('p', 'Start Caddy, and leave it running:'), copyRow(`caddy reverse-proxy --from ${host} --to 127.0.0.1:${d.port}`),
          h('p.muted', 'On some systems it needs administrator rights for ports 80 and 443. If it says the address is already in use, another program holds those ports. On Linux that can be Caddy’s own service: stop that first.')),
        restart(host),
        'Open the new address, sign in, come back to this page and press Check.',
      ]),
      h('details', h('summary', 'Can my connection do this?'), h('p.muted.mt', 'Some providers share one public address among several customers. Then your router cannot be reached from outside. Look up the internet address on your router’s own status page. If it starts with 10., 192.168., 172.16. to 172.31., or 100.64. to 100.127., this way will not work: ask your provider for a public address, or use the other way.')),
    ],
    funnel: (host) => [
      h('p.muted', 'For when you cannot set up the router, or have no name. ', link('https://tailscale.com/kb/1223/funnel', 'Tailscale Funnel'), ' leads visitors to this computer through a company’s service. The program on your computer is open source. The service is run by the company, needs an account there, and is still marked as beta.'),
      h('p.muted', h('b', 'Cost: '), 'the company says it is part of every plan, the free one too. Check its current terms. The company says it cannot read what passes through, because the encryption ends on your computer.'),
      list('ol', [
        signIn,
        h('span', link('https://tailscale.com/download', 'Install Tailscale'), ' on this computer and sign in to it.'),
        h('div.col', h('p', 'Start Funnel, and leave it running. It asks before it switches anything on, and shows your new address, which ends in .ts.net:'), copyRow(`tailscale funnel ${d.port}`)),
        'Type that address into the field above.',
        restart(host),
        'Open the new address, sign in, come back to this page and press Check.',
      ]),
    ],
  };
  let drawn = null;
  const drawWay = () => {
    const host = name.value.trim() ? chosen() : 'hub.example.org';
    if (drawn === `${way} ${host}`) return; // a button must not vanish under the pointer
    drawn = `${way} ${host}`;
    clear(steps).append(host ? h('div.col.gap-lg', ways[way](host)) : h('p.muted', 'Type a full name that others can reach, such as hub.example.org. The steps appear here.'));
  };
  name.addEventListener('input', drawWay);
  drawWay();
  const how = h('section.card.mt', h('span.eyebrow', 'How'), h('h2', { style: { margin: '6px 0 14px' } }, 'Three ways'),
    segmented([['server', 'On a web server'], ['caddy', 'Your own router and name'], ['funnel', 'Without touching the router']], way, (v) => { way = v; drawWay(); }),
    h('div.mt', field('The address you will use', name, 'Only used to fill in the commands below. It is not sent anywhere.')), steps,
    h('p.hint.mt', 'To go offline again with one of the other two ways, stop Caddy or Funnel, close the ports in the router, and start the hub in a new terminal window with only npm start. The old window still remembers the public address. If the hub runs as a service, take the two lines out of its settings file and restart it instead.'));

  /* ----- the check ----- */
  const result = h('div.col.gap-lg.mt', { 'aria-live': 'polite' });
  const report = (found) => clear(result).append(...found.map((s) => {
    const help = s.code && (HELP[s.id][s.code] || ['Something is not right here.', 'Look at the hub’s messages.']);
    const extra = s.id === 'name' && s.found ? ` It leads to ${s.found.join(', ')}.` : s.dead ? ` Not working: ${s.dead.join(', ')}.` : s.id === 'certificate' && s.state === 'ok' && s.daysLeft !== null ? ` Valid for ${s.daysLeft} more days.` : '';
    return h('div.row.top', h('span.chip', { class: s.state === 'ok' ? 'ok' : 'warn' }, icon(s.state === 'ok' ? 'check' : 'alert', 13), s.state === 'ok' ? 'OK' : s.state === 'warn' ? 'Note' : 'Problem'),
      h('div', h('b', STEPS[s.id]), h('div.small.muted', help ? `${help[0]} ${help[1]}${extra}` : extra.trim() || 'As it should be.')));
  }), found.some((s) => s.state === 'bad')
    ? h('p.muted', 'The check stops at the first problem that hides the rest. Fix it, then check again.')
    : h('div.notice.ok', icon('check'), h('span', 'Seen from here, the address works. One thing the hub cannot check itself: on your phone, turn off Wi-Fi and any private network such as Tailscale, then open the address. If the sign-in page appears, continue under ', h('a.in-text', { href: '#/ai' }, 'AI connection'), '.')));
  const button = h('button.btn.primary', { type: 'button', on: { click: async () => {
    button.disabled = true;
    clear(result).append(h('p.muted', 'Checking. This can take up to 20 seconds.'));
    try {
      report((await api.post('/api/online/check')).steps);
    } catch (e) {
      clear(result);
      toast(e.message, 'bad');
    }
    button.disabled = false;
  } } }, icon('refresh', 15), 'Check');
  const test = h('section.card.mt', h('div.row.between.wrap.top', h('div.grow', h('span.eyebrow', 'Check'), h('h2', { style: { 'margin-top': '6px' } }, 'Does the hub’s address work?'),
    h('p.muted', { style: { 'margin-top': '6px' } }, 'The hub opens its own address, ', h('b.mono', d.origin), ', as a visitor would. It contacts nothing else.')), button), result);

  clear(wrap).append(h('div.split', need, meaning), how, test);
}
