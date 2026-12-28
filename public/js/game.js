// Game page: its art and scores, your score and review, how long it is, and what it is.
import './ui/nav.js';
import { api, rawg, library, myReviews, batch, fromDb, STATUS } from './ui/api.js';
import { html, el, icon, params, sentences } from './ui/dom.js';
import { artOf, coverImg, sized } from './ui/art.js';
import { avatar } from './ui/avatar.js';
import { ring } from './ui/ring.js';
import { scoreLine } from './ui/scoreLine.js';
import { lengthRows, lengthBars } from './ui/lengthBars.js';
import { statusControl } from './ui/statusControl.js';
import { gameCard } from './ui/gameCard.js';
import { loaded } from './ui/skeleton.js';
import { toast } from './ui/toast.js';
import { startMotion, fillRings } from './ui/motion.js';

startMotion();
const root = document.getElementById('game');
const hero = root.querySelector('.hero'); // stays: a clicked picture may still be growing into it
const id = Number(params().get('id'));
const blanks = (n) => html`${Array.from({ length: n }, () => html`<div class="pic"></div>`)}`;

function fail(err) {
  loaded(root);
  const notFound = !err || err.status === 404 || err.status === 400;
  root.innerHTML = html`<main class="band wrap"><h1>${notFound ? 'Game not found' : 'Couldn’t load this game'}</h1>
    <div class="note fail" role="alert"><span>${notFound ? 'There’s no game at this address.' : 'RAWG isn’t answering right now.'}</span>
      ${notFound
    ? html`<a class="btn btn-secondary btn-sm" href="/pages/discover.html">Find a game</a>`
    : html`<button type="button" class="btn btn-secondary btn-sm" id="retry">Try again</button>`}</div></main>`;
  const retry = root.querySelector('#retry');
  if (retry) retry.addEventListener('click', () => location.reload());
}

const average = (friends) => {
  const scores = friends.filter((f) => f.rating).map((f) => Number(f.rating));
  return scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
};
const HAS = { wishlist: 'wants to play it', playing: 'is playing it', completed: 'finished it' };
const day = (g, options) => new Date(`${g.released}T00:00:00`).toLocaleDateString('en-GB', options);

// review: yours, null for none, undefined when it couldn't be loaded.
function render(g, friends, review) {
  const upcoming = !g.released || new Date(`${g.released}T00:00:00`) > new Date();
  const [short, full] = sentences(g.description_raw || '');
  const facts = [
    ...(g.genres || []).map((x) => x.name),
    ...(g.parent_platforms || g.platforms || []).map((p) => p.platform.name),
    g.esrb_rating && g.esrb_rating.name,
    !g.released ? 'No release date yet' : upcoming ? `Out ${day(g, { day: 'numeric', month: 'short', year: 'numeric' })}` : day(g, { month: 'short', year: 'numeric' }),
    g.developers && g.developers[0] && g.developers[0].name,
  ].filter(Boolean);
  const genre = g.genres && g.genres[0];
  const unscored = friends.filter((f) => !f.rating && STATUS[fromDb[f.status]]);
  const size = g.name.length > 30 ? 'long' : g.name.length > 14 ? 'mid' : '';

  loaded(root);
  root.innerHTML = html`<main>
    <div class="wrap game-top">
      <section id="review" aria-labelledby="review-h">
        <div class="band-head review-head"><h2 id="review-h">Your score</h2><button type="button" class="linkbtn" id="delete-review" hidden>Delete</button></div>
        <div id="score"></div>
        ${unscored.length ? html`<ul class="havers">${unscored.map((f) => {
    const key = fromDb[f.status];
    return html`<li>${avatar(f.username, 28, '')}${icon(STATUS[key].icon, { cls: STATUS[key].cls })}<span>${f.username} ${HAS[key]}</span></li>`;
  })}</ul>` : ''}
      </section>
      <section aria-labelledby="what-h"><h2 id="what-h">What is it?</h2>
        ${short ? html`<p class="lead" id="about">${short}</p>` : ''}
        ${full !== short ? html`<button type="button" class="linkbtn" id="more" aria-expanded="false" aria-controls="about">Read more</button>` : ''}
        <ul class="chips">${facts.map((f) => html`<li class="chip">${f}</li>`)}</ul>
      </section>
    </div>

    <section class="wrap shots" id="shots" aria-label="Screenshots" aria-busy="true">${blanks(3)}</section>

    ${g.playtime ? html`<section class="band wrap" aria-labelledby="length-h"><div class="length"><h2 id="length-h">How long is it?</h2><div id="length" aria-busy="true"></div></div></section>` : ''}

    ${genre ? html`<section class="band wrap" id="similar" aria-labelledby="similar-h">
      <div class="band-head"><h2 id="similar-h">More like this</h2></div>
      <div class="pics" aria-busy="true">${blanks(4)}</div>
    </section>` : ''}
  </main>`;

  const art = hero.querySelector('.hero-art');
  // Over the small picture that came along, if one did.
  art.insertAdjacentHTML('beforeend', String(art.querySelector('img') ? coverImg(g.background_image, 1280, true) : artOf(g, 1280, true)));
  hero.querySelector('.hero-in').innerHTML = html`<div class="hero-main"><h1 id="name" class="${size}">${g.name}</h1><div class="flow" id="status"></div></div>
    <div class="rings">${ring(g.metacritic, 100, 'Critics', 76)}${ring(g.rating, 5, 'Players', 76)}${ring(average(friends), 10, 'Friends', 76)}</div>`;
  hero.removeAttribute('aria-label');
  hero.setAttribute('aria-labelledby', 'name');
  root.querySelector('main').prepend(hero);
  fillRings(hero);

  root.querySelector('#status').append(statusControl(g));
  const more = root.querySelector('#more');
  if (more) {
    more.addEventListener('click', () => {
      const open = more.getAttribute('aria-expanded') !== 'true';
      more.setAttribute('aria-expanded', String(open));
      more.textContent = open ? 'Read less' : 'Read more';
      root.querySelector('#about').textContent = open ? full : short;
    });
  }

  setUpReview(g, friends, review, upcoming);
  loadShots(g);
  loadLength(g);
  if (genre) loadSimilar(g, genre);
}

