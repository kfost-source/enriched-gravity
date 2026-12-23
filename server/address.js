// SPDX-License-Identifier: AGPL-3.0-or-later
// Can a service on the internet reach the address this hub was given? This only looks at the
// address itself. It contacts nothing, so "no problem found" is not a promise.
import net from 'node:net';

const here = new net.BlockList();
here.addSubnet('127.0.0.0', 8, 'ipv4');
here.addAddress('::1', 'ipv6');
const inside = new net.BlockList();
for (const [address, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]]) inside.addSubnet(address, bits, 'ipv4');
for (const [address, bits] of [['::', 128], ['fc00::', 7], ['fe80::', 10]]) inside.addSubnet(address, bits, 'ipv6');
// Endings that never lead anywhere on the internet: reserved ones, and those routers hand out.
const LOCAL_NAME = /(^|\.)(local|localdomain|lan|home|corp|internal|intranet|test|invalid|home\.arpa|fritz\.box)$/;

/**
 * 'this-computer'  only programs on the hub's own computer can use it
 * 'private'        only the home or office network can
 * 'port'           public as far as one can tell, but not on the standard port, which Claude needs
 *                  (https://claude.com/docs/connectors/custom/add-unlisted)
 * null             nothing against it
 */
export function addressProblem(origin) {
  const url = new URL(origin);
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const kind = net.isIP(host);
  if (kind ? here.check(host, `ipv${kind}`) : /(^|\.)localhost$/.test(host)) return 'this-computer';
  if (kind ? inside.check(host, `ipv${kind}`) : !host.includes('.') || LOCAL_NAME.test(host)) return 'private';
  return url.port ? 'port' : null; // the standard port is never written out in a parsed address
}
