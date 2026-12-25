// SPDX-License-Identifier: AGPL-3.0-or-later
// Browser checks of the full-size charts: zoom and move with mouse, touch and keyboard, finer
// readings when zoomed in, target range and log entries. Part of `npm run check:ui`.
import assert from 'node:assert/strict';
import path from 'node:path';
import { Hub } from './hub.js';
import { openDatabase } from './database.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const HOUR = 3_600_000, DAY = 24 * HOUR;

/** A simulated project with 30 days of pH, a year of hours, two batches and a grow log. */
async function chartProject(hub) {
  const p = await hub.project('Pump station', { description: 'Two basins, a pump and its sensors.' });
  const ph = p.channelDefs.find((c) => /^ph$/i.test(c.unit));
  const base = `/api/projects/${p.id}`, now = Date.now(), at = (days) => Math.round(now - days * DAY);
  const start = async (plant, name, from, stage, since) => {
    const { batch } = await hub.call('POST', `${base}/batches`, { plant, name, started: at(from) });
    return stage ? (await hub.call('PATCH', `${base}/batches/${batch.id}`, { stage: batch.stages[stage].id, stageStarted: at(since) })).batch : batch;
  };
  const { catalog } = await hub.call('GET', `${base}/batches`);
  const basil = await start(catalog.find((x) => /basil/i.test(x.name)).id, 'Basil', 26, 1, 6);
  const lettuce = await start(catalog.find((x) => /lettuce/i.test(x.name)).id, 'Lettuce', 20, 1, 3);
  for (const [days, e] of [[24, { kind: 'feeding', batch: basil.id, product: 'Grow A + B', amount: 40, amount_unit: 'ml' }], [15, { kind: 'water_change', batch: null, volume_l: 60, ph: 6 }], [9, { kind: 'reading', batch: basil.id, ph: 6.1, ec: 1.4 }], [2, { kind: 'feeding', batch: lettuce.id, product: 'Grow A + B', amount: 25, amount_unit: 'ml', note: 'Half strength' }], [1.98, { kind: 'note', batch: lettuce.id, note: 'New leaves look good' }]]) await hub.call('POST', `${base}/log`, { ts: at(days), ...e });
  const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
  const add = db.prepare('INSERT INTO samples (project, channel, ts, value) VALUES (?, ?, ?, ?)');
  const hour = db.prepare('INSERT OR REPLACE INTO hourly (project, channel, simulated, hour, n, ms, avg, min, max) VALUES (?, ?, 1, ?, 60, 3600000, ?, ?, ?)');
  const value = (days) => 6 + 0.25 * Math.sin(days * 2.1) + 0.08 * Math.sin(days * 6.283) + 0.02 * Math.sin(days * 141);
  db.exec('BEGIN');
  // One reading a minute. Five days ago a peak of a single reading: thinning out must not lose it.
  for (let m = 30 * 1440; m > 0; m--) add.run(p.id, ph.key, now - m * 60_000 - 500, m === 5 * 1440 ? 7.9 : Math.round(value(m / 1440) * 100) / 100);
  const last = Math.floor(now / HOUR) * HOUR - 30 * DAY;
  for (let i = 0; i < 335 * 24; i++) { const v = value(30 + i / 24); hour.run(p.id, ph.key, last - i * HOUR, v, v - 0.06, v + 0.06); }
  db.exec('COMMIT');
  db.close();
  return { p, ph, lettuce, basil };
}

export async function fullChartChecks(fx, check, shots) {
  const hub = await Hub.create();
  try {
    await hub.start();
    await hub.claim();
    await checks(hub, fx, check, shots);
  } finally {
    await hub.destroy();
  }
}

