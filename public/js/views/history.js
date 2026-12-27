// SPDX-License-Identifier: AGPL-3.0-or-later
// Long-term history of the sensors, and downloads for a spreadsheet.
import { h, blank, clear, field, icon, select, hubNow } from '../dom.js';
import { namesIn } from '../names.js';
import { createChart } from '../chart.js';

const tz = () => encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
export const exportUrl = (base, what, days = 30, batch = '') => `${base}/export?what=${what}&days=${days}&tz=${tz()}${batch && `&batch=${batch}`}`;

const PERIODS = [['7', '7 days'], ['30', '30 days'], ['90', '3 months'], ['365', '1 year']];
const DAY = 1440, SHORT = [[60, '1 hour'], [360, '6 hours'], [DAY, '24 hours']];
const FILES = { daily: 'Daily summary of every sensor', hourly: 'Hourly summary of every sensor', readings: 'Every single reading', log: 'Log entries of every batch' };

/**
 * @param kept what the owner has chosen here; it stays when the page is drawn again, so pass the same object
 * @param removed sensors and outputs that are gone from the design but have readings
 */
export function historyView(body, { id, channelDefs, linkList, nodeList, settings: { units } }, kept, removed = []) {
  const gone = new Set(removed.map((c) => c.key));
  const channels = [...namesIn({ channelDefs, linkList, nodeList }), ...removed].filter((c) => !(c.labels && c.type === 'number')).map((c) => ({ ...c, labels: undefined })); // a state has no average
  if (!channels.length) return body.append(h('div.card', blank({ ic: 'chart', title: 'Nothing is measured yet', text: 'History fills by itself once this project has sensors.' }))), { add() {}, destroy() {} };
  const base = `/api/projects/${id}`;
  const chosen = () => channels.find((c) => c.key === kept.channel) ?? channels.find((c) => c.kind === 'sensor') ?? channels[0];
  let chart = null, live = false; // live: it shows single readings, and grows with each
  const plot = h('div.mt');
  function show(options) {
    chart?.destroy();
    live = !options.summary;
    chart = createChart(id, chosen(), { units, ...options });
    clear(plot).append(chart.el);
  }
  function draw() {
    // Averages of whole hours say nothing on the first day, so then the single readings are shown.
    const first = (t, older) => { if (!kept.minutes && !older && hubNow() - t < DAY * 60_000 && chosen().type === 'number') show({ ranges: SHORT, start: kept.short ?? DAY, fit: !kept.short, onRange: (m) => { kept.short = m; } }); };
    show({ summary: true, ranges: (gone.has(chosen().key) ? [...PERIODS, ['1825', '5 years']] : PERIODS).map(([days, name]) => [days * DAY, name]), start: kept.minutes ?? 30 * DAY, fit: !kept.minutes, onFirst: first, onRange: (m) => { kept.minutes = m; } });
  }

  let what = 'daily', span = '30';
  const link = h('a.btn.primary', { download: '' }, icon('list', 16), 'Download CSV');
  const spanField = h('div', field('Period', select([...PERIODS, ['1825', 'Everything']], span, (v) => { span = v; aim(); })));
  const hint = h('p.small.muted');
  const aim = () => {
    link.href = exportUrl(base, what, span);
    spanField.classList.toggle('hidden', what === 'log');
    hint.textContent = { readings: 'Single readings are kept only as long as "Keep history for" in the project settings says. This file can be large.', log: 'Oldest first.' }[what] ?? 'Summaries are kept for five years, longer than single readings.';
  };
  aim();
  draw();
  body.append(
    h('section.card', field('Sensor or output', select(channels.map((c) => [c.key, c.label]), chosen().key, (v) => { kept.channel = v; draw(); })), plot),
    h('section.card.mt-lg', h('h2', 'Download for a spreadsheet'), h('div.form-grid.mt', field('What', select(Object.entries(FILES), what, (v) => { what = v; aim(); })), spanField), hint, h('div.mt', link)));
  return { add(v, timeOf) { const { key } = chosen(), t = timeOf(key); if (live && t && v[key] !== undefined) chart.add(t, v[key]); }, destroy: () => chart?.destroy() };
}
