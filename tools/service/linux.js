// SPDX-License-Identifier: AGPL-3.0-or-later
// How the hub is installed on Linux: as a systemd service with a user of its own that exists only while
// it runs, and that can write to nothing but the data folder.
import fs from 'node:fs';
import path from 'node:path';

export const layout = {
  app: '/opt/enriched-gravity',
  data: '/var/lib/enriched-gravity',
  settings: '/etc/enriched-gravity/hub.env',
  log: null, // systemd keeps it
  unit: '/etc/systemd/system/enriched-gravity.service',
};
const NAME = 'enriched-gravity.service';
const PRIVATE = '/var/lib/private/enriched-gravity'; // where systemd really keeps the data
const SETTINGS = path.dirname(layout.settings);
/** Every folder that is only for the hub. */
export const folders = [layout.app, SETTINGS, layout.data, PRIVATE];
/** What the system knows the hub by, and how a person removes it. */
export const entry = `a service "${NAME}"`;
export const byHand = [`systemctl disable --now ${NAME}`, `rm ${layout.unit}`, 'systemctl daemon-reload'];
const WRITTEN_BY = 'Written by tools/service.js';
/** Is there a service of this name? 'ours', 'foreign' or null. */
export function isRegistered(folders = ['/etc', '/run', '/usr/local/lib', '/usr/lib', '/lib'].map((d) => `${d}/systemd/system`)) {
  const found = folders.map((d) => path.join(d, NAME)).filter((f) => fs.lstatSync(f, { throwIfNoEntry: false }));
  if (!found.length) return null;
  try {
    return fs.lstatSync(found[0]).isFile() && fs.readFileSync(found[0], 'utf8').includes(WRITTEN_BY) ? 'ours' : 'foreign';
  } catch {
    return 'foreign';
  }
}

export const isAdmin = () => process.getuid() === 0;
export const adminHint = 'Run it with sudo.';
export const logHint = 'journalctl -u enriched-gravity';

/** Throws if this computer cannot run it. */
export function check(read) {
  if (!fs.existsSync('/run/systemd/system')) throw new Error('This Linux does not use systemd, so the hub cannot be installed as a service here. Start it with "npm start".');
  const version = Number(/^systemd (\d+)/.exec(read('systemctl', ['--version']))?.[1]);
  if (!(version >= 247)) throw new Error(`This needs systemd 247 or newer. Found: ${version || 'unknown'}.`);
}

/** Can only the administrator change this program? Then it may be used where it is. */
export function isProtected(file) {
  if (/^\/(home|root|tmp|var\/tmp|run|mnt|media)\//.test(file)) return false; // the service cannot see most of these
  if (!/^[\w./+-]+$/.test(file)) return false; // other characters can mean something to systemd
  return !othersMayChange(file);
}
/** The file or folder that somebody else could change on the way to this one, or null. */
function othersMayChange(file) {
  for (let at = file; ; at = path.dirname(at)) {
    const s = fs.statSync(at);
    if (s.uid !== 0 || (s.mode & 0o022) !== 0) return at;
    if (at === path.dirname(at)) return null;
  }
}
const isUnsafe = (dir) => {
  const at = othersMayChange(dir) || othersMayChange(fs.realpathSync(dir)); // a folder above may be a link
  return at && `${at} does not belong to root, or others may write to it`;
};
/** Why nothing can be installed safely below the folders that are there already, or null. */
export function problemAbove() {
  for (const dir of folders) {
    let at = path.dirname(dir);
    while (!fs.existsSync(at)) at = path.dirname(at);
    const problem = isUnsafe(at);
    if (problem) return problem;
  }
  return null;
}
/** Why this folder cannot be trusted, or null. */
export function problemWith(dir) {
  if (!fs.lstatSync(dir).isDirectory()) return 'it is a link or a file, not a folder';
  return isUnsafe(dir);
}

/** What a person can type to correct the rights of a folder of ours. */
export function correction(dir) {
  const at = fs.lstatSync(dir).isDirectory() && othersMayChange(dir);
  return at === dir && fs.statSync(dir).uid === 0 ? [`chmod go-w ${dir}`] : []; // one of somebody else is probably not ours
}

export function definition({ node, supervisor, port }) {
  const low = port < 1024 ? 'CAP_NET_BIND_SERVICE' : '';
  return `# ${WRITTEN_BY}. Changes here are lost with the next update.
[Unit]
Description=Enriched Gravity hub
After=network.target

[Service]
ExecStart="${node}" --disable-warning=ExperimentalWarning "${supervisor}" --app ${layout.app} --data ${layout.data} --settings \${CREDENTIALS_DIRECTORY}/hub.env
# Only root can read the settings. systemd hands the service a copy.
LoadCredential=hub.env:${layout.settings}
Restart=on-failure
RestartSec=5
KillMode=mixed
TimeoutStopSec=20

# A user that exists only while this runs. It owns nothing but the data folder.
DynamicUser=yes
StateDirectory=enriched-gravity
StateDirectoryMode=0700
UMask=0077
AmbientCapabilities=${low}
CapabilityBoundingSet=${low}
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectProc=invisible
ProtectClock=yes
ProtectHostname=yes
ProtectKernelLogs=yes
ProtectKernelModules=yes
ProtectKernelTunables=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native
# @pkey: newer versions of Node.js may use it to protect their own memory.
SystemCallFilter=@system-service @pkey
SystemCallErrorNumber=EPERM

[Install]
WantedBy=multi-user.target
`;
}

/** Nothing to do for a new folder: only root can write below /opt and /etc. */
export const close = () => {};
/** The data folder of a first installation. systemd gives it to the service when it starts it. */
export function prepare(act) {
  if (!fs.existsSync(layout.data)) act.mkdir(layout.data, 0o700);
}
export const settingsMode = 0o600;

export function register(act, options) {
  act.write(layout.unit, definition(options), 0o644);
  act.run('systemctl', ['daemon-reload']);
  act.run('systemctl', ['enable', NAME]);
}
export function unregister(act) {
  act.run('systemctl', ['disable', NAME], { mayFail: true });
  act.remove(layout.unit);
  act.run('systemctl', ['daemon-reload']);
}
export async function start(act, { hasStarted, wait }) {
  // Only if this folder belongs to somebody else does systemd give everything in it to the service. That
  // way, files that an administrator restored or copied in belong to the service as well.
  const isActive = act.run('systemctl', ['is-active', NAME], { mayFail: true, quiet: true });
  if (!isActive && fs.existsSync(layout.data)) act.run('chown', ['0:0', fs.realpathSync(layout.data)]);
  act.run('systemctl', ['restart', NAME]);
  return wait(hasStarted, 60_000);
}
/**
 * For good, systemd stops it. For a moment, supervisor.js is asked through state.json to end the hub, and stays:
 * if the installer is cut off, somebody has to be there who starts the hub again.
 */
export async function stop(act, { hasStopped, wait, stay }) {
  if (stay || !(await wait(hasStopped, 30_000))) act.run('systemctl', ['stop', NAME], { mayFail: true });
}

/** @param settings whether the folder with the settings is ours */
export function removeData(act, { settings = true } = {}) {
  act.remove(layout.data);
  act.remove(PRIVATE);
  if (settings) for (const file of [layout.settings, `${layout.settings}.new`]) act.remove(file);
}
