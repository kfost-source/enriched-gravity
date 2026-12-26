// SPDX-License-Identifier: AGPL-3.0-or-later
// "In the same house": open the hub to the home network, and the steps for each device there.
// The hub does this by itself and touches neither the firewall nor the router.
import { h, clear, icon, busy, confirmDialog, copyText, field, segmented, select, toast } from '../dom.js';
import { api, session } from '../api.js';
import { qrFigure } from './auth.js';

const LOOK_MS = 3000;
const copyRow = (text) => h('div.row.top', h('pre.codeblock.grow', { tabindex: 0 }, text), h('button.btn.sm', { type: 'button', 'aria-label': 'Copy', on: { click: () => copyText(text) } }, icon('copy', 14)));
const list = (tag, items) => h(tag, { style: { margin: 0, 'padding-left': '18px', display: 'grid', gap: tag === 'ol' ? '12px' : '4px' } }, items.filter(Boolean).map((t) => h('li', t)));
const save = () => h('a.btn.sm', { href: '/api/home/certificate', download: '' }, icon('save', 14), 'Save the certificate');
const SEND = 'Send the file to the other device in a way that only you use, such as AirDrop, a cable, or an e-mail to yourself. Never install a certificate that reaches you in any other way.';

/** The steps for one kind of device. `d` is what the hub says about its address. */
const DEVICES = {
  iphone: ['iPhone or iPad', () => [
    h('div.col', h('p', 'Save the certificate on this computer. ', SEND), h('div', save())),
    'On the iPhone, open the file. In Settings, tap “Profile Downloaded”, then Install. If you do not see that line, look under General, then VPN & Device Management.',
    'In Settings, open General, then About, then Certificate Trust Settings, and switch on the line that begins with “Enriched Gravity”.',
    'Point the camera at the code above. The sign-in page opens in Safari.',
  ]],
  android: ['Android', () => [
    h('div.col', h('p', 'Save the certificate on this computer. ', SEND), h('div', save())),
    'On the phone, open Settings, then Security & privacy, More security settings, Encryption & credentials, Install a certificate, CA certificate. Other makers use other words: search the settings for “CA certificate”.',
    'Android warns that such a certificate can let others read along. This one cannot: it only counts for this hub. Choose “Install anyway”, then the file.',
    'Point the camera at the code above, and open the address in Chrome. Firefox does not use certificates from the settings by itself.',
  ]],
  computer: ['Another computer', () => [
    h('div.col', h('p', 'Save the certificate on this computer. ', SEND), h('div', save())),
    'On Windows, open the file and press Install Certificate. Choose Current User, then “Place all certificates in the following store”, then Trusted Root Certification Authorities.',
    'On a Mac, open the file. Then double-click it in Keychain Access, open Trust, and choose Always Trust.',
    'On Linux, search the settings of the browser for “certificates”, and import the file under Authorities.',
    'Open the address above in the browser.',
  ]],
  pi: ['Raspberry Pi', () => [
    'In your project, open the Hardware tab and choose “A program fetches them”. The program you download there brings the certificate with it. Only that program trusts it, not the whole Raspberry Pi.',
    h('div.col', h('p', 'Copy the download to the Raspberry Pi and unpack it there, for example:'), copyRow(`scp enriched-gravity-hardware-${session.state.version}.zip pi@raspberrypi.local:`), copyRow(`unzip enriched-gravity-hardware-${session.state.version}.zip`)),
    'Run the line that the Hardware tab shows.',
  ]],
};
const SIGN_IN = h('span', 'Sign in. The new device then shows a code: approve it on this computer under ', h('a.in-text', { href: '#/security' }, 'Security'), '. Afterwards, add the page to the home screen or the bookmarks, and always open it from there.');

const firewall = (d, port) => ({
  win32: 'Windows asks once whether Node.js may be reached. Allow it for private networks only. If it never asked, or the hub runs as a service: open Windows Security, then Firewall & network protection, then “Allow an app through firewall”, and add node.exe for private networks. Your home network must also be set to “Private network” in the Windows settings.',
  darwin: 'If the firewall of this Mac is on, it asks whether “node” may accept incoming connections. Allow it. You find it later in System Settings under Network, then Firewall.',
}[d.system] ?? h('span', 'If this computer has a firewall, let your home network through. With ufw, that is: ', h('code', `sudo ufw allow from ${d.network} to any port ${port} proto tcp`)));

