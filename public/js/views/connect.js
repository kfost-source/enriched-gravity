// SPDX-License-Identifier: AGPL-3.0-or-later
// Connecting equipment, on the Hardware tab: the ways to do it, the steps for each, and choosing which of the
// readings that arrive become sensors on the dashboard. Loaded only when the tab is opened.
import { h, clear, icon, ago, busy, confirmDialog, copyText, field, modal, select, takenNote, toast, withUnit } from '../dom.js';
import { api, session } from '../api.js';
import { freeName, namesIn } from '../names.js';
import { RECIPES, usualRange, whose } from '../connect-recipes.js';
import { goLive } from '../live.js';

// Whoever imports this gets it once it can be drawn as it stays, because a page that moves makes a press land on something else.
await new Promise((done) => {
  document.head.append(h('link', { rel: 'stylesheet', href: '/css/connect.css', on: { load: done, error: done } }));
});
const LOOK_MS = 2000; // how often an open dialog asks whether something has arrived

/** @param whole a part of the text that must not break across lines, because someone may type it by hand */
const copyRow = (text, whole = '') => {
  const [before, after] = whole ? text.split(whole) : [];
  return h('div.row.top', h('pre.codeblock.grow', { tabindex: 0, class: /\s/.test(text) ? '' : 'one-word' }, whole ? [before, h('b.whole', whole), after] : text), h('button.btn.sm', { type: 'button', 'aria-label': 'Copy', on: { click: () => copyText(text) } }, icon('copy', 14)),
    whole && navigator.share ? h('button.btn.sm', { type: 'button', on: { click: () => navigator.share({ text }).catch(() => {}) } }, icon('share', 14), 'Send') : null);
};
const steps = (items) => h('ol.steps', items.map((x) => (Array.isArray(x) ? h('li', x[0], ...x.slice(1).map((text) => h('div.mt', copyRow(text)))) : h('li', x))));
/** The lower edge of a dialog stays in sight: the place for what it waits for, and for what to press next. */
const footOf = (m) => m.card.querySelector('.actions');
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

