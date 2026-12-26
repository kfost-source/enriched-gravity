// SPDX-License-Identifier: AGPL-3.0-or-later
// Schedules and rules that an AI connection suggests. They lie beside the settings of the automation, never in them, so
// nothing can run them: the owner opens one, checks it and saves it as a schedule or rule of their own, or dismisses it.
import crypto from 'node:crypto';
import { audit, col, transaction } from './store.js';
import * as S from './security.js';
import { HttpError } from './security.js';
import { Refused, validateAutomation } from './automation-format.js';
import { usesOutput } from './dosing-hub.js';
import { Invalid, nameText } from './schema.js';
import { factsOf } from '../public/js/automation/facts.js';

const MOST = 10, EACH = 5, A_DAY = 30, EACH_A_DAY = 15; // in one project, and of these from one connection
const saved = (p) => p.proposals ?? [];

/** The program as it would be saved, or the reason why it can't be. */
function fitting(project, doc, program) {
  if (usesOutput(project, program.output)) throw new Refused(`${program.name}: "${program.output}" is a dosing pump. Only the dosing plan may run it.`);
  const { on: _, ...rest } = validateAutomation({ ...doc, programs: [{ ...program, on: false }] }, project.channels, doc).programs[0];
  return rest;
}
/** Dosing needs its own protection, so whatever looks like it is not for a suggestion. The owner's own rules are asked less. */
function looksLikeDosing(c) {
  const name = `${c.key} ${c.label}`.replaceAll('_', ' ').replace(/pH(?=\p{L})/gu, 'pH ').replace(/(\p{Ll})(?=\p{Lu})/gu, '$1 ').replaceAll('p H', 'pH');
  // An EC fan is a kind of motor.
  return /(?<!\p{L})(ph|ec(?!\s*(fan|motor|blower|ventilator|lüfter)(?!\p{L}))|orp|redox|conductivity)(?!\p{L})|(?<!\p{L})dos(e|age|ier|if|ing)/iu.test(name)
    || (c.kind === 'actuator' && /(?<!\p{L})(acid|ácido|säure|nutrient|nährstoff|dünger|fertili[sz]er|peristalt)/iu.test(name))
    || /^(ph|ec|orp|([mµμu]|d)s\/c?m)$/i.test(c.unit.trim());
}

/** What waits for the owner. `problem` says why one can't be used any more, `ended` that its connection may suggest nothing now. */
export function proposalsOf(project, doc) {
  return saved(project).map((it) => {
    const x = { ...it, ended: !col.tokens.get(it.tokenId)?.scopes.includes('design') };
    try {
      fitting(project, doc, x.program);
      return x.facts === factsOf(project.channels, x.program) ? x : { ...x, problem: 'The output or sensor that it uses was changed since.' };
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      return { ...x, problem: e.message };
    }
  });
}

/** @param a what the tool was called with @param view as automationView gives it @param zone the time zone that the connection was told */
export function propose(project, view, a, zone, actor, ip, tokenId) {
  if (view.broken) throw new HttpError(409, 'automation_unreadable', 'The saved schedules and limits cannot be read. The owner has to look at the Automation tab first.');
  const { project_id: _, name, reason, ...rest } = a;
  let program, why;
  try {
    why = nameText(reason, 'reason', 300).replace(/["“”„«»]/g, "'"); // the page puts it in quotes
    const id = `a${crypto.randomBytes(8).toString('hex')}`;
    program = fitting(project, view.doc, { ...rest, ...(rest.type === 'schedule' && { days: rest.days ?? [1, 2, 3, 4, 5, 6, 7] }), id, name: nameText(name, 'name', 60) });
  } catch (e) {
    if (e instanceof Refused || e instanceof Invalid) throw new HttpError(400, 'invalid_proposal', `${e.message} Nothing was suggested.`);
    throw e;
  }
  const dosing = project.channels.find((c) => [program.output, program.sensor].includes(c.key) && looksLikeDosing(c));
  if (dosing) throw new HttpError(400, 'invalid_proposal', `${dosing.label} looks like part of dosing (pH, EC, ORP or a dosing pump), and that has its own plan, which only the owner writes. Nothing was suggested.`);
  // The same connection corrects itself by using the same name again.
  const others = saved(project).filter((x) => x.tokenId !== tokenId || x.program.name !== program.name);
  const plain = ({ id: _i, name: _n, on: _o, ...p }) => JSON.stringify(p);
  if ([...others.map((x) => x.program), ...view.doc.programs].some((p) => plain(p) === plain(program))) throw new HttpError(409, 'already_there', 'The project has exactly this schedule or rule already, or it was suggested before.');
  const mine = others.filter((x) => x.tokenId === tokenId).length;
  if (others.length >= MOST || mine >= EACH) throw new HttpError(409, 'too_many_proposals', `${mine >= EACH ? `${EACH} suggestions of yours` : `${MOST} suggestions`} wait for the owner already. Ask the owner to look at them first, on the Automation tab.`);
  if (!S.rateLimit(`proposals:${project.id}:${tokenId}`, EACH_A_DAY, 86_400_000) || !S.rateLimit(`proposals:${project.id}`, A_DAY, 86_400_000)) throw new HttpError(429, 'rate_limited', `At most ${EACH_A_DAY} suggestions a day for one project, and ${A_DAY} from all connections together.`);
  transaction(() => {
    col.projects.update(project.id, { proposals: [...others, { id: program.id, by: actor, tokenId, created: S.now(), reason: why, zone, program, facts: factsOf(project.channels, program) }] });
    audit(actor, 'proposal_made', `${project.name}: ${program.name}`, ip);
  });
  return program;
}

/** What the owner saves has to be what the form showed, whatever was changed while it was open. @param shown factsOf() at that time */
export function mustBeAsShown(project, doc, { id, shown } = {}) {
  const program = doc.programs.find((p) => p.id === id);
  if (program && shown !== factsOf(project.channels, program)) throw new HttpError(409, 'design_changed', 'The output or sensor was changed while this was open, so it may mean something else now. Close this, and check it again.');
}

/** Takes one away: the owner has saved it, or does not want it. @returns whether it was there */
export function dropProposal(project, id, ip, dismissed = false) {
  const gone = saved(project).find((x) => x.id === id);
  if (!gone) return false;
  transaction(() => {
    col.projects.update(project.id, { proposals: saved(project).filter((x) => x !== gone) });
    if (dismissed) audit('owner', 'proposal_dismissed', `${project.name}: ${gone.program.name}`, ip);
  });
  return true;
}
