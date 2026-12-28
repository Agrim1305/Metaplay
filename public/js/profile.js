// Profile: your own dashboard. Your games, how you score, what you play and what's coming out.
// ?tab= opens one of your lists; ?view=reviews lists every score and review.
import './ui/nav.js';
import { api, me, library, loadReviews, games, details, homeList, gameHref, genreOf, isoDay, STATUS } from './ui/api.js';
import { html, el, icon, params, ago } from './ui/dom.js';
import { artOf } from './ui/art.js';
import { avatar } from './ui/avatar.js';
import { treemap } from './ui/treemap.js';
import { scoreColor } from './ui/ring.js';
import { genreCounts } from './ui/progress.js';
import { hasRealDate } from './ui/releaseSchedule.js';
import { chipFace } from './ui/gameCard.js';
import { wantButton } from './ui/statusControl.js';
import { toast } from './ui/toast.js';
import { section, loading, loaded, failed, roomFor, keepRoom } from './ui/skeleton.js';
import { row, rows, pic, scoreNum, dayBox, tilesWait, rowsWait } from './ui/rows.js';
import { picker } from './ui/picker.js';
import { yourGames } from './ui/yourGames.js';
import { startMotion, growBars, countUp } from './ui/motion.js';

const $ = (s) => document.querySelector(s);
startMotion();
const again = (message) => failed(message, () => location.reload());
const findOne = html`<a class="btn btn-primary" href="/pages/discover.html">Find a game</a>`;
const LATEST = 3; // reviews
const TOP = 5; // genres, and rows on the right

let shelf = []; // [{ id, status }], latest change first
let reviews = new Map();
const on = (status) => shelf.filter((g) => g.status === status).map((g) => g.id);
const known = (ids) => ids.map((id) => games.get(id)).filter(Boolean);

// ---------- The parts ----------
function renderTop(user) {
  $('#who').innerHTML = html`${avatar(user.username, 68, '')}
    <div class="you-in"><h1>${user.username}</h1>${user.bio ? html`<p class="q">${user.bio}</p>` : ''}</div>
    <ul class="counts" id="counts"></ul>
    <a class="btn btn-secondary" href="/pages/edit_profile.html" aria-label="Edit profile">Edit</a>`;
  loaded($('#who'));
}
function renderCounts() {
  $('#counts').hidden = !shelf.length;
  $('#counts').innerHTML = html`${['completed', 'playing', 'wishlist'].map((s) => html`<li>${icon(STATUS[s].icon, { size: 18, cls: STATUS[s].cls })}<span class="num">${on(s).length}</span><span class="q">${STATUS[s].label}</span></li>`)}`;
}

function renderScores() {
  const scores = [...reviews.values()].map((r) => r.rating);
  $('#scores-sec').hidden = !scores.length;
  if (!scores.length) return;
  const each = Array.from({ length: 10 }, (_, i) => scores.filter((n) => n === i + 1).length);
  const most = Math.max(...each);
  $('#average').innerHTML = html`Average <span class="num">${(scores.reduce((a, b) => a + b) / scores.length).toFixed(1)}</span>`;
  $('#scores').innerHTML = html`<ol class="hist">${each.map((n, i) => html`<li>
    <i style="height:${(n / most) * 82}px${n ? html`;background:${scoreColor(i + 1)}` : ''}"></i>
    <span class="num"><span class="sr-only">${n} ${n === 1 ? 'game' : 'games'} scored </span>${i + 1}</span></li>`)}</ol>`;
  growBars('scores', $('#scores').querySelectorAll('i'));
}

function renderReviews() {
  const written = [...reviews.values()].filter((r) => r.review).slice(0, LATEST);
  $('#reviews-sec').hidden = !written.length;
  $('#reviews').replaceChildren(rows(written.map((r) => {
    const g = games.get(r.gameId) || { id: r.gameId, name: r.gameName || 'Details unavailable' };
    return row({ href: gameHref(g.id), before: pic(g, 200), title: g.name, sub: r.review, after: scoreNum(r.rating, r.rating, 'You scored it') });
  })));
}

