// SPDX-License-Identifier: AGPL-3.0-or-later
// Where the owner's own mailbox sends mail from. Only providers whose own help pages name this server with port 465 and TLS
// (looked up in December 2026). iCloud and Proton only name port 587, which begins without encryption, so they are not here.
// Neither is GMX: it switches the access of other programs off by itself when nobody reads mail that way.
export const PROVIDERS = [
  { id: 'gmail', name: 'Gmail', host: 'smtp.gmail.com', password: 'App password', help: 'https://support.google.com/accounts/answer/185833', hint: 'Google needs 2-Step Verification for it, and does not offer it to every account.' },
  { id: 'fastmail', name: 'Fastmail', host: 'smtp.fastmail.com', password: 'App password', help: 'https://www.fastmail.com/help/articles/1500000278342/', hint: 'Your usual password does not work here.' },
  { id: 'yahoo', name: 'Yahoo Mail', host: 'smtp.mail.yahoo.com', password: 'App password', help: 'https://help.yahoo.com/kb/SLN4075.html', hint: 'Make one in the security settings of your Yahoo account.' },
  { id: 'mailbox', name: 'mailbox.org', host: 'smtp.mailbox.org', password: 'Password', help: 'https://kb.mailbox.org/en/private/e-mail/e-mail-configuration/', hint: 'Use a mailbox that you made for this, as its whole password is kept on the hub.' },
];
