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

export function definition({ node }) {
  const args = `--disable-warning=ExperimentalWarning "${path.win32.join(layout.app, 'service', 'supervisor.js')}" --data "${layout.data}" --settings "${layout.settings}" --log "${layout.log}"`;
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Runs the Enriched Gravity hub. Written by tools/service.js.</Description>
  </RegistrationInfo>
  <Triggers>
    <!-- With the computer. The repetition only matters if it has ended: it never runs twice. -->
    <BootTrigger>
      <Repetition><Interval>PT5M</Interval></Repetition>
    </BootTrigger>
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
  if (fs.existsSync(common)) return; // from an installation that was removed; service.js has checked that
  act.mkdir(common);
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
export const start = (act) => act.run(system('schtasks.exe'), ['/Run', '/TN', NAME]);

/**
 * Windows can only cut a task off. So supervisor.js is asked through state.json, and answers in
 * service.json. If it does not run, starting it makes it answer at once.
 */
export async function stop(act, { hasStopped, wait }) {
  for (let i = 0; i < 8; i++) {
    act.run(system('schtasks.exe'), ['/Run', '/TN', NAME], { mayFail: true, quiet: i > 0 });
    if (await wait(hasStopped, 5000)) return;
  }
  act.run(system('schtasks.exe'), ['/End', '/TN', NAME], { mayFail: true });
}

export function removeData(act) {
  act.remove(common);
}