const usual = (g) => (g.playtime ? `About ${g.playtime} hour${g.playtime === 1 ? '' : 's'}` : genreOf(g));
const listed = new Set(); // what "Coming out" already shows: a game you take off your list keeps its row
// Each: its section, the games it is about, and what it makes of them ('' or [] when nothing).
const PARTS = [
  ['longest', () => on('completed'), treemap],
  ['genres', () => shelf.map((g) => g.id), (all) => {
    const top = genreCounts(all).slice(0, TOP);
    return top.length ? html`<ul>${top.map((g) => html`<li class="genre-row"><span>${g.name}</span><i style="width:${(g.count / top[0].count) * 100}%"></i><span class="num">${g.count}<span class="sr-only"> ${g.count === 1 ? 'game' : 'games'}</span></span></li>`)}</ul>` : '';
  }],
  ['now', () => on('playing').slice(0, TOP), (all) => all.map((g) => row({ href: gameHref(g.id), before: pic(g, 200), title: g.name, sub: usual(g), after: icon('play_arrow', { cls: 'c-play' }) }))],
  ['soon', () => [...new Set([...on('wishlist'), ...listed])], (all) => {
    const today = isoDay(new Date());
    const coming = all.filter((g) => hasRealDate(g) && g.released >= today).sort((a, b) => a.released.localeCompare(b.released)).slice(0, TOP);
    coming.forEach((g) => listed.add(g.id));
    return coming.map((g) => row({ href: gameHref(g.id), before: dayBox(g.released, g.released === today), title: g.name, sub: genreOf(g), after: wantButton(g) }));
  }],
];
const drawn = {}; // part -> the games it was drawn for; the same games are left alone, focus and all
function renderParts() {
  for (const [id, of, make] of PARTS) {
    const about = String(of().sort((a, b) => a - b));
    if (drawn[id] === about) continue;
    drawn[id] = about;
    const out = make(known(of()));
    $(`#${id}-sec`).hidden = Array.isArray(out) ? !out.length : !String(out);
    if (Array.isArray(out)) $(`#${id}`).replaceChildren(rows(out)); else $(`#${id}`).innerHTML = out;
    if (id === 'genres') growBars('genres', $('#genres').querySelectorAll('i'), true);
  }
}
function waitForParts() {
  for (const [id, of] of PARTS) {
    $(`#${id}-sec`).hidden = !of().length;
    loading($(`#${id}`), id === 'longest' ? html`<div class="tree"></div>` : rowsWait(Math.min(of().length, TOP), id === 'now'));
  }
}
async function loadParts() {
  waitForParts();
  try {
    await details([...shelf.map((g) => g.id), ...reviews.keys()]);
  } catch {
    PARTS.forEach(([id]) => { loaded($(`#${id}`)); $(`#${id}`).replaceChildren(failed('Couldn’t load your games.', loadParts)); });
    renderReviews();
    return;
  }
  PARTS.forEach(([id]) => { loaded($(`#${id}`)); delete drawn[id]; });
  renderParts();
  renderReviews();
}

// ---------- A new account ----------
// Stays for this visit, so nothing moves away while you pick; what you pick shows up under it.
function pickSome(lib) {
  $('#pick-sec').hidden = false;
  section($('#pick'), tilesWait(12), () => homeList('known'), (list) => {
    const some = list.filter((g) => !lib.has(g.id)).slice(0, 12);
    const said = $('#pick-n').textContent;
    $('#pick').replaceChildren(...picker(some, (n) => { $('#pick-n').textContent = n ? `${n} added to your profile.` : said; }));
  });
}

