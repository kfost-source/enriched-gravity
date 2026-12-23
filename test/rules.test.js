// SPDX-License-Identifier: AGPL-3.0-or-later
// The small rules everything else stands on: codes, encryption, passwords, design checks.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { tempDir, removeDir } from './support/hub.js';

const dataDir = tempDir();
for (const k of Object.keys(process.env)) if (k.startsWith('EG_')) delete process.env[k];
Object.assign(process.env, { EG_DATA_DIR: dataDir, EG_SCRYPT_N: '16384' });
after(() => removeDir(dataDir));
const S = await import('../server/security.js');
const { validateSettings } = await import('../server/projects.js');
const { validateScene, validateChannels, validateGuide, unboundKeys, Invalid } = await import('../server/schema.js');
const { starterFor, TIERS } = await import('../server/templates.js');

test('authenticator codes match the published examples (RFC 6238)', () => {
  const secret = Buffer.from('12345678901234567890');
  const examples = { 59: '287082', 1111111109: '081804', 1111111111: '050471', 1234567890: '005924', 2000000000: '279037', 20000000000: '353130' };
  for (const [seconds, code] of Object.entries(examples)) assert.equal(S.totpAt(secret, Math.floor(seconds / 30)), code);
});

test('base32 matches the published examples (RFC 4648) and reads back', () => {
  for (const [text, b32] of [['f', 'MY'], ['fo', 'MZXQ'], ['foo', 'MZXW6'], ['foob', 'MZXW6YQ'], ['fooba', 'MZXW6YTB'], ['foobar', 'MZXW6YTBOI']]) {
    assert.equal(S.b32encode(Buffer.from(text)), b32);
    assert.equal(S.b32decode(`${b32.toLowerCase()}==`).toString(), text);
  }
  const random = crypto.randomBytes(20);
  assert.deepEqual(S.b32decode(S.b32encode(random)), random);
  assert.throws(() => S.b32decode('0189'));
});

test('sealed secrets open only unaltered and for their own purpose', () => {
  const sealed = S.seal('a secret', 'node:1');
  assert.equal(S.unseal(sealed, 'node:1'), 'a secret');
  assert.notEqual(S.seal('a secret', 'node:1'), sealed, 'never the same twice');
  assert.throws(() => S.unseal(sealed, 'node:2'));
  const bytes = Buffer.from(sealed, 'base64url');
  for (const i of [0, 12, bytes.length - 1]) {
    const altered = Buffer.from(bytes);
    altered[i] ^= 1;
    assert.throws(() => S.unseal(altered.toString('base64url'), 'node:1'));
  }
});

test('passwords: stored as a salted slow hash, weak ones refused', async () => {
  const [a, b] = [await S.hashPassword('correct horse battery'), await S.hashPassword('correct horse battery')];
  assert.notEqual(a, b);
  assert.equal(await S.verifyPassword('correct horse battery', a), true);
  assert.equal(await S.verifyPassword('correct horse batterz', a), false);
  assert.equal(await S.verifyPassword('anything', 'plain$anything'), false);
  for (const weak of ['short', 'aaaaaaaaaaaaaaaa', 'Password-2026!!', 'my grower farm 1', 'x1y2z3'.repeat(50), 123456789012, null]) assert.ok(S.passwordProblem(weak, 'grower'), String(weak));
  assert.equal(S.passwordProblem('correct horse battery', 'grower'), null);
});

test('limits count per name and start again after their window', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const hits = (key, n) => Array.from({ length: n }, () => S.rateLimit(key, 3, 1000));
  assert.deepEqual(hits('a', 4), [true, true, true, false]);
  assert.deepEqual(hits('b', 1), [true]);
  t.mock.timers.tick(1000);
  assert.deepEqual(hits('a', 1), [true]);
});

test('every starter project is valid and complete', () => {
  assert.equal(TIERS.length, 7);
  for (let tier = 1; tier <= 6; tier++) {
    const s = starterFor(tier);
    const [scene, channels, guide] = [validateScene(s.scene), validateChannels(s.channels), validateGuide(s.guide)];
    assert.deepEqual(unboundKeys(scene, channels), [], `tier ${tier}`);
    assert.ok(guide.steps.some((x) => x.kind === 'safety'), `tier ${tier} has a safety step`);
  }
});

const box = { id: 'a', type: 'box', position: [0, 0, 0], size: [1, 1, 1] };
const refused = (fn, where) => assert.throws(fn, (e) => e instanceof Invalid && where.test(e.message));
const scene = (o) => () => validateScene({ objects: [{ ...box, ...o }] });

test('a design is checked field by field', () => {
  refused(scene({ html: '<b>' }), /unknown field/);
  refused(() => validateScene(JSON.parse('{"__proto__":{"x":1}}')), /unknown field/);
  refused(() => validateScene(JSON.parse('{"objects":[{"id":"a","type":"box","position":[0,0,0],"size":[1,1,1],"constructor":1}]}')), /unknown field/);
  refused(scene({ type: 'toString' }), /type/);
  refused(scene({ id: 'Upper' }), /id/);
  refused(scene({ color: 'red' }), /color/);
  refused(scene({ position: [0, 0] }), /position/);
  refused(scene({ position: [0, 0, NaN] }), /position/);
  refused(scene({ position: [0, 0, '1'] }), /position/);
  refused(scene({ size: [0, 1, 1] }), /size/);
  refused(scene({ label: 'x'.repeat(61) }), /label/);
  refused(scene({ bind: { level: 'Not A Key' } }), /bind/);
  refused(() => validateScene({ objects: [box, box] }), /used twice/);
  refused(() => validateScene({ objects: Array.from({ length: 301 }, (_, i) => ({ ...box, id: `o${i}` })) }), /at most 300/);
  assert.equal(validateScene({ objects: [{ ...box, label: 'a\u0000b\u001b' }] }).objects[0].label, 'ab', 'control characters are dropped');
});

test('channels: limits must make sense and references must exist', () => {
  const ch = (o) => () => validateChannels([{ key: 'a', kind: 'sensor', ...o }]);
  refused(ch({ min: 5, max: 5 }), /greater than min/);
  refused(ch({ key: '__proto__' }), /key/);
  refused(ch({ min: -Infinity }), /finite/);
  refused(ch({ kind: 'actuator', min: 0, max: 10, initial: 11 }), /initial/);
  refused(ch({ kind: 'actuator', sim: { model: 'constant', value: 1 } }), /sim/);
  refused(ch({ sim: { model: 'follow', source: 'missing' } }), /no channel called/);
  refused(ch({ sim: { model: 'eval', code: '1' } }), /model/);
  refused(ch({ sim: { model: 'constant', value: 1, code: '1' } }), /unknown field/);
  refused(() => validateChannels([{ key: 'a', kind: 'sensor' }, { key: 'a', kind: 'sensor' }]), /used twice/);
  const [onOff] = validateChannels([{ key: 'a', kind: 'actuator', type: 'boolean', min: -5, max: 500 }]);
  assert.deepEqual([onOff.min, onOff.max], [0, 1], 'on/off stays on/off');
});

test('growing something is optional: new projects start without it, and saved choices stay', () => {
  assert.equal(validateSettings({}).growMethod, 'none');
  const saved = validateSettings({ growMethod: 'nft', crops: 'Basil' });
  assert.deepEqual([saved.growMethod, saved.crops], ['nft', 'Basil']);
  const later = validateSettings({ budget: 50 }, saved);
  assert.deepEqual([later.growMethod, later.crops], ['nft', 'Basil'], 'another change leaves them alone');
  assert.equal(validateSettings({ growMethod: 'soil' }).growMethod, 'soil');
});
