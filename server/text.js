// SPDX-License-Identifier: AGPL-3.0-or-later
// Without config.js, so that programs beside the hub can use it.
/** Printable, bounded, markup-free text for names and labels. */
export function cleanText(v, max, fallback = '') {
  if (typeof v !== 'string') return fallback;
  // Control characters, and hidden ones that turn text around or take no space: they could make a name read as another.
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/[\u0000-\u0008\u000b-\u001f\u007f\u061c\u200b\u200e\u200f\ufeff\u202a-\u202e\u2066-\u2069]/g, '').trim();
  return s ? s.slice(0, max) : fallback;
}