// ---------- Every review ----------
async function everyReview() {
  document.title = 'Your reviews · MetaPlay';
  const reviews = await loadReviews().catch(() => null);
  if (reviews) await details([...reviews.keys()]).catch(() => {});
  const main = $('#profile');
  main.innerHTML = html`<section class="page-top" aria-labelledby="rv-h">
    <a class="btn btn-secondary btn-sm" href="/pages/profile.html">${icon('arrow_back')}Profile</a>
    <h1 class="page-h" id="rv-h">Your reviews</h1><div id="rv"></div></section>`;
  const box = $('#rv');
  if (!reviews) { box.replaceChildren(again('Couldn’t load your reviews.')); return; }
  const list = el(html`<ul class="rv"></ul>`);
  const empty = () => { box.innerHTML = html`<p class="note"><span>You haven’t scored a game yet.</span>${findOne}</p>`; };
  const row = (r) => {
    const g = games.get(r.gameId) || { id: r.gameId, name: r.gameName || 'Details unavailable' };
    const li = el(html`<li>
      <div class="pic">
        <a class="pic-link" href="${gameHref(g.id)}">${artOf(g, 640)}<b class="on-pic"><span>${g.name}</span></b></a>
        <span class="face-at"><span class="sr-only">You scored it </span>${chipFace(null, r.rating)}</span>
      </div>
      <div class="rv-text">
        <p>${r.review || ''}</p>
        <div class="flow"><span class="muted rv-when">${ago(r.updatedAt || r.createdAt)}</span>
          <a class="btn btn-secondary btn-sm" href="${gameHref(g.id)}#review" aria-label="Edit your review of ${g.name}">Edit</a>
          <button type="button" class="btn btn-secondary btn-sm" aria-label="Delete your review of ${g.name}">Delete</button></div>
      </div></li>`);
    const del = li.querySelector('button');
    del.addEventListener('click', async () => {
      del.disabled = true;
      try {
        await api(`/user-review/${r.gameId}`, { method: 'DELETE' });
      } catch (err) {
        del.disabled = false;
        toast(`Couldn’t delete. ${err.message}`);
        return;
      }
      del.disabled = false;
      const next = li.nextElementSibling;
      const to = next || li.previousElementSibling;
      li.remove();
      if (to) to.querySelector('a').focus({ preventScroll: true }); else { empty(); box.querySelector('a').focus({ preventScroll: true }); }
      toast('Score deleted', { undo: async () => {
        try {
          await api('/user-review', { method: 'POST', body: { gameId: r.gameId, rating: r.rating, review: r.review || null, gameName: r.gameName || g.name, releaseDate: g.released, metaRating: g.rating } });
        } catch { toast('Couldn’t bring it back. Try again.'); return; }
        if (!list.isConnected) box.replaceChildren(list);
        list.insertBefore(li, next && next.isConnected ? next : null);
      } });
    });
    return li;
  };
  if (!reviews.size) { empty(); return; }
  list.append(...[...reviews.values()].map(row));
  box.replaceChildren(list);
}

// ---------- Start ----------
async function dashboard() {
  const mine = loadReviews().catch(() => new Map());
  const before = roomFor('games', 4);
  $('#who').classList.toggle('you-new', !before);
  if (before) loading($('#games-sec'), html`<div class="hd"></div><div class="g4">${tilesWait(Math.min(before, 8))}</div>`);
  else { $('#pick-sec').hidden = false; $('#pick').innerHTML = tilesWait(12); }
  let user; let lib;
  try {
    [user, lib] = await Promise.all([me(), library()]);
  } catch {
    $('#profile').innerHTML = html`<section class="page-top"><h1 class="page-h">Profile</h1><div id="failed"></div></section>`;
    $('#failed').append(again('Couldn’t load your profile.'));
    return;
  }
  loaded($('#games-sec'));
  shelf = [...lib].map(([id, status]) => ({ id, status }));
  keepRoom('games', (on('completed').length || on('playing').length || on('wishlist').length));
  $('#games-sec').hidden = !shelf.length;
  $('#pick-sec').hidden = true;
  renderTop(user);
  renderCounts();
  if (shelf.length) countUp('counts', document.querySelectorAll('#counts .num'));
  if (!on('completed').length) pickSome(new Map(lib));
  document.addEventListener('library:change', ({ detail }) => {
    if (detail.game && detail.game.genres && !games.has(detail.gameId)) games.set(detail.gameId, detail.game);
    shelf = shelf.filter((g) => g.id !== detail.gameId);
    if (detail.status) shelf.unshift({ id: detail.gameId, status: detail.status });
    renderCounts();
    renderParts();
  });
  reviews = await mine; // before the rest is laid out: "How you score" comes first in its column
  renderScores();
  waitForParts();
  const first = yourGames($('#games-sec'));
  await first; // its games are asked for once, not twice
  await loadParts();
}
if (params().get('view') === 'reviews') everyReview(); else dashboard();
