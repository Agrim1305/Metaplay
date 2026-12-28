// Home: the game you're playing, your games, what friends did, and what's out this week.
import './ui/nav.js';
import { api, library, myReviews, batch, rawg, isoDay, gameHref, STATUS, upstreamMessage } from './ui/api.js';
import { html, el, icon, params } from './ui/dom.js';
import { artOf } from './ui/art.js';
import { avatar } from './ui/avatar.js';
import { gameCard, chipFace } from './ui/gameCard.js';
import { changeStatus } from './ui/statusControl.js';
import { loaded } from './ui/skeleton.js';
import { weekOf, perDay } from './ui/releaseSchedule.js';

const $ = (s) => document.querySelector(s);
const TABS = ['completed', 'playing', 'wishlist'];
const FIRST = 8; // pictures before "Show all"
const games = new Map(); // id -> RAWG game
const tried = new Set(); // ids already asked for, so one RAWG doesn't have isn't asked for again
let shelf = []; // [{ id, status }], latest change first
let reviews = new Map();
let tab = TABS.includes(params().get('tab')) ? params().get('tab') : null;
let all = !!tab; // links to one of your lists open the whole list

const on = (status) => {
  const ids = shelf.filter((g) => g.status === status).map((g) => g.id);
  if (status !== 'completed') return ids;
  // Finished games go from your best score down; the ones without a score come last.
  const score = (id) => (reviews.get(id) || {}).rating || 0;
  return ids.sort((a, b) => score(b) - score(a));
};
const load = async (ids) => {
  const missing = ids.filter((id) => !games.has(id));
  try {
    if (missing.length) Object.values(await batch(missing)).forEach((g) => games.set(g.id, g));
  } finally { missing.forEach((id) => tried.add(id)); }
};
const blanks = (n, cls = 'blank') => html`${Array.from({ length: n }, () => html`<div class="${cls}"></div>`)}`;
const retry = (message) => el(html`<div class="note" role="alert"><span>${message}</span><button type="button" class="btn btn-secondary btn-sm">Try again</button></div>`);

// ---------- Hero ----------
// The game you changed last that you're playing. With none, the last one you want, then the
// last one you finished.
const HERO = {
  playing: { next: 'completed', action: 'I beat it', icon: 'check' },
  wishlist: { next: 'playing', action: 'Start playing', icon: 'play_arrow' },
  completed: {},
};
function renderHero() {
  const box = $('#hero');
  const latest = (s) => shelf.filter((g) => g.status === s && games.has(g.id)).map((g) => games.get(g.id));
  const status = Object.keys(HERO).find((s) => latest(s).length);
  const [game, second] = status ? latest(status) : [];
  const hadFocus = box.contains(document.activeElement);
  loaded(box);
  box.classList.toggle('hero-none', !game);
  if (!game) {
    // Games but no details means RAWG is down; the message sits with your games.
    if (shelf.length) { box.innerHTML = html`<h1 class="sr-only">Home</h1>`; return; }
    box.innerHTML = html`<div class="hero-in wrap"><div class="hero-main"><h1>No games yet</h1>
      <div class="flow"><a class="btn btn-primary" href="/pages/discover.html">Find a game</a></div></div></div>`;
    return;
  }
  const act = HERO[status];
  box.innerHTML = html`<div class="hero-art">${artOf(game, 1280, true)}</div>
    <div class="hero-in wrap">
      <div class="hero-main">
        <p class="hero-status">${icon(STATUS[status].icon, { size: 24, cls: STATUS[status].cls })}${STATUS[status].label}</p>
        <h1 class="${game.name.length > 30 ? 'long' : ''}"><a href="${gameHref(game.id)}">${game.name}</a></h1>
        <div class="flow">
          ${act.next
    ? html`<button type="button" class="btn btn-primary">${icon(act.icon, { size: 22 })}${act.action}</button>`
    : html`<a class="btn btn-primary" href="/pages/discover.html">Find a game</a>`}
          ${game.playtime ? html`<span class="hours">${icon('schedule', { size: 24 })}<span class="sr-only">Usually takes </span>${game.playtime} h</span>` : ''}
        </div>
      </div>
    </div>`;
  if (second && act.next) {
    const card = gameCard(second, { reviews });
    card.classList.add('hero-next');
    box.querySelector('.hero-in').append(card);
  }
  const button = box.querySelector('.btn');
  if (act.next) button.addEventListener('click', () => changeStatus(game, act.next));
  if (hadFocus) button.focus({ preventScroll: true });
}

