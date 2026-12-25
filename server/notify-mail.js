// SPDX-License-Identifier: AGPL-3.0-or-later
// Sends one message as an e-mail, through the owner's own mailbox: SMTP on port 465, encrypted from the first byte. The
// server is looked up, checked and reached like any other place, see notify-send.js.
import tls from 'node:tls';
import { NotSent, reach } from './notify-send.js';

export const PORT = 465;
const WAIT = 30_000; // for everything together: a mail server may take its time to greet
const AFTER = 60_000; // for its answer to the message itself, which it may look through first
const MOST = 64 * 1024; // of what the server says
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const HOST = new RegExp(`^(?=.{1,253}$)(?:${LABEL}\\.)+(?=[A-Za-z])${LABEL}$`); // a name, as an address in numbers has no certificate
/** One plain address. Nothing in it can end a line, a command or a header, or name a second one. */
export const isAddress = (v) => typeof v === 'string' && v.length <= 254 && /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[^@]+$/.test(v) && v.indexOf('@') <= 64 && HOST.test(v.slice(v.indexOf('@') + 1));
export const isHost = (v) => typeof v === 'string' && HOST.test(v) && URL.canParse(urlOf(v));
export const isLogin = (v) => typeof v === 'string' && /^[\x21-\x7e]{1,254}$/.test(v);
export const isPassword = (v) => typeof v === 'string' && /^[^\p{Cc}]{1,300}$/u.test(v);
/** So that find() checks it like an address on the web. */
export const urlOf = (host) => `https://${host.toLowerCase()}:${PORT}/`;

const base64 = (text) => Buffer.from(text, 'utf8').toString('base64');
/** @param m { from, to, subject, text, id, urgent } The subject is plain ASCII from here, never a name */
export function compose({ from, to, subject, text, id, urgent = false }, date = new Date()) {
  if (![from, to].every(isAddress) || !/^[\x20-\x7e]{1,70}$/.test(subject) || !/^[\w-]{1,64}$/.test(id)) throw new Error('This is no message.');
  return [
    `From: Enriched Gravity <${from}>`, `To: <${to}>`, `Subject: ${subject}`, `Date: ${date.toUTCString().replace('GMT', '+0000')}`, `Message-ID: <eg-${id}@${from.split('@')[1]}>`,
    ...(urgent ? ['Importance: high'] : []), 'Auto-Submitted: auto-generated', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64',
    '', ...base64(`${text}\n`.replace(/\r?\n/g, '\r\n')).match(/.{1,76}/g), '', // in this form no line is long, or begins with a dot
  ].join('\r\n');
}

/** What the server says, one answer after another. @param odd makes the error for what no mail server says @returns next(): { code, lines } */
function answers(socket, odd) {
  let text = '', size = 0, lines = [], end = null;
  const ready = [], waiting = [];
  const fail = (e) => {
    end ??= e;
    for (const w of waiting.splice(0)) w.reject(end);
  };
  socket.on('data', (chunk) => {
    size += chunk.length;
    if (size > MOST) return fail(odd());
    text += chunk.toString('latin1');
    for (let i; !end && (i = text.indexOf('\n')) >= 0; text = text.slice(i + 1)) {
      const m = /^(\d{3})(?:([ -])(.*))?$/.exec(text.slice(0, i).replace(/\r$/, ''));
      if (!m || (lines.length && m[1] !== lines[0].code)) return fail(odd());
      lines.push({ code: m[1], text: m[3] ?? '' });
      if (m[2] === '-') continue;
      const answer = { code: Number(m[1]), lines: lines.map((x) => x.text) };
      lines = [];
      if (waiting.length) waiting.shift().resolve(answer);
      else ready.push(answer);
    }
    return undefined;
  });
  socket.on('error', fail);
  socket.on('close', () => fail(new Error('closed')));
  return () => new Promise((resolve, reject) => {
    if (ready.length) resolve(ready.shift());
    else if (end) reject(end);
    else waiting.push({ resolve, reject });
  });
}

/**
 * @param to { host, lan, login, password, still, begins }, the last two as for post()
 * @param m for compose(). Resolves once the server has taken it, and throws NotSent otherwise
 */
export function mail({ host, lan, login, password, still, begins }, m) {
  const text = compose(m);
  let isSent = false;
  return reach({ url: new URL(urlOf(host)), lan, still, begins, wait: WAIT, after: AFTER }, async ({ lookup, opened, ready, answered, sent }) => {
    const socket = opened(tls.connect({ host, port: PORT, servername: host, lookup, rejectUnauthorized: true, minVersion: 'TLSv1.2' }));
    const next = answers(socket, () => new NotSent(isSent ? 'unanswered' : 'refused'));
    await ready(socket, 'secureConnect');
    /** @param good the answers with which it goes on @param why it failed if the server says no for good. An answer from 400 to 499 is only a no for now */
    const say = async (line, good, why = 'refused') => {
      if (line !== null) socket.write(`${line}\r\n`);
      const answer = await next();
      if (!good.includes(answer.code)) throw new NotSent(answer.code >= 400 && answer.code < 500 ? 'later' : why);
      return answer;
    };
    /** After too many wrong passwords, some servers say "later" or just hang up. */
    const signIn = (line, good) => say(line, good, 'login').catch((e) => { throw e.code === 'login' ? e : new NotSent('login-later'); });
    await say(null, [220]);
    answered();
    const { lines } = await say('EHLO [127.0.0.1]', [250]); // the name of this computer is nobody's business
    const ways = lines.find((x) => /^AUTH[ =]/i.test(x))?.toUpperCase().split(/[ =]/) ?? [];
    if (ways.includes('PLAIN')) {
      const both = base64(`\0${login}\0${password}`);
      if ((await signIn(`AUTH PLAIN ${both}`, [235, 334])).code === 334) await signIn(both, [235]); // some want it in a line of its own
    } else if (ways.includes('LOGIN')) {
      await signIn('AUTH LOGIN', [334]);
      await signIn(base64(login), [334]);
      await signIn(base64(password), [235]);
    } else throw new NotSent('noway'); // it did not ask for a password, so it gets none
    await say(`MAIL FROM:<${m.from}>`, [250], 'sender');
    await say(`RCPT TO:<${m.to}>`, [250, 251], 'recipient');
    await say('DATA', [354]);
    if (!still()) throw new NotSent('off');
    isSent = true;
    sent(); // from here on, it can have arrived
    await say(`${text}.`, [250]);
    socket.write('QUIT\r\n'); // whoever does not hear the answer to that misses nothing
  });
}
