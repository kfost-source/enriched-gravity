// SPDX-License-Identifier: AGPL-3.0-or-later
// The backup file: named files, compressed, then encrypted with a passphrase. Node built-ins only.
//
//   "EGBACKUP1\n"  the format
//   u32 length, JSON header: { created, app, kdf: { N, salt } }      readable without the passphrase
//   chunks of 64 KiB (the last one may be shorter), each AES-256-GCM: ciphertext, 16-byte tag
//
// The key is scrypt(passphrase, a new random salt), so it is used for one file only and the chunk
// number can serve as the nonce. The nonce also marks the last chunk, and every chunk vouches for
// the header. So a changed, reordered, cut or extended file is refused, never read as something else.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

const MAGIC = Buffer.from('EGBACKUP1\n');
const CHUNK = 64 * 1024;
const TAG = 16;
const MAX_HEADER = 4096;
export const COST = 1 << 17; // 128 MB of memory for each guess, whatever the hub uses for its sign-in
const MAX_N = 1 << 18; // a file asking for more is not one of ours, and could take a small computer down

/** A problem the owner has to act on. The message is written for them. */
export class BackupError extends Error {}

export function passphraseProblem(p) {
  if (typeof p !== 'string' || p.length < 12) return 'Use at least 12 characters for the passphrase. Four or five unrelated words work well.';
  if (p.length > 256) return 'Use at most 256 characters for the passphrase.';
  if (new Set(p).size < 6) return 'Use a more varied passphrase.';
  return null;
}

const deriveKey = (passphrase, salt, N) =>
  new Promise((resolve, reject) =>
    crypto.scrypt(passphrase.normalize('NFKC'), salt, 32, { N, r: 8, p: 1, maxmem: 1200 * N }, (e, k) => (e ? reject(e) : resolve(k))),
  );

const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
function nonce(n, last) {
  const b = Buffer.alloc(12);
  b.writeUIntBE(n, 5, 6);
  b[11] = last ? 1 : 0;
  return b;
}

/** Cut a stream into pieces of exactly `size` bytes and say which one is the last. */
async function* pieces(source, size) {
  let parts = [];
  let have = 0;
  for await (const part of source) {
    parts.push(part);
    have += part.length;
    if (have <= size) continue; // a full piece waits, because it may be the last
    let buf = Buffer.concat(parts);
    for (; buf.length > size; buf = buf.subarray(size)) yield [buf.subarray(0, size), false];
    parts = [buf];
    have = buf.length;
  }
  yield [Buffer.concat(parts), true];
}

/* ---------- writing ---------- */

async function* pack(entries) {
  for await (const { name, data, file } of entries) {
    // Opened before its size is written down, so the two always belong together.
    const handle = file && (await fs.promises.open(file));
    try {
      const size = handle ? (await handle.stat()).size : data.length;
      const head = Buffer.from(JSON.stringify({ name, size }));
      yield Buffer.concat([u32(head.length), head]);
      if (!handle) yield data;
      else if (size) {
        let sent = 0;
        for await (const part of handle.createReadStream({ start: 0, end: size - 1, autoClose: false, highWaterMark: 256 * 1024 })) {
          sent += part.length;
          yield part;
        }
        if (sent !== size) throw new BackupError(`${name} changed while it was being saved. Try again.`);
      }
    } finally {
      await handle?.close();
    }
  }
  yield u32(0);
}

/**
 * Write a new backup file. It must not exist yet.
 * @param entries (async) iterable of { name, data: Buffer } or { name, file: path }
 */
export async function writeBackupFile(out, passphrase, entries, { created, app, N = COST }) {
  const salt = crypto.randomBytes(16);
  const key = await deriveKey(passphrase, salt, N);
  const json = Buffer.from(JSON.stringify({ created, app, kdf: { N, salt: salt.toString('base64url') } }));
  const header = Buffer.concat([MAGIC, u32(json.length), json]);
  await pipeline(
    Readable.from(pack(entries)),
    zlib.createGzip({ level: 1 }), // photos hardly shrink, readings do; more effort gains little
    async function* encrypt(source) {
      yield header;
      let n = 0;
      for await (const [piece, last] of pieces(source, CHUNK)) {
        const c = crypto.createCipheriv('aes-256-gcm', key, nonce(n++, last));
        c.setAAD(header);
        yield Buffer.concat([c.update(piece), c.final(), c.getAuthTag()]);
      }
    },
    fs.createWriteStream(out, { flags: 'wx', mode: 0o600, flush: true }),
  );
}

/* ---------- reading ---------- */

const NOT_OURS = 'This is not a backup file of Enriched Gravity, or it is damaged.';

