// SPDX-License-Identifier: AGPL-3.0-or-later
// Photos of a batch. Files live in data/photos under names the hub makes up; the database holds
// the rest. An upload is untrusted: it is rebuilt by jpeg.js before anything is saved.
import fs from 'node:fs';
import path from 'node:path';
import { cfg } from './config.js';
import { db, audit } from './store.js';
import * as S from './security.js';
import { HttpError } from './security.js';
import { cleanJpeg, BadImage } from './jpeg.js';
import { syncDir } from './older-copy.js';

const DIR = path.join(cfg.dataDir, 'photos');
const MAX_PHOTOS = 1000; // per project
const FULL = { bytes: 4 * 1024 * 1024, side: 4096 };
const THUMB = { bytes: 256 * 1024, side: 640 };
const KEEP_FREE = 500 * 1024 * 1024; // a full disk would stop the whole hub, not just photos
function fileOf(id, thumb) {
  if (!/^ph_[A-Za-z0-9_-]{1,60}$/.test(id)) throw new Error('That is not the name of a photo.'); // never a path, whatever the database says
  return path.join(DIR, `${id}${thumb ? '.thumb' : ''}.jpg`);
}

const q = {
  batch: db.prepare('SELECT id, started FROM batches WHERE project = ? AND id = ?'),
  list: db.prepare('SELECT id, ts, note, width, height FROM photos WHERE batch = ? ORDER BY ts, id'),
  one: db.prepare('SELECT * FROM photos WHERE project = ? AND id = ?'),
  count: db.prepare('SELECT COUNT(*) AS n FROM photos WHERE project = ?'),
  insert: db.prepare('INSERT INTO photos (id, project, batch, ts, note, width, height, bytes) VALUES (:id, :project, :batch, :ts, :note, :width, :height, :bytes)'),
  update: db.prepare('UPDATE photos SET ts = ?, note = ? WHERE id = ?'),
  remove: db.prepare('DELETE FROM photos WHERE id = ?'),
  trash: db.prepare('SELECT id FROM photo_trash LIMIT 1000'),
  untrash: db.prepare('DELETE FROM photo_trash WHERE id = ?'),
};
export const photosOf = (batch) => q.list.all(batch);

/**
 * Deleting a photo, its batch or its project makes the database note the file names (a trigger),
 * so files are removed even if the hub stops half way. Files the database does not know are left
 * alone: after restoring an older backup they may be photos taken since.
 */
export function emptyTrash() {
  for (const { id } of q.trash.all()) {
    try {
      for (const thumb of [false, true]) fs.rmSync(fileOf(id, thumb), { force: true });
      q.untrash.run(id);
    } catch {
      /* the file is in use: try again in a minute */
    }
  }
}
emptyTrash();
setInterval(emptyTrash, 60_000).unref();

function decode(v, limit, what) {
  if (typeof v !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(v)) throw new HttpError(400, 'bad_photo', `The ${what} is missing or damaged.`);
  const buf = Buffer.from(v, 'base64');
  if (buf.length > limit.bytes) throw new HttpError(413, 'photo_too_large', `The ${what} is too large.`);
  try {
    return cleanJpeg(buf, limit.side);
  } catch (e) {
    if (e instanceof BadImage) throw new HttpError(400, 'bad_photo', e.message);
    throw e;
  }
}

function taken(v, fallback) {
  if (v === undefined) return fallback;
  if (!Number.isInteger(v) || v < Date.UTC(2000, 0, 1)) throw new HttpError(400, 'bad_date', 'Enter a date from 2000 or later. The clock of the camera may have been wrong.');
  if (v > S.now() + 5 * 60_000) throw new HttpError(400, 'bad_date', 'That is in the future by the clock of your hub. If the date looks right, check the date and time on the hub.');
  return Math.min(v, S.now());
}

