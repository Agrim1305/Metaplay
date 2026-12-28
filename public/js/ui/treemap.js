// Your biggest games: one tile per finished game, its area is RAWG's playtime. That is the
// game's usual length, not hours the person played, and it is never labelled as theirs.
import { gameHref } from './api.js';
import { html } from './dom.js';
import { artOf } from './art.js';

// Squarified treemap: rows of tiles kept as close to square as they can be.
// items: [{ size, ... }] -> the same items with x, y, w, h inside a width x height box.
export function squarify(items, width, height) {
  const total = items.reduce((a, i) => a + i.size, 0);
  const left = items.slice().sort((a, b) => b.size - a.size).map((i) => ({ ...i, area: (i.size / total) * width * height }));
  const out = [];
  let [x, y, w, h] = [0, 0, width, height];
  const worst = (row, side) => {
    const sum = row.reduce((a, i) => a + i.area, 0);
    return Math.max(...row.map((i) => Math.max((side * side * i.area) / (sum * sum), (sum * sum) / (side * side * i.area))));
  };
  while (left.length) {
    const side = Math.min(w, h);
    const row = [left.shift()];
    while (left.length && worst([...row, left[0]], side) <= worst(row, side)) row.push(left.shift());
    const deep = row.reduce((a, i) => a + i.area, 0) / side;
    let at = 0;
    for (const { area, ...item } of row) {
      const long = area / deep;
      out.push(w >= h ? { ...item, x, y: y + at, w: deep, h: long } : { ...item, x: x + at, y, w: long, h: deep });
      at += long;
    }
    if (w >= h) { x += deep; w -= deep; } else { y += deep; h -= deep; }
  }
  return out;
}

const MAX = 12;
const MIN_PX = 44;
// The games that fit: at most 12, none without a playtime, and the smallest left out until
// every tile is at least 44px each way in this box.
export function fitTiles(games, width, height) {
  const sized = games.filter((g) => g.playtime > 0).map((g) => ({ game: g, size: g.playtime }))
    .sort((a, b) => b.size - a.size).slice(0, MAX);
  while (sized.length > 1 && squarify(sized, width, height).some((t) => t.w < MIN_PX || t.h < MIN_PX)) sized.pop();
  return squarify(sized, width, height);
}

const tree = (tiles, w, h, cls) => html`<ul class="tree ${cls}" style="aspect-ratio:${w}/${h}">${tiles.map((t) => html`
  <li style="left:${(t.x / t.bw) * 100}%;top:${(t.y / t.bh) * 100}%;width:${(t.w / t.bw) * 100}%;height:${(t.h / t.bh) * 100}%">
    <a href="${gameHref(t.game.id)}">${artOf(t.game, 640)}<b><span>${t.game.name}</span></b><i class="num"><span aria-hidden="true">${t.game.playtime}h</span><span class="sr-only">, usually ${t.game.playtime} hours</span></i></a>
  </li>`)}</ul>`;

// Two layouts, wide and tall; CSS shows one. Each is fitted at the narrowest screen it is used on.
export function treemap(games) {
  const lay = (w, h) => fitTiles(games, w, h).map((t) => ({ ...t, bw: w, bh: h }));
  const wide = lay(624, 273);
  if (!wide.length) return '';
  return html`${tree(wide, 1280, 560, 'wide-only')}${tree(lay(280, 376), 350, 470, 'phone-only')}`;
}
