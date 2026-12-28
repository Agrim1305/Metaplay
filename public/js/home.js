// Home: what's happening in games. The RAWG lists are the same for everyone; "Keep playing",
// "Played any of these?" and Friends come from your account. Every section loads and fails alone.
import './ui/nav.js';
import { api, library, games, details, homeList, isoDay, gameHref, genreOf, about, STATUS } from './ui/api.js';
import { html, el, icon, ago } from './ui/dom.js';
import { artOf } from './ui/art.js';
import { avatar } from './ui/avatar.js';
import { changeStatus, retryLibrary, wantButton } from './ui/statusControl.js';
import { section, loaded } from './ui/skeleton.js';
import { tile, row, rows, pic, scoreNum, dayBox, dayOf, tilesWait, rowsWait } from './ui/rows.js';
import { picker } from './ui/picker.js';
import { yourGames } from './ui/yourGames.js';

const $ = (s) => document.querySelector(s);
const line = (text) => html`<p class="q">${text}</p>`;
const put = (box, list, none) => { if (list.length) box.replaceChildren(rows(list)); else box.innerHTML = line(none); };

// ---------- The feature, and New and popular without it ----------
const month = homeList('month');
section($('#feature'), html`<div class="feat"></div>`, retried(month, 'month'), ([game]) => {
  if (!game) { $('#feature').innerHTML = line('No big new games this month.'); return; }
  const what = about(game);
  $('#feature').innerHTML = html`<div class="feat">${artOf(game, 1280, true)}
    <div class="feat-in"><div class="feat-x"><h2>${game.name}</h2><p>Most added new game this month.${what ? ` ${what}.` : ''}</p></div>
    <a class="btn btn-secondary" href="${gameHref(game.id)}">See the game</a></div></div>`;
  $('#feature .feat-x').after(wantButton(game, { text: true }));
});
section($('#popular'), tilesWait(6), async () => {
  const [list, top] = await Promise.all([homeList('popular'), month.catch(() => [])]);
  return list.filter((g) => !top.some((t) => t.id === g.id)).slice(0, 6);
}, (list) => { $('#popular').innerHTML = list.length ? html`${list.map(tile)}` : line('Nothing new right now.'); });

// The request already on its way first, a new one when "Try again" is pressed.
function retried(first, list) {
  let asked = false;
  return () => { const p = asked ? homeList(list) : first; asked = true; return p; };
}

// ---------- Out this week, Coming soon, Best of the past year ----------
const WEEKDAY = new Intl.DateTimeFormat('en-GB', { weekday: 'long' });
section($('#week'), rowsWait(5, true), () => homeList('week'), (list) => put($('#week'), list.map((g) => {
  const day = dayOf(g.released);
  return row({ href: gameHref(g.id), before: pic(g, 200), title: g.name, after: wantButton(g),
    sub: g.released === isoDay(new Date()) ? 'Today' : `${WEEKDAY.format(day)} ${day.getDate()}` });
}), 'Nothing big comes out this week.'));
section($('#soon'), rowsWait(5), () => homeList('soon'), (list) => put($('#soon'), list.map((g) => (
  row({ href: gameHref(g.id), before: dayBox(g.released), title: g.name, sub: genreOf(g), after: wantButton(g) }))), 'No big releases with a date yet.'));
section($('#best'), rowsWait(5), () => homeList('best'), (list) => put($('#best'), list.map((g, i) => (
  row({ href: gameHref(g.id), before: html`<span class="rank num" aria-hidden="true">${i + 1}</span>`, title: g.name, sub: genreOf(g),
    after: scoreNum(g.metacritic, g.metacritic / 10, 'Critics') }))), 'Critics haven’t scored this year’s games yet.'));

