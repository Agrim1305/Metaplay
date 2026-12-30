// The loading state of a container, and sections that load and fail on their own.
import { upstreamMessage } from './api.js';
import { html, el } from './dom.js';

export function loading(container, markup) {
  container.setAttribute('aria-busy', 'true');
  container.innerHTML = markup;
}
export const loaded = (container) => container.removeAttribute('aria-busy');

// How many of something a part of the page showed last time, so the next visit leaves the right
// room from the start. `first` is the guess for a first visit.
export function roomFor(part, first) {
  try { const n = localStorage.getItem(`room:${part}`); return n === null ? first : Number(n) || 0; } catch { return first; }
}
export function keepRoom(part, n) { try { localStorage.setItem(`room:${part}`, n); } catch { /* storage is off */ } }

// "Couldn't load", with a way to ask again.
export function failed(message, retry) {
  const note = el(html`<p class="note" role="alert"><span>${message}</span><button type="button" class="btn btn-secondary btn-sm">Try again</button></p>`);
  note.querySelector('button').addEventListener('click', retry);
  return note;
}

// Shows `wait` in the box, then what paint makes of what load answers. If it can't load, only
// this box says so.
export async function section(box, wait, load, paint) {
  loading(box, wait);
  let data;
  try {
    data = await load();
  } catch (err) {
    loaded(box);
    box.replaceChildren(failed(upstreamMessage(err), async () => {
      await section(box, wait, load, paint);
      const next = box.querySelector('a, button');
      if (next && document.activeElement === document.body) next.focus({ preventScroll: true }); // "Try again" is gone
    }));
    return;
  }
  loaded(box);
  paint(data);
}
