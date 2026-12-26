// SPDX-License-Identifier: AGPL-3.0-or-later
// The certificate of the hub's address in the home network (home-network.js), made here because Node.js cannot make one.
//
// Phones accept a certificate that their owner installed only if it is an authority. A whole authority could vouch for any
// website, so this one is limited twice: it says itself, marked critical, that it only counts for this hub's name and home
// network, and its key is thrown away as soon as it has signed the hub's own certificates for the years to come.
import crypto from 'node:crypto';

const DAY = 86_400_000;
const EACH = 800; // days. Apple refuses a server's certificate that is valid for more than 825
const NEXT = 730; // so that each has 70 days in common with the one after it
const COUNT = 5; // ten years

/* ---------- DER, the form certificates are written in ---------- */

const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts), n = body.length;
  return Buffer.concat([Buffer.from([tag, ...(n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255])]), body]);
};
const seq = (...parts) => tlv(0x30, ...parts);
const bits = (body, unused = 0) => tlv(0x03, Buffer.from([unused]), body);
const oid = (hex) => tlv(0x06, Buffer.from(hex, 'hex'));
const TRUE = Buffer.from([0x01, 0x01, 0xff]);
const ECDSA_SHA256 = seq(oid('2a8648ce3d040302'));
const called = (name) => seq(tlv(0x31, seq(oid('550403'), tlv(0x0c, Buffer.from(name)))));
const time = (ms) => {
  const t = new Date(ms).toISOString().replace(/[-:T]|\.\d+/g, ''); // 20261226120000Z
  return t < '2050' ? tlv(0x17, Buffer.from(t.slice(2))) : tlv(0x18, Buffer.from(t));
};
const ext = (id, critical, value) => seq(oid(id), ...(critical ? [TRUE] : []), tlv(0x04, value));
const dns = (name) => tlv(0x82, Buffer.from(name));
const ip = (...addresses) => tlv(0x87, Buffer.from(addresses.flatMap((a) => a.split('.').map(Number))));
const pem = (der) => `-----BEGIN CERTIFICATE-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;

export const newKey = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  return { spki, privateKey, id: crypto.createHash('sha256').update(spki).digest().subarray(0, 20) };
};

function certificate({ subject, key, issuer, signer, from, to, extensions }) {
  const serial = crypto.randomBytes(16);
  serial[0] = 0x40 | (serial[0] & 0x3f); // positive, and never shortened
  const signed = seq(tlv(0xa0, tlv(0x02, Buffer.from([2]))), tlv(0x02, serial), ECDSA_SHA256, called(issuer), seq(time(from), time(to)), called(subject), key.spki, tlv(0xa3, seq(...extensions)));
  return pem(seq(signed, ECDSA_SHA256, bits(crypto.sign('sha256', signed, signer.privateKey))));
}

/**
 * An authority that only counts for `name` and the addresses from `first` with `mask`.
 * @returns { cert, sign({ names, addresses, key, from, to }) }. Nothing but `sign` can reach its key.
 */
export function authority({ title, name, first, mask, from, to }) {
  const own = newKey();
  const cert = certificate({
    subject: title, key: own, issuer: title, signer: own, from, to,
    extensions: [
      ext('551d13', true, seq(TRUE, tlv(0x02, Buffer.from([0])))), // an authority, for certificates of servers and for no other authority
      ext('551d0f', true, bits(Buffer.from([0x04]), 2)), // its key signs certificates and nothing else
      ext('551d1e', true, seq(tlv(0xa0, seq(dns(name)), seq(ip(first, mask))))), // the only names and addresses it counts for
      ext('551d0e', false, tlv(0x04, own.id)),
      ext('551d23', false, seq(tlv(0x80, own.id))),
    ],
  });
  const sign = ({ names, addresses, key, from: begins, to: ends }) => certificate({
    subject: 'Enriched Gravity hub', key, issuer: title, signer: own, from: begins, to: ends,
    extensions: [
      ext('551d13', true, seq()),
      ext('551d0f', true, bits(Buffer.from([0x80]), 7)),
      ext('551d25', false, seq(oid('2b06010505070301'))), // for a server
      ext('551d11', false, seq(...names.map(dns), ...addresses.map((a) => ip(a)))),
      ext('551d0e', false, tlv(0x04, key.id)),
      ext('551d23', false, seq(tlv(0x80, own.id))),
    ],
  });
  return { cert, sign };
}

/** What a hub needs for ten years. The authority's key is gone when this returns. @param addresses all that the hub may ever have there */
export function certificatesFor({ title, name, first, mask, addresses, now }) {
  const from = now - 2 * DAY, until = from + ((COUNT - 1) * NEXT + EACH) * DAY, key = newKey(); // clocks differ
  const ca = authority({ title, name, first, mask, from, to: until });
  const certs = Array.from({ length: COUNT }, (_, i) => from + i * NEXT * DAY).map((begins) => ({ from: begins, cert: ca.sign({ names: [name], addresses, key, from: begins, to: begins + EACH * DAY }) }));
  return { ca: ca.cert, certs, until, key: key.privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}
