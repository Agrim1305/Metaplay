// Discover: genres and platforms to filter by, and games to pick from: the best rated, the new
// or the short ones, or what you searched for in the top bar.
// State lives in the address (?q=&genres=&platforms=&sort=) so a view can be linked to.
import './ui/nav.js';
import { api, library, rawg, isoDay, addDays, gameHref, STATUS, upstreamMessage } from './ui/api.js';
import { html, el, icon, params } from './ui/dom.js';
import { artOf, picturesFirst } from './ui/art.js';
import { ring } from './ui/ring.js';
import { changeStatus, onStatus, openStatusMenu, retryLibrary } from './ui/statusControl.js';
import { findShort, shortestFirst, SHORT } from './ui/shortGames.js';
import { loaded } from './ui/skeleton.js';

const $ = (s) => document.querySelector(s);
const p = params();

// Your own lists live on Home now.
const OWN = ['playing', 'wishlist', 'completed'];
if (OWN.includes(p.get('scope'))) location.replace(`/pages/dashboard.html?tab=${p.get('scope')}`);

const GENRES = [['Role-playing', 'role-playing-games-rpg'], ['Adventure', 'adventure'], ['Strategy', 'strategy'], ['Simulation', 'simulation'],
  ['Action', 'action'], ['Platformer', 'platformer'], ['Puzzle', 'puzzle'], ['Racing', 'racing']];
const PLATFORMS = [['PC', '1'], ['PlayStation', '2'], ['Xbox', '3'], ['Nintendo', '7']];
const SORTS = { best: 'Best rated', new: 'New', short: 'Short' };
const OLD_SORT = { '-metacritic': 'best', '-released': 'new' }; // addresses from before
const PAGE = 24;

const listParam = (k) => new Set((p.get(k) || '').split(',').filter(Boolean));
const S = {
  q: (p.get('q') || '').trim(),
  genres: listParam('genres'),
  platforms: listParam('platforms'),
  sort: SORTS[p.get('sort')] ? p.get('sort') : OLD_SORT[p.get('sort')] || (['trending', 'soon'].includes(p.get('scope')) ? 'new' : ''),
};
// A search with no order picked goes by how well a game matches.
const order = () => S.sort || (S.q ? '' : 'best');