// ---------- Your games ----------
// A game RAWG couldn't return still gets a tile, so your list is never short.
const tile = (id) => gameCard(games.get(id) || { id, name: 'Details unavailable' }, { reviews });
function renderGames() {
  const grid = $('#games');
  const tabs = $('#tabs');
  const more = $('#show-all');
  const hadFocus = grid.contains(document.activeElement);
  if (!tab) tab = TABS.find((t) => on(t).length) || TABS[0];
  tabs.hidden = !shelf.length;
  tabs.innerHTML = html`${TABS.map((t) => html`<button type="button" role="tab" id="tab-${t}" data-tab="${t}" aria-controls="games" aria-selected="${t === tab}" tabindex="${t === tab ? 0 : -1}">
    ${icon(STATUS[t].icon, { cls: STATUS[t].cls })}<span>${on(t).length}</span> ${STATUS[t].label}</button>`)}`;
  grid.setAttribute('aria-labelledby', `tab-${tab}`);
  loaded(grid);

  const ids = on(tab);
  const shown = all ? ids : ids.slice(0, FIRST);
  more.hidden = shown.length === ids.length;
  more.textContent = `Show all ${ids.length}`;
  if (!shelf.length) grid.innerHTML = blanks(4);
  else if (!ids.length) grid.innerHTML = html`<p class="note">Nothing here yet. <a class="ulink" href="/pages/discover.html">Find a game</a></p>`;
  else if (shown.every((id) => tried.has(id) && !games.has(id))) {
    more.hidden = true;
    const note = retry(upstreamMessage());
    note.querySelector('button').addEventListener('click', () => location.reload());
    grid.replaceChildren(note);
  } else {
    // A game that moves up into view may not be loaded yet: it holds its place until it is.
    const late = new Map(shown.filter((id) => !games.has(id) && !tried.has(id)).map((id) => [id, el(html`<div class="pic" aria-busy="true"></div>`)]));
    grid.replaceChildren(...shown.map((id) => late.get(id) || tile(id)));
    if (late.size) {
      load([...late.keys()]).catch(() => {}).then(() => {
        if (shown.some((id) => games.has(id))) late.forEach((hole, id) => { if (hole.isConnected) hole.replaceWith(tile(id)); });
        else if ([...late.values()][0].isConnected) renderGames(); // nothing came: say so
      });
    }
  }
  if (hadFocus && !grid.contains(document.activeElement)) $(`#tab-${tab}`).focus({ preventScroll: true });
}

async function pick(next) {
  tab = next;
  all = false;
  renderGames();
  $(`#tab-${tab}`).focus({ preventScroll: true });
}
$('#tabs').addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (b) pick(b.dataset.tab); });
$('#tabs').addEventListener('keydown', (e) => {
  const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
  if (step) pick(TABS[(TABS.indexOf(tab) + step + TABS.length) % TABS.length]);
});
$('#show-all').addEventListener('click', async (e) => {
  e.target.disabled = true;
  await load(on(tab)).catch(() => {});
  e.target.disabled = false;
  all = true;
  renderGames();
  const next = $('#games').children[FIRST];
  if (next) next.querySelector('a').focus({ preventScroll: true });
});

document.addEventListener('library:change', ({ detail }) => {
  if (detail.game && detail.game.name && !games.has(detail.gameId)) games.set(detail.gameId, detail.game);
  shelf = shelf.filter((g) => g.id !== detail.gameId);
  if (detail.status) shelf.unshift({ id: detail.gameId, status: detail.status });
  renderHero();
  renderGames();
});

// ---------- Friends ----------
// The latest four things friends did, one per friend and game. The feed has a separate entry
// for a score and for finishing the game, so the score wins.
function latest(feed) {
  const seen = new Map();
  for (const e of feed) {
    const key = `${e.userId}:${e.gameId}`;
    if (!seen.has(key)) seen.set(key, { ...e });
    else if (e.rating) seen.get(key).rating = e.rating;
  }
  return [...seen.values()].slice(0, 4);
}
function renderFriends(events) {
  const box = $('#friends');
  loaded(box);
  const shown = (events || []).filter((e) => games.has(e.gameId) || e.title);
  if (!events || (events.length && !shown.length)) { box.innerHTML = html`<p class="note">Couldn’t load what your friends did.</p>`; return; }
  if (!shown.length) {
    box.innerHTML = blanks(4);
    if (shelf.length) $('#friends-h').insertAdjacentHTML('afterend', String(html`<a class="btn btn-secondary btn-sm" href="/pages/social.html">Find friends</a>`));
    return;
  }
  box.innerHTML = html`${shown.map((e) => {
    const g = games.get(e.gameId) || { id: e.gameId, name: e.title };
    const said = e.rating ? `${e.username} gave ${g.name} ${e.rating}` : e.kind === 'playing' ? `${e.username} is playing ${g.name}` : `${e.username} finished ${g.name}`;
    return html`<article class="pic pic-friend">
      <a class="pic-link" href="${gameHref(g.id)}" aria-label="${said}">${artOf(g, 640)}
        <span class="on-pic by">${avatar(e.username, 46, '')}<span><span class="wide-only">${e.username}<br></span>${g.name}</span></span></a>
      <span class="face-at" aria-hidden="true">${chipFace(e.kind === 'playing' ? 'playing' : 'completed', e.rating)}</span>
    </article>`;
  })}`;
}