/** What a backup says about itself. Not proven until the file is opened with its passphrase. */
export async function readHeader(file) {
  const handle = await fs.promises.open(file);
  try {
    const read = async (at, length) => {
      const { bytesRead, buffer } = await handle.read(Buffer.alloc(length), 0, length, at);
      if (bytesRead !== length) throw new BackupError(NOT_OURS);
      return buffer;
    };
    const start = await read(0, MAGIC.length + 4);
    if (!start.subarray(0, 8).equals(MAGIC.subarray(0, 8))) throw new BackupError(NOT_OURS);
    if (!start.subarray(0, MAGIC.length).equals(MAGIC)) throw new BackupError('This backup was made by a newer version of Enriched Gravity. Update the app first.');
    const length = start.readUInt32BE(MAGIC.length);
    if (length > MAX_HEADER) throw new BackupError(NOT_OURS);
    const json = await read(start.length, length);
    let info;
    try {
      info = JSON.parse(json.toString('utf8'));
    } catch {
      throw new BackupError(NOT_OURS);
    }
    const N = info?.kdf?.N;
    const salt = Buffer.from(String(info?.kdf?.salt), 'base64url');
    if (!Number.isInteger(N) || N < 1024 || N > MAX_N || (N & (N - 1)) !== 0 || salt.length !== 16) throw new BackupError(NOT_OURS);
    return { created: Number(info.created) || 0, app: String(info.app).slice(0, 20), N, salt, bytes: Buffer.concat([start, json]) };
  } finally {
    await handle.close();
  }
}

/** Reads exact amounts from a stream of buffers. */
class Reader {
  constructor(source) {
    this.it = source[Symbol.asyncIterator]();
    this.buf = Buffer.alloc(0);
  }
  /** Up to `max` bytes; an empty buffer means the end. */
  async some(max) {
    while (!this.buf.length) {
      const { done, value } = await this.it.next();
      if (done) return this.buf;
      this.buf = value;
    }
    const out = this.buf.subarray(0, max);
    this.buf = this.buf.subarray(out.length);
    return out;
  }
  async exactly(n) {
    const parts = [];
    for (let left = n; left > 0; ) {
      const part = await this.some(left);
      if (!part.length) throw new BackupError(NOT_OURS);
      parts.push(part);
      left -= part.length;
    }
    return Buffer.concat(parts);
  }
  async *stream(n) {
    for (let left = n; left > 0; ) {
      const part = await this.some(left);
      if (!part.length) throw new BackupError(NOT_OURS);
      left -= part.length;
      yield part;
    }
  }
}

/**
 * Open a backup and hand over each file in it. Returning normally means that the whole file was
 * there and genuine; until then, treat what onEntry has received as unproven.
 * @param onEntry async ({ name, size, stream }) => void. It must read the whole stream.
 */
export async function readBackupFile(file, passphrase, onEntry) {
  const header = await readHeader(file);
  const key = await deriveKey(String(passphrase), header.salt, header.N);
  async function* decrypt(source) {
    let n = 0;
    for await (const [piece, last] of pieces(source, CHUNK + TAG)) {
      if (piece.length < TAG) throw new BackupError(NOT_OURS);
      const d = crypto.createDecipheriv('aes-256-gcm', key, nonce(n, last), { authTagLength: TAG });
      d.setAAD(header.bytes);
      d.setAuthTag(piece.subarray(piece.length - TAG));
      let plain;
      try {
        plain = Buffer.concat([d.update(piece.subarray(0, -TAG)), d.final()]);
      } catch {
        throw new BackupError(n ? 'This backup file is damaged or incomplete. Use another copy of it.' : 'The passphrase is not right, or the file is damaged.');
      }
      n++;
      yield plain;
    }
  }
  await pipeline(
    fs.createReadStream(file, { start: header.bytes.length, highWaterMark: 256 * 1024 }),
    decrypt,
    zlib.createGunzip(),
    async (source) => {
      const r = new Reader(source);
      for (;;) {
        const length = (await r.exactly(4)).readUInt32BE();
        if (!length) break;
        if (length > MAX_HEADER) throw new BackupError(NOT_OURS);
        const { name, size } = JSON.parse((await r.exactly(length)).toString('utf8'));
        if (typeof name !== 'string' || !Number.isSafeInteger(size) || size < 0) throw new BackupError(NOT_OURS);
        await onEntry({ name, size, stream: r.stream(size) });
      }
      if ((await r.some(1)).length) throw new BackupError(NOT_OURS);
    },
  );
  return { created: header.created, app: header.app };
}
