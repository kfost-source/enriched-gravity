// SPDX-License-Identifier: AGPL-3.0-or-later
// One project: digital twin, live dashboard, build guide, hardware, AI, settings.
import { h, clear, icon, field, toast, modal, confirmDialog, copyText, segmented, select, toggle, ago, clock, withUnit, money, blank, errorState, skeletonCards, loadingNote, busy, hubNow, stacked, part } from '../dom.js';
import { api, session, remembered } from '../api.js';
import { Twin2D } from '../twin2d.js';
import { createWidget, safeValue, OWN_SAFE } from '../widgets.js';
import { createChart } from '../chart.js';
import { settingsForm, chosen, TIERS } from '../catalog.js';
import { stopButton } from '../automation/stop.js';
import { noteReadings } from '../offline.js';
import { dropdown } from '../popup.js';
import { namesIn } from '../names.js';
import { connected } from '../connected.js';
import { goLive } from '../live.js';

const MANY = 12; // from here on, a dashboard has a search and a compact view
const MAIN = [
  ['twin', 'cube', 'Twin', 'The 3D model with its live values.'],
  ['dashboard', 'gauge', 'Dashboard', 'Live readings, charts and controls.'],
];
const MORE = [
  ['history', 'chart', 'History', 'Hourly and daily values, up to five years back.'],
  ['automation', 'bolt', 'Automation', 'Schedules, rules and limits for the outputs.'],
  ['dosing', 'drop', 'Dosing', 'pH and nutrient pumps on a tank, in Simulation only.'], // only in a project that uses it
  ['guide', 'list', 'Build guide', 'The steps and parts to build it.'],
  ['hardware', 'chip', 'Hardware', 'Controllers, and simulation or live hardware.'],
  ['ai', 'spark', 'AI', 'The brief your AI agent reads, and its design.'],
  ['plants', 'leaf', 'Plant records', 'Batches, log and photos kept in this project.'], // only in a project that has some
  ['settings', 'cog', 'Settings', 'Name, site, and deleting the project.'],
];
const TABS = [...MAIN, ...MORE];
export const tabName = (tab) => (TABS.find(([key]) => key === tab) ?? TABS[0])[2];
const KIND_LABEL = { plan: 'Plan', safety: 'Safety', parts: 'Parts', build: 'Build', wiring: 'Wiring', firmware: 'Firmware', connect: 'Connect', test: 'Test' };

/** The machine decides by itself, and only the red button on it stops it. */
export const isMachine = (p) => !!p.scene?.objects.some((o) => o.props?.model === 'ndm-v3');
export const hasOutputs = (p) => p.channelDefs.some((c) => c.kind === 'actuator');

const FRESH_MS = 15_000, SILENT_MS = 25_000, DOUBT_MS = 2500;
let waysIn = null; // the ways to connect equipment, once they are loaded
let machineScreen = null; // loaded only for a project that has one
let has3d = 'WebGLRenderingContext' in window; // set to false if the 3D view then fails to start
let had3d = false; // it did start here before, so a failure is a passing one

/** Why a controller lets nothing be switched on, in words the owner can act on. */
const refusedLimits = (n) => n.refusedLimits && h('p.small.warn-text', n.refusedLimits === 'too_large'
  ? 'Lets nothing be switched on: the limits of this project do not fit into its memory. Remove outputs or conditions, split the project, or use a Raspberry Pi for this controller.'
  : 'Lets nothing be switched on: it does not understand the limits of this hub. Update the program on this controller.');

/** Starting the 3D view takes a moment, so let the browser show the rest of the page first. */
const afterPaint = () => new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r))); });

/**
 * Draws at once from what is already known (the last visit, or the overview's summary), then
 * refreshes. `setTab` switches section without opening a new connection.
 * `saved` is the copy kept on this device: it is shown as it is, and the hub is never asked.
 */
