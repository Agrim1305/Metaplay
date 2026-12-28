// The two ways a game is listed: a tile with its name under the picture, and a plain row.
import { gameHref, genreOf } from './api.js';
import { html, el } from './dom.js';
import { artOf } from './art.js';
import { scoreColor } from './ring.js';

export const pic = (game, width) => html`<span class="pic">${artOf(game, width)}</span>`;
export const scoreNum = (n, of10 = n, said = '') => html`<span class="num" style="color:${scoreColor(of10)}"><span class="sr-only">${said} </span>${n}</span>`;

// Picture, name, critics' score, genre.
export const tile = (g) => html`<a class="t" href="${gameHref(g.id)}">${pic(g, 420)}
  <span class="t-n"><span>${g.name}</span>${g.metacritic ? scoreNum(g.metacritic, g.metacritic / 10, 'Critics') : ''}</span>
  <span class="t-q">${genreOf(g)}</span></a>`;

// before: what stands left of the name. after: html, or a node such as a Want button.
export function row({ href, before = '', title, sub = '', after = '' }) {
  const li = el(html`<li class="row">${before}<a href="${href}"><b>${title}</b><span>${sub}</span></a></li>`);
  if (after instanceof Node) li.append(after); else li.insertAdjacentHTML('beforeend', String(after));
  return li;
}
export const rows = (list) => { const ul = document.createElement('ul'); ul.append(...list); return ul; };

export const tilesWait = (n) => html`${Array.from({ length: n }, () => html`<div class="t t-wait"><span class="pic"></span></div>`)}`;
export const rowsWait = (n, wide = false) => html`<ul>${Array.from({ length: n }, () => html`<li class="row row-wait"><span class="${wide ? 'pic' : 'day'}"></span><span></span></li>`)}</ul>`;

// A release day as RAWG writes it, 2026-12-28, read in the visitor's own time zone.
export const dayOf = (iso) => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d); };
const FULL = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
const MONTH = new Intl.DateTimeFormat('en-GB', { month: 'short' });
export function dayBox(iso, isToday = false) {
  const d = dayOf(iso);
  return html`<time class="day ${isToday ? 'now' : ''}" datetime="${iso}"><span class="sr-only">${FULL.format(d)}</span><span class="num" aria-hidden="true">${d.getDate()}</span><span aria-hidden="true">${MONTH.format(d)}</span></time>`;
}
