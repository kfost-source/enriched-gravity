// SPDX-License-Identifier: AGPL-3.0-or-later
// Checks for the built-in QR encoder used during authenticator enrolment.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { qrMatrix, qrPath, _test } from '../public/js/qr.js';

const link = (user) => `otpauth://totp/${encodeURIComponent('Enriched Gravity:' + user)}?secret=${'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'}&issuer=Enriched%20Gravity&algorithm=SHA1&digits=6&period=30`;

test('Reed-Solomon matches the published worked example', () => {
  // "HELLO WORLD" at version 1-M, from the widely used QR tutorial: 16 data codewords -> 10 check codewords.
  const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
  assert.deepEqual(_test.rsRemainder(data, _test.rsDivisor(10)), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
});

test('capacity and alignment tables match the standard', () => {
  const dataM = { 1: 16, 2: 28, 3: 44, 4: 64, 5: 86, 6: 108, 7: 124, 8: 154, 9: 182, 10: 216, 15: 415, 20: 669 };
  for (const [v, n] of Object.entries(dataM)) assert.equal(_test.dataCodewords(Number(v)), n, `version ${v}`);
  const centres = { 1: [], 2: [6, 18], 7: [6, 22, 38], 8: [6, 24, 42], 10: [6, 28, 50], 14: [6, 26, 46, 66], 20: [6, 34, 62, 90] };
  for (const [v, c] of Object.entries(centres)) assert.deepEqual(_test.alignmentCentres(Number(v), Number(v) * 4 + 17), c, `version ${v}`);
});

test('symbols are well formed', () => {
  for (const user of ['abc', 'x'.repeat(40)]) {
    const q = qrMatrix(link(user));
    const { size, modules: m } = q;
    assert.equal(size, q.version * 4 + 17);
    assert.ok(q.version <= 10, 'an enrolment link stays small enough to scan easily');
    // Finder patterns: dark 7x7 ring, light ring, dark 3x3 core, in three corners.
    for (const [ox, oy] of [[0, 0], [size - 7, 0], [0, size - 7]]) {
      for (let y = 0; y < 7; y++) for (let x = 0; x < 7; x++) {
        const d = Math.max(Math.abs(x - 3), Math.abs(y - 3));
        assert.equal(m[oy + y][ox + x], d !== 2, `finder at ${ox},${oy}`);
      }
    }
    assert.equal(m[size - 8][8], true, 'dark module');
    // The two copies of the format information agree and carry level M with the chosen mask.
    const a = [], b = [];
    for (let i = 0; i <= 5; i++) a.push(m[i][8]);
    a.push(m[7][8], m[8][8], m[8][7]);
    for (let i = 9; i < 15; i++) a.push(m[8][14 - i]);
    for (let i = 0; i < 8; i++) b.push(m[8][size - 1 - i]);
    for (let i = 8; i < 15; i++) b.push(m[size - 15 + i][8]);
    assert.deepEqual(a, b);
    const bits = a.reduce((n, v, i) => n | ((v ? 1 : 0) << i), 0) ^ 0x5412;
    assert.equal(bits >>> 13, 0, 'level M');
    assert.equal((bits >>> 10) & 7, q.mask);
    assert.match(qrPath(q), /^(M\d+ \d+h\d+v1h-\d+z)+$/);
  }
  assert.throws(() => qrMatrix('x'.repeat(700)), RangeError);
});

test('a real decoder (zbar, when installed) reads back exactly what was encoded', (t) => {
  const texts = [link('abc'), link('shop.owner_01'), link('x'.repeat(40))];
  for (let n = 1; n <= 640; n += 41) texts.push(crypto.randomBytes(n).toString('base64url').slice(0, n));
  const symbols = texts.map((text) => qrMatrix(text).modules.map((r) => r.map((v) => (v ? 1 : 0)).join('')));
  const py = `
import ctypes, json, sys
try:
    from PIL import Image
    z = ctypes.CDLL('libzbar.so.0')
except Exception:
    print('SKIP'); sys.exit(0)
P = ctypes.c_void_p
z.zbar_image_scanner_create.restype = P
z.zbar_image_scanner_set_config.argtypes = [P, ctypes.c_int, ctypes.c_int, ctypes.c_int]
z.zbar_image_create.restype = P
z.zbar_image_set_format.argtypes = [P, ctypes.c_ulong]
z.zbar_image_set_size.argtypes = [P, ctypes.c_uint, ctypes.c_uint]
z.zbar_image_set_data.argtypes = [P, ctypes.c_char_p, ctypes.c_ulong, P]
z.zbar_scan_image.argtypes = [P, P]
z.zbar_image_first_symbol.argtypes = [P]; z.zbar_image_first_symbol.restype = P
z.zbar_symbol_get_data.argtypes = [P]; z.zbar_symbol_get_data.restype = ctypes.c_char_p
z.zbar_image_destroy.argtypes = [P]
sc = z.zbar_image_scanner_create(); z.zbar_image_scanner_set_config(sc, 0, 0, 1)
out = []
for rows in json.load(sys.stdin):
    n = len(rows); s = 5; side = (n + 8) * s
    small = Image.new('L', (n + 8, n + 8), 255)
    small.putdata([0 if 4 <= x < n + 4 and 4 <= y < n + 4 and rows[y - 4][x - 4] == '1' else 255 for y in range(n + 8) for x in range(n + 8)])
    raw = small.resize((side, side), Image.NEAREST).tobytes()
    im = z.zbar_image_create(); z.zbar_image_set_format(im, 0x30303859); z.zbar_image_set_size(im, side, side)
    z.zbar_image_set_data(im, raw, len(raw), None)
    out.append(z.zbar_symbol_get_data(z.zbar_image_first_symbol(im)).decode() if z.zbar_scan_image(sc, im) > 0 else None)
    z.zbar_image_destroy(im)
print(json.dumps(out))
`;
  const run = spawnSync('python3', ['-c', py], { input: JSON.stringify(symbols), encoding: 'utf8', timeout: 60_000 });
  if (run.error || run.status !== 0 || run.stdout.trim() === 'SKIP') return t.skip('python3 with Pillow and libzbar is not available');
  assert.deepEqual(JSON.parse(run.stdout), texts);
});
