// SPDX-License-Identifier: AGPL-3.0-or-later
// Builds the data folder of an Enriched Gravity 0.1.0 installation from made-up data.
// Everything here is frozen: tables, document shapes and secret formats are written out as
// 0.1.0 had them and must NOT follow later changes in server/, or the test proves nothing.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const PASSWORD = 'made-up test password 42';
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const rid = (n) => crypto.randomBytes(n).toString('base64url');

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function totp(secretB32, counter = Math.floor(Date.now() / 30_000)) {
  const bits = [...secretB32].map((ch) => B32.indexOf(ch).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac('sha1', key).update(msg).digest();
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1e6).padStart(6, '0');
}

function seal(masterKey, text, label) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', masterKey, iv);
  c.setAAD(Buffer.from(label));
  const ct = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64url');
}

export function createV010(dir) {
  const now = Date.now();
  const masterKey = crypto.randomBytes(32);
  fs.writeFileSync(path.join(dir, 'master.key'), masterKey.toString('hex') + '\n', { mode: 0o600 });

  const username = 'test-grower';
  const totpSecret = Array.from({ length: 32 }, () => B32[crypto.randomInt(32)]).join('');
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(PASSWORD, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const owner = {
    username,
    pwHash: `scrypt$16384$8$1$${salt.toString('base64url')}$${hash.toString('base64url')}`,
    totp: seal(masterKey, totpSecret, 'totp'),
    totpLast: 1,
    recovery: [sha256('madeupcodeaa'), sha256('madeupcodebb')],
    created: now - 40 * 86_400_000,
  };
  const cookies = { eg_d: rid(32), eg_s: rid(32) };
  const device = { id: rid(9), name: 'Test laptop', status: 'trusted', created: owner.created, approvalCode: null, expires: null, tokenHash: sha256(cookies.eg_d), lastSeen: now, ip: '127.0.0.1', ua: 'test' };
  const session = { id: rid(6), hash: sha256(cookies.eg_s), deviceId: device.id, csrf: rid(24), created: now - 3_600_000, lastSeen: now - 60_000, saved: now - 60_000, sudoUntil: 0, ip: '127.0.0.1' };

  const project = {
    id: `p_${rid(9)}`,
    name: 'Simulated basil rack',
    description: 'Made-up project for the upgrade test',
    tier: 2,
    settings: {
      environment: 'indoor', growMethod: 'dwc', power: 'grid', water: 'mains', controller: 'esp32', connectivity: 'wifi',
      viz: '3d', vizDetail: 'standard', dashboard: 'standard', automation: 'assisted', units: 'imperial', skill: 'beginner',
      repair: { offTheShelf: true, noCloudLockIn: true, printableParts: false, documentedBom: true },
      safety: { manualOverride: true, failSafe: true, leakDetection: true, lowVoltageOnly: true },
      budget: 250, retentionDays: 90, currency: 'USD', crops: 'Basil', footprint: '', climate: '',
    },
    brief: 'Grow basil without babysitting it.',
    created: now - 30 * 86_400_000,
    updated: now - 86_400_000,
    revision: 7,
    designedBy: 'owner',
    sim: { enabled: false },
    aiControl: false,
    scene: { title: 'Rack', notes: '', view: '3d', objects: [{ id: 'tank', type: 'tank', label: 'Nutrient tank', position: [0, 0, 0], size: [0.6, 0.4, 0.4], bind: { level: 'tank_level' } }], links: [] },
    channels: [{ key: 'tank_level', label: 'Tank level', group: 'Water', kind: 'sensor', type: 'number', unit: '%', min: 0, max: 100, precision: 0, step: 1, widget: 'level', warnLow: 20 }],
    guide: { title: 'Build it', summary: '', steps: [{ id: 'plan', title: 'Plan', kind: 'plan', body: 'Pick a spot.', done: true }] },
  };
  const node = { id: `n_${rid(9)}`, key: rid(32) };
  const nodeDoc = { id: node.id, projectId: project.id, name: 'Rack controller', key: seal(masterKey, node.key, `node:${node.id}`), created: now - 20 * 86_400_000, lastSeen: now - 60_000, channels: ['tank_level'], saved: now - 60_000 };
  const points = Array.from({ length: 200 }, (_, i) => [now - (200 - i) * 60_000, 60 + Math.round(Math.sin(i / 20) * 100) / 10]);

  // Written the way 0.1.0 did, then copied while still open: like a computer that was simply
  // switched off, the newest data is only in the -wal file.
  const live = path.join(dir, 'live');
  fs.mkdirSync(live);
  const name = 'enriched-gravity.db';
  const db = new DatabaseSync(path.join(live, name));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS docs (col TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (col, id));
    CREATE TABLE IF NOT EXISTS samples (project TEXT NOT NULL, channel TEXT NOT NULL, ts INTEGER NOT NULL, value REAL NOT NULL);
    CREATE INDEX IF NOT EXISTS samples_idx ON samples (project, channel, ts);
    CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL, ip TEXT NOT NULL);
  `);
  const put = db.prepare('INSERT INTO docs (col, id, data) VALUES (?, ?, ?)');
  const docs = [['meta', 'owner', owner], ['devices', device.id, device], ['sessions', session.hash, session], ['projects', project.id, project], ['nodes', node.id, nodeDoc]];
  for (const [col, id, doc] of docs) put.run(col, id, JSON.stringify(doc));
  const sample = db.prepare('INSERT INTO samples (project, channel, ts, value) VALUES (?, ?, ?, ?)');
  for (const [ts, value] of points) sample.run(project.id, 'tank_level', ts, value);
  db.prepare('INSERT INTO audit (ts, actor, action, detail, ip) VALUES (?, ?, ?, ?, ?)').run(owner.created, 'owner', 'setup_complete', 'made up', '127.0.0.1');
  for (const suffix of ['', '-wal']) fs.copyFileSync(path.join(live, name + suffix), path.join(dir, name + suffix));
  db.close();
  fs.rmSync(live, { recursive: true, force: true });

  return { username, totpSecret, cookies, project, node, points };
}