export function registerPhotos(route) {
  const photoOf = (ctx) => {
    const p = q.one.get(ctx.params.id, ctx.params.photo);
    if (!p) throw new HttpError(404, 'not_found');
    return p;
  };

  // The browser shrinks and converts the picture first; base64 in JSON keeps every upload behind
  // the same content-type, origin and CSRF checks as any other write.
  route('POST', '/api/projects/:id/batches/:batch/photos', { auth: 'session', limit: 6 * 1024 * 1024 }, async (ctx) => {
    const project = ctx.params.id;
    const batch = q.batch.get(project, ctx.params.batch);
    if (!batch) throw new HttpError(404, 'not_found');
    if (!S.rateLimit('photos', 60, 60_000)) throw new HttpError(429, 'rate_limited', 'Too many photos at once. Wait a minute.');
    const ts = taken(ctx.body.ts, S.now());
    const full = decode(ctx.body.image, FULL, 'photo'), thumb = decode(ctx.body.thumb, THUMB, 'small preview');
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    const disk = await fs.promises.statfs(DIR);
    if (disk.bavail * disk.bsize < KEEP_FREE) throw new HttpError(507, 'disk_full', 'The hub is almost out of disk space, so the photo was not saved.');

    const id = `ph_${S.rid(12)}`;
    try {
      await fs.promises.writeFile(fileOf(id), full.data, { mode: 0o600, flag: 'wx', flush: true });
      await fs.promises.writeFile(fileOf(id, true), thumb.data, { mode: 0o600, flag: 'wx', flush: true });
      syncDir(DIR);
      // Checked here, after the last wait, so uploads at the same moment cannot pass it together.
      if (q.count.get(project).n >= MAX_PHOTOS) throw new HttpError(400, 'too_many_photos', `A project holds up to ${MAX_PHOTOS} photos. Delete some first.`);
      if (!q.batch.get(project, batch.id)) throw new HttpError(404, 'not_found', 'That batch was deleted in the meantime.');
      q.insert.run({ id, project, batch: batch.id, ts, note: S.cleanText(ctx.body.note, 500, ''), width: full.width, height: full.height, bytes: full.data.length + thumb.data.length });
    } catch (e) {
      for (const t of [false, true]) await fs.promises.rm(fileOf(id, t), { force: true }).catch(() => {});
      throw e;
    }
    return { photo: photosOf(batch.id).find((p) => p.id === id) };
  });

  const send = (thumb) => async (ctx) => {
    const p = photoOf(ctx);
    // The browser may keep a copy, but has to ask the hub, signed in, each time it wants to use it.
    const headers = { 'Cache-Control': 'private, no-cache', ETag: `"${p.id}"` };
    if (ctx.req.headers['if-none-match'] === headers.ETag) {
      ctx.res.writeHead(304, headers);
      return ctx.res.end();
    }
    let data;
    try {
      data = await fs.promises.readFile(fileOf(p.id, thumb));
    } catch {
      throw new HttpError(404, 'photo_missing', 'The file of this photo is missing from data/photos.');
    }
    ctx.res.writeHead(200, { ...headers, 'Content-Type': 'image/jpeg', 'Content-Length': data.length, 'Content-Disposition': `inline; filename="${p.id}.jpg"` });
    ctx.res.end(data);
  };
  route('GET', '/api/projects/:id/photos/:photo', { auth: 'session' }, send(false));
  route('GET', '/api/projects/:id/photos/:photo/thumb', { auth: 'session' }, send(true));

  route('PATCH', '/api/projects/:id/photos/:photo', { auth: 'session' }, (ctx) => {
    const p = photoOf(ctx);
    q.update.run(taken(ctx.body.ts, p.ts), ctx.body.note === undefined ? p.note : S.cleanText(ctx.body.note, 500, ''), p.id);
    return { photo: photosOf(p.batch).find((x) => x.id === p.id) };
  });

  route('DELETE', '/api/projects/:id/photos/:photo', { auth: 'session', emptyOk: true }, (ctx) => {
    const p = photoOf(ctx);
    q.remove.run(p.id);
    emptyTrash();
    audit('owner', 'photo_deleted', p.id, ctx.ip);
    return { ok: true };
  });
}
