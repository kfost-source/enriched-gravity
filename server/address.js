// SPDX-License-Identifier: AGPL-3.0-or-later
// Can a service on the internet reach the address this hub was given? addressProblem() only looks
// at the address itself. It contacts nothing, so "no problem found" is not a promise.
import net from 'node:net';

const here = new net.BlockList();
here.addSubnet('127.0.0.0', 8, 'ipv4');
here.addAddress('::1', 'ipv6');
const inside = new net.BlockList();
for (const [address, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]]) inside.addSubnet(address, bits, 'ipv4');
for (const [address, bits] of [['::', 128], ['fc00::', 7], ['fe80::', 10]]) inside.addSubnet(address, bits, 'ipv6');
// Endings that never lead anywhere on the internet: reserved ones, and those routers hand out.
const LOCAL_NAME = /(^|\.)(local|localdomain|lan|home|corp|internal|intranet|test|invalid|home\.arpa|fritz\.box)$/;

/** Where may a message go? 'public', 'private' (only once the owner has confirmed it) or 'never'. @param ip in the form that node:dns gives */
export function reachOf(ip) {
  const kind = net.isIP(ip);
  if (kind === 4) return home.check(ip, 'ipv4') ? 'private' : reserved.check(ip, 'ipv4') ? 'never' : 'public';
  if (kind !== 6 || ip.includes('%')) return 'never';
  if (home6.check(ip, 'ipv6')) return 'private'; // apart from the others: those would also match an IPv4 address written as IPv6
  // Everything else outside the range for the internet is special, such as this computer itself, or an IPv4 address in another form.
  return global.check(ip, 'ipv6') && !reserved.check(ip, 'ipv6') ? 'public' : 'never';
}
const nets = (all) => {
  const out = new net.BlockList();
  for (const [address, bits] of all) out.addSubnet(address, bits, address.includes(':') ? 'ipv6' : 'ipv4');
  return out;
};
const home = nets([['10.0.0.0', 8], ['100.64.0.0', 10], ['172.16.0.0', 12], ['192.168.0.0', 16]]), home6 = nets([['fc00::', 7]]);
// This computer, the link it is on (some clouds hand out keys there), tests, groups, and ways to write an IPv4 address as IPv6.
const reserved = nets([['0.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]);
const global = nets([['2000::', 3]]);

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

const CERTIFICATE = {
  CERT_HAS_EXPIRED: 'expired',
  CERT_NOT_YET_VALID: 'not_yet',
  ERR_TLS_CERT_ALTNAME_INVALID: 'wrong_name',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'self_signed',
  SELF_SIGNED_CERT_IN_CHAIN: 'self_signed',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'incomplete',
  UNABLE_TO_GET_ISSUER_CERT: 'incomplete',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'incomplete',
};
const CONNECTION = { ECONNREFUSED: 'refused', ETIMEDOUT: 'timeout', EHOSTUNREACH: 'unreachable', ENETUNREACH: 'unreachable', ECONNRESET: 'cut_off', EPROTO: 'not_https' };

/** Turns what went wrong while connecting into { id, code }. */
export function explain(error) {
  const code = error.code;
  if (CERTIFICATE[code]) return { id: 'certificate', code: CERTIFICATE[code] };
  // It speaks HTTPS but has nothing to show for this name, as while a certificate is being fetched.
  if (/^ERR_SSL_.*(ALERT|UNRECOGNIZED_NAME)/.test(code || '') || /SSL alert number/.test(error.message)) return { id: 'certificate', code: 'none' };
  if (/^ERR_SSL_/.test(code || '')) return { id: 'reach', code: 'not_https' };
  return { id: 'reach', code: CONNECTION[code] || 'failed' };
}
