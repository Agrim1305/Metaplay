// The loading state of a container, and sections that load and fail on their own.
import { upstreamMessage } from './api.js';
import { html, el } from './dom.js';

export function loading(container, markup) {
  container.setAttribute('aria-busy', 'true');
  container.innerHTML = markup;
}
export const loaded = (container) => container.removeAttribute('aria-busy');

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
