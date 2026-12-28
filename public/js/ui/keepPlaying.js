// "Keep playing": the two games you're playing that you changed last, each with "I beat it".
// That saves the game as finished straight away. The card then asks for your score and leaves once
// you pick one; leave it alone and the game stays finished without a score. Undo puts both back.
import { api, library, loadReviews, games, details, gameHref, about } from './api.js';
import { html, el, icon } from './dom.js';
import { pic } from './rows.js';
import { scoreColor } from './ring.js';
import { section, roomFor, keepRoom } from './skeleton.js';
import { setStatus, inTurn } from './statusControl.js';
import { toast } from './toast.js';
import { moves, showCells, fillCells, closeGap } from './motion.js';

const MOST = 2;
const TOO_SOON = 400; // ms: the second half of a double click on "I beat it" isn't a score
const wait = (n) => html`${Array.from({ length: n }, () => html`<div class="pc"></div>`)}`;

export function keepPlaying(sec) {
  const box = sec.querySelector('.pl');
  let shelf = []; // [{ id, status }], latest change first
  let cards = new Map(); // game id -> its card, in the order on the page
  const asking = new Map(); // game id -> the "I beat it" its card is asking a score for
  const places = new Map(); // game id -> where it was on the shelf, for Undo

  let painted = false; // the first cards are just there

  const room = Math.min(MOST, roomFor('playing', 0));
  if (room) { sec.hidden = false; box.innerHTML = wait(room); }

  // A card that is asking keeps its place; games you're playing fill the rest.
  function wanted() {
    const ids = shelf.filter((g) => g.status === 'playing').map((g) => g.id).slice(0, Math.max(0, MOST - asking.size));
    [...cards.keys()].forEach((id, i) => { if (asking.has(id)) ids.splice(i, 0, id); });
    return ids;
  }

  let turn = 0;
  async function update() {
    const my = ++turn;
    const ids = wanted();
    keepRoom('playing', Math.min(MOST, shelf.filter((g) => g.status === 'playing').length));
    if (ids.some((id) => !games.has(id))) {
      if (!cards.size) {
        sec.hidden = false;
        await section(box, wait(ids.length), () => details(ids), () => paint(wanted()));
        return;
      }
      await details(ids).catch(() => {});
      if (my !== turn) return;
    }
    paint(ids);
  }

  function paint(all) {
    const ids = all.filter((id) => games.has(id));
    if (cards.size && String(ids) === String([...cards.keys()])) return;
    const hadFocus = box.contains(document.activeElement);
    const change = () => {
      const back = ids.length >= cards.size;
      cards = new Map(ids.map((id) => [id, cards.get(id) || card(games.get(id))]));
      const nodes = [...cards.values()];
      [...box.children].forEach((n) => { if (!nodes.includes(n)) n.remove(); });
      nodes.forEach((n, i) => { if (box.children[i] !== n) box.insertBefore(n, box.children[i] || null); });
      sec.hidden = !ids.length;
      return back;
    };
    if (painted) closeGap(box, change); else change();
    painted = true;
    if (hadFocus && !box.contains(document.activeElement)) {
      const next = box.querySelector('button');
      if (next) next.focus({ preventScroll: true });
    }
  }

  // ---------- One card ----------
  function card(g) {
    const node = el(html`<article class="pc"><a href="${gameHref(g.id)}">${pic(g, 420)}<span class="pc-m"><b>${g.name}</b><span class="q"></span></span></a></article>`);
    rest(node, g);
    return node;
  }
  function side(node, line, part) {
    node.querySelector('.q').textContent = line;
    [...node.children].slice(1).forEach((n) => n.remove());
    node.append(part);
  }
  function rest(node, g) {
    const hadFocus = node.contains(document.activeElement);
    const b = el(html`<button type="button" class="btn btn-secondary">${icon('check', { size: 15, cls: 'c-done' })}I beat it</button>`);
    b.addEventListener('click', () => { b.disabled = true; beat(g, node); });
    node.classList.remove('scoring');
    side(node, about(g), b);
    if (hadFocus) b.focus({ preventScroll: true });
  }

  async function beat(g, node) {
    const { id, name } = g;
    const mine = {};
    const lib = await library();
    places.set(id, shelf.findIndex((x) => x.id === id));
    asking.set(id, mine);
    let kept = true; // the game was saved as finished
    const saving = setStatus(lib, g, 'completed');

    let old = null; // your score and review from before
    let last; // the score asked for last
    let changed = false;
    // Your score goes out after the status, and only if that was saved. It keeps your review's words.
    const save = (r) => inTurn(id, async () => {
      await saving;
      if (r) await api('/user-review', { method: 'POST', body: { gameId: id, rating: r.rating, review: r.review || null, gameName: name, releaseDate: g.released, metaRating: g.rating } });
      else await api(`/user-review/${id}`, { method: 'DELETE' }).catch((err) => { if (err.status !== 404) throw err; });
      const reviews = await loadReviews();
      if (r) reviews.set(id, { ...r, gameId: id, gameName: name }); else reviews.delete(id);
    });
    const undo = () => Promise.all([setStatus(lib, g, 'playing'), changed && save(old)])
      .catch(() => toast('Couldn’t undo. Try again.'));

    toast(`${name} finished`, { undo });
    saving.catch((err) => { kept = false; toast(`Couldn’t update ${name}. ${err.message}`); });

    // Saving a score replaces the whole review, so without the old one there is no asking.
    const reviews = await loadReviews().catch(() => null);
    if (asking.get(id) !== mine) return; // undone, or not saved
    const leave = () => { if (asking.get(id) === mine) { asking.delete(id); update(); } };
    if (!reviews) { leave(); return; }
    old = reviews.get(id) || null;
    last = old ? old.rating : 0;

    const hadFocus = node.contains(document.activeElement) || document.activeElement === document.body;
    const cells = el(html`<div class="cells num" role="group" tabindex="-1" aria-label="Your score for ${name}, out of 10">${Array.from({ length: 10 }, (_, i) => html`<button type="button">${i + 1}</button>`)}</div>`);
    const numbers = [...cells.children];
    const fill = (n) => {
      cells.style.setProperty('--fill', scoreColor(n));
      numbers.forEach((b, i) => { b.classList.toggle('on', i < n); b.setAttribute('aria-pressed', String(i + 1 === n)); });
    };
    fill(last);
    node.classList.add('scoring');
    side(node, old ? 'Keep your score or change it' : 'What’s your score?', cells);
    showCells(numbers);
    if (hadFocus) cells.focus({ preventScroll: true });

    const since = performance.now();
    let timer;
    cells.addEventListener('click', (e) => {
      const n = numbers.indexOf(e.target) + 1;
      if (!n || asking.get(id) !== mine || performance.now() - since < TOO_SOON) return;
      fill(n);
      fillCells(numbers.slice(0, n));
      if (n !== last) {
        last = n;
        changed = true;
        save({ rating: n, review: old && old.review }).catch((err) => { if (kept && last === n) toast(`Couldn’t save your score. ${err.message}`); });
      }
      toast(`${name} finished, you gave it ${n}`, { undo });
      clearTimeout(timer);
      timer = setTimeout(leave, moves() ? 450 : 0); // long enough to see it, or to change your mind
    });
  }

  document.addEventListener('library:change', ({ detail: { gameId, status, game } }) => {
    if (game && game.background_image && !games.has(gameId)) games.set(gameId, game);
    shelf = shelf.filter((g) => g.id !== gameId);
    const at = status === 'playing' && places.has(gameId) ? places.get(gameId) : 0;
    if (status !== 'completed') places.delete(gameId);
    if (status) shelf.splice(at, 0, { id: gameId, status });
    if (asking.has(gameId) && status !== 'completed') {
      asking.delete(gameId);
      if (status === 'playing' && cards.has(gameId)) rest(cards.get(gameId), games.get(gameId));
    }
    update();
  });

  // Your library, or null when it couldn't load.
  return (lib) => {
    if (!lib) { sec.hidden = true; return; }
    shelf = [...lib].map(([id, status]) => ({ id, status }));
    if (shelf.some((g) => g.status === 'playing')) loadReviews().catch(() => {}); // ready for "I beat it"
    update();
  };
}