/** Only programs on the hub's own computer can use its address. */
const onlyHere = () => ['localhost', '127.0.0.1', '[::1]'].includes(new URL(session.state.origin).hostname);
/** What a hub's address means for equipment that is somewhere else. `local`: what still works on the hub's own computer, for what could also use the address for the home network. */
function reachNote(local = '') {
  const { hostname } = new URL(session.state.origin);
  const own = onlyHere();
  if (!own && !/\.(local|lan|home|internal|test)$|^(10|127|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(hostname)) return null;
  return h('div.notice.warn', icon('alert'), h('span', own
    ? session.state.home ? 'What sends by itself cannot use the hub’s address for the home network, because it does not know the hub’s certificate. It needs a public address. ' : `This hub only answers on its own computer (localhost), so nothing else can reach it yet. ${local}`
    : `This hub’s address (${hostname}) only works inside your own network, so equipment elsewhere cannot reach it. `, h('a.in-text', { href: local ? '#/online' : '#/online/anywhere' }, local ? 'Use this hub from other devices' : 'How to go online')));
}

/**
 * @param app { path, project(), reload(), redraw(), removeNode(node), lost() }: the open project, and what the page can do with it
 * @returns {{ addNode }} for the button in the list of controllers
 */
export function connectSection(host, app) {
  const { path } = app;
  const linkOf = async (id) => (await api.get(`${path}/links`, { background: true })).links.find((l) => l.id === id);
  const changed = async () => {
    window.dispatchEvent(new Event('eg:projects-changed'));
    await app.reload().catch(() => {});
  };

  /**
   * Whether a project may go to live hardware without being asked about it: only while there is nothing at all in it.
   * A schedule can outlast the output it was made for, so that is looked up. If in doubt, the owner is asked.
   */
  async function nothingYet() {
    if (app.project().channelDefs.length) return false;
    try {
      const { doc } = await api.get(`${path}/automation`, { background: true });
      return !doc.programs.length && !Object.keys(doc.limits).length;
    } catch {
      return false;
    }
  }

  /* ----- choosing readings ----- */
  async function readingsDialog(link) {
    const project = app.project(), sensors = namesIn(project).filter((c) => c.kind === 'sensor');
    const chosen = new Map(), known = new Set(); // name -> the reading, and what the owner typed: said()
    const here = location.hash;
    let empty = project.sim && (await nothingYet()); // then there is no simulation to keep
    if (location.hash !== here) return; // the owner has gone on
    const list = h('ul.found'), error = h('p.error', { role: 'alert' }), rows = new Map(); // name -> { li, tick }, of those that can be picked
    const live = h('input', { type: 'checkbox', checked: true }), source = h('div');
    const drawSource = () => {
      if (!project.sim) return;
      clear(source).append(empty
        ? h('p.hint', 'Adding these shows live readings: the project leaves the built-in simulation, which has nothing in it yet.')
        : h('label.check', live, h('span', h('b', 'Show live hardware from now on'), h('div.small.muted', 'This project runs on the built-in simulation. Live readings stay hidden until it is switched over. Nothing that was simulated is mixed in.'))));
    };
    const add = h('button.btn.primary', { type: 'button' });
    const none = h('p.muted', { role: 'status' }, 'Nothing has arrived yet. This list fills by itself.');
    let isMany = false; // several are ticked at once, and their names are looked at afterwards
    const all = h('input', { type: 'checkbox', on: { change: () => { const on = all.checked; isMany = true; for (const { tick } of inSight()) if (tick.checked !== on) tick.click(); isMany = false; mindNames(); } } }), allText = h('b');
    const find = h('input.input', { type: 'search', placeholder: 'Find a reading', 'aria-label': 'Find a reading', on: { input: () => {
      const want = find.value.trim().toLowerCase();
      for (const li of list.children) li.classList.toggle('hidden', !li.dataset.words.includes(want));
      count();
    } } });
    const head = h('div.row.wrap.found-head', h('label.check.all.grow', all, allText), find);
    const inSight = () => [...rows.values()].filter(({ li }) => !li.classList.contains('hidden'));
    const count = () => {
      const seen = inSight(), ticked = seen.filter(({ tick }) => tick.checked).length;
      all.checked = !!seen.length && ticked === seen.length;
      all.indeterminate = ticked > 0 && ticked < seen.length;
      all.disabled = !seen.length;
      allText.textContent = seen.length < rows.size ? `Pick these ${seen.length}` : `Pick all ${rows.size}`;
      head.classList.toggle('hidden', rows.size < 2);
      find.classList.toggle('hidden', known.size <= 12);
      add.textContent = chosen.size ? `Add ${chosen.size} to the dashboard` : 'Add to the dashboard';
      add.disabled = !chosen.size;
    };
    const shows = new Map(); // name -> writes the value into its element, so that a new one does not redraw what is being typed
    const text = (f) => (f.value === null ? (f.type === 'boolean' ? `${f.suggest.labels?.[1] ?? 'On'} or ${(f.suggest.labels?.[0] ?? 'off').toLowerCase()}` : f.suggest.unit) : f.type === 'boolean' ? withUnit(f.suggest, f.value) : withUnit({ ...f.suggest, unit: f.unit || f.suggest.unit }, f.value));

    /** Of those with one name, the first may keep it. */
    function mindNames() {
      if (isMany) return;
      const names = app.project().channelDefs.map((c) => c.label);
      for (const { said, taken } of chosen.values()) {
        const { label, to } = said();
        taken.set(label, to ? null : freeName(label, names));
        if (!to) names.push(label);
      }
    }
    function row(f) {
      const value = h('span.value.muted', text(f));
      const by = f.from ? h('div.small.muted', whose(f)) : null;
      by?.classList.toggle('hidden', !f.channel && !f.from.length);
      shows.set(f.name, (g) => { value.textContent = text(g); if (by && g.from) { by.textContent = whose(g); by.classList.toggle('hidden', !g.channel && !g.from.length && !tick.checked); } });
      const title = h('b', f.suggest.label), name = h('span.name.grow', title, h('div.small.faint.mono', f.name)), tick = h('input', { type: 'checkbox' });
      if (f.channel) {
        const c = namesIn(app.project()).find((x) => x.key === f.channel);
        const stop = h('button.btn.sm', { type: 'button', 'aria-label': `Stop showing ${f.suggest.label}`, on: { click: busy(async () => {
          try {
            draw((await api.post(`/api/links/${link.id}/fields`, { remove: [f.name] })).link, true);
            await changed();
          } catch (e) {
            cancelled(e);
          }
        }) } }, 'Stop');
        return h('li', h('div.row', name, value, h('span.chip.ok', icon('check', 13), c && (c.name ?? c.label) !== f.suggest.label ? `Shown as ${c.label}` : 'On the dashboard'), stop), by);
      }
      const s = { ...f.suggest, ...(f.value === null && usualRange(f.suggest)) }, form = h('div.form.hidden');
      const change = h('button.btn.sm.unseen', { type: 'button', 'aria-expanded': 'false', 'aria-label': `Change ${s.label}`, on: { click: () => change.setAttribute('aria-expanded', String(!form.classList.toggle('hidden'))) } }, 'Change');
      const label = h('input.input', { maxlength: 60, value: s.label }), unit = h('input.input', { maxlength: 12, value: s.unit ?? '' });
      const low = h('input.input', { type: 'number', step: 'any', value: s.min ?? 0 }), high = h('input.input', { type: 'number', step: 'any', value: s.max ?? 1 });
      const fits = sensors.filter((c) => (c.type === 'boolean') === (f.type === 'boolean'));
      let to = '';
      const own = [Object.assign(field('Name', label), { className: 'field label' }), ...(f.type === 'boolean' ? [] : [field('Unit', unit), field('Lowest', low), field('Highest', high)])];
      const where = fits.length ? Object.assign(field('Show it as', select([['', 'A new sensor'], ...fits.map((c) => [c.key, c.label])], '', (v) => { to = v; for (const el of own) el.classList.toggle('hidden', !!v); mindNames(); })), { className: 'field wide' }) : null;
      const taken = takenNote((free) => { label.value = free; renamed(); change.focus(); }, false);
      const renamed = () => { title.textContent = label.value.trim() || s.label; mindNames(); };
      label.addEventListener('input', renamed);
      form.append(...[where, ...own].filter(Boolean));
      const said = () => (to ? { name: f.name, to } : { name: f.name, label: label.value, ...(f.type === 'boolean' ? {} : { unit: unit.value, min: Number(low.value), max: Number(high.value) }) });
      tick.addEventListener('change', () => {
        by?.classList.toggle('hidden', !tick.checked && !f.from.length);
        change.classList.toggle('unseen', !tick.checked); // it keeps its place, so that nothing moves
        if (!tick.checked) { form.classList.add('hidden'); change.setAttribute('aria-expanded', 'false'); }
        if (tick.checked) chosen.set(f.name, { ...f, said, taken });
        else {
          chosen.delete(f.name);
          taken.set();
        }
        mindNames();
        count();
      });
      const li = h('li', h('div.row', h('label.check.grow', tick, name, value), change), by, taken.el, form);
      rows.set(f.name, { li, tick });
      return li;
    }

    const byLabel = (a, b) => a.suggest.label.localeCompare(b.suggest.label, undefined, { numeric: true }) || a.name.localeCompare(b.name);
    /** Only what is new is added, unless something was put on the dashboard or taken off it. */
    function draw(next, anew) {
      link = next;
      if (anew) { clear(list); known.clear(); chosen.clear(); shows.clear(); rows.clear(); find.value = ''; }
      for (const f of [...link.fields].sort(byLabel)) { // equipment names them in turns: what one device measures belongs together
        if (known.has(f.name)) shows.get(f.name)(f);
        else {
          const li = row(f);
          li.dataset.words = `${f.suggest.label} ${f.name}`.toLowerCase();
          li.classList.toggle('hidden', !li.dataset.words.includes(find.value.trim().toLowerCase()));
          known.add(f.name);
          list.append(li);
        }
      }
      none.classList.toggle('hidden', !!link.fields.length);
      count();
    }
    draw(link, true);
    drawSource();

    add.addEventListener('click', busy(async () => {
      error.textContent = '';
      try {
        if (app.project().sim && (empty || live.checked)) {
          // Something may have been added since this dialog was opened.
          if (empty) await app.reload();
          if (empty && !(await nothingYet())) {
            empty = false;
            drawSource();
            throw new Error('Something else has been added to this project meanwhile. Choose if it should show live hardware, then press again.');
          }
          if (!(await goLive(project.id))) return;
        }
        const n = chosen.size;
        await api.post(`/api/links/${link.id}/fields`, { add: [...chosen.values()].sort(byLabel).map((x) => x.said()) });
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
        h('p.muted', 'Tick what you want to see. Each one becomes a sensor with its own live value, chart and history.', link.node ? ' Only the names have arrived so far. Readings are sent for what you pick, and for nothing else.' : ''), source, none, head, list,
        link.full ? h('p.hint', 'This equipment sends more readings than the hub lists. Only the first 200 are shown.') : null),
      actions: [{ label: 'Close' }], onClose: () => stop(),
    });
    const foot = footOf(m);
    foot.prepend(error);
    foot.append(add);
    if (link.fields.length === 1 && rows.size) inSight()[0].tick.click(); // there is nothing to choose from
    const stop = watch(async () => { const l = await linkOf(link.id); if (l) draw(l); return !l; });
  }

  /* ----- equipment that calls a secret address ----- */
  function addressDialog(link, secret, recipe) {
    const url = `${session.state.origin}/api/in/${secret}`, news = h('div', waiting('Waiting for the first message. This updates by itself.'));
    const since = link.lastSeen || 0;
    const m = modal({
      title: `Connect ${link.name}`, wide: true,
      body: h('div.col.gap-lg', reachNote(),
        steps(recipe.steps(url)), recipe.note ? h('p.hint', recipe.note) : null,
        h('div.notice', icon('key'), h('span', 'The address is a secret and is shown only now. Whoever has it can send readings here, and nothing else. If it gets lost, make a new one on the Hardware tab.'))),
      actions: [{ label: 'Close' }], onClose: () => stop(),
    });
    footOf(m).prepend(news);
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
    const name = h('input.input', { maxlength: 60 });
    const called = () => (recipe.id === 'other' ? 'Equipment' : recipe.name);
    const kinds = h('div.choices.kinds', { role: 'group', 'aria-label': 'What do you want to connect?' }, RECIPES.map((r) => h('button.choice', { type: 'button', 'data-id': r.id, 'aria-pressed': 'false', on: { click: () => pick(r) } }, h('b', r.name), h('span', r.about))));
    const pick = (r) => { recipe = r; name.placeholder = called(); for (const b of kinds.children) b.setAttribute('aria-pressed', String(b.dataset.id === r.id)); };
    pick(recipe);
    const m = modal({
      title: 'What do you want to connect?', wide: true,
      body: h('div.col.gap-lg', kinds, onlyHere() ? h('div.notice.warn', icon('alert'), h('div.grow', 'This hub has no public address, so only what runs on its own computer can send to it. Without one, the program can fetch what Home Assistant, Shelly or Tasmota in your own network have.',
        h('div.mt', h('button.btn.sm', { type: 'button', on: { click: busy(async () => { m.close(); await pairDialog(); }) } }, 'Use the program')))) : null, field('Name', name, 'Your own name for it, such as Pump station. You can leave this empty.')),
      actions: [{ label: 'Cancel' }, { label: 'Make its address', kind: 'primary', run: async (close) => {
        try {
          const r = await api.post(`${path}/links`, { name: name.value.trim() || called(), connector: recipe.id });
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
      await changed();
      draw();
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

  /* ----- a program where the equipment is, or one that sets up a small board ----- */
  async function pairDialog(board = false) {
    let r;
    try {
      r = await api.post(`${path}/pairing`);
    } catch (e) {
      return cancelled(e);
    }
    const until = performance.now() + r.seconds * 1000, before = new Set(app.project().nodeList.map((n) => n.id));
    const left = h('span.num'), news = h('div', waiting(h('span', 'Waiting for the program. Time left for the code: ', left)));
    const address = session.state.home ?? session.state.origin;
    const file = board ? 'board.py' : 'home.py', to = board ? session.state.origin : address;
    const lines = () => h('div', 'In a terminal, go into the unpacked folder “enriched-gravity” and run this line. The code in it works once.',
      [['Mac and Linux', `python3 hardware/${file}`], ['Windows', `py hardware\\${file}`]].map(([name, start]) => h('div.mt', h('span.eyebrow', name), copyRow(`${start} ${to} ${r.code}`, r.code))));
    const download = () => h('div.mt', h('a.btn.sm', { href: '/api/hardware.zip', download: '' }, icon('save', 14), 'Download the program'));
    const tick = () => { const s = Math.max(0, Math.round((until - performance.now()) / 1000)); left.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
    tick();
    const clock = setInterval(tick, 1000);
    let node = null;
    const m = modal(board ? {
      title: 'Set up an ESP32 or Pico W', wide: true,
      body: h('div.col.gap-lg', reachNote(),
        steps([
          h('span', 'If the board is new, put MicroPython on it first, with nothing else connected to it: ', h('a.in-text', { href: 'https://micropython.org/download/', target: '_blank', rel: 'noreferrer' }, 'download for your board'), '. If that takes more than 10 minutes, open this window again for a new code.'),
          'Unplug it and connect the sensors and relays. Then plug it into this or another computer, with a USB cable that also carries data. The computer needs Python 3.8 or newer.',
          h('span', 'Get the program and unpack it on that computer: ', download()),
          lines(),
          'The program asks for your Wi-Fi and the pins, and shows what the board will do. The new setup starts only after you approve it there. A board that is in use already goes on with its old one until you agree to replace it.',
        ]),
        h('p.hint', 'The Wi-Fi password and the key go to the board only. This has been tested with a pretend board, never with a real one: begin with a lamp or a meter, not with a pump or a heater.')),
      actions: [{ label: 'Close' }], onClose: () => { stop(); clearInterval(clock); },
    } : {
      title: 'Connect a program at your equipment', wide: true,
      body: h('div.col.gap-lg', session.state.home ? null : reachNote('The program works on that computer. For any other one, first see: '),
        steps([
          h('span', 'Choose a computer near the equipment that stays on, such as a Raspberry Pi. It needs Python 3.8 or newer, and nothing else.'),
          h('span', 'Get the program and unpack it there: ', download()),
          lines(),
          'The program asks what you have, such as an MQTT server, Wi-Fi plugs, a solar inverter, Home Assistant, ESPHome or another device with readings at a web address, and shows what it finds. After your yes it sends the names, and you choose here.',
        ]),
        h('p.hint', 'To start the program again later, run the same line without the address and the code. It does not start with the computer by itself: DEVICES.md in the download shows how to set that up.'),
        session.state.home ? h('p.hint', `This is the hub’s address for your home network. The download brings the certificate for it. On the hub’s own computer, use ${session.state.origin} instead.`) : null),
      actions: [{ label: 'Close' }], onClose: () => { stop(); clearInterval(clock); },
    });
    footOf(m).prepend(news);
    const stop = watch(async () => {
      if (!node) {
        node = (await api.get(path, { background: true })).project.nodeList.find((n) => !before.has(n.id));
        if (node) {
          clear(news).append(waiting(board ? `${node.name} is paired. Go on in the terminal. Sensors that are new to this project appear here.` : `${node.name} is connected. Waiting for what it finds.`));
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

  /* ----- a controller with a key ----- */
  function addNode() {
    const name = h('input.input', { maxlength: 60, placeholder: 'e.g. Main controller' });
    const m = modal({
      title: 'Add a controller',
      body: h('div.col.gap-lg',
        h('div.notice', icon('chip'), h('div.grow', h('b', 'ESP32 or Raspberry Pi Pico W? '), 'One command sets it up over its USB cable.',
          h('div.mt', h('button.btn.sm', { type: 'button', on: { click: busy(async () => { m.close(); await boardDialog(); }) } }, 'Set up a small board')))),
        h('p.muted', 'For a Raspberry Pi or another computer that switches or measures by itself, make a key here. It runs a Python program that you fill in for your wiring. If it only has thermometers or common I2C sensors, there is an easier way: go back, choose “A program fetches them”, and run that program on the Raspberry Pi.'),
        session.state.home ? null : reachNote('A controller on that computer works. For any other one, first see: '),
        field('Name', name, 'Add each controller on its own.')),
      actions: [{ label: 'Cancel' }, { label: 'Create key', kind: 'primary', run: async (close) => {
        try {
          const r = await api.post(`${path}/nodes`, { name: name.value });
          close();
          keyDialog(r);
          await changed();
          app.redraw();
        } catch (e) {
          cancelled(e);
        }
      } }],
    });
  }
  function keyDialog({ node, key }) {
    const { origin, home } = session.state, env = `EG_URL=${home ?? origin}\nEG_NODE_ID=${node.id}\nEG_NODE_KEY=${key}\n`;
    modal({ title: 'Key for the controller (shown once)', wide: true, keep: true, body: h('div.col.gap-lg',
      h('div.notice.warn', icon('key'), h('span', 'Copy this now and put it only on the controller. The hub keeps it encrypted and will not show it again. Never paste it into a chat.')),
      h('div', h('span.eyebrow', 'Save as node.env next to eg_node.py (chmod 600)'), h('pre.codeblock.mt', env)),
      h('div.row.wrap', h('button.btn', { type: 'button', on: { click: () => copyText(env, 'Settings copied') } }, icon('copy', 15), 'Copy settings'),
        h('a.btn', { href: '/api/hardware.zip', download: '' }, icon('save', 15), 'Download eg_node.py and the drivers')),
      h('div', h('span.eyebrow', 'Then, on the controller'), h('pre.codeblock.mt', 'python3 eg_node.py --env node.env --simulate   # test the link with simulated readings\npython3 eg_node.py --env node.env              # real sensors: fill in read_sensors()')),
      h('div', h('span.eyebrow', 'Before its readings count'), h('p.muted.mt', 'A reading goes to the sensor of this project whose key is the name that read_sensors() gives it: a small letter first, then small letters, numbers and _. ', app.mayAdd() ? 'Other names like that appear on the Hardware tab, under “Your equipment has more to offer”, where you can add them.' : 'The sensors of this project come with its model.',
        app.project().sim ? ' Then choose Live hardware on the Hardware tab. Until then the project shows made-up values and ignores what the controller sends.' : '')),
      home ? h('p.hint', `This is the hub’s address for your home network. The download brings the certificate for it. On the hub’s own computer, use ${origin} instead.`) : null),
      actions: [{ label: 'I saved it', kind: 'primary' }] });
  }
  /** A small board needs a hub that it can reach, and whose certificate its software knows. */
  async function boardDialog() {
    if (session.state.origin.startsWith('https://')) return pairDialog(true);
    modal({
      title: 'A small board needs a public address',
      body: h('div.col.gap-lg',
        h('p.muted', 'An ESP32 or Pico W calls the hub over your Wi-Fi, at an address that begins with https://. This hub does not have one yet. The address for your home network does not help here: the software of these boards refuses its certificate.'),
        h('p.muted', 'Without a public address, use a Raspberry Pi or another computer as the controller, or connect the board over MQTT, for example with ESPHome. The program at home then reads it.'),
        h('p', h('a.in-text', { href: '#/online/anywhere' }, 'How to get a public address'))),
      actions: [{ label: 'Close' }],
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
        if (l) await readingsDialog(l);
      } catch (e) {
        cancelled(e);
      }
    });
    const called = new Map(namesIn(app.project()).map((c) => [c.key, c])); // once for all of them
    const names = (l) => {
      const shown = l.channels.map((k) => { const c = called.get(k); return (c?.from === l.name ? c.name : c?.label) ?? k; });
      return shown.length > 6 ? `${shown.slice(0, 5).join(', ')} and ${shown.length - 5} more` : shown.join(', ');
    };
    list.append(h('ul.linked', links.map((l) => h('li',
      h('div.grow', h('div.row.wrap', h('b', l.name),
        app.lost() ? h('span.chip.warn', h('span.dot'), 'Not known') : l.online ? h('span.chip.ok', h('span.dot.pulse'), 'Online') : !l.node && l.address === false ? h('span.chip.warn', { 'data-tip': 'Its old address ended before a backup was restored. Make a new one, and give it to the equipment.' }, h('span.dot'), 'Needs a new address')
          : h('span.chip', h('span.dot'), l.lastSeen || l.node ? 'Offline' : 'Nothing yet'),
        l.lastSeen ? h('span.small.muted', `Last seen ${ago(l.lastSeen)}`) : null),
      h('p.small.muted', l.channels.length ? `On the dashboard: ${names(l)}` : 'Nothing of it is on the dashboard yet.')),
      h('div.row.wrap', h('button.btn.sm', { type: 'button', class: l.channels.length ? '' : 'primary', on: { click: open(l.id) } }, icon('list', 14), l.channels.length ? 'Readings' : 'Choose what to show'),
        l.node ? null : h('button.btn.sm', { type: 'button', on: { click: () => renew(l) } }, icon('key', 14), 'New address'),
        h('button.btn.sm.danger', { type: 'button', on: { click: () => (l.node ? app.removeNode(app.project().nodeList.find((n) => n.id === l.node)) : remove(l)) } }, icon('trash', 14), 'Remove'))))));
  }
  const more = !!app.project().linkList?.length;
  host.append(h('section.card.connect', h('span.eyebrow', 'Connect equipment'), h('h2', more ? 'Your equipment' : 'How do the readings get here?'), list, more ? h('h3', 'Connect more') : null,
    h('div.choices',
      way('wave', 'It sends them itself', 'Home Assistant, Shelly, ESPHome, LoRaWAN, Node-RED, a script, or any service with webhooks.', 'You get a secret address for it', newAddress),
      way('device', 'A program fetches them', 'For Home Assistant, ESPHome, Zigbee2MQTT, Tasmota and others that use MQTT, Wi-Fi plugs and sensors such as Shelly, solar inverters, batteries and power meters, sensors wired to a Raspberry Pi, and any device at home that shows its readings in JSON at a web address. It runs on a computer near them and finds them. No ports to open. Switches it finds are chosen and approved on that computer. Then this page offers to add them.', 'You get a one-time code', () => pairDialog()),
      way('chip', 'My own controller board', 'ESP32, Pico W or Raspberry Pi with sensors, pumps, valves or relays. The way to go for equipment that is not smart by itself.', 'You get a key or a one-time code for it', addNode))));
  draw();
  return { addNode };
}
