// SPDX-License-Identifier: AGPL-3.0-or-later
// Backup and restore, on the Security page.
import { h, ago, clear, icon, field, toast, modal, confirmDialog, busy, dateTime } from '../dom.js';
import { api } from '../api.js';
import { noteRestore } from '../restored.js';

const PIECE = 2 * 1024 * 1024; // the hub takes no more at once
const size = (n) => (n < 1e6 ? `${Math.ceil(n / 1e3)} KB` : n < 1e9 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e9).toFixed(2)} GB`);
/** Enter does what the main button does, as in every other form. */
const enter = (m) => m.card.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('input:not([type=file])')) { e.preventDefault(); m.card.querySelector('.actions .primary').click(); } });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const secret = (autocomplete) => h('input.input', { type: 'password', maxlength: 256, autocomplete });

const base64 = (blob) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result.slice(r.result.indexOf(',') + 1));
  r.onerror = () => reject(new Error('This file could not be read.'));
  r.readAsDataURL(blob);
});

/** Send a file in pieces, so its size does not matter. */
async function send(file, onProgress, stopped) {
  for (let at = 0; at < file.size && !stopped(); ) {
    const data = await base64(file.slice(at, at + PIECE));
    for (let tries = 0; ; tries++) {
      try {
        at = (await api.post('/api/restore/upload', { at, data })).size;
        break;
      } catch (e) {
        if (e.code !== 'rate_limited' || tries > 15) throw e;
        await wait(5000);
      }
    }
    onProgress(at / file.size);
  }
}

export function backupSection() {
  const box = h('div.col.gap-lg');
  const el = h('section.card.mt', { id: 'backups' }, h('span.eyebrow', 'Backups'), h('h2', { style: { margin: '6px 0 6px' } }, 'Backup and restore'),
    h('p.muted', { style: { 'margin-bottom': '14px' } }, 'A backup holds everything on this hub: projects, readings, plants, photos, sign-in and controller keys. It is encrypted with a passphrase you choose.'), box);
  let last = null;
  const fail = (e) => e.code !== 'cancelled' && toast(e.message, 'bad');
  const act = (fn) => busy(() => fn().catch(fail));

  async function refresh() {
    const d = await api.get('/api/backups', { background: true });
    if (el.isConnected || !last) draw(d);
    return d;
  }
  /** Wait for the hub to finish. Resolves to the finished job. */
  async function finished() {
    for (;;) {
      const { job } = await refresh();
      if (!job?.running) {
        if (job?.error) throw new Error(job.error);
        return job;
      }
      await wait(1000);
      if (!el.isConnected) throw Object.assign(new Error(), { code: 'cancelled' }); // another page is open now
    }
  }

  const create = () => {
    const own = secret('current-password'), one = secret('new-password'), two = secret('new-password');
    const err = h('p.error', { role: 'alert' });
    enter(modal({ title: 'Make a backup', body: h('div.col.gap-lg',
      field('Current password of this hub', own, 'The one you sign in with.'),
      field('New passphrase for this backup', one, 'At least 12 characters. Four or five unrelated words work well.'), field('The same again', two),
      h('div.notice.warn', icon('alert'), h('div', 'Keep the passphrase somewhere safe, away from this hub. Without it nobody can open the backup, and it cannot be recovered.'))),
    error: err, actions: [{ label: 'Cancel' }, { label: 'Make backup', kind: 'primary', run: async (close) => {
      err.textContent = '';
      if (one.value !== two.value) return (err.textContent = 'The two passphrases are not the same.');
      try {
        await api.post('/api/backups', { passphrase: one.value, password: own.value });
      } catch (e) {
        if (e.code !== 'cancelled') err.textContent = e.message;
        return;
      }
      close();
      try {
        const job = await finished();
        toast(job.note ? `Backup made. ${job.note}` : 'Backup made and checked. Download it to keep a copy elsewhere.', 'ok');
      } catch (e) {
        fail(e);
      }
    } }] }));
  };

  const download = (b) => {
    const own = secret('current-password');
    const err = h('p.error', { role: 'alert' });
    enter(modal({ title: 'Download this backup', body: h('div.col.gap-lg', field('Current password of this hub', own, 'The one you sign in with. A backup holds everything on this hub.')),
      error: err, actions: [{ label: 'Cancel' }, { label: 'Download', kind: 'primary', run: async (close) => {
        err.textContent = '';
        try {
          await api.post(`/api/backups/${b.id}/download`, { password: own.value });
        } catch (e) {
          if (e.code !== 'cancelled') err.textContent = e.message;
          return;
        }
        close();
        const a = h('a', { href: `/api/backups/${b.id}/file`, download: b.name });
        document.body.append(a);
        a.click();
        a.remove();
      } }] }));
  };
  const drop = async (b) => {
    if (!(await confirmDialog('Delete this backup?', `The backup of ${dateTime(b.created)} is deleted from the hub. Copies you downloaded stay.`, 'Delete'))) return;
    await api.del(`/api/backups/${b.id}`);
    await refresh();
  };

  /** b: a backup on this hub, or nothing to choose a file. */
  const restore = (b) => {
    const file = b ? null : h('input.input', { type: 'file', accept: '.egbackup' });
    const pass = secret('off'), own = secret('current-password');
    const err = h('p.error', { role: 'alert' });
    const progress = h('p.small.muted', { role: 'status' });
    let open = true, working = false, sent = null;
    enter(modal({ title: b ? `Restore the backup of ${dateTime(b.created)}?` : 'Restore from a file', onClose: () => (open = false), body: h('div.col.gap-lg',
      file ? field('Backup file', file, 'Its name ends in .egbackup') : null,
      field('Current password of this hub', own, 'The one you sign in with now, not the one from the time of the backup.'), field('Passphrase of this backup', pass),
      h('p.small.muted', 'The hub checks the backup first. Nothing changes until you restart the hub, and the current data is kept in a folder of its own.')),
    error: [progress, err], actions: [{ label: 'Cancel' }, { label: 'Check and prepare', kind: 'primary', run: async (close) => {
      if (working) return;
      err.textContent = '';
      if (file && !file.files[0]) return (err.textContent = 'Choose the backup file first.');
      if (!own.value) return (err.textContent = 'Enter the current password of this hub.');
      if (!pass.value) return (err.textContent = 'Enter the passphrase of the backup.');
      working = true;
      try {
        // A mistyped passphrase does not mean sending it all again.
        if (file && sent !== file.files[0]) await send(file.files[0], (part) => (progress.textContent = `Sending: ${Math.round(part * 100)}%`), () => !open);
        if (!open) return;
        sent = file?.files[0];
        progress.textContent = 'Checking the backup…';
        await api.post('/api/restore', { passphrase: pass.value, password: own.value, ...(b ? { backup: b.id } : {}) });
        await finished();
        close();
      } catch (e) {
        progress.textContent = '';
        if (e.code === 'no_upload' && file) sent = null; // the hub was restarted, or dropped it after an hour
        if (!open) fail(e);
        else if (e.code !== 'cancelled') err.textContent = e.code === 'no_upload' ? 'The hub no longer has the file. Press the button again to send it once more.' : e.message;
      } finally {
        working = false;
      }
    } }] }));
  };
  const cancel = async () => {
    await api.del('/api/restore');
    await refresh();
    toast('The restore was cancelled. Nothing was changed.', 'ok');
  };

  function draw(d) {
    if (JSON.stringify(d) === last) return;
    last = JSON.stringify(d);
    const running = d.job?.running;
    noteRestore(d.ready?.created);
    clear(box).append(
      ...[d.ready ? h('div.notice.warn', icon('alert'), h('div.grow', h('b', `Restart the hub to go back to ${dateTime(d.ready.created)}`),
        h('div.small.muted', 'Do this within an hour, on the computer the hub runs on:'),
        h('ul.small.muted', { style: { margin: '6px 0', 'padding-left': '18px' } },
          h('li', 'Started by hand: press Ctrl + C in the window of the hub, then type ', h('code', 'npm start'), '.'),
          h('li', 'Installed as a service: in the folder you installed from, run ', h('code', 'npm run service -- restart'), ' with administrator rights.')),
        h('div.small.muted', `Everything since then moves to a before-restore folder in the data folder. After that, sign in with the password and authenticator of "${d.ready.username}" from the time of the backup, and connect your AI agents again.`),
        h('button.btn.sm.mt', { type: 'button', on: { click: act(cancel) } }, 'Cancel restore'))) : null,
      running ? h('div.notice', { role: 'status' }, icon('refresh'), h('div', d.job.kind === 'backup' ? 'Making a backup. The hub keeps working meanwhile, and you can leave this page.' : 'Checking the backup. Nothing has changed yet.')) : null,
      d.backups.length ? h('ul.rows', d.backups.map((b) => h('li', h('div.grow', h('b', dateTime(b.created)), h('span.small.muted', size(b.bytes))), h('div.row',
        h('button.btn.sm', { type: 'button', on: { click: () => download(b) } }, 'Download'),
        h('button.btn.sm', { type: 'button', disabled: running, on: { click: () => restore(b) } }, 'Restore'),
        h('button.btn.sm.danger', { type: 'button', disabled: running, on: { click: act(() => drop(b)) } }, 'Delete'))))) : h('p.muted', d.last ? 'No backup is kept on this hub.' : 'No backup on this hub yet.'),
      d.due && d.last ? h('div.notice.warn', icon('alert'), `The last one was made ${ago(d.last)}. Everything since then is only on this hub.`) : d.last ? h('p.small.muted', `The last one was made ${ago(d.last)}.`) : '',
      h('div.row.wrap', h('button.btn.primary', { type: 'button', disabled: running, on: { click: create } }, icon('lock', 15), 'Make a backup'),
        h('button.btn', { type: 'button', disabled: running, on: { click: () => restore() } }, 'Restore from a file')),
      h('p.hint', 'These are stored on the hub itself. Download one to another device now and then, in case the hub or its disk is lost.')].filter(Boolean));
  }
  refresh().then((d) => d.job?.running && finished()).catch((e) => {
    if (!last) clear(box).append(h('p.error', e.message));
  });
  return el;
}
