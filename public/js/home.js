// Home: what's happening in games. The RAWG lists are the same for everyone; "Keep playing",
// "Played any of these?" and Friends come from your account. Every section loads and fails alone.
import './ui/nav.js';
import { api, library, games, details, homeList, isoDay, gameHref, genreOf, about, STATUS } from './ui/api.js';
import { html, icon, ago } from './ui/dom.js';
import { artOf } from './ui/art.js';
import { avatar } from './ui/avatar.js';
import { retryLibrary, wantButton } from './ui/statusControl.js';
import { section, roomFor, keepRoom } from './ui/skeleton.js';
import { tile, row, rows, pic, scoreNum, dayBox, dayOf, tilesWait, rowsWait } from './ui/rows.js';
import { picker } from './ui/picker.js';
import { scoreColor } from './ui/ring.js';
import { keepPlaying } from './ui/keepPlaying.js';
import { startMotion } from './ui/motion.js';

startMotion({ flip: true });
const $ = (s) => document.querySelector(s);
const line = (text) => html`<p class="q">${text}</p>`;
const put = (box, list, none) => {
  keepRoom(box.id, list.length);
  if (list.length) box.replaceChildren(rows(list)); else box.innerHTML = line(none);
};
const wait = (id, wide) => { const n = Math.min(5, roomFor(id, 5)); return n ? rowsWait(n, wide) : html`<p class="q">&nbsp;</p>`; };

// ---------- The feature, and New and popular without it ----------
const month = homeList('month');
section($('#feature'), html`<div class="feat"></div>`, retried(month, () => homeList('month')), ([game]) => {
  if (!game) { $('#feature').innerHTML = line('No big new games this month.'); return; }
  const what = about(game);
  $('#feature').innerHTML = html`<div class="feat">${artOf(game, 1280, true)}
    <div class="feat-in"><div class="feat-x"><h2>${game.name}</h2><p>Most added new game this month.${what ? ` ${what}.` : ''}</p></div>
    <a class="btn btn-secondary" href="${gameHref(game.id)}">See the game</a></div></div>`;
  $('#feature .feat-x').after(wantButton(game, { text: true }));
});
const without = (list, shown) => list.filter((g) => !shown.some((s) => s.id === g.id));
const loadPopular = async () => without(...await Promise.all([homeList('popular'), month.catch(() => [])])).slice(0, 6);
const popular = loadPopular();
section($('#popular'), tilesWait(6), retried(popular, loadPopular), (list) => { $('#popular').innerHTML = list.length ? html`${list.map(tile)}` : line('Nothing new right now.'); });

// The request already on its way first, a new one when "Try again" is pressed.
function retried(first, load) {
  let asked = false;
  return () => { const p = asked ? load() : first; asked = true; return p; };
}

// ---------- Out this week or Just out, Coming soon, Best of the past year ----------
const WEEKDAY = new Intl.DateTimeFormat('en-GB', { weekday: 'long' });
const DATE = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long' });
section($('#week'), wait('week', true), async () => {
  const week = await homeList('week');
  if (week.length) return { week };
  const [recent, ...shown] = await Promise.all([homeList('recent'), month.catch(() => []), popular.catch(() => [])]);
  return { week, recent: without(recent, shown.flat()).slice(0, 5) };
}, ({ week, recent = [] }) => {
  $('#week-h').textContent = recent.length ? 'Just out' : 'Out this week';
  put($('#week'), [...week, ...recent].map((g) => {
    const day = dayOf(g.released);
    return row({ href: gameHref(g.id), before: pic(g, 200), title: g.name, after: wantButton(g),
      sub: recent.length ? DATE.format(day) : g.released === isoDay(new Date()) ? 'Today' : `${WEEKDAY.format(day)} ${day.getDate()}` });
  }), 'Nothing big comes out this week.');
});
section($('#soon'), wait('soon'), () => homeList('soon'), (list) => put($('#soon'), list.map((g) => (
  row({ href: gameHref(g.id), before: dayBox(g.released), title: g.name, sub: genreOf(g), after: wantButton(g) }))), 'No big releases with a date yet.'));
section($('#best'), wait('best'), () => homeList('best'), (list) => put($('#best'), list.map((g, i) => (
  row({ href: gameHref(g.id), before: html`<span class="rank num" aria-hidden="true">${i + 1}</span>`, title: g.name, sub: genreOf(g),
    after: html`<span class="sr-only">Players’ rating ${g.rating.toFixed(1)} out of 5</span><span class="num" aria-hidden="true" style="color:${scoreColor(g.rating * 2)}">${g.rating.toFixed(1)}<span class="of">/5</span></span>` }))), 'Not enough ratings for this year’s games yet.'));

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
section($('#friends'), wait('friends'), async () => {
  const feed = latest(await api('/api/feed?limit=30'));
  await details(feed.map((e) => e.gameId)).catch(() => {}); // names; the feed often has its own
  return feed;
}, (feed) => {
  $('#friends-h').nextElementSibling.hidden = !feed.length; // "Find friends" goes there too
  if (!feed.length) {
    keepRoom('friends', 0);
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

// ---------- Played any of these? ----------
const FEW = 5; // finished games
let picking = false;
if (roomFor('pick', 1)) { $('#pick-sec').hidden = false; $('#pick').innerHTML = tilesWait(6); } // a new account always gets it
function pickSome(lib) {
  picking = true;
  $('#pick-sec').hidden = false;
  section($('#pick'), tilesWait(6), () => homeList('known'), (known) => {
    const some = known.filter((g) => !lib.has(g.id)).slice(0, 6);
    if (!some.length) { $('#pick-sec').hidden = true; return; }
    const said = $('#pick-n').textContent;
    $('#pick').replaceChildren(...picker(some, (n) => { $('#pick-n').textContent = n ? `${n} added to your profile.` : said; }));
  });
}

// ---------- Your part of the page ----------
const showPlaying = keepPlaying($('#playing-sec'));
async function personal() {
  let lib;
  try {
    lib = await library();
  } catch {
    $('#no-library').hidden = false;
    showPlaying(null);
    if (!picking) $('#pick-sec').hidden = true;
    return;
  }
  $('#no-library').hidden = true;
  showPlaying(lib);
  const few = [...lib.values()].filter((status) => status === 'completed').length < FEW;
  keepRoom('pick', few ? 1 : 0);
  if (picking) return;
  if (few) pickSome(new Map(lib)); else $('#pick-sec').hidden = true;
}
$('#no-library button').addEventListener('click', retryLibrary);
document.addEventListener('library:retry', personal);
personal();
