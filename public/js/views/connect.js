// SPDX-License-Identifier: AGPL-3.0-or-later
// Connecting equipment, on the Hardware tab: the ways to do it, the steps for each, and choosing which of the
// readings that arrive become sensors on the dashboard. Loaded only when the tab is opened.
import { h, clear, icon, ago, busy, confirmDialog, copyText, field, modal, select, toast, withUnit } from '../dom.js';
import { api, session } from '../api.js';
import { RECIPES } from '../connect-recipes.js';

// Whoever imports this gets it once it can be drawn as it stays, because a page that moves makes a press land on something else.
await new Promise((done) => {
  document.head.append(h('link', { rel: 'stylesheet', href: '/css/connect.css', on: { load: done, error: done } }));
});
const LOOK_MS = 2000; // how often an open dialog asks whether something has arrived

const copyRow = (text) => h('div.row.top', h('pre.codeblock.grow', { tabindex: 0 }, text), h('button.btn.sm', { type: 'button', 'aria-label': 'Copy', on: { click: () => copyText(text) } }, icon('copy', 14)));
const steps = (items) => h('ol.steps', items.map((x) => (Array.isArray(x) ? h('li', x[0], ...x.slice(1).map((text) => h('div.mt', copyRow(text)))) : h('li', x))));
const cancelled = (e) => { if (e.code !== 'cancelled') toast(e.message, 'bad'); };
/** Repeat `look` until it returns true or the dialog is closed. A lost connection is no reason to stop. */
function watch(look) {
  let open = true, timer = 0;
  const next = async () => {
    try {
      if (open && (await look())) open = false;
    } catch (e) {
      if (e.status === 404) open = false;
    }
    if (open) timer = setTimeout(next, LOOK_MS);
  };
  timer = setTimeout(next, LOOK_MS);
  return () => { open = false; clearTimeout(timer); };
}
const waiting = (text) => h('div.notice.waiting', { role: 'status' }, h('span.dot.pulse'), h('span', text));

