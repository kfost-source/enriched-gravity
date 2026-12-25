// SPDX-License-Identifier: AGPL-3.0-or-later
// A pretend mail server on this computer, encrypted from the first byte. It keeps every command and every message.
import tls from 'node:tls';

export async function mailServer(t, { key, cert }, { ways = 'PLAIN LOGIN' } = {}) {
  const open = new Set();
  const s = {
    said: [], mail: [], ways,
    /** Can be replaced. @returns the answer to a command, null for none, or undefined for the usual one */
    answer: () => undefined,
    hangUp: () => { for (const c of open) c.destroy(); return null; },
    greet: '220-pretend.example.org\r\n220 ready',
  };
  const server = tls.createServer({ key, cert }, (c) => {
    open.add(c.on('error', () => {}));
    let text = '', data = null, waiting = 0;
    const say = (x) => { if (x !== null && !c.destroyed) c.write(`${x}\r\n`); };
    const take = (line) => {
      if (data !== null) {
        if (line !== '.') return data.push(line);
        s.mail.push(data);
        data = null;
        const own = s.answer('.');
        return say(own === undefined ? '250 taken' : own);
      }
      s.said.push(line);
      const own = s.answer(line);
      if (own !== undefined) return say(own);
      if (waiting) return say(--waiting ? '334 UGFzc3dvcmQ6' : '235 in');
      if (/^EHLO /.test(line)) return say(`250-pretend.example.org\r\n250-SIZE 1000000${s.ways ? `\r\n250-AUTH ${s.ways}` : ''}\r\n250 8BITMIME`);
      if (/^AUTH PLAIN /.test(line)) return say('235 in');
      if (line === 'AUTH LOGIN') return say(`334 ${(waiting = 2, 'VXNlcm5hbWU6')}`);
      if (/^(MAIL FROM|RCPT TO):/.test(line)) return say('250 fine');
      if (line === 'DATA') return say(`354 ${(data = [], 'go on')}`);
      if (line === 'QUIT') return c.end('221 bye\r\n');
      return say('500 what?');
    };
    c.setEncoding('utf8').on('data', (x) => {
      text += x;
      for (let i; (i = text.indexOf('\r\n')) >= 0;) {
        const line = text.slice(0, i);
        text = text.slice(i + 2);
        take(line);
      }
    });
    say(s.greet);
  });
  server.on('tlsClientError', () => {});
  t.after(() => { for (const c of open) c.destroy(); server.close(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  s.port = server.address().port;
  return s;
}
/** A message as its reader sees it. */
export function readMail(lines) {
  const i = lines.indexOf('');
  return { head: lines.slice(0, i), text: Buffer.from(lines.slice(i + 1).join(''), 'base64').toString('utf8') };
}