export function projectView(main, id, firstTab, known, saved = null) {
  const path = `/api/projects/${id}`;
  // Without a model there is nothing to see on the Twin tab, so such a project opens with its dashboard.
  const valid = (t) => (TABS.some(([x]) => x === t) ? t : (project ? project.scene.objects.length : known?.objects) === 0 ? 'dashboard' : 'twin');
  let project = saved || remembered(path)?.project || null;
  let wanted = firstTab, tab = valid(wanted);
  const values = {}, times = {};
  let ctl = null, alive = true, lastData = 0;
  const merge = (obj) => {
    for (const [k, x] of Object.entries(obj)) if (!(times[k] > (x.t ?? x.since))) { values[k] = x.v; times[k] = x.t; }
    lastData = Math.max(lastData, ...Object.values(times));
  };
  if (project) merge(project.values);

  const head = h('header.page-head'), tabsEl = h('nav.tabs', { 'aria-label': 'Project sections' }), body = h('div'), marks = h('div.marks');
  for (const e of ['pointerdown', 'wheel', 'keydown']) body.addEventListener(e, () => { marked.at = -Infinity; }, { capture: true, passive: true }); // the owner has gone on
  const linkBar = h('div.notice.warn.linkbar.hidden', { role: 'status' });
  const ignored = h('div.notice.warn.ignored.hidden', { role: 'status' });
  const archived = h('div.notice.wraps.archived.hidden', { role: 'status' }, icon('save'), h('div.grow', h('b', 'This project is archived. '), 'Schedules, rules and dosing are off, it raises no alerts, and outputs can only be switched off.'),
    h('button.btn.sm', { type: 'button', on: { click: busy(() => archive(false)) } }, 'Take out of the archive'));
  main.append(head, linkBar, archived, ignored, h('div.tabbar', tabsEl, marks), body);

  // Nothing is ever kept to be sent later: a press either reaches the hub now or is refused.
  let locked = !!saved;
  let showAll = false; // also what is hidden on the dashboard
  let boardFind = ''; // what is searched for on the dashboard; it stays when the tab is drawn anew
  let losses = 0; // counted here, because a press can outlive the card it was made on
  /** How long a sensor may say nothing. The hub knows it for equipment that speaks only now and then. */
  const quietFor = (key) => (!project?.sim && project?.quiet?.[key]) || 0;
  const isFresh = () => hubNow() - lastData < FRESH_MS || (!project?.sim && Object.entries(project?.quiet || {}).some(([k, ms]) => hubNow() - times[k] < ms));
  const setLocked = (on) => { if (on && !locked) losses++; locked = on || !!saved; ctl?.onLock?.(); };
  const widget = (c) => { const w = createWidget(c, { press, command, moved: () => justMoved(), sim: () => !!project.sim, losses: () => losses, off: () => offValue(c), safeUnknown: () => !!project.safeUnknown, quiet: () => quietFor(c.key), edit: tab === 'dashboard' && mayAdd() ? editChannel : null }, saved ? null : openChart, !!saved); w.lock(locked); return w; };
  // The hub's own clock minus this page's stopwatch, as [when heard, difference]; empty until the hub has
  // said. A message that came late makes the difference too small, so the largest of the last minute counts.
  let clocks = [], lastPress = 0, movedAt = -Infinity, marked = { key: '', at: -Infinity };
  /** Something came into sight or went by itself, so that the controls below it are in another place than a moment ago. */
  const pageMoved = () => { movedAt = performance.now(); };
  const justMoved = () => { const ms = performance.now() - movedAt; return ms >= 0 && ms < 700; }; // a stopwatch that was set back must not hold presses for long
  const hearClock = (d) => {
    const t = performance.now();
    if (Number.isFinite(d?.clock)) clocks = [...clocks.filter(([at]) => t - at < 60_000), [t, d.clock - t]];
  };
  /** The hub's time now, and never earlier than at the press before, or a new setting would look like the older one. */
  const pressTime = () => {
    const t = Math.round(Math.max(...clocks.map(([, ahead]) => ahead)) + performance.now());
    // Far behind the last press, it is the hub's clock that was changed.
    return (lastPress = lastPress - t > 10_000 ? t : Math.max(t, lastPress));
  };
  const offValue = (c) => project.safe?.[c.key] ?? safeValue(c); // a safe value the owner set comes from the hub
  /**
   * What goes with a press: when it was made, in the hub's time, and which source the page showed.
   * Take it in the click itself, before waiting for anything. The hub refuses a press that comes too
   * late or was meant for the other source. Until the hub has told its time, `pressed` is left out: only
   * "off" may then be sent.
   */
  const press = () => ({ source: project.sim ? 'simulation' : 'live hardware', ...(clocks.length ? { pressed: pressTime() } : {}) });
  const command = async (key, value, pressed, sure) => {
    try {
      const r = await api.post(`${path}/commands`, { channel: key, value, ...pressed, ...sure });
      // Only "off" is accepted for the other source. Say where it really went.
      if (r.source === pressed.source) return r;
      load(true);
      return { ...r, elsewhere: r.source };
    } catch (e) {
      if (e.code === 'over_day_amount') return (await import('../dosing/ask.js')).askAndSend(e, () => command(key, value, { ...press(), source: pressed.source }, { overDay: pressed.pressed }));
      if (e.code === 'offline') lost();
      if (e.code === 'too_late') newStream(); // this page may have the time wrong, such as after the computer slept
      if (e.code === 'source_changed' || e.code === 'source_missing') load(true);
      throw e;
    }
  };
  /** Asks, sees to the outputs, and removes a controller or the whole project. */
  const removeAt = async (path, title, text, label, more) => {
    const { removeWithOutputs } = await import('./remove.js');
    return removeWithOutputs({ path, title, text, label, ...more, off: project.sim ? null : async (key) => {
      const c = project.channelDefs.find((x) => x.key === key);
      if (c) await command(key, offValue(c), press()); // one that was taken out of the project is being switched off already
    } });
  };
  const archive = async (into) => {
    try {
      const put = (accepted) => api.post(`${path}/archive`, { archived: into, accepted });
      if (!into) await put();
      else if (!(await removeAt(path, `Archive “${project.name}”?`, 'It leaves the list of projects and keeps its design, readings and records. Schedules, rules and dosing go off, nothing in it can be switched on, and it raises no alerts any more, not even about a leak. You can take it out again at any time.', 'Archive',
        { act: put, kind: 'primary', later: 'The hub tells it to switch them off once it answers again. Look at the equipment itself.' }))) return;
      window.dispatchEvent(new Event('eg:projects-changed'));
      if (into) location.hash = '#/';
      else await load(true);
    } catch (e) {
      toast(e.message, 'bad');
    }
  };
  /** Pass on readings that came with an answer instead of the live stream, each with its own time. */
  const sync = () => {
    if (chart && values[chart.key] !== undefined && times[chart.key]) chart.add(times[chart.key], values[chart.key]);
    ctl?.onSync?.();
  };
  let asked = 0, got = 0;
  const fetchProject = async (background) => {
    const mine = ++asked;
    let answer;
    try {
      answer = await api.get(path, { background });
    } catch (e) {
      if (e.code === 'offline' && mine < got) return false; // a newer request has been answered since: this one was lost with an old connection
      throw e;
    }
    const next = answer.project;
    if (!alive) return false;
    hearClock(answer); // also without a live stream
    if (mine < got) return true; // a later answer is already on screen
    got = mine;
    behind = false;
    const switched = project && next.sim !== project.sim, first = !project;
    project = next;
    if (first) tab = valid(wanted);
    if (switched) {
      // Simulated values must not stay on screen as live readings, or the other way round.
      for (const k of Object.keys(values)) { delete values[k]; delete times[k]; }
      lastData = 0;
    }
    merge(project.values);
    if (switched) {
      chart?.restart();
      ctl?.onSource?.();
    }
    return true;
  };
  const reload = async (background) => { if (await fetchProject(background)) { drawHead(); drawTabs(); sync(); } };
  const liveDot = h('span.dot'), liveText = h('span'), liveChip = h('span.mark', { 'data-tip': 'Whether new readings are arriving.' }, liveDot, liveText);
  const estop = saved ? null : stopButton(id, () => ctl?.onAutomation?.()); // a saved copy never talks to the hub
  /** Real equipment is connected, and the page shows the simulation all the same. */
  function drawIgnored() {
    const p = project || known, names = p?.sim && !saved ? [...new Set([...(p.linkList || []), ...(p.nodeList || [])].filter((x) => x.online).map((x) => x.name))] : [];
    const said = names.join(', ');
    ignored.querySelector('.btn')?.classList.toggle('hidden', tab === 'hardware'); // the switch is on that page
    if (ignored.dataset.said === said) return;
    ignored.dataset.said = said;
    ignored.classList.toggle('hidden', !said);
    clear(ignored).append(icon('wave'), h('div.grow', h('b', 'These values are made up. '), `The project is in Simulation, so what ${said} sends is ignored.`), h('a.btn.sm', { href: `#/p/${id}/hardware` }, 'Show real readings'));
    ignored.querySelector('.btn').classList.toggle('hidden', tab === 'hardware');
  }
  let behind = false; // the hub uses another data source than this page shows, and a refresh is on its way
  let linkLost = false, missed = false; // missed: something may have changed while the hub was out of reach
  const sourceText = h('span'), sourceMark = h('a.mark', { href: `#/p/${id}/hardware` }, h('span.dot'), sourceText);
  function drawLive() {
    const fresh = !linkLost && isFresh();
    liveDot.classList.toggle('pulse', fresh);
    const pretend = (project || known)?.sim;
    liveText.textContent = linkLost ? 'Not connected' : fresh ? pretend ? 'Made-up values' : 'Receiving data' : lastData ? `Last data ${ago(lastData)}` : 'No data yet';
    liveChip.className = `mark ${fresh ? pretend ? 'sim' : 'ok' : 'warn'}`;
    drawIgnored();
    const p = project || known;
    if (!p || p.sim || saved) return;
    // The count is the hub's. Without the hub nobody knows it.
    const { all, online } = connected(p);
    sourceText.textContent = `Live hardware · ${linkLost ? 'state not known' : all ? `${online} of ${all} online` : 'nothing connected yet'}`;
    sourceMark.className = `mark ${!linkLost && online ? 'ok' : 'warn'}`;
  }
  function setLink(lost) {
    if (lost) missed = true;
    if (lost === linkLost) return;
    if (lost) losses++;
    linkLost = lost;
    ctl?.onLink?.();
    linkBar.classList.toggle('hidden', !lost);
    clear(linkBar);
    if (lost) linkBar.append(icon('offline'), h('div', h('b', 'Connection to the hub lost. '), lastData ? `The readings shown are from ${clock(lastData)}. ` : '', 'Reconnecting automatically.'));
    drawLive();
  }
  function drawHead() {
    const p = project || known;
    clear(head).append(h('div', h('a.crumb', { href: '#/', 'data-tip': 'Back to all projects.' }, 'Overview', h('span', ' / '), TABS.find(([t]) => t === tab)[2]), h('div.title', h('h1', p?.name || 'Project'), p?.description ? h('p', p.description) : null)));
    clear(marks);
    if (!p) return;
    archived.classList.toggle('hidden', !p.archived);
    const by = p.designedBy?.startsWith('ai:') ? `${p.createdBy === p.designedBy ? 'Created' : 'Designed'} with ${p.designedBy.slice(3)}` : null; // a project's own design needs no label
    estop?.show(!p.channelDefs || p.channelDefs.some((c) => c.kind === 'actuator')); // nothing here that it could stop
    if (!saved) {
      head.append(estop.el);
      estop.follow();
    }
    if (isMachine(p)) head.append(h('span.small.faint.at-machine', { 'data-tip': 'The machine decides and doses by itself. The app shows it and can only pass on requests.' }, icon('alert', 14), 'This app cannot stop the machine. Use its red button.'));
    body.classList.toggle('pretend', !!p.sim);
    const source = p.sim ? 'Simulation' : 'Live hardware';
    const about = { class: p.sim ? 'sim' : '', 'data-tip': p.sim ? 'The hub calculates the values itself. Nothing shown here comes from real equipment.' : 'Readings come from your own equipment, and commands go to your own controllers.' };
    marks.append(...[p.tierName || by ? h('span.mark.plain', { 'data-tip': p.tierName ? `The size of this project.${by ? ` ${by}.` : ''}` : 'Who made the design.' }, p.tierName || by) : null, saved ? h('span.mark', about, h('span.dot'), source) : sourceMark, project && !saved ? liveChip : null].filter(Boolean));
    sourceText.textContent = source;
    sourceMark.className = `mark ${about.class}`;
    sourceMark.dataset.tip = about['data-tip'];
    drawLive();
  }
  const link = ([t, ic, label, tip]) => h('a', { href: `#/p/${id}/${t}`, 'data-tab': t, 'data-tip': tip }, icon(ic, 16), label);
  const moreName = h('span', 'More'), moreButton = h('button.more', { type: 'button', 'data-tip': 'History, automation, build guide, hardware, AI and settings.' }, moreName, icon('down', 14));
  const moreList = h('div', { 'aria-label': 'More sections', role: 'group' }, MORE.map(link));
  tabsEl.append(...MAIN.map(link), ...(saved ? [] : [dropdown(moreButton, moreList).el]));
  function drawTabs() {
    for (const a of tabsEl.querySelectorAll('a')) {
      if (a.dataset.tab === 'dosing') a.classList.toggle('hidden', !project?.dosing && tab !== 'dosing');
      const on = a.dataset.tab === tab;
      a.classList.toggle('active', on);
      if (on) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
    const inside = MORE.find(([t]) => t === tab);
    moreButton.classList.toggle('active', !!inside);
    moreName.replaceChildren(...(inside ? [h('span.prefix', 'More: '), inside[2]] : ['More']));
    // Plant records stay within reach where there are any; other projects have no use for the page.
    moreList.querySelector('[data-tab="plants"]').classList.toggle('hidden', !(project?.plantRecords || tab === 'plants'));
  }
  let picked = null; // the part chosen on the twin or on the dashboard, so that both show the same one
  let touched = false; // whether a form on the open tab has been used since it was drawn
  for (const ev of ['input', 'change', 'click', 'focusin']) body.addEventListener(ev, () => (touched = true));
  /**
   * Forms are never redrawn under the owner's hands. `fields` returns what the form was filled from:
   * when that changes elsewhere, an unused form is refreshed and a used one says so.
   */
  function keepForm(fields) {
    let drawn = JSON.stringify(fields()), saving = false;
    const note = h('div.notice.warn.hidden', { role: 'status', style: { 'margin-bottom': '16px' } }, icon('alert'),
      h('div.grow', h('b', 'This project was changed somewhere else. '), 'Your unsaved text is still here. Saving replaces the other change.'),
      h('button.btn.sm', { type: 'button', on: { click: drawTab } }, 'Discard mine, show the latest'));
    body.prepend(note);
    return {
      check() {
        if (saving || JSON.stringify(fields()) === drawn) return;
        if (touched) note.classList.remove('hidden');
        else drawTab();
      },
      async save(send) {
        saving = true;
        try {
          await send();
          await reload().catch(() => {});
          drawn = JSON.stringify(fields());
          note.classList.add('hidden');
        } finally {
          saving = false;
        }
      },
    };
  }
  let redrawn = null;
  function drawTab() {
    const y = window.scrollY;
    touched = false;
    ctl?.destroy?.();
    ctl = null;
    clear(body);
    if (!project) return body.append(loadingNote('Loading the project'), h('div.widgets', skeletonCards(6, 'widget')));
    ctl = VIEWS[tab]();
    // After adding or changing something the keyboard goes on from the same button, which was drawn again.
    if (redrawn && performance.now() - redrawn.at < 3000 && document.activeElement === document.body) (body.querySelector(redrawn.again) ?? body.querySelector('[data-add]'))?.focus({ preventScroll: true });
    if (window.scrollY !== y) window.scrollTo(0, y); // a redraw in place must not move the page
  }

  /* ================= Twin ================= */
  /** Coarse bounding box of a scene (0.25 m steps), used to tell a tweak from a new layout. */
  function extentKey(scene) {
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const o of scene?.objects || []) {
      const half = Math.max(o.size[0], o.size[2]) / 2;
      const a = [o.position[0] - half, o.position[1], o.position[2] - half], b = [o.position[0] + half, o.position[1] + o.size[1], o.position[2] + half];
      for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], a[i]); hi[i] = Math.max(hi[i], b[i]); }
    }
    return [...lo, ...hi].map((n) => Math.round(n * 4)).join();
  }
  function twinTab() {
    if (!project.scene.objects.length && !saved) {
      body.append(h('div.card', blank({ ic: 'cube', ...(project.channelDefs.length ? { title: 'No model yet', text: 'The sensors and controls are on the Dashboard. Ask your AI to draw the parts, or paste a design on the AI tab.' }
        : { title: 'Nothing here yet', text: 'Connect equipment and pick its readings, add sensors and outputs one by one, or describe the project to your AI, which can also draw the model that appears here.' }), action: h('div.row.wrap', { style: { 'justify-content': 'center' } }, project.channelDefs.length ? null : [h('a.btn.primary', { href: `#/p/${id}/hardware` }, icon('plus', 16), 'Connect equipment'), addButtons()], h('a.btn', { class: project.channelDefs.length ? 'primary' : '', href: `#/p/${id}/ai` }, 'Go to the AI tab')) })));
      return { onDesign: () => { if (project.scene.objects.length) drawTab(); } };
    }
    const host = h('div.twin');
    const selCard = h('section.twin-panel.hidden', { 'aria-label': 'Selected part' });
    const wait = h('div.twin-msg.hidden', { role: 'status' }, 'Loading the 3D view…');
    const can3d = has3d;
    let twin = null, mode = null, labels = true, covers = true, selected = project.scene.objects.some((o) => o.id === picked) ? picked : null, selWidgets = [], lastExtent = '', Twin3D = null, wanted = null, open = true, lost = [];

    /** Starts the 3D view. A browser that is short of graphics memory can refuse it for a moment, so a failure is tried again. */
    async function make3d() {
      for (let tries = 1; open && wanted === '3d' && mode !== '3d'; tries++) {
        try {
          const view = new Twin3D(host, { onSelect: select, onLost: restart, onMissing: () => toast('The detailed 3D model could not be loaded, so only its outline is shown. Open the Twin again to retry.', 'bad') });
          had3d = true;
          return view;
        } catch (e) {
          if (tries > 3) throw e;
          await new Promise((r) => setTimeout(r, 300 * tries));
        }
      }
      return null;
    }
    /** The browser took the 3D view away: start a new one that looks from the same place. */
    async function restart() {
      const { cam } = twin, now = performance.now();
      lost = [...lost.filter((t) => now - t < 60_000), now];
      twin.destroy();
      twin = mode = null;
      if (lost.length > 3) {
        toast('The 3D view keeps stopping, so the drawing is shown instead.', 'bad');
        modes.set('front');
        return mount('front', true);
      }
      await mount('3d');
      if (mode === '3d') { twin.cam = cam; twin.dirty = true; }
    }

    // A detailed model has front and top views of its own; the drawing is for projects made of simple shapes.
    const detailed = project.scene.objects.some((o) => o.type === 'model');
    async function mount(next, flat = false) {
      const side = next;
      if (detailed && has3d && !flat) next = '3d';
      wanted = next;
      let made = null;
      if (next === '3d' && mode !== '3d') {
        wait.classList.remove('hidden');
        try {
          [{ Twin3D }] = await Promise.all([import('../twin3d.js'), afterPaint()]);
          made = await make3d();
        } catch {
          if (open && wanted === '3d') {
            if (Twin3D && !had3d) has3d = false;
            toast('The 3D view could not start, so the drawing is shown instead.', 'bad');
            modes.set('front');
            next = wanted = 'front';
          }
        }
        wait.classList.toggle('hidden', !open || wanted !== '3d' || !!made || mode === '3d');
        if (!open || wanted !== next) return;
      }
      if (mode && (mode === '3d') === (next === '3d')) {
        if (detailed && next === '3d') return side === '3d' ? twin.resetView() : twin.lookFrom(side);
        mode = next;
        if (next !== '3d') twin.setPlane(next);
        return;
      }
      twin?.destroy();
      mode = next;
      twin = made || new Twin2D(host, { onSelect: select });
      if (next !== '3d') twin.plane = next;
      twin.setScene(project.scene, project.channelDefs);
      lastExtent = extentKey(project.scene);
      twin.setValues(values, !saved && isFresh());
      twin.setLabels(labels);
      twin.setCovers?.(covers);
      if (detailed && side !== '3d') twin.lookFrom?.(side);
      twin.select(selected);
      if (selected) twin.focus?.(selected);
    }

    function select(oid) {
      selected = picked = oid;
      const o = project.scene.objects.find((x) => x.id === oid);
      selWidgets = [];
      clear(selCard);
      selCard.classList.toggle('hidden', !o);
      if (!o) return;
      const keys = [...new Set(Object.values(o.bind || {}))];
      const all = namesIn(project), chans = keys.map((k) => all.find((c) => c.key === k)).filter(Boolean);
      selWidgets = chans.map(widget);
      selWidgets.forEach((w) => values[w.key] !== undefined && w.update(values[w.key], times[w.key]));
      selCard.append(
        h('div.row.between', h('span.eyebrow.grow', o.type === 'model' ? 'Part' : o.type.replace('_', ' ')), has3d ? h('button.btn.sm.ghost', { type: 'button', 'data-tip': 'Bring this part closer.', 'aria-label': 'Bring it closer', on: { click: () => twin?.focus?.(oid) } }, icon('eye', 14)) : null, h('button.btn.sm.ghost', { type: 'button', 'aria-label': 'Clear selection', on: { click: () => { twin?.select(null); select(null); } } }, icon('x', 14))),
        h('h2', { style: { 'margin-top': '6px' } }, o.label || o.id),
        o.info ? h('p.muted.mt', { style: { 'margin-top': '6px' } }, o.info) : null,
        h('dl.kv.mt', h('dt', 'Size (W × H × D)'), h('dd', o.size.map((n) => `${+n.toFixed(2)}`).join(' × ') + ' m')),
        chans.length ? h('div.col.mt', selWidgets.map((w) => w.el)) : h('p.small.faint.mt', 'This part has no live reading.'));
    }

    const start = project.scene.view === '2d' || !can3d ? 'front' : '3d';
    const modes = segmented([...(can3d ? [['3d', '3D']] : []), ['front', 'Front'], ['top', 'Top']], start, mount);
    host.append(
      h('div.twin-tools', modes,
        h('button.btn.sm', { type: 'button', 'data-tip': 'Show or hide the names and readings on the model.', on: { click: () => { labels = !labels; twin?.setLabels(labels); } } }, icon('eye', 14), 'Labels'),
        project.scene.objects.some((o) => o.props?.cover) ? h('button.btn.sm', { type: 'button', 'data-tip': 'Take the doors and covers off to see inside, or put them back.', on: { click: () => { covers = !covers; twin?.setCovers?.(covers); } } }, icon('door', 14), 'Covers') : null,
        h('button.btn.sm', { type: 'button', 'data-tip': 'Go back to the first view.', on: { click: () => twin?.resetView() } }, icon('refresh', 14), 'Reset view')),
      wait,
      h('div.twin-help', !can3d ? '3D is not available in this browser. Drag to move, scroll to zoom.' : matchMedia('(pointer: coarse)').matches ? 'Swipe sideways to turn, pinch to zoom, tap a part' : 'Drag to turn, scroll to zoom, click a part'));
    host.append(selCard);
    body.append(host);
    mount(start);
    select(selected);

    return {
      onSync() {
        twin?.setValues(values, isFresh());
        for (const w of selWidgets) if (times[w.key] !== undefined && times[w.key] !== w.time) w.update(values[w.key], times[w.key]);
      },
      onValues(v, t) {
        twin?.setValues(values, isFresh());
        for (const w of selWidgets) if (v[w.key] !== undefined) w.update(v[w.key], t);
      },
      onDesign(changed) {
        if (!changed) return;
        // Keep the owner's camera for tweaks; re-frame when the design's overall footprint changed.
        const extent = extentKey(project.scene);
        twin?.setScene(project.scene, project.channelDefs, extent === lastExtent);
        lastExtent = extent;
        twin?.setValues(values, isFresh());
        select(project.scene.objects.some((o) => o.id === selected) ? selected : null);
        toast('The twin was updated', 'ok');
      },
      onSource: drawTab,
      onLock: () => selWidgets.forEach((w) => w.lock(locked)),
      onTick: (now) => selWidgets.forEach((w) => w.tick(now)),
      destroy() { open = false; twin?.destroy(); },
    };
  }

  /* ================= Full chart of one sensor ================= */
  let chart = null;
  function openChart(ch) {
    const c = createChart(id, ch, { units: project.settings.units, fit: true });
    modal({ title: ch.label, wide: true, body: h('div.mt', c.el), actions: [{ label: 'Close' }], onClose: () => { c.destroy(); chart = null; } });
    chart = c;
  }

  /* ================= Dashboard ================= */
  /** This machine has a control screen of its own, with its real devices and flow. */
  function machineTab({ ndm3Dashboard, machineRequests, onScreen }) {
    let trend = null;
    const holder = h('div.trend-chart'), draw = (key) => {
      trend?.destroy();
      trend = createChart(id, project.channelDefs.find((c) => c.key === key), { units: project.settings.units, start: 360, fit: true });
      clear(holder).append(trend.el);
    };
    const CHARTS = [['outlet_ec', 'Outlet EC'], ['outlet_ph', 'Outlet pH'], ['tank_m_level', 'Mixing tank'], ['tank_w_level', 'Water tank']].filter(([k]) => project.channelDefs.some((c) => c.key === k));
    const requests = saved || !machineRequests ? null : machineRequests(id, () => project);
    const screen = ndm3Dashboard(project, {
      requests,
      openChart: saved ? null : openChart, chosen: picked,
      chart: saved ? null : h('div', h('div.row.between.wrap', h('h2', 'Readings over time'), segmented(CHARTS, CHARTS[0][0], draw)), holder),
      onModel: (part) => { picked = part; location.hash = `#/p/${id}/twin`; },
      onPick: (part) => { picked = part; },
    });
    if (!saved) draw(CHARTS[0][0]);
    const noData = h('div.notice.warn', icon('alert'), h('div', h('b', 'No live data. '), 'This project uses live hardware, but nothing that is connected to it is online. ', h('a.in-text', { href: `#/p/${id}/hardware` }, 'Connect equipment or switch to simulation →')));
    const age = () => { noData.classList.toggle('hidden', !!saved || !!project.sim || connected(project).online > 0); screen.el.classList.toggle('stale', !!saved || hubNow() - lastData > FRESH_MS); };
    const show = () => { screen.update(values); age(); };
    body.append(noData, screen.el);
    show();
    // Whatever else the project has, above all every output, gets its ordinary widget below.
    const more = channelWidgets(namesIn(project).filter((c) => c.kind === 'actuator' || !onScreen(c.key)));
    const design = JSON.stringify([namesIn(project), project.scene]);
    return {
      onDesign: () => { if (JSON.stringify([namesIn(project), project.scene]) !== design) drawTab(); else age(); },
      onNodes: () => { if (JSON.stringify([namesIn(project), project.scene]) !== design) drawTab(); else age(); }, onSource: drawTab, onLock: more.onLock, onBack: more.onBack, onCommand: more.onCommand,
      onMachine: () => requests?.refresh(), onAutomation: () => { requests?.refresh(); more.onAutomation(); },
      onTick(now) { age(); more.onTick(now); requests?.refresh(); },
      onSync() { show(); more.onSync(); requests?.refresh(); },
      onValues(v, t) { show(); more.onValues(v, t); for (const c of CHARTS) if (v[c[0]] !== undefined) trend?.key === c[0] && trend.add(t, v[c[0]]); },
      destroy() { trend?.destroy(); more.destroy(); },
    };
  }

  function dashboardTab() {
    if (project.scene.objects.some((o) => o.props?.model === 'ndm-v3')) {
      if (machineScreen?.isNdm3(project)) return machineTab(machineScreen);
      if (!machineScreen) {
        const mine = {};
        body.append(loadingNote('Loading the control screen'), h('div.widgets', skeletonCards(6, 'widget')));
        Promise.all([import('../ndm3.js'), import('../machine-requests.js')]).then(([m, r]) => { machineScreen = { ...m, ...r }; if (ctl === mine) drawTab(); }).catch((e) => { machineScreen = { isNdm3: () => false }; if (ctl === mine) { toast(e.message, 'bad'); drawTab(); } });
        return mine;
      }
    }
    if (!project.channelDefs.length) body.append(h('div.card', blank({ ic: 'gauge', title: 'Nothing to show yet', text: 'Connect equipment and pick the readings you want to see here, add sensors and outputs one by one, or let your AI design the project.', action: h('div.row.wrap', { style: { 'justify-content': 'center' } }, h('a.btn.primary', { href: `#/p/${id}/hardware` }, icon('plus', 16), 'Connect equipment'), addButtons(), h('a.btn', { href: `#/p/${id}/ai` }, 'Go to the AI tab')) })));
    const noData = h('div.notice.warn', icon('alert'), h('div', h('b', 'No live data. '), 'This project uses live hardware, but nothing that is connected to it is online. ', h('a.in-text', { href: `#/p/${id}/hardware` }, 'Connect equipment or switch to simulation →')));
    const drawNoData = () => noData.classList.toggle('hidden', !!saved || !!project.sim || connected(project).online > 0);
    drawNoData();
    body.append(noData);
    const looks = () => JSON.stringify([namesIn(project), project.hidden]), channels = looks(); // also once it is known where one comes from
    const [, asked] = location.hash.split('?show='), lookFor = asked ?? (performance.now() - marked.at < 10_000 ? marked.key : ''); // an alert leads here, also if this is drawn once more right after
    const sought = lookFor && project.channelDefs.find((c) => c.key === lookFor)?.key;
    if (asked) history.replaceState(null, '', location.hash.split('?')[0]);
    if (sought) boardFind = '';
    if (project.hidden?.includes(sought)) showAll = true;
    const attention = attentionList((key) => {
      if (boardFind) { boardFind = ''; showAll ||= project.hidden?.includes(key); drawTab(); } else if (project.hidden?.includes(key) && !showAll) { showAll = true; hiding?.look(); }
      marked = { key, at: performance.now() };
      seek(key);
    });
    body.append(attention.el);
    const tools = project.channelDefs.length > MANY ? boardTools() : null, hiding = hiddenOnes();
    if (hiding && !tools) body.append(h('div.row.wrap.board-tools', hiding.el, addButtons()));
    if (sought) requestAnimationFrame(() => {
      if (asked) marked = { key: sought, at: performance.now() };
      seek(sought);
    });
    /** Whoever is typing in the search goes on typing. */
    const redraw = () => {
      const at = document.activeElement?.matches('.board-find') ? document.activeElement.selectionStart : null;
      drawTab();
      const find = at !== null && body.querySelector('.board-find');
      if (find) { find.focus({ preventScroll: true }); find.setSelectionRange(at, at); }
      pageMoved();
    };
    return {
      ...channelWidgets(namesIn(project), tools, hiding, attention),
      onDesign: () => { if (looks() !== channels) redraw(); else drawNoData(); },
      onNodes: () => { if (looks() !== channels) redraw(); else drawNoData(); },
      onSource: drawTab,
    };
  }

  /** Bring the card of a sensor into sight, and mark it. */
  function seek(key) {
    body.querySelector('.widget.sought')?.classList.remove('sought');
    const card = body.querySelector(`.widget[data-key="${key}"]`);
    if (!card) return;
    card.classList.add('sought');
    card.tabIndex = -1;
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: 'center' });
  }

  /**
   * What needs attention, above everything else, and only while there is something: sensors that warn and sensors that have gone silent.
   * Their cards stay where they are. @param onPick called with the key of the one that was pressed
   */
  function attentionList(onPick) {
    const MOST = 6, list = h('ul'), more = h('p.small'), el = h('section.notice.warn.attention.hidden', { 'aria-label': 'Needs attention' }, icon('alert'), h('div.grow', h('b', 'Needs attention'), list, more));
    let shown = '', rows = [], waiting = 0;
    /** Nothing moves under a hand that is about to press a control, but not for longer than ten seconds. */
    const busyHand = () => {
      if (!body.querySelector('.widget.actuator:hover, .widget.actuator:focus-within')) return (waiting = 0) > 0;
      waiting ||= performance.now();
      return performance.now() - waiting < 10_000;
    };
    return { el, look(widgets) {
      const all = locked || saved ? [] : [...widgets].map(([key, w]) => [key, w.needs()]).filter(([, x]) => x).sort(([, a], [, b]) => a.silent - b.silent);
      const first = all.slice(0, MOST), now = JSON.stringify([first.map(([key]) => key), all.length]);
      const early = !shown; // the cards are only being drawn
      let tall = null;
      const measure = () => { tall ??= el.offsetHeight; };
      if (now !== shown) {
        if (busyHand()) return;
        measure();
        shown = now;
        waiting = 0;
        rows = first.map(([key, x]) => ({ key, value: h('b.num'), why: h('span'), name: x.name }));
        list.replaceChildren(...rows.map((r) => h('li', h('button', { type: 'button', 'data-look': r.key, on: { click: () => onPick(r.key) } }, h('span', r.name), r.value, r.why))));
        more.textContent = all.length > MOST ? `And ${all.length - MOST} more.` : '';
        el.classList.toggle('hidden', !all.length);
      }
      first.forEach(([, x], i) => { for (const k of ['value', 'why']) if (rows[i][k].textContent !== x[k]) { measure(); rows[i][k].textContent = x[k]; } });
      if (tall !== null && !early && el.offsetHeight !== tall) pageMoved(); // only "off" is sent for a moment: a finger can't be seen before it touches
    } };
  }

  /** What the owner has hidden, or null. An output is hidden only while it is sure to be off. */
  function hiddenOnes() {
    if (!project.hidden?.length) return null;
    const cards = [], text = h('span.small.muted', { role: 'status' }), button = h('button.btn.sm', { type: 'button', 'data-hidden': true, on: { click: () => { showAll = !showAll; look(); } } });
    const isOff = (c) => !saved && !locked && !project.safeUnknown && values[c.key] === offValue(c) && hubNow() - times[c.key] < FRESH_MS;
    let after = () => {}, drawn = false;
    function look() {
      let n = 0, changed = false;
      for (const { c, el } of cards) {
        const away = c.kind === 'sensor' || isOff(c), gone = away && !showAll && !boardFind.trim();
        if (away) n++;
        if (el.classList.contains('board-hidden') !== gone) { el.classList.toggle('board-hidden', gone); changed = true; }
      }
      const said = n ? `${n} hidden` : 'Nothing is hidden now';
      if (text.textContent !== said) text.textContent = said;
      button.textContent = showAll ? 'Hide again' : 'Show';
      button.classList.toggle('hidden', !n);
      if (changed) { if (drawn) pageMoved(); after(); }
      drawn = true; // before that, the cards are only being drawn
    }
    return { el: h('div.row', text, button), add: (c, el) => { if (project.hidden.includes(c.key)) { el.querySelector('.head > div').append(h('span.from', 'Hidden')); cards.push({ c, el }); } }, look, onChange: (f) => { after = f; } };
  }

  /** Above a long dashboard: a search, and the choice between cards and one line for each sensor. */
  function boardTools() {
    const parts = []; // { el, heading, words }
    const count = h('span.small.muted', { role: 'status' }), none = h('p.muted.mt-lg.hidden', 'Nothing here has that name.');
    const find = h('input.input.board-find', { type: 'search', placeholder: 'Find by name', 'aria-label': 'Find a sensor or control by name', value: boardFind, on: { input: () => { filter(); ctl?.onSearch?.(); } } });
    const board = h('div.board');
    const compact = () => (window.egBoard.get() === 'auto' ? project.channelDefs.length > MANY * 2 : window.egBoard.get() === 'compact');
    const views = segmented([['cards', 'Cards'], ['compact', 'Compact']], '', (v) => window.egBoard.set(v));
    views.setAttribute('aria-label', 'How to show them');
    const look = () => { board.classList.toggle('compact', compact()); views.set(compact() ? 'compact' : 'cards'); };
    function filter() {
      boardFind = find.value;
      const words = boardFind.toLowerCase().split(/\s+/).filter(Boolean), inSight = new Set();
      let n = 0;
      for (const p of parts) {
        const on = words.every((w) => p.words.includes(w));
        p.el.classList.toggle('hidden', !on);
        if (on) { n++; inSight.add(p.section); }
      }
      for (const { section } of parts) section.classList.toggle('hidden', !inSight.has(section));
      count.textContent = words.length ? `${n} of ${parts.length}` : '';
      none.classList.toggle('hidden', n > 0);
    }
    look();
    window.addEventListener('eg:board', look);
    const top = h('div.row.wrap.board-tools', find, count, views, addButtons());
    body.append(top, none, board);
    return { board, top, add: (el, section, c) => parts.push({ el, section, words: `${c.label} ${c.key} ${c.group ?? ''}`.toLowerCase() }), filter, destroy: () => window.removeEventListener('eg:board', look) };
  }

  /** Add a sensor or an output by hand. A machine brings its own, and a saved copy cannot be changed. */
  const mayAdd = () => !saved && !project.scene.objects.some((o) => o.type === 'model') && !project.channelDefs.some((c) => c.sim?.model === 'machine');
  /** @param again what the keyboard goes back to once the tab is drawn again */
  async function channelForm(kind, again, more) {
    try {
      const m = await import('./channel-form.js');
      m.channelForm(kind, { project: () => project, reload: () => reload(true), ...more,
        done: () => { if (!more?.old) boardFind = ''; redrawn = { again, at: performance.now() }; return tab === 'dashboard' ? load(true) : (location.hash = `#/p/${id}/dashboard`); } });
    } catch (e) {
      toast(e.message, 'bad');
    }
  }
  function editChannel({ key }) {
    const c = project.channelDefs.find((x) => x.key === key); // without what is only shown
    if (c) channelForm(c.kind, `[data-edit="${c.key}"]`, { old: c, off: c.kind === 'actuator' ? () => command(c.key, offValue(c), press()) : null });
  }
  function addButtons() {
    if (!mayAdd()) return null;
    const add = (kind) => busy(() => channelForm(kind, `[data-add="${kind}"]`));
    const put = busy(async () => {
      try {
        (await import('./arrange.js')).arrange({ project: () => project, names: () => namesIn(project), reload: () => reload(true), done: () => { showAll = false; redrawn = { again: '[data-arrange]', at: performance.now() }; return tab === 'dashboard' ? load(true) : null; } });
      } catch (e) {
        toast(e.message, 'bad');
      }
    });
    return h('div.row.wrap', project.channelDefs.length > 1 ? h('button.btn.sm', { type: 'button', 'data-arrange': true, on: { click: put } }, icon('list', 14), 'Arrange') : null,
      [['sensor', 'Add sensor'], ['actuator', 'Add output']].map(([kind, label]) => h('button.btn.sm', { type: 'button', 'data-add': kind, on: { click: add(kind) } }, icon('plus', 14), label)));
  }

  /** A widget for each of these sensors and outputs, by group, and what keeps them up to date. */
  function channelWidgets(defs, tools = null, hiding = null, attention = null) {
    const widgets = new Map();
    const groups = new Map(), sections = [];
    for (const c of defs) (groups.get(c.group) || groups.set(c.group, []).get(c.group)).push(c);
    for (const [group, chans] of groups) {
      const grid = h('div.widgets'), first = !tools && !hiding && group === groups.keys().next().value && mayAdd();
      const section = h('div', first ? h('div.row.between.wrap.mt-lg', h('h2', group), addButtons()) : h('h2.mt-lg', group), h('div.mt', grid));
      for (const c of chans) {
        const w = widget(c);
        widgets.set(c.key, w);
        if (values[c.key] !== undefined) w.update(values[c.key], times[c.key]);
        grid.append(w.el);
        tools?.add(w.el, section, c);
        hiding?.add(c, w.el);
      }
      (tools?.board || body).append(section);
      sections.push(section);
    }
    hiding?.onChange(() => { for (const el of sections) el.classList.toggle('board-hidden', [...el.querySelectorAll('.widget')].every((w) => w.classList.contains('board-hidden'))); });
    if (hiding && tools) tools.top.children[1].after(hiding.el);
    hiding?.look();
    attention?.look(widgets);
    tools?.filter();
    let open = true;
    /** A few at a time: quick on a slow connection without crowding out commands. */
    const loadHistory = (background) => {
      const todo = defs.filter((c) => c.type === 'number' && c.kind === 'sensor');
      const next = async () => {
        while (open && todo.length) {
          const c = todo.shift();
          try {
            const r = await api.get(`${path}/history?channel=${encodeURIComponent(c.key)}&minutes=30`, { background });
            if (open) widgets.get(c.key)?.history(r.points);
          } catch {
            /* the chart fills from live readings instead */
          }
        }
      };
      for (let i = 0; i < 4; i++) next();
    };
    /** The hub knows why an output is off or may not run. Asked again while there is such a reason, since a break ends without an event. */
    const outputs = saved ? [] : defs.filter((c) => c.kind === 'actuator');
    let askAgain = Infinity;
    const loadWhy = async () => {
      if (!outputs.length) return;
      askAgain = Infinity;
      try {
        const a = await api.get(`${path}/automation`, { background: true });
        if (!open) return;
        for (const c of outputs) {
          const o = a.outputs[c.key], text = !o ? '' : a.stop ? 'Held back: the emergency stop is on. Release it first.' : o.by === 'limit' ? `Held back: ${o.reason}` : o.refused ? `May not run: ${o.refused}` : '';
          widgets.get(c.key).why(text);
          if (text) askAgain = performance.now() + 5000;
        }
      } catch {
        askAgain = performance.now() + 15_000;
      }
    };
    loadWhy();
    if (!saved) loadHistory(true); // a redraw may come from elsewhere; opening the tab is a touch, which counts
    return {
      onLock: () => { widgets.forEach((w) => w.lock(locked)); hiding?.look(); attention?.look(widgets); },
      onBack: () => { loadHistory(true); loadWhy(); },
      onAutomation: loadWhy,
      onSearch: () => hiding?.look(),
      onSync: () => { for (const [k, w] of widgets) if (times[k] !== undefined && times[k] !== w.time) w.update(values[k], times[k]); },
      onTick: (now) => { widgets.forEach((w) => w.tick(now)); hiding?.look(); attention?.look(widgets); if (performance.now() > askAgain) loadWhy(); },
      onValues(v, t) {
        for (const [k, val] of Object.entries(v)) widgets.get(k)?.update(val, t);
        hiding?.look();
      },
      onCommand(c) {
        const def = project.channelDefs.find((x) => x.key === c.channel), off = !!def && c.value === offValue(def);
        const text = { sent: 'Delivered to the controller…', acked: off && project.safeUnknown ? OWN_SAFE : 'Applied', superseded: '',
          expired: off ? 'The controller never confirmed this. Check at the equipment that it is off.' : c.why ? `The controller did not carry this out: ${c.why}` : 'Not confirmed: cancelled, or the controller did not check in or did not carry it out' }[c.status];
        if (text !== undefined) widgets.get(c.channel)?.note(c.by && c.by !== 'owner' && c.status === 'acked' && text !== OWN_SAFE ? `Applied by ${c.by.replace(/^ai:/, '')}` : text, c.status === 'expired', c.id);
      },
      destroy() { open = false; tools?.destroy(); },
    };
  }

  /* ================= History and Plants (loaded when first opened) ================= */
  function historyTab() {
    const kept = {}; // the sensor and the period that the owner chose: never change the view under the owner's eyes
    let inner = null, gone = false, shown = '';
    const draw = async () => {
      const now = JSON.stringify([project.sim, project.settings.units, namesIn(project)]);
      if (now === shown) return;
      shown = now;
      try {
        const [{ historyView }, { channels: removed }] = await Promise.all([import('./history.js'), api.get(`${path}/removed`, { background: true }).catch(() => ({ channels: [] }))]);
        if (gone || now !== shown) return;
        inner?.destroy();
        clear(body);
        inner = historyView(body, project, kept, removed);
      } catch (e) {
        if (!gone) toast(e.message, 'bad');
      }
    };
    draw();
    return { onSource: draw, onDesign: draw, onNodes: draw, onValues: (v, t) => inner?.add(v, () => t), onSync: () => inner?.add(values, (k) => times[k]), destroy() { gone = true; inner?.destroy(); } };
  }
  function plantsTab() {
    let inner = null, gone = false;
    import('./plants.js').then((m) => (gone ? null : m.plantsTab(body, () => project, values, times)))
      .then((c) => { inner = c; if (gone) c?.destroy?.(); })
      .catch((e) => gone || toast(e.message, 'bad'));
    const readings = () => inner?.onValues?.();
    return { onValues: readings, onSync: readings, onSource: () => inner?.onSource?.(), destroy() { gone = true; inner?.destroy?.(); } };
  }

  /* ================= Automation (loaded when first opened) ================= */
  function automationTab() {
    let inner = null, gone = false;
    import('./automation.js').then((m) => (gone ? null : m.automationTab(body, () => project, values, estop.refresh, press, isMachine(project), mayAdd() ? () => channelForm('actuator', '[data-add="actuator"]') : null)))
      .then((c) => { inner = c; if (gone) c?.destroy?.(); })
      .catch((e) => gone || toast(e.message, 'bad'));
    const readings = () => inner?.onValues(), refresh = () => inner?.refresh();
    return { onValues: readings, onSync: readings, onAutomation: refresh, onDesign: refresh, onSource: refresh, onBack: refresh, destroy() { gone = true; inner?.destroy(); } };
  }

  /* ================= Dosing (loaded when first opened) ================= */
  function dosingTab() {
    let inner = null, gone = false;
    import('./dosing.js').then((m) => (gone ? null : m.dosingTab(body, () => project, values)))
      .then((c) => { inner = c; if (gone) c?.destroy?.(); })
      .catch((e) => gone || toast(e.message, 'bad'));
    const readings = () => inner?.onValues(), refresh = () => inner?.refresh();
    return { onValues: readings, onSync: readings, onDosing: refresh, onAutomation: refresh, onDesign: refresh, onSource: refresh, onBack: refresh, destroy() { gone = true; inner?.destroy(); } };
  }

  /* ================= Build guide ================= */
  function guideTab() {
    const g = project.guide;
    const bar = h('i'), count = h('span.num');
    const refresh = () => {
      const done = g.steps.filter((x) => x.done).length;
      bar.style.setProperty('width', `${g.steps.length ? (done / g.steps.length) * 100 : 0}%`);
      count.textContent = `${done} / ${g.steps.length}`;
    };
    body.append(h('section.card', h('div.row.between.wrap', h('div', h('span.eyebrow', 'Build guide'), h('h2', { style: { 'margin-top': '6px' } }, g.title)), h('div.row', h('span.muted.small', 'Steps done'), count)),
      g.summary ? h('p.muted.mt', g.summary) : null, project.scene.notes ? h('p.small.faint.mt', project.scene.notes) : null, h('div.progress.mt', bar)));
    g.steps.forEach((st, i) => {
      const row = h('article.card.step.mt', { class: st.done ? 'done' : '' });
      const tick = h('button.tick', { type: 'button', role: 'checkbox', 'aria-checked': String(st.done), 'aria-label': `Mark step ${i + 1} done`, on: { click: async () => {
        // Show the tick at once, and take it back if the hub does not accept it.
        const mark = (on) => { st.done = on; row.classList.toggle('done', on); tick.setAttribute('aria-checked', String(on)); refresh(); };
        const want = !st.done;
        mark(want);
        try {
          await api.post(`${path}/steps/${st.id}`, { done: want });
        } catch (e) {
          mark(!want);
          toast(`Not saved: ${e.message}`, 'bad');
        }
      } } }, icon('check', 16));
      const total = (st.parts || []).reduce((n, p) => n + (p.approxCost || 0), 0);
      row.append(tick, h('div',
        h('div.row.wrap', h('span.eyebrow', `Step ${i + 1}`), h('span.chip', { class: st.kind === 'safety' ? 'warn' : '' }, KIND_LABEL[st.kind] || st.kind)),
        h('h3', { style: { 'margin-top': '6px' } }, st.title),
        st.body ? h('p.body.pre', st.body) : null,
        st.warning ? h('div.notice.warn.mt', icon('alert'), h('span', st.warning)) : null,
        st.parts?.length ? h('div.table-wrap.mt', h('table.table', h('thead', h('tr', h('th', 'Part'), h('th', 'Qty'), h('th', 'Approx. cost'))),
          h('tbody', st.parts.map((p) => h('tr', h('td', p.name, p.note ? h('div.small.faint', p.note) : null), h('td.num', p.qty), h('td.num', p.approxCost !== undefined ? money(p.approxCost, project.settings.currency) : '–'))),
            total ? h('tr', h('td', h('b', 'Estimated total')), h('td'), h('td.num', h('b', money(total, project.settings.currency)))) : null))) : null));
      body.append(row);
    });
    if (!g.steps.length) body.append(h('div.card.mt', blank({ ic: 'list', title: 'No steps yet', text: 'Ask your AI to write the build guide for this project.', action: h('a.btn', { href: `#/p/${id}/ai` }, 'Go to the AI tab') })));
    refresh();
    return { onDesign: drawTab };
  }

  /* ================= Hardware ================= */
  function hardwareTab() {
    if (!waysIn) {
      let gone = false;
      body.append(loadingNote('Loading the ways to connect equipment'));
      import('./connect.js').then((m) => (waysIn = m), (e) => { waysIn = {}; if (!gone) toast(e.message, 'bad'); }).then(() => gone || drawTab()).finally(() => { if (!waysIn?.connectSection) waysIn = null; });
      return { destroy() { gone = true; } };
    }
    // A program that only brings readings is in the list of equipment already.
    const boards = project.nodeList.filter((n) => n.channels.length || n.refusedLimits || !project.linkList?.some((l) => l.node === n.id));
    const setSource = async (v) => {
      // Pretend values would take the place of real ones, so this is asked first.
      const real = !project.sim && [...(project.linkList || []), ...project.nodeList].some((x) => x.lastSeen);
      if (v === 'sim' && real && !(await confirmDialog('Go to Simulation?', 'Every page of this project will then show made-up values. What your equipment sends is ignored until you come back, which leaves a gap in the history and ends the open alerts about readings. Outputs that still run are told to go to their safe value.', 'Show made-up values'))) return source.set('live');
      try {
        if (v === 'sim') await api.patch(`/api/projects/${id}`, { sim: true });
        else if (!(await goLive(id))) return source.set('sim');
        toast(v === 'sim' ? 'Simulation is on: all values are made up' : 'Listening for live hardware', 'ok');
      } catch (e) {
        source.set(project.sim ? 'sim' : 'live');
        toast(`Not changed: ${e.message}`, 'bad');
      }
      window.dispatchEvent(new Event('eg:projects-changed'));
    };
    const source = segmented([['sim', 'Simulation'], ['live', 'Live hardware']], project.sim ? 'sim' : 'live', setSource);
    const removeNode = async (n) => {
      try {
        if (!(await removeAt(`/api/nodes/${n.id}`, 'Remove this controller?', `“${n.name}” can no longer send readings or receive commands. The sensors and their history stay in the project.`, 'Remove'))) return;
        await reload();
        drawTab();
      } catch (e) {
        toast(e.message, 'bad');
      }
    };
    // What a controller sends although this project does not have it. It says itself what it can switch, unless it is an older program.
    const more = saved ? [] : project.nodeList.flatMap((n) => (n.unused ?? []).map((u) => ({ ...u, from: n.name })));
    const addAs = (kind, u) => h('button.btn.sm', { type: 'button', 'data-add': `${kind}-${u.key}`, on: { click: busy(() => channelForm(kind, `[data-add="${kind}-${u.key}"]`, { found: u })) } }, icon('plus', 14), kind === 'sensor' ? 'Add as a sensor' : 'Add as an output');
    const equipment = h('div');
    const ways = waysIn.connectSection?.(equipment, { path, project: () => project, reload, mayAdd, redraw: () => tab === 'hardware' && drawTab(), removeNode, lost: () => linkLost });
    body.append(
      equipment,
      ...(more.length ? [h('section.card.mt', h('span.eyebrow', 'Not in this project yet'), h('h2', { style: { margin: '6px 0 10px' } }, 'Your equipment has more to offer'),
        h('p.muted', mayAdd() ? 'These are ready on the equipment. Add the ones that you want to see or switch here.' : 'These are ready on the equipment. The sensors and outputs of this project come with its model, so these can’t be added here.'),
        h('ul.found.mt', more.map((u) => h('li.row.between.wrap', h('div', h('b.mono', u.key), h('div.small.muted', `${{ actuator: 'An output', sensor: 'A sensor' }[u.kind] ?? 'A sensor or an output'}, ${u.type === 'boolean' ? 'on or off' : 'a number'}, from ${u.from}`)),
          mayAdd() ? h('div.row.wrap', u.kind !== 'sensor' ? addAs('actuator', u) : null, u.kind !== 'actuator' ? addAs('sensor', u) : null) : null))))] : []),
      h('div.split.mt',
        h('section.card', h('span.eyebrow', 'Data source'), h('h2', { style: { margin: '6px 0 10px' } }, 'Simulation or live hardware'),
          source,
          h('p.muted.mt', project.sim
            ? 'The hub is running the simulation models defined for each channel, so the twin and dashboard behave like the real system before you build it. Commands act on the simulation.'
            : 'The dashboard shows what your equipment reports, and commands are queued for them. Simulation is off.'),
          h('p.hint.mt', 'The two never mix: while simulating, readings from equipment are ignored and no commands are sent to hardware.')),
        h('section.card', h('span.eyebrow', 'How controllers connect'), h('h2', { style: { margin: '6px 0 10px' } }, 'They call the hub, never the other way round'),
          h('p.muted', 'Nothing listens on the network your equipment uses, so there are no ports to open. Every message is signed, and a command that arrives too late is dropped.'),
          h('details.data', h('summary', 'How it works in detail'), h('ul.muted', { style: { margin: '10px 0 0', 'padding-left': '18px' } },
            h('li', 'Your controller calls the hub over HTTPS every few seconds.'),
            h('li', 'Every request is signed with the key of the controller (HMAC-SHA256) with a timestamp and nonce, so it cannot be forged or replayed.'),
            h('li', 'Commands ride back in the signed reply, are limited to each channel’s range, and expire after 30 seconds if not delivered.'),
            h('li', h('span', 'Reference client: '), h('code', 'hardware/eg_node.py'), h('span', ' (Python standard library only). Protocol: '), h('code', 'hardware/README.md'), '.'))))),
      h('section.card.mt',
        h('div.row.between', h('div', h('span.eyebrow', 'Controllers'), h('h2', { style: { 'margin-top': '6px' } }, 'In this project')), ways ? h('button.btn', { type: 'button', on: { click: ways.addNode } }, icon('plus', 16), 'Add controller') : h('button.btn', { type: 'button', on: { click: drawTab } }, icon('refresh', 16), 'Load the ways to connect again')),
        boards.length
          ? h('div.table-wrap.mt', stacked(h('table.table', h('thead', h('tr', h('th', 'Name'), h('th', 'Status'), h('th', 'Last seen'), h('th', 'Reports'), h('th', h('span.sr-only', 'Actions')))),
            h('tbody', boards.map((n) => h('tr', h('td', n.name, h('div.small.faint.mono', n.id)),
              h('td', linkLost ? h('span.chip.warn', h('span.dot'), 'Not known') : n.online ? h('span.chip.ok', h('span.dot.pulse'), 'Online') : h('span.chip', h('span.dot'), 'Offline'), refusedLimits(n)),
              h('td', ago(n.lastSeen)), h('td.small', n.channels.length ? n.channels.join(', ') : '–'),
              h('td', h('button.btn.sm.danger', { type: 'button', on: { click: () => removeNode(n) } }, icon('trash', 14), 'Remove'))))))))
          : h('p.muted.mt', 'No controller yet. ', project.sim ? 'Add one when your controller is ready; until then the project runs in simulation.' : 'Without one, no output of this project can be switched. To try the project without a controller, choose Simulation above.'),
        boards.length < project.nodeList.length ? h('p.hint.mt', 'Programs that only bring readings are listed above, under “Your equipment”.') : null));
    return { onDesign: drawTab, onNodes: drawTab, onLink: drawTab };
  }

  /* ================= AI ================= */
  function aiTab() {
    const brief = h('textarea.input.mono', { rows: 18, spellcheck: 'false', maxlength: 12000, value: project.brief, placeholder: 'Nothing written yet. Describe the space, what the system should do, the parts you have and what matters most to you.' });
    const prompt = `Use Enriched Gravity. Open my project "${project.name}" (id ${project.id}), read the design guide and my brief, then ask me your questions before you design anything.`;
    const importBox = h('textarea.input.mono', { rows: 10, spellcheck: 'false', placeholder: '{ "channels": [...], "scene": {...}, "guide": {...} }' });
    const importErr = h('p.error', { role: 'alert' });
    const importDone = h('div.notice.ok.mt.hidden', { role: 'status' }, icon('check'), h('div', h('b', 'The design is in place. '), 'See it on the ', h('a.in-text', { href: `#/p/${id}/dashboard` }, 'Dashboard'), ' or the ', h('a.in-text', { href: `#/p/${id}/twin` }, 'Twin'), '.'));
    /** "channels[0].kind: is required" in words. */
    const designError = (text) => text.replace(/^(channels|objects|scene\.objects|links|scene\.links|steps|guide\.steps)\[(\d+)\](?:\.(\S+))?: /, (_, list, n, what) => `In ${{ channels: 'channel', objects: 'part', links: 'link', steps: 'step' }[list.split('.').at(-1)]} number ${Number(n) + 1}${what ? `, “${what}”` : ''}: `);
    const exportJson = () => JSON.stringify({ channels: project.channelDefs, scene: project.scene, guide: project.guide }, null, 2);
    const saveBrief = h('button.btn.sm.primary', { type: 'button', 'aria-disabled': 'true', on: { click: busy(async () => {
      if (brief.value === savedBrief) return;
      const sent = brief.value;
      try { await form.save(() => api.patch(path, { brief: sent })); savedBrief = sent; drawSave(); toast('Brief saved', 'ok'); } catch (e) { toast(`Not saved: ${e.message}`, 'bad'); }
    }) } }, 'Save');
    let savedBrief = project.brief;
    const drawSave = () => { saveBrief.setAttribute('aria-disabled', String(brief.value === savedBrief)); /* and it keeps the keyboard */ };
    brief.addEventListener('input', drawSave);
    body.append(h('div.split.late',
      h('section.card', h('div.row.between.wrap', h('div', h('span.eyebrow', 'Brief'), h('h2', { style: { 'margin-top': '6px' } }, 'What your AI reads first')),
        h('div.row', h('button.btn.sm', { type: 'button', on: { click: () => copyText(brief.value, 'Brief copied') } }, icon('copy', 14), 'Copy'),
          saveBrief)),
        h('div.mt', brief)),
      h('div.col.gap-lg',
        h('section.card', h('span.eyebrow', 'With a connection'), h('h2', { style: { margin: '6px 0 10px' } }, 'Design it with Claude or ChatGPT'),
          h('ol.muted', { style: { margin: 0, 'padding-left': '18px' } },
            h('li', h('a.in-text', { href: '#/ai' }, 'Connect Claude or ChatGPT'), ' to this hub (once).'),
            h('li', 'Start a conversation with the prompt below.'),
            h('li', 'Watch the Twin tab: the model, dashboard and build guide update here as it works.')),
          h('pre.codeblock.mt', prompt),
          h('button.btn.sm.mt', { type: 'button', on: { click: () => copyText(prompt, 'Prompt copied') } }, icon('copy', 14), 'Copy prompt'),
          h('p.hint.mt', 'A connected AI can only send validated design data (shapes, channels, steps). It cannot run code here, and it cannot control hardware unless you allow that in Settings.')),
        h('section.card', h('span.eyebrow', 'Without a connection'), h('h2', { style: { margin: '6px 0 10px' } }, 'Import or export a design'),
          h('p.muted', 'Paste JSON that an AI wrote in a normal chat. It passes the same checks as a connected AI before anything changes.'),
          h('div.mt', importBox), importErr, importDone,
          h('div.row.wrap', h('button.btn.primary', { type: 'button', on: { click: busy(async () => {
            importErr.textContent = '';
            importDone.classList.add('hidden');
            let data;
            try {
              data = JSON.parse(importBox.value);
            } catch {
              importErr.textContent = importBox.value.trim() ? 'This is not complete JSON, so nothing was changed. Copy the whole block, from the first { to the last }.' : 'Paste a design first.';
              return;
            }
            try {
              const r = await api.put(`/api/projects/${id}/design`, { scene: data.scene, channels: data.channels, guide: data.guide });
              importBox.value = '';
              toast(`Updated: ${r.updated.join(', ')}`, 'ok');
              r.warnings.forEach((w) => toast(w, 'bad'));
              importDone.classList.remove('hidden');
            } catch (e) {
              importErr.textContent = `Nothing was changed. ${designError(e.message)}`;
            }
          }) } }, 'Validate and apply'),
          h('button.btn', { type: 'button', on: { click: () => copyText(exportJson(), 'Design JSON copied') } }, icon('copy', 15), 'Copy current design'))))));
    const form = keepForm(() => [project.brief, project.name]);
    return { onDesign() { savedBrief = project.brief; drawSave(); form.check(); } };
  }

  /* ================= Settings ================= */
  function settingsTab() {
    const draft = structuredClone(project.settings);
    const marks = ['site', 'hardware', 'twin'].map((key) => [key, h('span.small.muted')]);
    const count = () => { for (const [key, el] of marks) el.textContent = chosen(draft, key); };
    const forms = settingsForm(draft, count);
    count();
    let { tier } = project;
    const size = select([['', 'Not decided'], ...TIERS.slice(1).map((t, i) => [String(i + 1), t.name])], String(tier ?? ''), (v) => { tier = v ? Number(v) : null; });
    const name = h('input.input', { maxlength: 80, value: project.name });
    const desc = h('textarea.input', { rows: 3, maxlength: 600, value: project.description });
    const save = async () => {
      try {
        await form.save(() => api.patch(path, { name: name.value, description: desc.value, tier, settings: draft }));
        window.dispatchEvent(new Event('eg:projects-changed'));
        toast('Settings saved', 'ok');
      } catch (e) {
        toast(e.message, 'bad');
      }
    };
    const aiSwitch = toggle(project.aiControl, async (on, btn) => {
      try {
        let revision;
        if (on) {
          // Switching this on accepts the current limits, and an agent may have designed them: show them first.
          const { project: fresh } = await api.get(`/api/projects/${id}`);
          revision = fresh.revision;
          const limits = fresh.channelDefs.filter((c) => c.kind === 'actuator').map((c) => `${c.label} (${c.key}): ${c.type === 'boolean' ? 'on/off' : `${c.min} to ${c.max} ${c.unit}`.trim()}`);
          const text = `Agents with the control permission will be able to set: ${limits.join('; ') || 'no outputs yet'}. They cannot change these limits, or add, remove or rename outputs, while AI control is on.`;
          if (!(await confirmDialog('Let AI agents send commands?', text, 'Turn on'))) return;
        }
        await api.patch(`/api/projects/${id}`, { aiControl: on, revision });
        btn.setAttribute('aria-checked', String(on));
        toast(on ? 'AI control enabled for this project' : 'AI control is off. What is already running keeps running.', on ? 'bad' : 'ok');
      } catch (e) {
        if (e.code !== 'cancelled') toast(e.message, 'bad');
      }
    }, 'Allow AI control');
    const remove = async () => {
      try {
        if (!(await removeAt(path, `Delete "${project.name}"?`, 'This removes the project, its history and the keys of its controllers. It cannot be undone.', 'Delete project'))) return;
        window.dispatchEvent(new Event('eg:projects-changed'));
        location.hash = '#/';
      } catch (e) {
        if (e.code !== 'cancelled') toast(e.message, 'bad');
      }
    };
    const copy = () => {
      const called = h('input.input', { maxlength: 80, value: `${project.name.slice(0, 70).replace(/[\ud800-\udbff]$/, '')} (copy)` }), error = h('p.error', { role: 'alert' });
      modal({ title: `Copy “${project.name}”`, error, body: h('div.col.gap-lg', field('Name of the copy', called),
        h('p.muted', 'The copy begins with this project’s saved design, build guide, settings, description and brief for AI agents, and with its limits, schedules, rules and dosing plan. All schedules, rules and dosing are off until you have looked at them and switched them on.'),
        h('p.muted', 'It is in Simulation. Controllers, keys, addresses, readings, plant records and permissions for AI agents do not come along.')),
      actions: [{ label: 'Cancel' }, { label: 'Copy', kind: 'primary', run: async (close) => {
        try {
          const made = (await api.post(`${path}/copy`, { name: called.value })).project;
          close();
          window.dispatchEvent(new Event('eg:projects-changed'));
          toast('Copied. This is the new project.', 'ok');
          location.hash = `#/p/${made.id}`;
        } catch (e) {
          error.textContent = e.message;
        }
      } }] });
    };
    const changes = h('div');
    let list;
    if (mayAdd()) import('./design-changes.js').then((m) => { list = m.changesCard(changes, id); }).catch((e) => changes.replaceChildren(h('p.error', e.message)));
    const mark = Object.fromEntries(marks);
    body.append(h('div', h('div.parts',
      h('section.card', h('h2', { style: { 'margin-bottom': '14px' } }, 'Project'), h('div.col.gap-lg', field('Name', name), field('Description', desc), field('Size', size))),
      part('Site and system', mark.site, null, forms.site), part('Hardware and budget', mark.hardware, null, forms.hardware),
      part('Twin and dashboard', mark.twin, 'How long history is kept is set here, too.', forms.twin), part('Principles', null, 'Your AI keeps to these.', forms.principles)),
      h('div.create-bar', h('button.btn.primary', { type: 'button', on: { click: busy(save) } }, 'Save settings'))),
      h('p.small.muted.mt', 'Colors and the menu are the same for every project: ', h('a.in-text', { href: '#/settings' }, 'Settings of the app'), '.'),
      h('section.card.mt-lg', h('div.row.between.top', h('div.grow', h('h2', 'Let AI agents send commands'),
        h('p.muted.mt', { style: { 'margin-top': '6px' } }, 'Off by default. When on, a connection that also holds the “control” permission can set this project’s outputs within their limits. Every command is recorded in the audit log. Turning this on asks for your authenticator code.'),
        h('p.muted.mt', { style: { 'margin-top': '6px' } }, 'Turning it off only stops new commands from agents. What is already running keeps running: switch it off yourself', hasOutputs(project) ? ', or press “Emergency stop” at the top of this page' : '', '.', isMachine(project) ? ' This app cannot stop the machine: use the red button on it.' : '')), aiSwitch)),
      changes,
      h('section.card.mt', h('div.row.between.wrap', h('div.grow', h('h2', 'Copy project'), h('p.muted', { style: { 'margin-top': '6px' } }, 'Begin the next one with this design. The copy is in Simulation and has no equipment, and no schedule, rule or dosing runs in it.')),
        h('button.btn', { type: 'button', on: { click: copy } }, icon('copy', 15), 'Copy'))),
      project.archived ? '' : h('section.card.mt', h('div.row.between.wrap', h('div.grow', h('h2', 'Archive project'), h('p.muted', { style: { 'margin-top': '6px' } }, 'For one that is finished: it leaves the list, schedules, rules and dosing go off, and everything is kept.')),
        h('button.btn', { type: 'button', on: { click: busy(() => archive(true)) } }, icon('save', 15), 'Archive'))),
      h('section.card.mt', { style: { 'border-color': 'rgba(255,107,107,0.3)' } }, h('div.row.between.wrap', h('div', h('h2', 'Delete project'), h('p.muted', { style: { 'margin-top': '6px' } }, 'Removes the twin, history and controller keys from this hub.')),
        h('button.btn.danger', { type: 'button', on: { click: remove } }, icon('trash', 15), 'Delete'))));
    const form = keepForm(() => [project.name, project.description, project.tier, project.settings, !!project.archived]);
    return { onDesign() { aiSwitch.setAttribute('aria-checked', String(!!project.aiControl)); form.check(); list?.refresh(); } };
  }

  const VIEWS = { twin: twinTab, dashboard: dashboardTab, history: historyTab, plants: plantsTab, automation: automationTab, dosing: dosingTab, guide: guideTab, hardware: hardwareTab, ai: aiTab, settings: settingsTab };

  /* ----- first load, and every refresh ----- */
  const shown = () => project && JSON.stringify({ ...project, values: 0, updated: 0, nodeList: project.nodeList.map((n) => [n.id, n.name, n.online, n.refusedLimits, n.channels]), linkList: (project.linkList || []).map((l) => [l.id, l.name, l.online, l.channels]) });
  /** The same list as `facts` in the hub's telemetry.js. */
  const facts = (p) => [p.revision, p.updated, p.safe, p.safeUnknown, p.nodeList.map((n) => [n.id, n.name, n.online, n.refusedLimits]), (p.linkList || []).map((l) => [l.id, l.name, l.online])];
  let es = null, retry = 0, doubt = 0, heard = 0; // heard: when the live stream last said anything
  /** The hub is out of reach: say so, switch the controls off, and start over with a new connection. */
  function lost() {
    if (!alive) return;
    sure();
    es?.close();
    es = null;
    clocks = [];
    setLink(true);
    setLocked(true);
    tryAgainSoon();
  }
  /** Forget the hub's time and hear it again. A stream can be dead without anyone having noticed. */
  function newStream() {
    if (!alive) return;
    es?.close();
    es = null;
    clocks = [];
    lastPress = 0;
    missed = true;
    doubt ||= setTimeout(() => { setLink(true); setLocked(true); }, DOUBT_MS); // a hub that says nothing now is out of reach
    load(true); // connects as well
  }
  /**
   * The live stream is down, which says nothing yet about the hub. Ask it at once. While it answers
   * ordinary requests the controls stay in use: switching off must never wait for a stream. They are
   * switched off when it does not answer, or not soon.
   */
  function streamLost() {
    clocks = []; // until the hub tells its time again only "off" is sent
    setLink(true);
    clearTimeout(retry);
    doubt ||= setTimeout(() => setLocked(true), DOUBT_MS);
    load(true);
  }
  const tryAgainSoon = () => { clearTimeout(retry); retry = setTimeout(() => load(true), 4000); };
  const sure = () => { clearTimeout(doubt); doubt = 0; };
  async function load(background = false) {
    const before = shown(), revision = project?.revision;
    try {
      if (!(await fetchProject(background))) return;
    } catch (e) {
      sure();
      if (!alive || e.code === 'unauthenticated') return;
      if (e.status === 404) {
        destroy();
        clear(main).append(h('div.card', blank({ ic: 'alert', role: 'alert', title: 'This project does not exist', text: 'It may have been deleted.', action: h('a.btn', { href: '#/' }, 'Back to overview') })));
      } else if (project) {
        setLink(true);
        setLocked(true);
        tryAgainSoon();
      } else clear(body).append(h('div.card', errorState(e, () => { drawTab(); load(); })));
      return;
    }
    sure();
    setLocked(false); // the hub answered, even if the live stream is still coming back
    drawHead();
    drawTabs();
    if (!before) drawTab();
    else if (shown() !== before) {
      ctl?.onDesign?.(project.revision !== revision);
      ctl?.onNodes?.();
    }
    sync();
    if (es?.readyState === EventSource.OPEN) {
      setLink(false);
      if (missed) ctl?.onBack?.();
      missed = false;
    }
    connect();
  }

  /* ----- live stream ----- */
  function connect() {
    if (es || !alive) return;
    es = new EventSource(`${path}/stream`);
    heard = performance.now();
    const on = (ev, fn) => es.addEventListener(ev, (e) => { if (!alive) return; heard = performance.now(); try { fn(JSON.parse(e.data)); } catch (err) { console.error(err); } });
    on('beat', hearClock);
    on('hello', (d) => {
      hearClock(d);
      estop.refresh(); // it may have been pressed while this page was disconnected
      sure();
      if (d.sim !== project.sim) missed = true; // switched while this page was disconnected
      else merge(d.values);
      sync();
      setLink(false);
      if (d.sim === project.sim) setLocked(false);
      drawLive();
      // Catch up on anything that changed while the connection was down, or before it was there: the project was read first.
      if (missed || JSON.stringify(d.facts) !== JSON.stringify(facts(project))) load(true);
    });
    on('telemetry', ({ t, clock: hubSays, sim, v, old }) => { // old: from before, or t is null because nobody knows
      hearClock({ clock: hubSays });
      if (sim !== project.sim) {
        // The first readings of a new source arrive before this page knows about the switch.
        // Until it does, a press would go to a source the page does not show.
        setLocked(true);
        if (!behind) load(true);
        behind = true;
        return;
      }
      for (const k of Object.keys(v)) { values[k] = v[k]; times[k] = t; if (chart?.key === k && t) chart.add(t, v[k]); }
      lastData = old ? Math.max(lastData, t) : t;
      if (!liveDot.classList.contains('pulse')) drawLive(); // the first one is said at once
      ctl?.onValues?.(v, t);
    });
    const refresh = (then) => async () => { try { const before = project.revision; await reload(true); if (!alive) return; then(project.revision !== before); ctl?.onTick?.(hubNow()); } catch { if (alive) tryAgainSoon(); } };
    on('design', refresh((changed) => ctl?.onDesign?.(changed)));
    on('nodes', refresh(() => ctl?.onNodes?.()));
    on('alerts', () => window.dispatchEvent(new Event('eg:alerts')));
    on('command', (c) => ctl?.onCommand?.(c));
    on('machine', () => ctl?.onMachine?.());
    on('dosing', (d) => { ctl?.onDosing?.(); if (d.has !== project.dosing) load(true); });
    on('automation', (d) => { estop.set(d.stop); ctl?.onAutomation?.(); });
    es.onerror = () => {
      if (!alive) return;
      // The browser reconnects by itself, unless the hub refused the stream.
      if (es?.readyState !== EventSource.CLOSED) return streamLost();
      es = null;
      setLink(true);
      tryAgainSoon(); // each answer also tells the time, so presses go on working
    };
  }
  const liveTimer = setInterval(() => {
    // The hub speaks at least every 10 seconds. A connection can die without the browser noticing.
    if (es && performance.now() - heard > SILENT_MS) {
      es.close();
      es = null;
      streamLost();
    }
    drawLive();
    ctl?.onTick?.(hubNow());
    if (project && !saved && !linkLost) noteReadings(id, project.sim, values, times);
  }, 4000);

  function destroy() {
    estop?.destroy();
    alive = false;
    es?.close();
    clearTimeout(retry);
    clearTimeout(doubt);
    clearInterval(liveTimer);
    ctl?.destroy?.();
    ctl = null;
  }

  drawHead();
  drawTabs();
  drawTab();
  if (!saved) load();
  return {
    key: `p/${id}`,
    setTab(next) {
      if (alive && tab === 'dashboard' && valid(next) === tab && location.hash.includes('?show=')) return drawTab(); // an alert leads to a sensor on the page that is open
      if (!alive || valid(next) === tab) return void (wanted = next);
      tab = valid(wanted = next);
      window.scrollTo(0, 0);
      drawTabs();
      drawHead();
      drawTab();
    },
    destroy,
  };
}
