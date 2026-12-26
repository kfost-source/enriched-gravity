// SPDX-License-Identifier: AGPL-3.0-or-later
// Alerts in words, for the page and for messages that leave the hub. The hub uses this file, too.
const num = (v) => String(+Number(v).toFixed(2));
const unit = (a) => (a.unit ? ` ${a.unit}` : '');
/** One alert in words: [title, detail]. `over` puts it in the past. @param when writes a time @param brief without what to do */
export function words(a, over = !!a.recovering, when = String, brief = false) {
  const is = over ? 'was' : 'is';
  const worst = a.unit || a.kind === 'end' ? `Reached ${num(a.value)}${unit(a)}; the limit is ${num(a.bound)}${unit(a)}.` : `Outside its limit of ${num(a.bound)}.`;
  if (a.detail && a.bound === 0.5 && (a.kind === 'low' || a.kind === 'high')) {
    const state = a.detail === 'On' ? 'on' : a.detail === 'Off' ? 'off' : `“${a.detail}”`; // an on/off sensor
    const by = (a.by || []).join(', '), one = a.by?.length === 1;
    return [`${a.label} ${a.maybe ? (over ? 'may have been' : 'may be') : is} ${state}`, `You are warned when it is in this state.${by ? ` ${a.maybe ? 'This is not certain. It comes from' : 'It is reported by'} ${by}.${brief ? '' : ` The alert ends when ${one ? 'that source reports' : 'all of them report'} the other state. If ${one ? 'it' : 'one of them'} no longer has anything to do with this sensor, choose “Is it gone?” at this alert in the app.`}` : ''}`];
  }
  if (!over && a.unheard && ['low', 'high', 'end'].includes(a.kind)) {
    return [`${a.label} was ${{ low: 'too low', high: 'too high', end: 'at the end of its scale' }[a.kind]}`,
      `No reading has come since ${when(a.unheard)}, so nobody can say how it is now. ${a.kind === 'end' ? `The last ones were ${num(a.value)}${unit(a)}, the end of what this sensor can show.` : worst}`];
  }
  return {
    low: [`${a.label} ${is} too low`, worst],
    high: [`${a.label} ${is} too high`, worst],
    end: [`${a.label} ${is} at the end of its scale`, `It ${over ? 'read' : 'reads'} ${num(a.value)}${unit(a)}, the end of what this sensor can show. Check the sensor and its wiring.`],
    silent: [`${a.label} ${over ? 'was' : 'is'} silent`, `Last reading ${when(a.value)}. Check the sensor and its wiring.`],
    offline: [`${a.subject?.startsWith('l_') ? 'Equipment' : 'Controller'} “${a.label}” ${is} offline`, `Last heard from ${when(a.value)}. Check its power and network.`],
    stop: [over ? 'The emergency stop was pressed' : 'The emergency stop is on', a.detail || 'Every output is told to go to its safe value and stay there until you release the stop.'],
    dosing: [over ? 'Dosing waited for you' : 'Dosing stopped and waits for you', a.detail || ''],
    wait: [over ? 'Dosing waited more than a day for you' : 'Dosing has waited more than a day for you', a.detail || ''],
    pump: [over ? 'A dosing pump ran although it should be off' : 'A dosing pump runs although it should be off', a.detail || ''],
    off: [`${a.label} ${over ? (a.subject === 'schedules' ? 'were' : 'was') : a.subject === 'schedules' ? 'are' : 'is'} switched off by the hub`, a.detail || ''],
    limited: [over ? `A limit held back ${a.label}` : `A limit holds back ${a.label}`, a.detail ? `Reason: ${a.detail}.` : ''],
    date: ['The date of the hub may be wrong', `The hub says it is ${when(a.value)}, but its last records are from ${when(a.bound)}. Until you confirm the date, no old history is deleted. If it is wrong, set the clock of the computer the hub runs on.`],
    notify: [`Messages to ${a.label} do not arrive`, 'The last tries failed. Send a test under “Outside the app” on this page, or switch it off there.'],
    'notify-off': [`Messages to ${a.label} are off`, 'You had switched them on, but the hub now runs with an older copy of its data, or a restored backup. Switch them on again under “Outside the app” on this page. If the place is not there any more, add it again.'],
    unprotected: [`Controller “${a.label}” ${over ? 'did' : 'does'} not confirm the limits`, 'It may not enforce them by itself, so they count there only while the hub is connected.'],
  }[a.kind] || [a.label, ''];
}
/** Something that the hub stopped, and that goes on only once the owner has looked. This counts in Simulation, too. */
export const waits = (a) => ['dosing', 'off', 'pump', 'wait'].includes(a.kind) || (a.kind === 'stop' && !!a.detail);

/** Acknowledged only by itself, never together with others: it waits for the owner, or an on/off sensor such as a leak detector warns. */
export const needsOwnLook = (a) => waits(a) || a.id === 'date' || a.kind.startsWith('notify') || (!!a.detail && ['low', 'high'].includes(a.kind));

/** Nothing is at risk, so no mark on every page counts it, and a message only goes out if the owner chose that. */
export const isQuiet = (a) => a.kind === 'wait';