// ---------- Your score ----------
function setUpReview(g, friends, review, upcoming) {
  const box = root.querySelector('#score');
  if (review === undefined) { box.innerHTML = html`<p class="note">Couldn’t load your score. Reload the page to try again.</p>`; return; }
  if (upcoming && !review) { box.innerHTML = html`<p class="note">You can score it once it’s out.</p>`; return; }

  const del = root.querySelector('#delete-review');
  let score = 0;
  let saved = null;
  const line = scoreLine(0, (n) => { score = n; form.querySelector('.form-msg').textContent = ''; }, friends);
  const form = el(html`<form class="review-form">
    <textarea class="input" id="review-text" rows="1" maxlength="1000" aria-label="Your review" placeholder="What did you think?"></textarea>
    <button type="submit" class="btn btn-light">Save</button>
    <p class="form-msg err" role="alert"></p>
  </form>`);
  const text = form.querySelector('textarea');
  const save = form.querySelector('button');
  const msg = form.querySelector('.form-msg');
  const slider = line.querySelector('input');
  box.append(line, form);

  const show = (r) => {
    saved = r;
    score = r ? r.rating : 0;
    line.setValue(score);
    text.value = (r && r.review) || '';
    del.hidden = !r;
  };
  const post = (r) => api('/user-review', {
    method: 'POST',
    body: { gameId: g.id, rating: r.rating, review: r.review || null, gameName: g.name, releaseDate: g.released, metaRating: g.rating },
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!score) { msg.textContent = 'Pick a score first.'; slider.focus(); return; }
    save.disabled = true;
    msg.textContent = '';
    const r = { rating: score, review: text.value.trim() };
    try {
      await post(r);
      saved = r;
      del.hidden = false;
      toast('Score saved');
    } catch (err) {
      msg.textContent = `Couldn’t save. ${err.message}`;
    } finally {
      save.disabled = false;
    }
  });
  del.addEventListener('click', async () => {
    const prev = saved;
    del.disabled = true;
    try {
      await api(`/user-review/${g.id}`, { method: 'DELETE' });
      show(null);
      slider.focus({ preventScroll: true }); // the button that had focus is gone
      toast('Score deleted', { undo: () => post(prev).then(() => show(prev)).catch(() => toast('Couldn’t bring it back. Try again.')) });
    } catch (err) {
      msg.textContent = `Couldn’t delete. ${err.message}`;
    } finally {
      del.disabled = false;
    }
  });

  show(review);
  if (location.hash === '#review') {
    root.querySelector('#review').scrollIntoView();
    slider.focus({ preventScroll: true });
  }
}

// ---------- The parts that load on their own ----------
async function loadShots(g) {
  const box = root.querySelector('#shots');
  const { results = [] } = await api(`/rawg/games/${g.id}/screenshots`).catch(() => ({}));
  const shots = results.slice(0, 3);
  loaded(box);
  box.hidden = !shots.length;
  box.innerHTML = html`${shots.map((s, i) => html`<div class="pic"><a class="pic-link" href="${s.image}" target="_blank" rel="noopener noreferrer" aria-label="Screenshot ${i + 1}, full size in a new tab"><img src="${sized(s.image, 640)}" alt=""></a></div>`)}`;
}

async function loadLength(g) {
  if (!g.playtime) return;
  const finished = [...await library().catch(() => [])].filter(([, s]) => s === 'completed').map(([x]) => x);
  // ponytail: compares with your latest 40 finished games, which is one request.
  const mine = finished.length ? Object.values(await batch(finished.slice(0, 40)).catch(() => ({}))) : [];
  const box = root.querySelector('#length');
  loaded(box);
  box.innerHTML = lengthBars(lengthRows(g, mine));
}

async function loadSimilar(g, genre) {
  const sec = root.querySelector('#similar');
  const grid = sec.querySelector('.pics');
  const [data, reviews] = await Promise.all([rawg({ genres: genre.slug, ordering: '-added', page_size: 8 }).catch(() => ({ results: [] })), myReviews()]);
  const games = data.results.filter((x) => x.id !== g.id).slice(0, 4);
  loaded(grid);
  sec.hidden = !games.length;
  grid.replaceChildren(...games.map((x) => gameCard(x, { reviews })));
}

(async () => {
  if (!id) { fail(null); return; }
  try {
    const [game, friends, review] = await Promise.all([
      api(`/rawg/games/${id}`),
      api(`/api/games/${id}/friends`).catch(() => []),
      api(`/user-review/${id}`).catch((err) => (err.status === 404 ? null : undefined)),
    ]);
    document.title = `${game.name} · MetaPlay`;
    render(game, friends, review);
  } catch (err) {
    fail(err);
  }
})();
