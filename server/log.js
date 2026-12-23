// SPDX-License-Identifier: AGPL-3.0-or-later
// The hub's log: to the terminal, or wherever a service manager sends it. Plain sentences by
// default; with EG_LOG=json one JSON object per line, for programs that collect logs.
//
//   log.info('restored', 'A backup was restored.', { folder })
//   log.error('request_failed', 'A request failed.', { error })
//
// Never pass a secret, or a whole request or body. As a second line of defence, anything shaped
// like one of the hub's own secrets is blanked, wherever it turns up. What a person makes up, such
// as a password or a passphrase, has no shape: it must not get here at all.
const json = process.env.EG_LOG === 'json';

const SECRETS = [
  /eg(at|rt)?_[A-Za-z0-9_-]{43,}/g, // access and renewal tokens, whatever comes before them
  /(?<![A-Za-z0-9])eg[a-z]{0,2}_[A-Za-z0-9_-]{20,}/g, // and pieces of one (not folders such as veg_...)
  /(?<=\bBearer\s{1,8})[^\s"',]+/gi,
  /(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/gi, // master key, hashes
  /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, // cookies, controller keys
  /(?<![A-Z0-9-])[A-Z0-9]{5}(-[A-Z0-9]{5}){3}(?![A-Z0-9-])/gi, // setup token
  /(?<![a-z0-9\\/-])[a-z0-9]{4}(-[a-z0-9]{4}){2}(?![a-z0-9\\/-])/g, // recovery codes (not folder names)
  /(?<![A-Z0-9])[A-Z2-7]{32}(?![A-Z0-9])/g, // authenticator secret
];
/** Blank secrets, and control characters that could fake a line or steer a terminal. */
export function clean(value) {
  let s = String(value).slice(0, 16_000); // a very long text must not hold up the hub
  for (const rx of SECRETS) s = s.replace(rx, '[hidden]');
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').slice(0, 8000);
}
/** What went wrong and where. Other properties of an error are left out: they can hold data. */
const describe = (e) => clean(e instanceof Error ? e.stack || e.message : e);

// Whoever reads the log may go away. That must not stop the hub.
for (const s of [process.stdout, process.stderr]) s.on('error', () => {});

function write(level, event, message, { error, ...fields } = {}) {
  const out = level === 'info' ? process.stdout : process.stderr;
  const shown = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined).map(([k, v]) => [k, typeof v === 'number' || typeof v === 'boolean' ? v : clean(v)]));
  if (json) {
    out.write(`${JSON.stringify({ time: new Date().toISOString(), level, event, message: clean(message), ...shown, ...(error === undefined ? {} : { error: describe(error) }) })}\n`);
    return;
  }
  const extra = Object.entries(shown).map(([k, v]) => ` ${k}=${String(v).replaceAll('\n', ' ')}`).join('');
  // Further lines are indented, so that nothing in a message can pass for a message of its own.
  const text = `${clean(message)}${extra ? ` (${extra.trim()})` : ''}${error === undefined ? '' : `\n${describe(error)}`}`;
  out.write(`[enriched-gravity] ${text.replaceAll('\n', '\n    ')}\n`);
}
export const log = {
  json,
  info: (event, message, fields) => write('info', event, message, fields),
  warn: (event, message, fields) => write('warn', event, message, fields),
  error: (event, message, fields) => write('error', event, message, fields),
};