async function checks(hub, fx, check, shots) {
  const { p, ph, lettuce, basil } = await chartProject(hub);
  const page = await fx.page({ cookies: hub.cookies, height: 900 });
  const C = `document.querySelector('.chart')`, ROOT = `${C}.parentElement`;
  const where = () => page.eval(`document.querySelector('.chart-where').innerText`);
  const tool = (label) => page.click(`.chart-tools [aria-label="${label}"]`);
  const lineOf = () => page.eval(`${C}.querySelector('.line').getAttribute('d')`);
  const box = () => page.eval(`(() => { const r = ${C}.querySelector('svg').getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; })()`);
  const zoomed = () => page.eval(`${C}.querySelector('svg').classList.contains('zoomed')`);
  // Time as the page counts it, and then two pictures: a busy computer may draw late, and the tables are filled while drawing.
  const drawn = (ms) => page.eval(`new Promise((done) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => done(1)))), ${ms}))`);
  const settled = () => drawn(300).then(() => page.until(`!/Loading/.test(${C}.textContent)`)).then(() => drawn(250));
  const act = (actions) => page.browser.send('input.performActions', { context: page.context, actions });
  const full = async () => { await page.click('.chart-tools > :last-child'); await settled(); assert.equal(await zoomed(), false, 'not back at the full view'); };
  /** How long the window is, in hours, from the time under both ends. */
  const span = () => page.eval(`(async () => { const svg = ${C}.querySelector('svg'), r = svg.getBoundingClientRect(), at = [];
    for (const x of [r.x + 60, r.right - 12]) { svg.dispatchEvent(new PointerEvent('pointermove', { clientX: x, clientY: r.y + r.height / 2, pointerType: 'mouse' })); at.push(Date.parse(${C}.querySelector('.tip > span').textContent.replace(' at ', ', ').replace(/, (?=\\d+:)/, ', ' + new Date().getFullYear() + ' '))); }
    svg.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse' })); return (at[1] - at[0]) / 3600000; })()`);

  await page.goto(`${hub.origin}/#/p/${p.id}/dashboard`);
  await page.until(`document.querySelector('.widget[data-key="${ph.key}"] .spark-btn')`);
  await page.click(`.widget[data-key="${ph.key}"] .spark-btn`);
  await page.click('.modal .seg button:nth-child(5)');
  await page.until(`${C}.querySelector('.entry') && ${C}.querySelector('.line').getAttribute('d')`);
  await settled();

  await check('chart: a peak of one reading in 30 days is still there', async () => {
    assert.match(await page.eval(`document.querySelector('.chart-stats').innerText`), /7\.9/);
  });
  await check('chart: target range from the start of the stage, for the batch chosen', async () => {
    const key = () => page.eval(`document.querySelector('.chart-key').innerText`), band = () => page.eval(`(() => { const b = ${C}.querySelector('.band'); return ['x', 'width', 'height'].map((k) => Number(b.getAttribute(k))); })()`);
    const target = (b) => b.stages.find((s) => s.id === b.stage).targets.ph;
    assert.ok((await key()).includes(`Target ${target(lettuce)[0]} to ${target(lettuce)[1]}`), await key());
    const [x1, w1, h1] = await band();
    assert.ok(w1 > 20 && h1 > 10, `band ${w1} x ${h1}`);
    await page.eval(`(() => { const s = document.querySelector('.chart-key select'); s.value = '${basil.id}'; s.dispatchEvent(new Event('change')); return 1; })()`);
    await wait(100);
    const [x2, w2] = await band();
    assert.ok(Math.abs(w2 / w1 - 2) < 0.1 && x2 < x1, `6 days are ${w2} wide, 3 days ${w1}`);
    assert.ok((await key()).includes(`Target ${target(basil)[0]} to ${target(basil)[1]}`), await key());
  });
  await check('chart: log entries are marked, grouped when close, and can be read', async () => {
    const marks = () => page.eval(`[...${C}.querySelectorAll('.entry')].map((e) => { const r = e.getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2), e.textContent]; })`);
    const all = await marks();
    assert.equal(all.at(-1)[2], '2', 'the two entries of the same hour share one mark');
    await page.hover(...all.at(-1).slice(0, 2));
    await wait(100);
    assert.match(await page.eval(`${C}.querySelector('.tip').innerText`), /Feeding[\s\S]*Grow A \+ B · 25 ml · Half strength · Lettuce[\s\S]*Note[\s\S]*New leaves/);
    if (shots) await page.screenshot(path.join(shots, 'chart-30-days.png'));
    await page.eval(`(document.querySelectorAll('.modal details.data')[1].open = true, 1)`);
    await page.until(`document.querySelectorAll('.modal details.data')[1].querySelectorAll('tbody tr').length >= 7`);
    await page.eval(`(document.querySelectorAll('.modal details.data')[1].open = false, 1)`);
  });
  await check('chart: open tables follow the chart', async () => {
    const first = () => page.eval(`[...document.querySelectorAll('.modal details.data')].map((d) => [d.querySelector('tbody').textContent, d.querySelectorAll('tbody tr').length])`);
    await page.eval(`(document.querySelectorAll('.modal details.data').forEach((d) => { d.open = true; }), 1)`);
    await settled();
    const [a, logA] = await first();
    await page.click('.modal .seg button:nth-child(4)');
    await settled();
    const [b, logB] = await first();
    assert.ok(b[1] > 50 && a[0] !== b[0], 'readings of the old period');
    assert.deepEqual([logA[1], logB[1]], [7, 4], 'log entries of the old period');
    await page.click('.modal .seg button:nth-child(5)');
    await settled();
    assert.equal((await first())[1][1], 7);
    await tool('Zoom in');
    await tool('Earlier');
    await tool('Earlier');
    await settled();
    const [c, logC] = await first();
    assert.ok(c[1] > 50 && c[0] !== a[0] && logC[1] < 7, `${c[1]} readings, ${logC[1]} entries after zooming`);
    await full();
    await page.eval(`(document.querySelectorAll('.modal details.data').forEach((d) => { d.open = false; }), 1)`);
  });
  await check('chart: zoomed into an outage, it says so and does not load for ever', async () => {
    const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db')), now = Date.now(), gap = [p.id, ph.key, now - 4 * HOUR, now - 2 * HOUR];
    const lost = db.prepare('SELECT project, channel, ts, value FROM samples WHERE project = ? AND channel = ? AND ts BETWEEN ? AND ?').all(...gap);
    db.prepare('DELETE FROM samples WHERE project = ? AND channel = ? AND ts BETWEEN ? AND ?').run(...gap);
    await page.click('.modal .seg button:nth-child(2)'); // 6 hours: every reading is there, so nothing finer is asked for
    await wait(500);
    for (let i = 0; i < 3; i++) await tool('Zoom in'); // around the middle, 3 hours ago
    await page.until(`/No readings here/.test(${C}.textContent)`);
    await full();
    const add = db.prepare('INSERT INTO samples (project, channel, ts, value) VALUES (?, ?, ?, ?)');
    db.exec('BEGIN');
    for (const r of lost) add.run(r.project, r.channel, r.ts, r.value);
    db.exec('COMMIT');
    db.close();
    await page.click('.modal .seg button:nth-child(4)');
    await page.click('.modal .seg button:nth-child(5)');
    await settled();
  });
  await check('chart: with very many log entries the older ones appear when zoomed in, and stay out of the full view', async () => {
    const db = openDatabase(path.join(hub.dataDir, 'enriched-gravity.db'));
    const add = db.prepare("INSERT INTO grow_log (project, batch, ts, kind, product, note) VALUES (?, NULL, ?, 'note', '', 'many')"), now = Date.now();
    db.exec('BEGIN');
    for (let i = 0; i < 520; i++) add.run(p.id, now - 3 * DAY - i * 60_000);
    db.exec('COMMIT');
    const count = async () => { const t = await page.eval(`document.querySelectorAll('.modal details.data')[1].querySelector('summary').textContent`); return Number(/\((\d+)\)/.exec(t)[1]); };
    const more = () => page.eval(`/newest 500/.test(document.querySelector('.chart-key').innerText)`);
    await page.click('.modal .seg button:nth-child(4)');
    await page.click('.modal .seg button:nth-child(5)');
    await page.until(`/newest 500/.test(document.querySelector('.chart-key').innerText)`);
    await settled();
    assert.equal(await count(), 500);
    await tool('Zoom in');
    await tool('Earlier');
    await tool('Earlier');
    await settled();
    // The entries come with a request of their own, which "Loading" does not cover.
    await page.until(`!/newest 500/.test(document.querySelector('.chart-key').innerText)`, 'the older entries');
    assert.ok(await count() >= 2 && await count() < 10, `${await count()} entries in the oldest weeks`);
    assert.equal(await more(), false);
    await full();
    assert.deepEqual([await count(), await more()], [500, true]);
    db.exec("DELETE FROM grow_log WHERE note = 'many'");
    db.close();
    await page.click('.modal .seg button:nth-child(4)');
    await page.click('.modal .seg button:nth-child(5)');
    await settled();
  });
  await check('chart: buttons zoom in and move, finer readings arrive, and one step goes back', async () => {
    const before = await lineOf(), asked = () => page.eval(`performance.getEntriesByType('resource').filter((e) => /history\\?.*from=/.test(e.name)).length`), had = await asked();
    // Pressed within the page, because on a slow computer the chart can come to rest between two presses from outside.
    await page.eval(`(() => { for (let i = 0; i < 4; i++) document.querySelector('.chart-tools [aria-label="Zoom in"]').click(); return 1; })()`);
    await settled();
    await page.until(`/\\d/.test(document.querySelector('.chart-where').innerText)`, 'the time shown');
    for (const end = Date.now() + 15_000; (await asked()) === had && Date.now() < end;) await wait(50);
    await wait(300); // time for a second request, which must not come
    const [long, near] = [await span(), (await asked()) - had];
    assert.ok(long > 40 && long < 48, `a 16th of 30 days is 45 hours, not ${long}`);
    assert.equal(near, 1, 'finer readings are asked for once, when the zoom has stopped');
    const there = await where();
    await tool('Earlier');
    await settled();
    assert.notEqual(await where(), there);
    await full();
    assert.notEqual(before, '');
    assert.match(await page.eval(`document.querySelector('.chart-stats').innerText`), /7\.9/);
  });
  await check('chart: mouse wheel, double-click and drag', async () => {
    await full(); // whatever the check before this one left
    const [x, y, w, height] = await box(), mid = [Math.round(x + w / 2), Math.round(y + height / 2)];
    const wheel = (ctrl) => act([{ type: 'key', id: 'k', actions: ctrl ? [{ type: 'keyDown', value: '\uE009' }, { type: 'pause' }, { type: 'keyUp', value: '\uE009' }] : [{ type: 'pause' }, { type: 'pause' }, { type: 'pause' }] }, { type: 'wheel', id: 'w', actions: [{ type: 'pause' }, { type: 'scroll', x: mid[0], y: mid[1], deltaX: 0, deltaY: -120 }, { type: 'pause' }] }]);
    await wheel(false);
    await wait(100);
    assert.equal(await zoomed(), false, 'the wheel alone belongs to the page');
    await wheel(true);
    await page.until(`${C}.querySelector('svg').classList.contains('zoomed')`, 'Ctrl + wheel to zoom');
    await full();
    await act([{ type: 'pointer', id: 'p-mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerMove', x: mid[0], y: mid[1] }, ...[1, 2].flatMap(() => [{ type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }])] }]);
    await settled();
    assert.equal(await zoomed(), true, 'double-click');
    const there = await where();
    await act([{ type: 'pointer', id: 'p-mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerMove', x: mid[0], y: mid[1] }, { type: 'pointerDown', button: 0 }, { type: 'pointerMove', x: mid[0] + 120, y: mid[1], duration: 100 }, { type: 'pointerUp', button: 0 }] }]);
    await settled();
    assert.notEqual(await where(), there, 'drag');
    await full();
  });
  await check('chart: two fingers zoom, one finger moves', async () => {
    await full();
    const [x, y, w, height] = await box(), cy = Math.round(y + height / 2), cx = Math.round(x + w / 2);
    const finger = (id, from, to) => ({ type: 'pointer', id, parameters: { pointerType: 'touch' }, actions: [{ type: 'pointerMove', x: from, y: cy }, { type: 'pointerDown', button: 0 }, ...[1, 2, 3, 4].map((i) => ({ type: 'pointerMove', x: Math.round(from + ((to - from) * i) / 4), y: cy, duration: 30 })), { type: 'pointerUp', button: 0 }] });
    await act([finger('f1', cx - 40, cx - 160), finger('f2', cx + 40, cx + 160)]);
    await settled();
    const long = await span();
    assert.ok(long > 150 && long < 185, `fingers four times as far apart: a quarter of 720 hours, not ${long}`);
    const there = await where();
    await act([finger('f1', cx, cx + 100)]);
    await settled();
    assert.notEqual(await where(), there);
    await full();
    // A pinch that starts on the sign of a log entry, which is drawn anew while the fingers move.
    const [mx, my] = await page.eval(`(() => { const r = ${C}.querySelectorAll('.entry')[1].getBoundingClientRect(); return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)]; })()`);
    const on = finger('f1', mx, mx - 60);
    for (const a of on.actions) if (a.type === 'pointerMove') a.y = my;
    await act([on, finger('f2', mx + 60, mx + 160)]);
    await settled();
    const before = await span();
    assert.ok(before < 400, `zoomed to ${before} hours`);
    // Firefox forgives what a phone does not, so both halves of the cure are looked at directly.
    assert.equal(await page.eval(`!!document.elementFromPoint(...(() => { const r = ${C}.querySelector('.entry').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()).closest('.entry')`), false, 'a finger can hold on to a sign');
    await page.eval(`(${C}.querySelector('svg').dispatchEvent(new PointerEvent('pointerdown', { pointerId: 71, isPrimary: true, button: 0, pointerType: 'mouse', clientX: ${x + 80}, clientY: ${cy} })), 1)`); // and its end is never heard of
    await act([finger('f1', cx, cx + 60)]);
    await settled();
    assert.ok(Math.abs((await span()) / before - 1) < 0.05, 'one finger moves, and no longer zooms');
    await full();
  });
  await check('chart: keyboard zooms, moves, reads past the edge and goes back', async () => {
    await page.eval(`(${C}.querySelector('svg').focus(), 1)`);
    for (const k of ['+', '+', '+']) await page.key(k);
    await settled();
    assert.equal(await zoomed(), true);
    const there = await where();
    await page.key('\uE00E'); // Page Up
    await settled();
    const moved = await where();
    assert.notEqual(moved, there);
    await page.eval(`(() => { const svg = ${C}.querySelector('svg'); for (let i = 0; i < 200; i++) svg.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true, bubbles: true })); return 1; })()`);
    await settled();
    assert.notEqual(await where(), moved, 'reading on past the edge did not move the window');
    await page.key('0');
    await settled();
    assert.equal(await zoomed(), false);
    await page.key('\uE00C');
    await page.until(`!document.querySelector('.modal')`);
  });
  await check('long-term history: a year, then its hours when zoomed in', async () => {
    await page.eval(`(location.hash = '#/p/${p.id}/plants/history', 1)`); // its old address
    await page.until(`location.hash === '#/p/${p.id}/history' && document.querySelector('.tabs a.active')?.dataset.tab === 'history'`);
    await page.until(`document.querySelector('.chart .line')`);
    await page.eval(`(() => { const s = [...document.querySelectorAll('select')].find((x) => [...x.options].some((o) => o.value === '${ph.key}')); s.value = '${ph.key}'; s.dispatchEvent(new Event('change')); [...document.querySelectorAll('.seg button')].find((b) => b.textContent === '1 year').click(); return 1; })()`);
    await page.until(`${C}.querySelector('.spread')?.getAttribute('d')`);
    await settled();
    if (shots) await page.screenshot(path.join(shots, 'chart-year.png'));
    const asked = `performance.getEntriesByType('resource').filter((e) => /summary\\?.*from=/.test(e.name)).length`, had = await page.eval(asked); // the page may have asked when it opened
    for (let i = 0; i < 5; i++) await tool('Zoom in');
    await settled();
    assert.equal(await zoomed(), true);
    await page.until(`${asked} > ${had}`, 'hours to be asked for');
    await page.until(`${C}.querySelector('.line').getAttribute('d').split('L').length > 200`, 'the 274 hours of 11 days');
    await full();
  });
  await page.close();
  for (const [size, width, height, theme] of [['phone', 390, 844, 'light'], ['phone', 390, 844, 'dark'], ['desktop', 1280, 900, 'light']]) {
    await check(`chart: ${size}, ${theme}`, async () => {
      const small = await fx.page({ width, height, cookies: hub.cookies, preload: `() => { try { localStorage.setItem('eg-theme', '${theme}'); } catch {} }` });
      await small.goto(`${hub.origin}/#/p/${p.id}/dashboard`);
      await small.until(`document.querySelector('.widget[data-key="${ph.key}"] .spark-btn')`);
      await small.click(`.widget[data-key="${ph.key}"] .spark-btn`);
      await small.click('.modal .seg button:nth-child(5)');
      await small.until(`${C}?.querySelector('.entry') && ${C}.querySelector('.line').getAttribute('d')`);
      await wait(400);
      const wide = await small.eval(`(() => { const m = document.querySelector('.modal'); return Math.max(m.scrollWidth - m.clientWidth, document.documentElement.scrollWidth - innerWidth); })()`);
      assert.ok(wide <= 0, `scrolls sideways by ${wide} px`);
      if (shots) await small.screenshot(path.join(shots, `chart-${size}-${theme}.png`));
      await small.close();
    });
  }
}
