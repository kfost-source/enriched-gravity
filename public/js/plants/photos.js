// SPDX-License-Identifier: AGPL-3.0-or-later
// Photos of a batch: add, look through, compare two side by side.
import { h, clear, icon, field, modal, select, toast, confirmDialog } from '../dom.js';
import { api } from '../api.js';
import { day, dayNumber, toDateInput, fromDateInput } from './units.js';

const FULL = 1600, THUMB = 480, AT_ONCE = 10, PAGE = 60;

/** Draw a photo no larger than `side`. Drawing it afresh also leaves behind all hidden file data. */
function draw(source, side) {
  const scale = Math.min(1, side / Math.max(source.width, source.height));
  const canvas = h('canvas');
  canvas.width = Math.max(1, Math.round(source.width * scale));
  canvas.height = Math.max(1, Math.round(source.height * scale));
  const g = canvas.getContext('2d');
  g.fillStyle = '#fff'; // JPEG has no transparency
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.imageSmoothingQuality = 'high';
  g.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

async function encode(canvas, quality) {
  const blob = await new Promise((done) => canvas.toBlob(done, 'image/jpeg', quality));
  if (blob?.type !== 'image/jpeg') throw new Error('This browser could not prepare the photo.');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** `changed` is called after anything was added, edited or removed. */
export function photosCard({ base, batch, photos, changed }) {
  const src = (p, thumb) => `${base}/photos/${p.id}${thumb ? '/thumb' : ''}`;
  const when = (p) => (p.ts < batch.started && dayNumber(batch.started, p.ts) < 1 ? 'Before the start' : `Day ${dayNumber(batch.started, p.ts)}`);
  const describe = (p) => `${batch.name}, ${when(p)}, ${day(p.ts)}${p.note ? `: ${p.note}` : ''}`;
  const image = (p, thumb) => h('img', { src: src(p, thumb), alt: describe(p), width: p.width, height: p.height, loading: thumb ? 'lazy' : null, decoding: 'async' });

  let preparing = false;
  const picker = h('input.hidden', { type: 'file', accept: 'image/*', multiple: true, 'aria-label': 'Choose photos', on: { change: () => { const files = [...picker.files]; picker.value = ''; if (files.length) addDialog(files); } } });
  const add = h('button.btn.sm', { type: 'button', on: { click: () => picker.click() } }, icon('plus', 14), 'Add photos');

  async function addDialog(files) {
    if (preparing) return;
    preparing = true;
    if (files.length > AT_ONCE) toast(`Adding the first ${AT_ONCE}. Add the others afterwards.`);
    const list = h('div.col.gap-lg'), err = h('p.error', { role: 'alert' });
    let items = [], saved = 0, busy = false, closed = false;
    for (const file of files.slice(0, AT_ONCE)) {
      try {
        const bitmap = await createImageBitmap(file);
        const canvas = draw(bitmap, FULL);
        bitmap.close();
        const taken = Math.min(Date.now(), file.lastModified || Date.now());
        const date = h('input.input', { type: 'date', min: '2000-01-01', max: toDateInput(Date.now()), value: toDateInput(taken) });
        const note = h('input.input', { maxlength: 500, placeholder: 'e.g. First true leaves' });
        const problem = h('p.error', { role: 'alert' });
        const preview = draw(canvas, THUMB);
        preview.setAttribute('role', 'img');
        preview.setAttribute('aria-label', file.name);
        const item = { canvas, preview, date, note, taken, problem, shown: date.value };
        item.el = h('div.photo-new', preview, h('div.col.grow', field('Taken on', date), field('Note (optional)', note), problem,
          h('div', h('button.btn.sm.ghost', { type: 'button', 'aria-label': `Leave out ${file.name}`, on: { click: () => { if (busy) return; drop(item); if (items.length) items[0].date.focus(); else m.close(); } } }, icon('trash', 14), 'Leave out'))));
        items.push(item);
        list.append(item.el);
      } catch {
        toast(`"${file.name}" could not be opened here. Save it as a JPEG and try again.`, 'bad');
      }
    }
    preparing = false;
    if (!items.length || !add.isConnected) return;
    const drop = (item) => {
      items = items.filter((x) => x !== item);
      item.el.remove();
    };
    async function save(close) {
      if (busy) return;
      busy = true;
      err.textContent = 'Saving…';
      for (const it of [...items]) {
        it.problem.textContent = '';
        try {
          if (!it.date.value) throw new Error('Enter the day it was taken.');
          // An unchanged date keeps its time of day, so photos of one day stay in order. A photo
          // taken just now gets the hub's own time, whatever the clock of this phone says.
          const ts = it.date.value !== it.shown ? fromDateInput(it.date.value) : Date.now() - it.taken < 10 * 60_000 ? undefined : it.taken;
          await api.post(`${base}/batches/${batch.id}/photos`, { ts, note: it.note.value, image: await encode(it.canvas, 0.84), thumb: await encode(it.preview, 0.78) });
          saved += 1;
          drop(it);
        } catch (e) {
          it.problem.textContent = e.message;
        }
        if (closed) break; // cancelled: the rest is not sent
      }
      busy = false;
      if (saved && (closed || !items.length)) toast(saved === 1 ? 'Photo saved' : `${saved} photos saved`, 'ok');
      if (closed) return saved && changed();
      if (!items.length) return close();
      err.textContent = `${items.length === 1 ? 'One photo was' : `${items.length} photos were`} not saved. Correct or leave out what is marked above.`;
    }
    add.focus(); // where the keyboard returns to afterwards
    const m = modal({
      title: items.length === 1 ? 'Add a photo' : `Add ${items.length} photos`,
      body: h('div.col.gap-lg.mt', h('p.muted.small', 'Photos stay on your hub. They are made smaller, and location and camera details are removed.'), list),
      error: err,
      onClose: () => {
        closed = true;
        if (saved && !busy) changed();
      },
      actions: [{ label: 'Cancel' }, { label: 'Save', kind: 'primary', run: save }],
    });
  }

  /** Later photos are further on in the plant's life. Edits are kept when moving on or closing. */
  function viewer(start) {
    let i = start, dirty = false, busy = false, closed = false, deleting = false;
    const stage = h('div.photo-stage'), title = h('b'), dates = h('span.small.muted');
    const date = h('input.input', { type: 'date', min: '2000-01-01', max: toDateInput(Date.now()) }), note = h('input.input', { maxlength: 500 });
    const back = h('button.btn.sm', { type: 'button', on: { click: () => move(i - 1) } }, 'Earlier'), next = h('button.btn.sm', { type: 'button', on: { click: () => move(i + 1) } }, 'Later');
    function show(to) {
      i = to;
      const p = photos[i];
      clear(stage).append(image(p));
      title.textContent = when(p);
      dates.textContent = `${day(p.ts)} · photo ${i + 1} of ${photos.length}`;
      date.value = toDateInput(p.ts);
      note.value = p.note;
      // Not `disabled`, which would throw the keyboard out of the dialog.
      back.setAttribute('aria-disabled', i === 0);
      next.setAttribute('aria-disabled', i === photos.length - 1);
    }
    /** Save what was typed for the photo on screen. False when the hub refused it. */
    async function store() {
      const p = photos[i], change = {};
      if (date.value && date.value !== toDateInput(p.ts)) change.ts = fromDateInput(date.value);
      if (note.value.trim() !== p.note) change.note = note.value;
      if (!Object.keys(change).length) return true;
      try {
        Object.assign(p, (await api.patch(src(p), change)).photo);
        dirty = true;
        toast('Saved', 'ok');
        return true;
      } catch (e) {
        toast(e.message, 'bad');
        return false;
      }
    }
    async function once(then) {
      if (busy) return;
      busy = true;
      const ok = await store();
      busy = false;
      if (closed) return dirty && changed();
      if (ok) then();
    }
    const move = (to) => to >= 0 && to < photos.length && once(() => show(to));
    const m = modal({
      title: 'Photo',
      body: h('div.col.mt', stage, h('div.row.between', back, h('div.photo-title', { 'aria-live': 'polite' }, title, dates), next), h('div.form-grid', field('Taken on', date), field('Note', note))),
      onClose: async () => {
        closed = true;
        if (busy) return; // `once` finishes the job
        if (!deleting) await store();
        if (dirty) changed();
      },
      actions: [
        { label: 'Delete', kind: 'danger', run: async (close) => {
          const p = photos[i];
          deleting = true;
          close();
          if (!(await confirmDialog('Delete this photo?', 'The photo is removed from your hub for good.', 'Delete photo'))) return;
          try {
            await api.del(src(p));
            changed();
          } catch (e) {
            toast(e.message, 'bad');
          }
        } },
        { label: 'Done', kind: 'primary', run: (close) => once(close) },
      ],
    });
    m.card.classList.add('photo-modal');
    m.card.addEventListener('keydown', (e) => {
      if (e.target.tagName === 'INPUT') return;
      if (e.key === 'ArrowLeft') move(i - 1);
      if (e.key === 'ArrowRight') move(i + 1);
    });
    show(start);
    m.card.querySelector('.actions .primary').focus();
  }

  function compare() {
    const side = (index, label) => {
      const box = h('div.photo-stage');
      const show = (at) => clear(box).append(image(photos[at]));
      const choose = select(photos.map((p, i) => [String(i), `${i + 1}. ${when(p)}, ${day(p.ts)}`]), String(index), (v) => show(Number(v)));
      choose.setAttribute('aria-label', label);
      show(index);
      return h('div.col', choose, box);
    };
    const m = modal({ title: 'Compare photos', body: h('div.photo-pair.mt', side(0, 'Left photo'), side(photos.length - 1, 'Right photo')), actions: [{ label: 'Close', kind: 'primary' }] });
    m.card.classList.add('photo-modal');
  }

  // Newest first, a page at a time: every picture is a request, and the hub limits those.
  const grid = h('ul.photos'), more = h('button.btn.sm.mt', { type: 'button', on: { click: () => fill() } }, 'Show older photos');
  let left = photos.length;
  function fill() {
    const upTo = left;
    left = Math.max(0, left - PAGE);
    for (let i = upTo - 1; i >= left; i--) {
      const p = photos[i];
      grid.append(h('li', h('button', { type: 'button', 'aria-label': `Open photo ${i + 1}: ${describe(p)}`, on: { click: () => viewer(i) } }, image(p, true)), h('b.small', when(p)), h('span.small.faint', p.note || day(p.ts))));
    }
    more.classList.toggle('hidden', !left);
  }
  fill();
  return h('section.card', h('div.row.between.wrap', h('h2', 'Photos'), h('div.row', photos.length > 1 ? h('button.btn.sm', { type: 'button', on: { click: compare } }, icon('grid', 14), 'Compare') : null, add, picker)),
    photos.length ? [grid, more] : h('p.muted.mt', 'No photos yet. One a week from the same spot shows growth best.'));
}
