// SPDX-License-Identifier: AGPL-3.0-or-later
// How the hub is installed on Windows: as a scheduled task that starts with the computer and runs as
// LOCAL SERVICE, a built-in account with few rights. A real Windows service would need a program of
// somebody else around it. Only tools that come with Windows are used: icacls and schtasks.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const programs = process.env.ProgramFiles || 'C:\\Program Files';
const common = path.win32.join(process.env.ProgramData || 'C:\\ProgramData', 'Enriched Gravity');
const system = (name) => path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', name);
const NAME = 'Enriched Gravity';
// Accounts by number, because their names differ between languages.
const SYSTEM = '*S-1-5-18', ADMINS = '*S-1-5-32-544', SERVICE = '*S-1-5-19';

export const layout = {
  app: path.win32.join(programs, 'Enriched Gravity'),
  data: path.win32.join(common, 'data'),
  settings: path.win32.join(common, 'hub.env'),
  log: path.win32.join(common, 'logs'),
};

/** Every folder that is only for the hub. */
export const folders = [layout.app, common];
/** What the system knows the hub by, and how a person removes it. */
export const entry = `a scheduled task "${NAME}"`;
export const byHand = [`schtasks /End /TN "${NAME}"`, `schtasks /Delete /TN "${NAME}" /F`];
const WRITTEN_BY = 'Written by tools/service.js';
/** Is there a task of this name? 'ours', 'foreign' or null. */
export function isRegistered() {
  try {
    const text = execFileSync(system('schtasks.exe'), ['/Query', '/TN', NAME, '/XML'], { encoding: 'latin1', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    return text.replaceAll('\0', '').includes(WRITTEN_BY) ? 'ours' : 'foreign';
  } catch {
    // There is none, or it cannot be read. The message differs between languages, but every task is also a file.
    try {
      return fs.lstatSync(system(`Tasks\\${NAME}`), { throwIfNoEntry: false }) ? 'foreign' : null;
    } catch {
      return isAdmin() ? 'foreign' : null; // without administrator rights this is only a dry run
    }
  }
}

// Who may change our folders, as Windows writes it in the text form of access rights (SDDL): SYSTEM, administrators, and the
// Windows installer, which owns "Program Files".
const TRUSTED = new Set(['SY', 'S-1-5-18', 'BA', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464']);
const RIGHTS = { CC: 0x1, DC: 0x2, LC: 0x4, SW: 0x8, RP: 0x10, WP: 0x20, DT: 0x40, LO: 0x80, CR: 0x100, SD: 0x10000, RC: 0x20000, WD: 0x40000, WO: 0x80000, FA: 0x1f01ff, FR: 0x120089, FW: 0x120116, FX: 0x1200a0, GA: 0x10000000, GX: 0x20000000, GW: 0x40000000, GR: 0x80000000 };
const CHANGES = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000; // write, delete, give rights, take it over
/** Why a folder with these access rights cannot be trusted, or null. */
export const problemIn = (sddl) => problemsIn(sddl)[0]?.text ?? null;
/** Everything that is wrong with them: { text, who } */
function problemsIn(sddl) {
  const found = [];
  const owner = /^O:(S-[\d-]+|[A-Z]{2})/.exec(sddl)?.[1], list = /D:[A-Z]*((?:\([^()]*\))+)$/.exec(sddl.trim())?.[1];
  if (!TRUSTED.has(owner)) found.push({ text: 'it does not belong to the administrators', who: null });
  if (!list) return [...found, { text: 'its access rights cannot be read' }];
  for (const [, entry] of list.matchAll(/\(([^()]*)\)/g)) {
    const [type, flags, rights, , , who] = entry.split(';');
    if (type === 'D' || TRUSTED.has(who) || (who === 'CO' && flags.includes('IO'))) continue; // CO: whoever makes something in it
    const mask = /^0x/.test(rights) ? Number(rights) : (rights.match(/../g) || []).reduce((sum, r) => sum | (RIGHTS[r] ?? CHANGES), 0);
    if (type !== 'A' || !Number.isFinite(mask) || (mask & CHANGES) !== 0) found.push({ text: `others than administrators may change it (${who})`, who, inherited: (flags.match(/../g) || []).includes('ID') });
  }
  return found;
}
const NUMBERS = { BU: 'S-1-5-32-545', WD: 'S-1-1-0', AU: 'S-1-5-11', IU: 'S-1-5-4', LS: 'S-1-5-19', PU: 'S-1-5-32-547', CO: 'S-1-3-0' };
/**
 * The commands that take these rights away, or none if it is not that simple. Also none if the folder belongs to somebody
 * else: ours belong to the administrators from the beginning, so it is probably not ours at all.
 */
export function correctionOf(dir, sddl) {
  const found = problemsIn(sddl), numbers = [...new Set(found.filter((p) => p.who).map((p) => NUMBERS[p.who] ?? p.who))];
  if (found.some((p) => !p.who || p.inherited) || !numbers.every((n) => /^S-1-[\d-]+$/.test(n))) return [];
  return numbers.map((n) => `icacls "${dir}" /remove:g *${n}`);
}
/** Why nothing can be installed safely there, or null. Users may make folders in "ProgramData", so ours are closed there. */
export const problemAbove = () => {
  const problem = problemWith(programs);
  return problem && `${programs}: ${problem}`;
};
// .NET itself, because modules of a newer PowerShell can get in the way of this one.
const sddlOf = (dir) => execFileSync(system('WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', "[IO.Directory]::GetAccessControl($env:EG_FOLDER).GetSecurityDescriptorSddlForm('Owner,Access')"], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, EG_FOLDER: dir } });
/** What a person can type to correct the rights of a folder of ours. */
export function correction(dir) {
  try {
    return fs.lstatSync(dir).isDirectory() ? correctionOf(dir, sddlOf(dir)) : [];
  } catch {
    return [];
  }
}
/** Why this folder cannot be trusted, or null. */
export function problemWith(dir) {
  if (!fs.lstatSync(dir).isDirectory()) return 'it is a link or a file, not a folder';
  try {
    return problemIn(sddlOf(dir));
  } catch {
    return 'its access rights cannot be read';
  }
}

export function isAdmin() {
  try {
    return /S-1-16-(12288|16384)\b/.test(execFileSync(system('whoami.exe'), ['/groups'], { encoding: 'utf8', windowsHide: true }));
  } catch {
    return false;
  }
}
export const adminHint = 'Open the terminal with "Run as administrator" and try again.';
export const logHint = path.win32.join(layout.log, 'hub.log');
export const check = () => {};

export const isProtected = (file) => file.toLowerCase().startsWith(`${programs.toLowerCase()}\\`);

const xml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

export function definition({ node, supervisor }) {
  const args = `--disable-warning=ExperimentalWarning "${supervisor}" --app "${layout.app}" --data "${layout.data}" --settings "${layout.settings}" --log "${layout.log}"`;
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Runs the Enriched Gravity hub. ${WRITTEN_BY}.</Description>
  </RegistrationInfo>
  <Triggers>
    <!-- With the computer, and every 5 minutes in case it has ended. It never runs twice. -->
    <BootTrigger />
    <TimeTrigger>
      <Repetition><Interval>PT5M</Interval></Repetition>
      <StartBoundary>2026-01-01T00:00:00</StartBoundary>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <!-- S-1-5-19 is LOCAL SERVICE -->
    <Principal id="Author"><UserId>S-1-5-19</UserId><RunLevel>LeastPrivilege</RunLevel></Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>6</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xml(node)}</Command>
      <Arguments>${xml(args)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

/** Closes a new folder to other users, before anything is put in. */
export function close(act, folder) {
  act.run(system('icacls.exe'), [folder, '/setowner', ADMINS]); // not the one person who installs it
  if (folder === common) act.run(system('icacls.exe'), [common, '/inheritance:r', '/grant:r', `${SYSTEM}:(OI)(CI)F`, `${ADMINS}:(OI)(CI)F`, `${SERVICE}:(RX)`]);
}
/** The folders of a first installation. All of this may be repeated. */
export function prepare(act) {
  for (const folder of [layout.data, layout.log]) {
    act.mkdir(folder);
    act.run(system('icacls.exe'), [folder, '/grant:r', `${SERVICE}:(OI)(CI)M`]);
  }
}
export const settingsMode = undefined;

export function register(act, options) {
  // The service may read its settings, but not change them.
  act.run(system('icacls.exe'), [layout.settings, '/grant:r', `${SERVICE}:R`]);
  const file = path.win32.join(layout.app, 'task.xml');
  act.write(file, definition(options), undefined, 'utf16le');
  act.run(system('schtasks.exe'), ['/Create', '/TN', NAME, '/XML', file, '/F']);
}
export const unregister = (act) => act.run(system('schtasks.exe'), ['/Delete', '/TN', NAME, '/F'], { mayFail: true });
/** A start is ignored while the task before is still ending, so it is repeated until there is a sign of life. */
export async function start(act, { hasStarted, wait }) {
  for (let i = 0; i < 12; i++) {
    act.run(system('schtasks.exe'), ['/Run', '/TN', NAME], { quiet: i > 0 });
    if (await wait(hasStarted, 5000)) return true;
  }
  return false;
}

/**
 * Windows can only cut a task off. So supervisor.js is asked through state.json to end the hub, and
 * answers in service.json. If it does not run, starting it makes it answer at once. Then it is idle, and is cut off.
 */
export async function stop(act, { hasStopped, wait }) {
  if (!hasStopped()) for (let i = 0; i < 8; i++) {
    act.run(system('schtasks.exe'), ['/Run', '/TN', NAME], { mayFail: true, quiet: i > 0 });
    if (await wait(hasStopped, 5000)) break;
  }
  act.run(system('schtasks.exe'), ['/End', '/TN', NAME], { mayFail: true });
}

/** @param settings whether the folder with the settings is ours. Here, the data is in it. */
export function removeData(act, { settings = true } = {}) {
  if (!settings) return;
  for (const target of [layout.data, layout.log, layout.settings, `${layout.settings}.new`]) act.remove(target);
}
