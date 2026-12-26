// SPDX-License-Identifier: AGPL-3.0-or-later
// The programs for the computer at the equipment, as one download from the hub, so that nobody needs git there.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { cfg } from './config.js';
import { HARDWARE_FILES } from './hardware-list.js';
import { HttpError } from './security.js';

/** A zip file of [name, Buffer]. Every entry has the same fixed date, so the same files give the same zip. */
export function zip(files) {
  const parts = [], index = [];
  let at = 0;
  for (const [name, data] of files) {
    const title = Buffer.from(name, 'utf8'), body = zlib.deflateRawSync(data), head = Buffer.alloc(30), entry = Buffer.alloc(46);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4); // needs version 2.0
    head.writeUInt16LE(0x0800, 6); // names are UTF-8
    head.writeUInt16LE(8, 8); // deflate
    head.writeUInt16LE(0x21, 12); // 1 January 1980
    head.writeUInt32LE(zlib.crc32(data), 14);
    head.writeUInt32LE(body.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(title.length, 26);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    head.copy(entry, 6, 4, 28); // the same facts again
    entry.writeUInt32LE(at, 42);
    parts.push(head, title, body);
    index.push(entry, title);
    at += head.length + title.length + body.length;
  }
  const list = Buffer.concat(index), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, list, end]);
}

/** @param homeAuthority gives the certificate of the address for the home network, or null */
export function registerHardwareFiles(route, homeAuthority) {
  route('GET', '/api/hardware.zip', { auth: 'session' }, async (ctx) => {
    let files;
    try {
      files = await Promise.all(HARDWARE_FILES.map(async (f) => [`enriched-gravity/hardware/${f}`, await fs.promises.readFile(path.join(cfg.root, 'hardware', f))]));
    } catch {
      throw new HttpError(404, 'not_found', 'The hardware folder of this hub is not complete. Get it from the project’s page instead.');
    }
    // With it these programs, and nothing else on their computer, know the hub at its address in the home network.
    const authority = homeAuthority();
    if (authority) files.push(['enriched-gravity/hardware/hub-certificate.pem', Buffer.from(authority)]);
    const body = zip(files);
    ctx.res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': body.length, 'Content-Disposition': `attachment; filename="enriched-gravity-hardware-${cfg.version}.zip"`, 'Cache-Control': 'no-store' });
    ctx.res.end(body);
  });
}