const GONE = { archived: ' The project was archived.', limit: ' Its limit was changed.', removed: ' It is not watched any more.', source: ' The project switched between simulation and hardware.' };
export const LINES = 8;
const LONGEST = 1200, NAME = 60; // characters: ntfy takes 4096 bytes
const list = (names, most) => (names.length > most ? `${names.slice(0, most).join(', ')} and ${names.length - most} more` : names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]);
/** Names and reasons can come from others, such as an AI connection. In a message they stay on their line, nothing is hidden in them, and a phone
 *  or a chat finds no link or call in them. */
const plain = (text) => String(text ?? '').replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').replace(/(?![\u200c\u200d])[\p{Cf}\u034f\u115f\u1160\u3164\uffa0]/gu, '')
  .replace(/(?<![\p{L}\p{M}\p{Emoji_Modifier}\p{Extended_Pictographic}])[\u200c\u200d]+|[\u200c\u200d]+(?![\p{L}\p{M}\p{Extended_Pictographic}])/gu, '') // inside a word, some languages need them
  .replace(/</g, '‹').replace(/>/g, '›').replace(/@(?=\S)/g, '@ ').replace(/:(?=\/)|(?<=\p{L}):(?=\S)/gu, ': ').replace(/([.。．｡])(?=\p{L}[\p{L}\p{M}\p{N}\u200c\u200d-])/gu, '$1 ').replace(/\b(\d{1,3}\.\d{1,3}\.)(?=\d{1,3}\.\d{1,3}\b)/g, '$1 ');
const tidy = (a) => ({ ...a, projectName: plain(a.projectName), label: plain(a.label), detail: a.detail && plain(a.detail), unit: a.unit && plain(a.unit), ...(a.by && { by: a.by.map(plain) }) });
const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/**
 * What a message outside the app says. Without `detail` it is only that something needs attention, and where.
 * @param groups { due, open, over, gone }: alerts that are new, still open, over, and ended without anybody knowing if the problem is over
 * @param o detail: 0 none, 1 what it is, 2 also readings and reasons. named: with the names of projects. when: writes a time.
 *   last: no more messages for a while. later: how many more are due, for the next message
 */
export function message(groups, o = {}) {
  const text = build(groups, o);
  if (text.length <= LONGEST || !o.detail || Object.values(groups).flat().length < 2) return done(text, o);
  const brief = build(groups, { ...o, detail: 1 }); // every name matters more than the reasons
  return done(brief.length <= LONGEST ? brief : build(groups, { ...o, detail: 1, isLong: true }), o);
}
const done = (text, { last }) => ({ title: 'Enriched Gravity', text: cut(text, LONGEST) + (last ? '\nThere were many messages in the last hour. The next one comes in an hour at the latest. The app shows everything.' : '') });
function build({ due = [], open = [], over = [], gone = [] }, { detail = 0, named = true, when = String, isLong = false, later = 0 } = {}) {
  [due, open, over, gone] = [due, open, over, gone].map((alerts) => alerts.map(tidy));
  due.sort((a, b) => (b.kind === 'pump') - (a.kind === 'pump') || isQuiet(a) - isQuiet(b)); // the most urgent first, as a long list is cut
  const where = (alerts) => {
    const projects = [...new Set(alerts.filter((a) => a.project).map((a) => a.project))];
    if (!projects.length) return 'on the hub';
    if (named && !isLong) return `in ${list(projects.map((id) => cut(alerts.find((a) => a.project === id).projectName, NAME)), !detail && alerts.every((a) => a.kind === 'stop') ? LINES : 3)}`;
    return projects.length > 1 ? 'in several projects' : 'in a project';
  };
  const lines = [
    due.length ? `${due.length > 1 ? `${due.length} things need` : 'Something needs'} attention ${where(due)}.${later ? ` ${later} more ${later > 1 ? 'follow' : 'follows'}.` : ''}` : null,
    open.length ? `${open.length > 1 ? `${open.length} things still need` : 'Something still needs'} attention ${where(open)}.` : null,
    over.length ? `${over.length > 1 ? `${over.length} alerts are` : 'An alert is'} over ${where(over)}.` : null,
    gone.length ? `${gone.length > 1 ? `${gone.length} alerts` : 'An alert'} ended ${where(gone)}, but the problem may still be there.` : null,
  ].filter(Boolean);
  if (detail) {
    const all = [...due.map((a) => [a, false]), ...open.map((a) => [a, false]), ...over.map((a) => [a, true]), ...gone.map((a) => [a, true])];
    for (const [a, isOver] of all.slice(0, LINES)) {
      const [title, text] = words(a, isOver, when, all.length > 1); // a message has little room
      lines.push(`- ${a.simulated ? 'Simulation: ' : ''}${named && a.project ? `${cut(a.projectName, NAME)}: ` : ''}${title}.${detail > 1 && text && !isOver ? ` ${text}` : ''}${GONE[a.why] ?? ''}`);
    }
    if (all.length > LINES) lines.push(`And ${all.length - LINES} more.`);
  }
  return lines.join('\n');
}
