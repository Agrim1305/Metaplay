// How long is it: this game's usual length (RAWG playtime) as a bar, against up to four of yours.
import { html } from './dom.js';
import { artOf } from './art.js';

const OTHERS = 4;
const LONGEST = 82; // % of the row, so the number after the longest bar still fits
// Rows sorted long to short: { game, hours, width, me }. The others are spread from your longest
// to your shortest, not the four that happen to come first. Empty when this game has no length.
export function lengthRows(game, mine) {
  if (!(game.playtime > 0)) return [];
  const all = mine.filter((g) => g.playtime > 0 && g.id !== game.id).sort((a, b) => b.playtime - a.playtime);
  const n = Math.min(OTHERS, all.length);
  const others = Array.from({ length: n }, (_, i) => all[n === 1 ? 0 : Math.round((i * (all.length - 1)) / (n - 1))]);
  const max = Math.max(game.playtime, ...others.map((g) => g.playtime));
  return [game, ...others].sort((a, b) => b.playtime - a.playtime)
    .map((g) => ({ game: g, hours: g.playtime, width: Math.max(4, Math.round((g.playtime / max) * LONGEST)), me: g === game }));
}

export const lengthBars = (rows) => html`<ul class="bars">${rows.map((r) => html`
  <li><span class="bars-pic">${artOf(r.game, 200)}</span>
    <span class="bars-row"><span class="sr-only">${r.game.name}, usually ${r.hours} hours</span>
      <span class="bar ${r.me ? 'me' : ''}" style="width:${r.width}%"></span><span class="num" aria-hidden="true">${r.hours}h</span></span></li>`)}</ul>`;