function syncUrl() {
  const u = new URLSearchParams();
  if (S.q) u.set('q', S.q);
  if (S.genres.size) u.set('genres', [...S.genres].join(','));
  if (S.platforms.size) u.set('platforms', [...S.platforms].join(','));
  if (S.sort) u.set('sort', S.sort);
  const qs = u.toString();
  history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}`);
}

// ---------- Filters ----------
function renderGenres(art = []) {
  const known = new Map(art.map((g) => [g.slug, g]));
  // A genre from an old address that isn't one of the eight still shows, so it can be turned off.
  const extra = [...S.genres].filter((slug) => !GENRES.some(([, s]) => s === slug)).map((slug) => [(known.get(slug) || {}).name || slug, slug]);
  $('#genres').innerHTML = html`${[...GENRES, ...extra].map(([name, slug]) => html`
    <button type="button" class="pic genre" data-v="${slug}" aria-pressed="${S.genres.has(slug)}">
      <span class="pic-link">${artOf({ genres: [{ slug }], background_image: (known.get(slug) || {}).image_background }, 420)}<b class="on-pic"><span>${name}</span></b></span>
      <span class="face face-at">${icon('check', { size: 18 })}</span>
    </button>`)}`;
}
function renderControls() {
  document.querySelectorAll('#genres [data-v]').forEach((b) => b.setAttribute('aria-pressed', String(S.genres.has(b.dataset.v))));
  document.querySelectorAll('#platforms [data-v]').forEach((b) => b.setAttribute('aria-pressed', String(S.platforms.has(b.dataset.v))));
  document.querySelectorAll('#sort [data-sort]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.sort === order())));
  $('#title').textContent = S.q ? `“${S.q}”` : SORTS[order()];
}

// ---------- Queries ----------
function query(page) {
  const today = new Date();
  const q = { page, page_size: PAGE };
  if (S.q) { q.search = S.q; q.search_precise = 'true'; }
  if (S.genres.size) q.genres = [...S.genres].join(',');
  if (S.platforms.size) q.parent_platforms = [...S.platforms].join(',');
  const by = order();
  if (by === 'best' || by === 'short') q.ordering = '-metacritic';
  if (by === 'short') q.page_size = 40; // fewer requests while looking for them
  if (by === 'new') {
    // A search looks at every year, newest first. Without one, "New" is what people added most
    // of the last three months' games: newest first alone would be a wall of unknown ones.
    q.dates = `${S.q ? '1970-01-01' : isoDay(addDays(today, -90))},${isoDay(today)}`;
    q.ordering = S.q ? '-released' : '-added';
  }
  return q;
}

// ---------- Games ----------
const MINE = { wishlist: 'Wanted', playing: 'Playing', completed: 'Finished' };
function card(g) {
  const node = el(html`<article class="found">
    <div class="pic"><a class="pic-link" href="${gameHref(g.id)}">${artOf(g, 640)}<b class="on-pic"><span>${g.name}</span></b></a></div>
    <div class="under">
      ${ring(g.metacritic, 100, '', 56)}
      ${g.playtime ? html`<span class="hours">${icon('schedule', { size: 22 })}<span class="sr-only">Usually takes </span>${g.playtime} h</span>` : ''}
      <button type="button" class="btn btn-sm" hidden></button>
    </div>
  </article>`);
  const b = node.querySelector('.btn');
  let now;
  b.addEventListener('click', () => (now ? openStatusMenu(b, g) : changeStatus(g, 'wishlist')));
  onStatus(g.id, (status) => {
    now = status;
    b.hidden = status === undefined; // unknown: the note above the games says so
    b.classList.toggle('btn-light', !status);
    b.classList.toggle('btn-secondary', !!status);
    b.innerHTML = status ? html`${icon(STATUS[status].icon, { size: 18, cls: STATUS[status].cls })}${MINE[status]}` : 'Want';
    b.setAttribute('aria-label', status ? `${MINE[status]}: ${g.name}. Change status` : `Want ${g.name}`);
    if (status) b.setAttribute('aria-haspopup', 'menu'); else b.removeAttribute('aria-haspopup');
  }, node);
  return node;
}

let token = 0; // the latest request wins
let next = null; // the page "Load more" asks for
let shown = new Set(); // ids on the page, because RAWG can repeat a game on the next one
let longer = null; // "Short" found nothing short yet: the games it read, shown shortest first

const blanks = html`${Array.from({ length: 6 }, () => html`<div class="found"><div class="pic"></div><div class="under"></div></div>`)}`;
// Above the games, or under them next to "Load more".
function say(message, button, at = '#note') {
  $(at).innerHTML = html`<span>${message}</span>${button ? html`<button type="button" class="btn btn-secondary btn-sm">${button}</button>` : ''}`;
  $(at).hidden = false;
}
function paint(games, append) {
  if (!append) shown = new Set();
  const fresh = games.filter((g) => !shown.has(g.id) && shown.add(g.id)).map(card);
  if (append) $('#results').append(...fresh); else $('#results').replaceChildren(...fresh);
  return fresh[0];
}

async function load(append = false) {
  const my = ++token;
  const box = $('#results');
  const more = $('#more');
  if (append) more.textContent = 'Loading…';
  else {
    next = 1;
    longer = null;
    box.setAttribute('aria-busy', 'true');
    box.innerHTML = blanks;
    more.hidden = true;
  }
  if (!append) $('#note').hidden = true;
  $('#more-note').hidden = true;

  let first;
  try {
    if (order() === 'short') {
      const found = await findShort((n) => rawg(query(n)), next);
      if (my !== token) return;
      next = found.next;
      if (found.short.length) {
        first = paint(found.short, append && !longer);
        longer = null;
        $('#note').hidden = true;
      } else if (!append || longer) {
        // Nothing short so far. Show what there is instead of an empty page.
        longer = shortestFirst([...(longer || []), ...found.seen]);
        paint(longer, false);
        if (longer.length) say(`Nothing here takes ${SHORT} hours or less${next ? ' yet' : ''}. These are the shortest.`);
      } else say(next ? 'No short ones in the last few hundred games. Load more keeps looking.' : 'That’s all the short ones.', '', '#more-note');
    } else {
      const data = await rawg(query(next));
      if (my !== token) return;
      // Best rated, each page on its own: a blank tile shouldn't open the page.
      first = paint(order() === 'best' && !S.q ? picturesFirst(data.results) : data.results, append);
      next = data.next ? next + 1 : null;
    }
  } catch (err) {
    if (my !== token) return;
    if (append) { say(upstreamMessage(err), '', '#more-note'); more.textContent = 'Try again'; return; }
    loaded(box);
    box.replaceChildren();
    say(upstreamMessage(err), 'Try again');
    $('#note button').addEventListener('click', () => load());
    return;
  }
  loaded(box);
  more.hidden = !next;
  more.textContent = 'Load more';
  if (append && first) first.querySelector('a').focus({ preventScroll: true });
  if (!shown.size) {
    const filters = S.genres.size || S.platforms.size;
    say(S.q ? `No games found for “${S.q}”.` : 'No games match those filters.', filters ? 'Clear filters' : '');
    if (filters) $('#note button').addEventListener('click', () => { S.genres.clear(); S.platforms.clear(); refresh(); });
  }
  $('#count').textContent = `${shown.size} ${shown.size === 1 ? 'game' : 'games'} shown`;
}

function refresh() {
  syncUrl();
  renderControls();
  load();
}

// ---------- Events ----------
// The search box is the one in the top bar. Here it searches as you type and keeps the filters.
const box = $('#nav-q');
box.value = S.q;
let wait;
const search = () => {
  clearTimeout(wait);
  if (box.value.trim() === S.q) return;
  S.q = box.value.trim();
  refresh();
};
box.addEventListener('input', () => { clearTimeout(wait); wait = setTimeout(search, 300); });
box.form.addEventListener('submit', (e) => { e.preventDefault(); search(); });

for (const [id, set] of [['#genres', S.genres], ['#platforms', S.platforms]]) {
  $(id).addEventListener('click', (e) => {
    const b = e.target.closest('[data-v]');
    if (!b) return;
    if (set.has(b.dataset.v)) set.delete(b.dataset.v); else set.add(b.dataset.v);
    refresh();
  });
}
$('#sort').addEventListener('click', (e) => {
  const b = e.target.closest('[data-sort]');
  if (!b || b.dataset.sort === order()) return;
  S.sort = b.dataset.sort;
  refresh();
});
$('#more').addEventListener('click', () => { if ($('#more').textContent !== 'Loading…') load(true); });

// ---------- Start ----------
$('#platforms').innerHTML = html`${PLATFORMS.map(([label, v]) => html`<button type="button" class="chip" data-v="${v}">${label}</button>`)}`;
renderGenres();
api('/rawg/genres').then(renderGenres).catch(() => { /* the tiles keep their icons */ });
renderControls();
load();

const checkLibrary = () => library().then(() => { $('#no-library').hidden = true; }, () => { $('#no-library').hidden = false; });
$('#no-library button').addEventListener('click', retryLibrary);
document.addEventListener('library:retry', checkLibrary);
checkLibrary();