export async function homeSection(host) {
  let d, device = 'iphone', drawn = '';
  const ask = (what, body) => busy(async () => {
    try {
      take(await api.post(`/api/home/${what}`, body()));
      if (what === 'open') toast('Open to your home network', 'ok');
    } catch (e) {
      if (e.code !== 'cancelled') toast(e.message, 'bad');
    }
  });
  const there = () => d.networks.some((n) => n.network === d.network && n.device === d.device);
  const here = () => [d.origin, d.plain].includes(location.origin); // this page is open on the phone

  function closed() {
    if (!d.possible) {
      return h('div.notice.mt', icon('home'), session.state.origin.startsWith('https:')
        ? h('span', 'This hub already has an address for other devices: ', h('b.mono', session.state.origin), '. Open it there on your phone.')
        : 'This hub was started with network settings of its own, for example in a container. Give it an address under “From anywhere”.');
    }
    return h('div.mt', choose('Open to my home network', '.primary'));
  }
  /** Which network, if there are several, and the button that opens the hub to it. */
  function choose(label, look = '') {
    if (!d.networks.length) return h('div.notice.warn', icon('alert'), 'This computer is in no home network now. Connect it to your router first, by cable or Wi-Fi.');
    const several = d.networks.length > 1, called = (n) => `${n.device}: ${n.address}`;
    let at = several ? null : d.networks[0];
    const button = h(`button.btn${look}`, { type: 'button', disabled: several, on: { click: ask('open', () => ({ network: at.network, device: at.device })) } }, icon('home', 15), label);
    return h('div.col.gap-lg',
      several ? field('Which one is your home network?', select([['', 'Choose'], ...d.networks.map((n, i) => [String(i), called(n)])], '', (v) => { at = d.networks[v]; button.disabled = !v; }),
        'This computer is in several networks. Yours at home begins with the same numbers as the address of your router, and is often called Wi-Fi, Ethernet, en0, eth0 or wlan0. Never choose one of a VPN, often called tun, utun or wg: strangers may be in it.') : h('p.small.muted', 'The network that this computer is in now is ', h('b', called(at)), '. Open it only if that is yours at home, not the one of a VPN or a café.'),
      h('div', button));
  }

  function draw() {
    const chip = h('span.chip', { class: d.works ? 'ok' : d.on ? 'warn' : '' }, h('span.dot'), d.works ? 'Open' : d.on ? 'Not reachable now' : 'Closed');
    const port = d.origin && new URL(d.origin).port;
    const close = h('button.btn', { type: 'button', on: { click: ask('close', () => ({})) } }, icon('lock', 15), 'Close');
    const anew = busy(async () => {
      if (await confirmDialog('Make a new certificate?', 'Every device then needs the new one, and programs have to be downloaded again. Remove the old one from your devices.', 'Make a new one')) await ask('open', () => ({ network: d.network, device: d.device, anew: true }))();
    });
    const status = h('section.card', h('div.row.between', h('span.eyebrow', 'Home network'), chip), h('h2', { style: { margin: '6px 0 12px' } }, d.on ? 'Open to your home network' : 'Open the hub to your home network'),
      h('p.muted', 'Your phone, a tablet or a Raspberry Pi can then reach this hub at a second, encrypted address. On the hub’s own computer everything stays as it is.'),
      !d.on ? closed() : h('div.col.gap-lg.mt',
        d.works
          ? h('div.enrol', qrFigure(d.origin, 'QR code with the address', 'Scan with your phone'), h('div.col.gap-lg', h('div', h('span.eyebrow', 'The address'), copyRow(d.origin)),
            d.plain && d.plain !== d.origin ? h('div', h('span.eyebrow', 'If a device does not find that name'), copyRow(d.plain)) : null))
          : h('div.notice.warn', icon('alert'), h('span', there() ? `The address could not be opened${d.problem === 'EADDRINUSE' ? ', because another program uses its port' : ''}. The hub goes on trying. If it stays like this, press Close and open it again.` : 'This computer is not in the network that you opened, or it is there in another way, such as by cable instead of Wi-Fi. The address comes back when it is as it was.')),
        d.works ? h('p.small.muted', { role: 'status' }, d.reached ? 'A device has reached this address.' : 'No other device has reached this address yet.') : null,
        d.certificate.renamed && !here() ? h('div.notice.warn', icon('alert'), h('span.grow', 'This computer has another name than when the certificate was made. Until you make a new one, use the address with the number.'), h('button.btn.sm', { type: 'button', on: { click: anew } }, 'New certificate')) : null,
        !d.works && d.networks.length && !there() ? choose('Open it here instead') : null,
        h('div', close)));
    const meaning = h('section.card', h('span.eyebrow', 'Safety'), h('h2', { style: { margin: '6px 0 12px' } }, 'What this means'),
      list('ul.muted', [
        'Everybody in your home network can then open the sign-in page and try. They need your password, an authenticator code and an approved device. Your password and one recovery code are enough too, so keep those codes safe.',
        'The hub answers only in this one network, never to the internet. Do not lead a port of your router to it.',
        'In another Wi-Fi it is closed by itself. A few networks use the same numbers as yours, so press Close before you take this computer along.',
        'AI connections and the secret addresses for readings stay at the address on this computer.',
        'The hub makes a certificate, so that your devices can tell it from an impostor. It only counts for this computer in this network, and the key that could make more of them is thrown away at once.',
      ]));
    const steps = h('div.mt-lg'), drawSteps = () => clear(steps).append(list('ol', [...DEVICES[device][1](), ...(device === 'pi' ? [] : [SIGN_IN])]), device === 'pi'
      ? h('p.hint.mt', 'A small board such as an ESP32 cannot use this address, because its software refuses the certificate. Let the program on the Raspberry Pi read it, for example through MQTT, or give the hub a public address.') : '');
    drawSteps();
    const how = d.works && !here() ? h('section.card.mt', h('span.eyebrow', 'How'), h('h2', { style: { margin: '6px 0 14px' } }, 'Connect a device'),
      segmented(Object.entries(DEVICES).map(([id, [name]]) => [id, name]), device, (v) => { device = v; drawSteps(); }), steps,
      h('details.mt', h('summary', 'If it does not open'), h('div.mt', list('ul.muted', [
        firewall(d, port),
        'The device must be in the same Wi-Fi or on the same router. Guest networks keep devices apart.',
        d.plain && d.plain !== d.origin ? `Some devices do not find the name, for example Android before version 12. Use ${d.plain} there. For the browser that is another place, so it asks for a sign-in and an approval of its own.`
          : !d.plain ? 'The certificate is from another network, so the address goes by name only. If a device does not find that name, make a new certificate.' : null,
        'If the browser warns about the certificate, do not go on. The certificate is not installed yet, or something else answers in the hub’s place.',
      ]))),
      h('details.mt', h('summary', 'Make a new certificate'), h('div.col.mt', h('p.muted', `Yours is good until ${new Date(d.certificate.until).toLocaleDateString(undefined, { year: 'numeric', month: 'long' })}, also when the router gives this computer a new number. Make a new one if this computer got another name, or if somebody else may have read the hub’s data folder.`),
        h('div', h('button.btn', { type: 'button', on: { click: anew } }, icon('refresh', 15), 'Make a new certificate')))),
      h('p.hint.mt', 'When a device is not yours any more, revoke it under Security. If you no longer need the address, press Close and remove the certificate from your devices.')) : null;
    clear(host).append(h('div.split', status, meaning), ...(how ? [how] : []));
  }

  /** What the hub said. The page is only drawn again if that is news, so that nothing moves while somebody reads. */
  function take(next) {
    d = next;
    session.state.home = d.origin;
    const now = JSON.stringify(d);
    if (now !== drawn) draw();
    drawn = now;
  }
  take(await api.get('/api/home'));
  const timer = setInterval(async () => {
    if (!host.isConnected) return clearInterval(timer);
    if (!host.matches('.hidden') && !document.hidden) await api.get('/api/home', { background: true }).then(take, () => {});
  }, LOOK_MS);
}
