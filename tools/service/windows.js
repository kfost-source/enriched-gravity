// SPDX-License-Identifier: AGPL-3.0-or-later
// How the hub is installed on Windows: as a scheduled task that starts with the computer and runs as
// LOCAL SERVICE, a built-in account with few rights. A real Windows service would need a program of
// somebody else around it. Only tools that come with Windows are used: icacls and schtasks.
import { execFileSync } from 'node:child_process';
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
    <Description>Runs the Enriched Gravity hub. Written by tools/service.js.</Description>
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

/** The folders of a first installation, closed to other users before anything is put in. */
export function prepare(act) {
  act.mkdir(layout.app);
  act.mkdir(common); // all of this may be repeated
  act.run(system('icacls.exe'), [common, '/inheritance:r', '/grant:r', `${SYSTEM}:(OI)(CI)F`, `${ADMINS}:(OI)(CI)F`, `${SERVICE}:(RX)`]);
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
  for (let i = 0; i < 8; i++) {
    act.run(system('schtasks.exe'), ['/Run', '/TN', NAME], { mayFail: true, quiet: i > 0 });
    if (await wait(hasStopped, 5000)) break;
  }
  act.run(system('schtasks.exe'), ['/End', '/TN', NAME], { mayFail: true });
}

export function removeData(act) {
  act.remove(common);
}