// ---------- Friends ----------
// The latest five things friends did, one per friend and game. The feed has a separate entry
// for a score and for finishing the game, so the score wins.
function latest(feed) {
  const seen = new Map();
  for (const e of feed) {
    const key = `${e.userId}:${e.gameId}`;
    if (!seen.has(key)) seen.set(key, { ...e });
    else if (e.rating) seen.get(key).rating = e.rating;
  }
  return [...seen.values()].slice(0, 5);
}
section($('#friends'), rowsWait(5), async () => {
  const feed = latest(await api('/api/feed?limit=30'));
  await details(feed.map((e) => e.gameId)).catch(() => {}); // names; the feed often has its own
  return feed;
}, (feed) => {
  $('#friends-h').nextElementSibling.hidden = !feed.length; // "Find friends" goes there too
  if (!feed.length) {
    $('#friends').innerHTML = html`<p class="q">See what your friends are playing and how they score it.</p><a class="btn btn-secondary btn-under" href="/pages/social.html">Find friends</a>`;
    return;
  }
  put($('#friends'), feed.map((e) => {
    const name = (games.get(e.gameId) || {}).name || e.title || 'a game';
    const s = STATUS[e.kind === 'playing' ? 'playing' : 'completed'];
    return row({ href: gameHref(e.gameId), before: avatar(e.username, 36, ''), sub: ago(e.at),
      title: `${e.username} ${e.rating ? 'scored' : e.kind === 'playing' ? 'started' : 'finished'} ${name}`,
      after: e.rating ? scoreNum(e.rating) : icon(s.icon, { cls: s.cls }) });
  }));
});

// ---------- Keep playing ----------
// The two games you're playing that you changed last. How many there were is remembered, so the
// next visit leaves room for them from the start.
const ROOM = 'home:playing';
const card = (g) => {
  const node = el(html`<article class="pc"><a href="${gameHref(g.id)}">${pic(g, 420)}<span class="pc-m"><b>${g.name}</b><span class="q">${about(g)}</span></span></a>
    <button type="button" class="btn btn-secondary">${icon('check', { size: 15, cls: 'c-done' })}I beat it</button></article>`);
  node.querySelector('button').addEventListener('click', () => changeStatus(g, 'completed'));
  return node;
};
let shelf = []; // [{ id, status }], latest change first
let shown = '';
async function keepPlaying() {
  const box = $('#playing');
  const ids = shelf.filter((g) => g.status === 'playing').slice(0, 2).map((g) => g.id);
  try { localStorage.setItem(ROOM, ids.length); } catch { /* storage is off */ }
  $('#playing-sec').hidden = !ids.length;
  if (shown === String(ids)) return;
  shown = String(ids);
  const hadFocus = box.contains(document.activeElement);
  const paint = () => {
    if (shown !== String(ids)) return;
    box.replaceChildren(...ids.map((id) => games.get(id)).filter(Boolean).map(card));
    if (hadFocus) (box.querySelector('button') || $('#playing-h')).focus({ preventScroll: true });
  };
  if (ids.every((id) => games.has(id))) paint();
  else await section(box, playingWait(ids.length), () => details(ids), paint);
}
const playingWait = (n) => html`${Array.from({ length: n }, () => html`<div class="pc"></div>`)}`;
document.addEventListener('library:change', ({ detail }) => {
  if (detail.game && detail.game.background_image && !games.has(detail.gameId)) games.set(detail.gameId, detail.game);
  shelf = shelf.filter((g) => g.id !== detail.gameId);
  if (detail.status) shelf.unshift({ id: detail.gameId, status: detail.status });
  keepPlaying();
});

// ---------- Played any of these? ----------
const FEW = 5; // finished games
function pickSome(lib) {
  $('#pick-sec').hidden = false;
  section($('#pick'), tilesWait(6), () => homeList('known'), (known) => {
    const some = known.filter((g) => !lib.has(g.id)).slice(0, 6);
    if (!some.length) { $('#pick-sec').hidden = true; return; }
    const said = $('#pick-n').textContent;
    $('#pick').replaceChildren(...picker(some, (n) => { $('#pick-n').textContent = n ? `${n} added to your profile.` : said; }));
  });
}

// ---------- Your part of the page ----------
let mine = null;
async function personal() {
  let lib;
  try {
    lib = await library();
  } catch {
    $('#no-library').hidden = false;
    $('#playing-sec').hidden = true;
    return;
  }
  $('#no-library').hidden = true;
  shelf = [...lib].map(([id, status]) => ({ id, status }));
  keepPlaying();
  if (shelf.filter((g) => g.status === 'completed').length < FEW && $('#pick-sec').hidden) pickSome(new Map(lib));
  mine ||= yourGames($('#games-sec'));
}
$('#no-library button').addEventListener('click', retryLibrary);
document.addEventListener('library:retry', personal);

let room = 0;
try { room = Math.min(2, Number(localStorage.getItem(ROOM)) || 0); } catch { /* storage is off */ }
if (room) { $('#playing-sec').hidden = false; $('#playing').innerHTML = playingWait(room); }
personal();
