// SPDX-License-Identifier: AGPL-3.0-or-later
// Rebuilds an uploaded JPEG from the parts needed to draw it, and nothing else. Location,
// camera details, comments, embedded previews and anything appended to the file are left out.
// The picture data itself is copied, never decoded: that is left to the browser's own decoder.

export class BadImage extends Error {}
const refuse = (why) => {
  throw new BadImage(why);
};

const JFIF = Buffer.from([0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
const SIZE = new Set([0xc0, 0xc1, 0xc2]); // baseline, extended and progressive: all that browsers draw
const MAX_SCANS = 20; // a normal progressive photo has about 10

/** Quantisation, Huffman and restart tables must be exactly as long as what they declare. */
const TABLES = {
  0xdb: (t) => {
    let i = 2;
    while (i < t.length) i += t[i] >> 4 ? 129 : 65;
    return i === t.length;
  },
  0xc4: (t) => {
    let i = 2;
    while (i + 17 <= t.length) i += 17 + t.subarray(i + 1, i + 17).reduce((a, b) => a + b, 0);
    return i === t.length;
  },
  0xdd: (t) => t.length === 4,
};

/** @returns {{data: Buffer, width: number, height: number}} */
export function cleanJpeg(buf, maxSide) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) refuse('That is not a JPEG photo.');
  const parts = [buf.subarray(0, 2), JFIF];
  let at = 2, scans = 0, size = null;
  for (;;) {
    if (buf[at] !== 0xff) refuse('That photo is damaged.');
    while (buf[at] === 0xff) at += 1; // a marker may be padded with extra FF bytes
    const marker = buf[at];
    at += 1;
    if (marker === 0xd9) break;
    if (at + 2 > buf.length) refuse('That photo is incomplete.');
    const end = at + buf.readUInt16BE(at);
    if (end < at + 2 || end > buf.length) refuse('That photo is incomplete.');
    const segment = buf.subarray(at, end);
    at = end;

    // Application data (Exif with the location, XMP, colour profiles, previews) and comments.
    if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) continue;

    if (SIZE.has(marker)) {
      if (size || segment.length < 8) refuse('That photo is damaged.');
      size = { height: segment.readUInt16BE(3), width: segment.readUInt16BE(5) };
      if (segment[2] !== 8 || ![1, 3].includes(segment[7]) || segment.length !== 8 + 3 * segment[7]) refuse('That kind of JPEG is not supported.');
      if (!size.width || !size.height || size.width > maxSide || size.height > maxSide) refuse(`Photos can be up to ${maxSide} pixels on each side.`);
    } else if (marker === 0xda) {
      if (!size || ++scans > MAX_SCANS || segment.length !== 6 + 2 * segment[2]) refuse('That photo is damaged.');
    } else if (!TABLES[marker]) refuse('That kind of JPEG is not supported.');
    else if (!TABLES[marker](segment)) refuse('That photo is damaged.');
    parts.push(Buffer.from([0xff, marker]), segment);

    if (marker === 0xda) {
      // Compressed data runs to the next real marker: FF00 is an escaped FF, FFD0-FFD7 are restarts.
      const from = at;
      for (;;) {
        at = buf.indexOf(0xff, at);
        if (at < 0 || at + 1 >= buf.length) refuse('That photo is incomplete.');
        if (buf[at + 1] === 0 || (buf[at + 1] >= 0xd0 && buf[at + 1] <= 0xd7)) at += 2;
        else break;
      }
      parts.push(buf.subarray(from, at));
    }
  }
  if (!scans) refuse('That photo is incomplete.');
  parts.push(Buffer.from([0xff, 0xd9]));
  return { data: Buffer.concat(parts), ...size };
}
