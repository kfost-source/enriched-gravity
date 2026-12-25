// SPDX-License-Identifier: AGPL-3.0-or-later
// Long-term history of the sensors, and downloads for a spreadsheet.
import { h, blank, clear, field, icon, select, hubNow } from '../dom.js';
import { createChart } from '../chart.js';

const tz = () => encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
export const exportUrl = (base, what, days = 30, batch = '') => `${base}/export?what=${what}&days=${days}&tz=${tz()}${batch && `&batch=${batch}`}`;

const PERIODS = [['7', '7 days'], ['30', '30 days'], ['90', '3 months'], ['365', '1 year']];
const DAY = 1440, SHORT = [[60, '1 hour'], [360, '6 hours'], [DAY, '24 hours']];
const FILES = { daily: 'Daily summary of every sensor', hourly: 'Hourly summary of every sensor', readings: 'Every single reading', log: 'Log entries of every batch' };

/** @param fit begin with the time that has readings, if that is only a small part of the period */
export function historyView(body, { id, channelDefs, settings: { units } }, fit) {
  const channels = channelDefs.filter((c) => !(c.labels && c.type === 'number')).map((c) => ({ ...c, labels: undefined })); // a state has no average
  if (!channels.length) return body.append(h('div.card', blank({ ic: 'chart', title: 'Nothing is measured yet', text: 'History fills by itself once this project has sensors.' }))), { untouched: () => fit, add() {}, destroy() {} };
  const base = `/api/projects/${id}`;
  let channel = (channels.find((c) => c.kind === 'sensor') ?? channels[0]).key, chart = null, minutes = 30 * DAY, live = false; // live: it shows single readings, and grows with each
  const plot = h('div.mt');
  function show(options) {
    chart?.destroy();
    live = !options.summary;
    chart = createChart(id, channels.find((c) => c.key === channel), { units, ...options });
    clear(plot).append(chart.el);
  }
  function draw() {
    // Averages of whole hours say nothing on the first day, so then the single readings are shown.
    const first = (t, older) => { if (fit && !older && hubNow() - t < DAY * 60_000 && channels.find((c) => c.key === channel).type === 'number') show({ ranges: SHORT, start: DAY, fit: true }); };
    show({ summary: true, ranges: PERIODS.map(([days, name]) => [days * DAY, name]), start: minutes, fit, onFirst: first, onRange: (m) => { minutes = m; fit = false; } });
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
    h('section.card', field('Sensor or output', select(channels.map((c) => [c.key, c.label]), channel, (v) => { channel = v; draw(); })), plot),
    h('section.card.mt-lg', h('h2', 'Download for a spreadsheet'), h('div.form-grid.mt', field('What', select(Object.entries(FILES), what, (v) => { what = v; aim(); })), spanField), hint, h('div.mt', link)));
  return { untouched: () => fit, add(v, timeOf) { const t = timeOf(channel); if (live && t && v[channel] !== undefined) chart.add(t, v[channel]); }, destroy: () => chart?.destroy() };
}
