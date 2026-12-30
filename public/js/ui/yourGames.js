// "Your games": Finished, Playing and Want, eight at a time. ?tab= opens one of them in full.
import { library, loadReviews, games, details, gameHref, genreOf, STATUS, upstreamMessage } from './api.js';
import { html, el, icon, params } from './dom.js';
import { pic, tilesWait } from './rows.js';
import { onStatus, openStatusMenu } from './statusControl.js';
import { scoreColor } from './ring.js';
import { loading, loaded, failed, roomFor } from './skeleton.js';
import { slidePill, showGames } from './motion.js';

const TABS = ['completed', 'playing', 'wishlist'];
const FIRST = 8; // pictures before "Show all"

// A tile with your own score, or the status, beside the name: the button that opens the menu.
function mine(game, score) {
  const node = el(html`<article class="t t-mine"><a href="${gameHref(game.id)}">${pic(game, 420)}
    <span class="t-n"><span>${game.name}</span></span><span class="t-q">${genreOf(game)}</span></a>
    <button type="button" class="t-mark" aria-haspopup="menu"></button></article>`);
  const b = node.querySelector('button');
  b.addEventListener('click', () => openStatusMenu(b, game));
  onStatus(game.id, (status) => {
    if (!status) return;
    b.innerHTML = score ? html`<span class="num" style="color:${scoreColor(score)}">${score}</span>` : icon(STATUS[status].icon, { size: 18, cls: STATUS[status].cls });
    b.setAttribute('aria-label', `${game.name}: ${STATUS[status].label}${score ? `, you scored it ${score}` : ''}. Change status`);
  }, node);
  return node;
}

export async function yourGames(root) {
  const asked = TABS.includes(params().get('tab')) ? params().get('tab') : null;
  let tab = asked;
  let all = !!asked; // links to one of your lists open the whole list
  root.innerHTML = html`<div class="hd wr"><h2 id="games-h">Your games</h2><div class="seg" role="tablist" aria-label="Your games"></div></div>
    <div class="g4" role="tabpanel" id="games"></div>
    <button type="button" class="btn btn-secondary btn-more" hidden></button>`;
  const [bar, grid, more] = ['.seg', '.g4', '.btn-more'].map((s) => root.querySelector(s));
  loading(grid, tilesWait(Math.min(FIRST, roomFor('games', 4))));

  const [lib, reviews] = await Promise.all([library(), loadReviews().catch(() => new Map())]);
  let shelf = [...lib].map(([id, status]) => ({ id, status })); // latest change first
  const score = (id) => (reviews.get(id) || {}).rating || 0;
  // Finished games go from your best score down; the ones without a score come last.
  const on = (t) => {
    const ids = shelf.filter((g) => g.status === t).map((g) => g.id);
    return t === 'completed' ? ids.sort((a, b) => score(b) - score(a)) : ids;
  };

  const tabAt = (t) => bar.querySelector(`[data-tab="${t}"]`);
  bar.innerHTML = html`${TABS.map((t) => html`<button type="button" role="tab" id="tab-${t}" data-tab="${t}" aria-controls="games">${icon(STATUS[t].icon, { cls: STATUS[t].cls })}${STATUS[t].label}</button>`)}`;

  let turn = 0;
  async function render() {
    const my = ++turn;
    const was = bar.querySelector('[aria-selected="true"]');
    if (!tab) tab = TABS.find((t) => on(t).length) || TABS[0];
    TABS.forEach((t) => { const b = tabAt(t); b.setAttribute('aria-selected', String(t === tab)); b.tabIndex = t === tab ? 0 : -1; });
    if (was !== tabAt(tab)) slidePill(bar, was, tabAt(tab));
    grid.setAttribute('aria-labelledby', `tab-${tab}`);
    root.hidden = !shelf.length;
    const ids = on(tab);
    const shown = all ? ids : ids.slice(0, FIRST);
    more.hidden = shown.length === ids.length;
    more.textContent = `Show all ${ids.length}`;
    if (shown.some((id) => !games.has(id))) {
      if (!shown.some((id) => games.has(id))) loading(grid, tilesWait(Math.min(shown.length, FIRST)));
      try {
        await details(shown);
      } catch (err) {
        if (my !== turn) return;
        loaded(grid);
        more.hidden = true;
        grid.replaceChildren(failed(upstreamMessage(err), render));
        return;
      }
      if (my !== turn) return;
    }
    loaded(grid);
    const hadFocus = grid.contains(document.activeElement);
    // A game RAWG couldn't return still gets a tile, so your list is never short.
    if (shown.length) grid.replaceChildren(...shown.map((id) => mine(games.get(id) || { id, name: 'Details unavailable' }, score(id))));
    else grid.innerHTML = html`<p class="q">Nothing here yet. <a class="ulink" href="/pages/discover.html">Find a game</a></p>`;
    if (hadFocus) tabAt(tab).focus({ preventScroll: true });
  }

  const pick = async (t) => {
    tab = t;
    all = false;
    tabAt(t).focus({ preventScroll: true });
    await render();
    if (tab === t) showGames(grid.children);
  };
  bar.addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (b && b.dataset.tab !== tab) pick(b.dataset.tab); });
  bar.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    pick(TABS[(TABS.indexOf(tab) + step + TABS.length) % TABS.length]);
  });
  more.addEventListener('click', async () => {
    all = true;
    more.disabled = true;
    await render();
    more.disabled = false;
    const next = grid.children[FIRST];
    if (next) next.querySelector('a').focus({ preventScroll: true });
  });
  document.addEventListener('library:change', ({ detail }) => {
    if (detail.game && detail.game.name && !games.has(detail.gameId)) games.set(detail.gameId, detail.game);
    shelf = shelf.filter((g) => g.id !== detail.gameId);
    if (detail.status) shelf.unshift({ id: detail.gameId, status: detail.status });
    render();
  });
  await render();
  if (asked) root.scrollIntoView();
}