/** What a hub's address means for equipment that is somewhere else. */
function reachNote() {
  const { hostname } = new URL(session.state.origin);
  const own = ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
  if (!own && !/\.(local|lan|home|internal|test)$|^(10|127|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(hostname)) return null;
  return h('div.notice.warn', icon('alert'), h('span', own
    ? 'This hub only answers on its own computer (localhost), so other equipment cannot reach it yet. '
    : `This hub’s address (${hostname}) only works inside your own network, so equipment elsewhere cannot reach it. `, h('a.in-text', { href: '#/online' }, 'How to go online')));
}

/**
 * @param app { path, project(), reload(), addNode(), lost() }: the open project, and what the page can do with it
 */
export function connectSection(host, app) {
  const { path } = app;
  const linkOf = async (id) => (await api.get(`${path}/links`, { background: true })).links.find((l) => l.id === id);
  const changed = async () => {
    window.dispatchEvent(new Event('eg:projects-changed'));
    await app.reload().catch(() => {});
  };

  /* ----- choosing readings ----- */
  function readingsDialog(link) {
    const project = app.project(), sensors = project.channelDefs.filter((c) => c.kind === 'sensor');
    const chosen = new Map(), known = new Set(); // name -> what the owner typed
    const list = h('ul.found'), error = h('p.error', { role: 'alert' });
    const live = h('input', { type: 'checkbox', checked: true });
    const add = h('button.btn.primary', { type: 'button' });
    const none = h('p.muted', { role: 'status' }, 'Nothing has arrived yet. This list fills by itself.');
    const count = () => {
      add.textContent = chosen.size ? `Add ${chosen.size} to the dashboard` : 'Add to the dashboard';
      add.disabled = !chosen.size;
    };
    const shows = new Map(); // name -> the element with the value, so that a new one does not redraw what is being typed
    const text = (f) => (f.value === null ? 'Value shown once added' : f.type === 'boolean' ? (f.value ? 'On' : 'Off') : withUnit({ ...f.suggest, unit: f.unit || f.suggest.unit }, f.value));

    function row(f) {
      const value = h('span.value.muted', text(f));
      shows.set(f.name, value);
      const name = h('span.name.grow', h('b', f.suggest.label), h('div.small.faint.mono', f.name));
      if (f.channel) {
        const c = app.project().channelDefs.find((x) => x.key === f.channel);
        const stop = h('button.btn.sm', { type: 'button', 'aria-label': `Stop showing ${f.suggest.label}`, on: { click: busy(async () => {
          try {
            draw((await api.post(`/api/links/${link.id}/fields`, { remove: [f.name] })).link, true);
            await changed();
          } catch (e) {
            cancelled(e);
          }
        }) } }, 'Stop');
        return h('li', h('div.row', name, value, h('span.chip.ok', icon('check', 13), c ? c.label : 'On the dashboard'), stop));
      }
      const s = f.suggest, form = h('div.form.hidden'), tick = h('input', { type: 'checkbox' });
      const label = h('input.input', { maxlength: 60, value: s.label }), unit = h('input.input', { maxlength: 12, value: s.unit ?? '' });
      const low = h('input.input', { type: 'number', step: 'any', value: s.min ?? 0 }), high = h('input.input', { type: 'number', step: 'any', value: s.max ?? 1 });
      const fits = sensors.filter((c) => (c.type === 'boolean') === (f.type === 'boolean'));
      let to = '';
      const own = [Object.assign(field('Name', label), { className: 'field label' }), ...(f.type === 'boolean' ? [] : [field('Unit', unit), field('Lowest', low), field('Highest', high)])];
      const where = fits.length ? Object.assign(field('Show it as', select([['', 'A new sensor'], ...fits.map((c) => [c.key, c.label])], '', (v) => { to = v; for (const el of own) el.classList.toggle('hidden', !!v); })), { className: 'field wide' }) : null;
      form.append(...[where, ...own].filter(Boolean));
      const said = () => (to ? { name: f.name, to } : { name: f.name, label: label.value, ...(f.type === 'boolean' ? {} : { unit: unit.value, min: Number(low.value), max: Number(high.value) }) });
      tick.addEventListener('change', () => {
        form.classList.toggle('hidden', !tick.checked);
        if (tick.checked) chosen.set(f.name, said);
        else chosen.delete(f.name);
        count();
      });
      return h('li', h('label.check', tick, name, value), form);
    }

    /** Only what is new is added, unless something was put on the dashboard or taken off it. */
    function draw(next, all) {
      link = next;
      if (all) { clear(list); known.clear(); chosen.clear(); shows.clear(); }
      for (const f of link.fields) {
        if (known.has(f.name)) shows.get(f.name).textContent = text(f);
        else { known.add(f.name); list.append(row(f)); }
      }
      none.classList.toggle('hidden', !!link.fields.length);
      count();
    }
    draw(link, true);

    add.addEventListener('click', busy(async () => {
      error.textContent = '';
      try {
        if (app.project().sim && live.checked) await api.patch(path, { sim: false });
        const n = chosen.size;
        await api.post(`/api/links/${link.id}/fields`, { add: [...chosen.values()].map((said) => said()) });
        await changed();
        m.close();
        toast(n === 1 ? 'The reading is on the dashboard' : `${n} readings are on the dashboard`, 'ok');
        location.hash = `#/p/${project.id}/dashboard`;
      } catch (e) {
        if (e.code !== 'cancelled') error.textContent = e.message;
      }
    }));
    const m = modal({
      title: `Readings from ${link.name}`, wide: true,
      body: h('div.col.gap-lg',
        h('p.muted', 'Tick what you want to see. Each one becomes a sensor with its own live value, chart and history.'), none, list,
        link.full ? h('p.hint', 'This equipment sends more readings than the hub lists. Only the first 200 are shown.') : null,
        project.sim ? h('label.check', live, h('span', h('b', 'Show live hardware from now on'), h('div.small.muted', 'This project runs on the built-in simulation. Live readings stay hidden until it is switched over. Nothing that was simulated is mixed in.'))) : null,
        error, h('div', add)),
      actions: [{ label: 'Close' }], onClose: () => stop(),
    });
    const stop = watch(async () => { const l = await linkOf(link.id); if (l) draw(l); return !l; });
  }

  /* ----- equipment that calls a secret address ----- */
  function addressDialog(link, secret, recipe) {
    const url = `${session.state.origin}/api/in/${secret}`, news = h('div', waiting('Waiting for the first message. This updates by itself.'));
    const since = link.lastSeen || 0;
    const m = modal({
      title: `Connect ${link.name}`, wide: true,
      body: h('div.col.gap-lg', reachNote(),
        h('div.notice.warn', icon('key'), h('span', 'The address below is a secret: whoever has it can send readings here, and nothing else. It is shown only now. If it gets lost, make a new one on the Hardware tab.')),
        steps(recipe.steps(url)), recipe.note ? h('p.hint', recipe.note) : null, news),
      actions: [{ label: 'Close' }], onClose: () => stop(),
    });
    const stop = watch(async () => {
      const l = await linkOf(link.id);
      if (!l) return true;
      if (!(l.lastSeen > since)) return false;
      const n = l.fields.length;
      clear(news).append(n
        ? h('div.notice.ok', { role: 'status' }, icon('check'), h('div.grow', h('b', 'It works. '), n === 1 ? 'One reading has arrived.' : `${n} readings have arrived.`), h('button.btn.primary', { type: 'button', on: { click: () => { m.close(); readingsDialog(l); } } }, 'Choose what to show'))
        : h('div.notice.warn', { role: 'status' }, icon('alert'), h('span', 'A message arrived, but there was no reading in it. Send numbers or on/off values, such as {"temperature": 21.5}.')));
      return n > 0;
    });
  }

  function newAddress() {
    let recipe = RECIPES.at(-1);
    const name = h('input.input', { maxlength: 60, placeholder: 'Such as Pump station' });
    const kinds = h('div.choices.kinds', { role: 'group', 'aria-label': 'What do you want to connect?' }, RECIPES.map((r) => h('button.choice', { type: 'button', 'data-id': r.id, 'aria-pressed': 'false', on: { click: () => pick(r) } }, h('b', r.name), h('span', r.about))));
    const pick = (r) => { recipe = r; for (const b of kinds.children) b.setAttribute('aria-pressed', String(b.dataset.id === r.id)); };
    pick(recipe);
    modal({
      title: 'What do you want to connect?', wide: true,
      body: h('div.col.gap-lg', kinds, field('Name', name, 'How you want to call it here.')),
      actions: [{ label: 'Cancel' }, { label: 'Make its address', kind: 'primary', run: async (close) => {
        try {
          const r = await api.post(`${path}/links`, { name: name.value.trim() || (recipe.id === 'other' ? 'Equipment' : recipe.name), connector: recipe.id });
          close();
          addressDialog(r.link, r.secret, recipe);
          await changed();
        } catch (e) {
          cancelled(e);
        }
      } }],
    });
  }

  async function renew(link) {
    if (!(await confirmDialog('Make a new address?', `The present address of “${link.name}” stops working at once. Its sensors and history stay.`, 'Make a new one'))) return;
    try {
      const r = await api.post(`/api/links/${link.id}/secret`);
      addressDialog(r.link, r.secret, RECIPES.find((x) => x.id === link.connector) || RECIPES.at(-1));
    } catch (e) {
      cancelled(e);
    }
  }
  async function remove(link) {
    if (!(await confirmDialog('Remove this equipment?', `“${link.name}” can no longer send readings. The sensors it brought and their history stay in the project.`, 'Remove'))) return;
    try {
      await api.del(`/api/links/${link.id}`);
      await changed();
      draw();
    } catch (e) {
      cancelled(e);
    }
  }

  /* ----- a program where the equipment is ----- */
  async function pairDialog() {
    let r;
    try {
      r = await api.post(`${path}/pairing`);
    } catch (e) {
      return cancelled(e);
    }
    const until = performance.now() + r.seconds * 1000, before = new Set(app.project().nodeList.map((n) => n.id));
    const news = h('div', waiting('Waiting for the program to call. This updates by itself.')), left = h('span.num');
    const tick = () => { const s = Math.max(0, Math.round((until - performance.now()) / 1000)); left.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
    tick();
    const clock = setInterval(tick, 1000);
    let node = null;
    const m = modal({
      title: 'Connect a program at your equipment', wide: true,
      body: h('div.col.gap-lg', reachNote(),
        steps([
          h('span', 'Choose a computer near the equipment that stays on, such as a Raspberry Pi. It needs Python 3.8 or newer, and nothing else.'),
          h('span', 'Get the program and unpack it there: ', h('div.mt', h('a.btn.sm', { href: '/api/hardware.zip', download: '' }, icon('down', 14), 'Download the program'))),
          ['In a terminal, go into the unpacked folder “enriched-gravity” and run this line. On Mac and Linux:', `python3 hardware/home.py ${session.state.origin} ${r.code}`],
          ['On Windows:', `py hardware\\home.py ${session.state.origin} ${r.code}`],
          'The program asks what you have, such as an MQTT server, Wi-Fi plugs or a solar inverter, shows what it finds, and sends the names only after your yes.',
          'Later, the same line without the address and the code starts it again.',
        ]),
        h('p.hint', 'The code works once. Time left: ', left), news),
      actions: [{ label: 'Close' }], onClose: () => { stop(); clearInterval(clock); },
    });
    const stop = watch(async () => {
      if (!node) {
        node = (await api.get(path, { background: true })).project.nodeList.find((n) => !before.has(n.id));
        if (node) {
          clear(news).append(waiting(`${node.name} is connected. Waiting for what it finds.`));
          changed();
        } else if (performance.now() > until) {
          clear(news).append(h('div.notice.warn', { role: 'status' }, icon('alert'), h('span', 'The code has run out. Close this and start again for a new one.')));
          return true;
        }
        return false;
      }
      const l = (await api.get(`${path}/links`, { background: true })).links.find((x) => x.node === node.id && x.fields.length);
      if (!l) return false;
      clear(news).append(h('div.notice.ok', { role: 'status' }, icon('check'), h('div.grow', h('b', `${node.name} is connected. `), l.fields.length === 1 ? 'It found one reading.' : `It found ${l.fields.length} readings.`), h('button.btn.primary', { type: 'button', on: { click: () => { m.close(); readingsDialog(l); } } }, 'Choose what to show')));
      return true;
    });
  }

  /* ----- the section on the page ----- */
  const way = (ic, title, text, more, go) => h('button.choice', { type: 'button', on: { click: busy(go) } }, icon(ic, 22), h('b', title), h('span', text), h('small', more));
  const list = h('div');
  function draw() {
    const links = app.project().linkList || [];
    clear(list);
    if (!links.length) return;
    const open = (id) => busy(async () => {
      try {
        const l = await linkOf(id);
        if (l) readingsDialog(l);
      } catch (e) {
        cancelled(e);
      }
    });
    list.append(h('div.table-wrap.mt', h('table.table', h('thead', h('tr', h('th', 'Equipment'), h('th', 'Status'), h('th', 'Last seen'), h('th', 'On the dashboard'), h('th', h('span.sr-only', 'Actions')))),
      h('tbody', links.map((l) => h('tr', h('td', l.name),
        h('td', app.lost() ? h('span.chip.warn', h('span.dot'), 'Not known') : l.online ? h('span.chip.ok', h('span.dot.pulse'), 'Online') : !l.node && l.address === false ? h('span.chip.warn', { 'data-tip': 'Its old address ended before a backup was restored. Make a new one, and give it to the equipment.' }, h('span.dot'), 'Needs a new address') : h('span.chip', h('span.dot'), l.lastSeen || l.node ? 'Offline' : 'Nothing yet')),
        h('td', ago(l.lastSeen)), h('td.small', l.channels.length ? l.channels.map((k) => app.project().channelDefs.find((c) => c.key === k)?.label ?? k).join(', ') : '–'),
        h('td', h('div.row.wrap', h('button.btn.sm', { type: 'button', on: { click: open(l.id) } }, icon('plus', 14), 'Readings'),
          l.node ? null : h('button.btn.sm', { type: 'button', on: { click: () => renew(l) } }, icon('key', 14), 'New address'),
          l.node ? null : h('button.btn.sm.danger', { type: 'button', on: { click: () => remove(l) } }, icon('trash', 14), 'Remove')))))))));
  }
  host.append(h('section.card.connect', h('span.eyebrow', 'Connect equipment'), h('h2', { style: { margin: '6px 0 14px' } }, 'Where do the readings come from?'),
    h('div.choices',
      way('wave', 'It can use the internet', 'Home Assistant, Shelly, ESPHome, LoRaWAN, Node-RED, a script, or any service with webhooks.', 'Gets a secret address to send to', newAddress),
      way('device', 'It is on a network of its own', 'A program near the equipment finds devices that use MQTT (Zigbee2MQTT, ESPHome, Tasmota and others), Wi-Fi plugs and sensors such as Shelly, solar inverters, batteries and power meters, and passes on the readings you pick. No ports to open. A switch it finds works only after you approve it on that computer: DEVICES.md in the download says how.', 'Pairs with a code', pairDialog),
      way('chip', 'My own controller board', 'ESP32, Pico W or Raspberry Pi with sensors, pumps, valves or relays. The way to go if you want to switch outputs.', 'Gets a signing key', app.addNode)),
    list));
  draw();
}
