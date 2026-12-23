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
  for (let at = file; ; at = path.dirname(at)) {
    const s = fs.statSync(at);
    if (s.uid !== 0 || (s.mode & 0o022) !== 0) return false;
    if (at === path.dirname(at)) return true;
  }
}

export function definition({ node, port }) {
  const low = port < 1024 ? 'CAP_NET_BIND_SERVICE' : '';
  return `# Written by tools/service.js. Changes here are lost with the next update.
[Unit]
Description=Enriched Gravity hub
After=network.target

[Service]
ExecStart=${node} --disable-warning=ExperimentalWarning ${layout.app}/service/supervisor.js --data ${layout.data} --settings \${CREDENTIALS_DIRECTORY}/hub.env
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
SystemCallFilter=@system-service

[Install]
WantedBy=multi-user.target
`;
}

/** The folders of a first installation. systemd gives the data folder to the service when it starts it. */
export function prepare(act) {
  act.mkdir(layout.app, 0o755);
  act.mkdir(path.dirname(layout.settings), 0o755);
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
export const start = (act) => act.run('systemctl', ['restart', NAME]);
/** Waits until it has ended. */
export const stop = async (act) => act.run('systemctl', ['stop', NAME], { mayFail: true });

export function removeData(act) {
  act.remove(layout.data);
  act.remove('/var/lib/private/enriched-gravity'); // where systemd really keeps it
  act.remove(path.dirname(layout.settings));
}
