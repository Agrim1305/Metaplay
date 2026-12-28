// Library status: one shared optimistic setter (with Undo), the segmented control, and the
// small menu a game picture's chip opens.
import { STATUS, api, library } from './api.js';
import { html, el, icon } from './dom.js';
import { toast } from './toast.js';

const emit = (game, status) => document.dispatchEvent(new CustomEvent('library:change', { detail: { gameId: game.id, status, game } }));

async function apply(lib, game, status) {
  if (status) lib.set(game.id, status); else lib.delete(game.id);
  emit(game, status);
  if (status) await api('/user-games', { method: 'POST', body: { gameId: game.id, status: STATUS[status].db } });
  else await api(`/user-games/${game.id}`, { method: 'DELETE' });
}

// next = 'wishlist' | 'playing' | 'completed' | null (remove). game needs { id, name }.
export async function changeStatus(game, next) {
  const name = game.name || 'Game';
  const failed = (err) => toast(`Couldn’t update ${name}. ${err.message}`);
  let lib;
  try { lib = await library(); } catch (err) { failed(err); return; }
  const prev = lib.get(game.id) || null;
  if (prev === next) return;
  try {
    await apply(lib, game, next);
  } catch (err) {
    await apply(lib, game, prev).catch(() => {});
    failed(err);
    return;
  }
  toast(next ? `${name}: ${STATUS[next].label}` : `${name} removed from your library`, {
    undo: () => apply(lib, game, prev).catch(() => toast(`Couldn’t undo. Try again.`)),
  });
}

// Run fn(status) now and whenever this game's status changes on the page. The status is null
// for a game you haven't added, and undefined when your library couldn't load. Pass the
// owning node so the listeners drop themselves once that node leaves the DOM.
export function onStatus(gameId, fn, node) {
  const ask = () => library().then((lib) => fn(lib.get(gameId) || null), () => fn(undefined));
  const handler = (e) => {
    if (node && !node.isConnected) ['library:change', 'library:retry'].forEach((type) => document.removeEventListener(type, handler));
    else if (e.type === 'library:retry') ask();
    else if (e.detail.gameId === gameId) fn(e.detail.status);
  };
  document.addEventListener('library:change', handler);
  document.addEventListener('library:retry', handler);
  ask();
}
export const retryLibrary = () => document.dispatchEvent(new CustomEvent('library:retry'));

// Segmented Want / Playing / Finished. Clicking the active segment removes the game.
export function statusControl(game) {
  const root = el(html`<div class="seg" role="group" aria-label="Library status">
    ${Object.entries(STATUS).map(([key, s]) => html`
      <button type="button" data-status="${key}" aria-pressed="false">${icon(s.icon, { cls: s.cls })}${s.label}</button>`)}
  </div>`);
  const note = el(html`<p class="note" role="alert"><span>Couldn’t load your status.</span><button type="button" class="btn btn-secondary btn-sm">Try again</button></p>`);
  note.querySelector('button').addEventListener('click', retryLibrary);
  let current = null;
  root.addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const unknown = current === undefined;
    await changeStatus(game, current === b.dataset.status ? null : b.dataset.status);
    if (unknown) retryLibrary();
  });
  onStatus(game.id, (status) => {
    current = status;
    if (status === undefined) root.after(note); else note.remove();
    root.classList.toggle('unset', status === null); // not added yet: Want is a filled white button
    root.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.status === status)));
  }, root);
  return root;
}

// One menu for the page, opened next to the button that asked for it. `popover` gives Esc, a
// press outside, the top layer (so no picture clips it) and focus back on the button.
let menu;
export async function openStatusMenu(button, game) {
  let lib;
  try { lib = await library(); } catch (err) { toast(`Couldn’t update ${game.name}. ${err.message}`); return; }
  const now = lib.get(game.id) || null;
  if (!menu) {
    menu = el(html`<div class="menu status-menu" popover role="menu"></div>`);
    menu.addEventListener('keydown', (e) => {
      const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      if (e.key === 'Tab') menu.hidePopover();
      if (!step) return;
      e.preventDefault();
      const items = [...menu.children];
      items[(items.indexOf(document.activeElement) + step + items.length) % items.length].focus();
    });
    document.body.append(menu);
    // It is placed once, when it opens, so it closes instead of drifting away from its button.
    addEventListener('scroll', () => menu.hidePopover(), { passive: true, capture: true });
    addEventListener('resize', () => menu.hidePopover());
  }
  menu.setAttribute('aria-label', `Status of ${game.name}`);
  menu.innerHTML = html`
    ${Object.entries(STATUS).map(([key, s]) => html`<button type="button" role="menuitemradio" tabindex="-1" aria-checked="${key === now}" data-status="${key}">${icon(s.icon, { cls: s.cls })}${s.label}</button>`)}
    ${now ? html`<button type="button" role="menuitem" tabindex="-1" data-status="">${icon('close')}Remove</button>` : ''}`;
  menu.onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    menu.hidePopover();
    changeStatus(game, b.dataset.status || null);
  };
  menu.showPopover();
  const at = button.getBoundingClientRect();
  const { offsetWidth: w, offsetHeight: h } = menu;
  menu.style.left = `${Math.max(8, Math.min(at.right - w, innerWidth - w - 8))}px`;
  menu.style.top = `${at.bottom + 8 + h > innerHeight ? Math.max(8, at.top - 8 - h) : at.bottom + 8}px`;
  (menu.querySelector('[aria-checked="true"]') || menu.firstElementChild).focus({ preventScroll: true });
}
