// Profile: who you are, your biggest games and how you score.
// ?view=reviews lists every score and review (old links to "Your reviews" land here).
import './ui/nav.js';
import { api, me, library, loadReviews, batch, gameHref, STATUS } from './ui/api.js';
import { html, el, icon, params, ago } from './ui/dom.js';
import { artOf, coverImg } from './ui/art.js';
import { avatar } from './ui/avatar.js';
import { treemap } from './ui/treemap.js';
import { scoreStacks } from './ui/scoreStacks.js';
import { chipFace } from './ui/gameCard.js';
import { toast } from './ui/toast.js';
import { loaded } from './ui/skeleton.js';

const $ = (s) => document.querySelector(s);
const COVER = 6; // pictures across the top
const again = (message) => {
  const note = el(html`<p class="note" role="alert"><span>${message}</span><button type="button" class="btn btn-secondary btn-sm">Try again</button></p>`);
  note.querySelector('button').addEventListener('click', () => location.reload());
  return note;
};
const findOne = html`<a class="btn btn-primary" href="/pages/discover.html">Find a game</a>`;

function renderTop(user, lib, games) {
  const count = (s) => [...lib.values()].filter((x) => x === s).length;
  const ids = (s) => [...lib].filter(([, x]) => x === s).map(([id]) => id);
  const art = [...ids('completed'), ...ids('playing'), ...ids('wishlist')].map((id) => games[id]).filter((g) => g && g.background_image).slice(0, COVER);
  $('#cover').innerHTML = html`${Array.from({ length: COVER }, (_, i) => html`<span><span>${art[i] ? coverImg(art[i].background_image, 640, true) : ''}</span></span>`)}`;
  $('#who').innerHTML = html`
    <span class="who-av">${avatar(user.username, 148, '')}</span>
    <h1 class="${user.username.length > 12 ? 'long' : ''}">${user.username}</h1>
    ${user.bio ? html`<p class="who-bio">${user.bio}</p>` : ''}
    <ul class="who-counts">${['completed', 'playing', 'wishlist'].map((s) => html`<li><a href="/pages/dashboard.html?tab=${s}">
      ${icon(STATUS[s].icon, { size: 32, cls: STATUS[s].cls })}<span class="num">${count(s)}</span><span class="who-label">${STATUS[s].label}</span></a></li>`)}</ul>`;
  loaded($('#who'));
}

function renderBiggest(finished, games) {
  const box = $('#biggest');
  loaded(box);
  const known = finished.map((id) => games[id]).filter(Boolean);
  if (!finished.length) box.innerHTML = html`<div class="blank-tree" aria-hidden="true">${Array.from({ length: 5 }, () => html`<span></span>`)}</div><p class="empty-act">${findOne}</p>`;
  else if (!known.length) box.replaceChildren(again('Couldn’t load your games.'));
  else box.innerHTML = String(treemap(known)) || html`<p class="note">RAWG doesn’t know how long your finished games are.</p>`;
}

function renderScores(reviews, games) {
  const box = $('#scores');
  loaded(box);
  if (!reviews) { box.replaceChildren(again('Couldn’t load your scores.')); return; }
  const rated = [...reviews.values()].map((r) => ({ rating: r.rating, game: games[r.gameId] || { id: r.gameId, name: r.gameName || 'Details unavailable' } }));
  box.innerHTML = scoreStacks(rated);
  $('#all-reviews').hidden = !rated.length;
}

// ---------- Every review ----------
function renderReviews(reviews, games) {
  const main = $('#profile');
  main.innerHTML = html`<section class="wrap page-top" aria-labelledby="rv-h">
    <a class="btn btn-secondary btn-sm" href="/pages/profile.html">${icon('arrow_back')}Profile</a>
    <h1 class="page-h" id="rv-h">Your reviews</h1><div id="rv"></div></section>`;
  const box = $('#rv');
  if (!reviews) { box.replaceChildren(again('Couldn’t load your reviews.')); return; }
  const list = el(html`<ul class="rv"></ul>`);
  const empty = () => { box.innerHTML = html`<p class="note"><span>You haven’t scored a game yet.</span>${findOne}</p>`; };
  const row = (r) => {
    const g = games[r.gameId] || { id: r.gameId, name: r.gameName || 'Details unavailable' };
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
$('#cover').innerHTML = html`${Array.from({ length: COVER }, () => html`<span></span>`)}`;
(async () => {
  let user; let lib;
  const mine = loadReviews().catch(() => null);
  try {
    [user, lib] = await Promise.all([me(), library()]);
  } catch {
    $('#profile').innerHTML = html`<section class="wrap page-top"><h1 class="page-h">Profile</h1><div id="failed"></div></section>`;
    $('#failed').append(again('Couldn’t load your profile.'));
    return;
  }
  const reviews = await mine;
  const finished = [...lib].filter(([, s]) => s === 'completed').map(([id]) => id);
  const others = [...lib].filter(([, s]) => s !== 'completed').map(([id]) => id).slice(0, COVER);
  // ponytail: the latest 200 finished games, five requests; ask in parallel if libraries outgrow it.
  const wanted = params().get('view') === 'reviews' ? [] : [...finished.slice(0, 200), ...others];
  const games = await batch([...(reviews ? reviews.keys() : []), ...wanted]).catch(() => ({}));
  if (params().get('view') === 'reviews') {
    document.title = 'Your reviews · MetaPlay';
    renderReviews(reviews, games);
    return;
  }
  renderTop(user, lib, games);
  renderBiggest(finished, games);
  renderScores(reviews, games);
})();