// ---------- Out this week ----------
const DAY = new Intl.DateTimeFormat('en-GB', { weekday: 'short' });
const FULL = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });
async function loadWeek(wanted) {
  const box = $('#week');
  const today = new Date();
  const days = weekOf(today);
  const isWanted = (id) => shelf.some((g) => g.id === id && g.status === 'wishlist');
  let out;
  try {
    const list = await rawg({ dates: `${isoDay(days[0])},${isoDay(days[6])}`, ordering: '-added', page_size: 40 });
    out = perDay(days, [...await wanted, ...list.results], isWanted);
  } catch (err) {
    const note = retry(upstreamMessage(err));
    note.querySelector('button').addEventListener('click', () => loadWeek(wanted));
    loaded(box);
    box.replaceChildren(note);
    return;
  }
  loaded(box);
  box.innerHTML = html`<ol class="week">${out.map(({ date, games: g }) => {
    const now = isoDay(date) === isoDay(today);
    return html`<li class="${g.length ? 'has' : ''} ${now ? 'is-today' : ''}">
      <p class="d num"><span class="sr-only">${FULL.format(date)}${now ? ', today' : ''}</span><b aria-hidden="true">${DAY.format(date)}</b><span aria-hidden="true">${date.getDate()}</span></p>
      ${g.length ? '' : html`<div class="none" role="img" aria-label="Nothing out"></div>`}</li>`;
  })}</ol>`;
  const items = [...box.querySelectorAll('li')];
  out.forEach((d, i) => items[i].append(...d.games.map((g) => gameCard(g, { width: 420 }))));
  if (!out.some((d) => d.games.length)) box.append(el(html`<div class="phone-only"><p class="note">Nothing comes out this week.</p></div>`));
  // Where the week is wider than the screen, start at today. A phone shows only the days with
  // a game, so there it starts at the next one.
  const seen = items.filter((li) => li.offsetWidth);
  const at = seen.find((li) => items.indexOf(li) >= items.findIndex((x) => x.classList.contains('is-today'))) || seen[seen.length - 1];
  if (at) box.scrollLeft = at.offsetLeft - seen[0].offsetLeft;
}

// ---------- Start ----------
$('#games').innerHTML = blanks(FIRST, 'pic');
$('#friends').innerHTML = blanks(4, 'pic');
const ready = (async () => {
  const [lib, mine, feed] = await Promise.all([library(), myReviews(), api('/api/feed?limit=20').then(latest).catch(() => null)]);
  shelf = [...lib].map(([id, status]) => ({ id, status }));
  reviews = mine;
  const wanted = on('wishlist').slice(0, 20);
  // Only what the page shows first; "Show all" and the other lists' long tails load when asked for.
  const finished = shelf.find((g) => g.status === 'completed'); // the hero, when it's all you have
  await load([...(finished ? [finished.id] : []), ...TABS.flatMap((t) => on(t).slice(0, all && t === tab ? undefined : FIRST)), ...wanted, ...(feed || []).map((e) => e.gameId)]).catch(() => {});
  renderHero();
  renderGames();
  renderFriends(feed);
  if (params().has('tab')) $('#games-h').scrollIntoView();
  return wanted.map((id) => games.get(id)).filter(Boolean);
})();
ready.catch(() => {
  // Our own server didn't answer: say so once, where your games would be.
  $('#hero').innerHTML = html`<h1 class="sr-only">Home</h1>`;
  $('#hero').classList.add('hero-none');
  loaded($('#hero'));
  loaded($('#friends'));
  const note = retry('Couldn’t load your games.');
  note.querySelector('button').addEventListener('click', () => location.reload());
  loaded($('#games'));
  $('#games').replaceChildren(note);
  $('#friends').closest('section').hidden = true;
});
loadWeek(ready.catch(() => []));
