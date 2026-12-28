// Who liked what: friends down the side, games across the top, scores in the cells.
// A real table, so a screen reader reads out both headings with every score.
import { gameHref } from './api.js';
import { html } from './dom.js';
import { avatar } from './avatar.js';
import { artOf } from './art.js';
import { scoreColor } from './ring.js';

// scores: [{ userId, gameId, rating }] -> one row per person, one cell per game, null where there is no score.
export function grid(people, games, scores) {
  const at = new Map(scores.map((s) => [`${s.userId}:${s.gameId}`, s.rating]));
  return people.map((p) => ({ ...p, cells: games.map((g) => at.get(`${p.userId}:${g.id}`) ?? null) }));
}

// people: [{ userId, username, you }]
export function whoLiked(people, games, scores) {
  return html`<div class="scr" tabindex="0" role="region" aria-label="Scores by friend and game"><table class="mx">
    <thead><tr><td></td>${games.map((g) => html`<th scope="col"><a href="${gameHref(g.id)}">${artOf(g, 420)}<b><span>${g.name}</span></b></a></th>`)}</tr></thead>
    <tbody>${grid(people, games, scores).map((p) => html`<tr>
      <th scope="row"><span class="who">${avatar(p.username, 56, '')}<span>${p.you ? 'You' : p.username}</span></span></th>
      ${p.cells.map((n) => html`<td>${n
    ? html`<span class="cell num" style="background:${scoreColor(n)}">${n}</span>`
    : html`<span class="cell"><span class="sr-only">No score</span></span>`}</td>`)}</tr>`)}</tbody>
  </table></div>`;
}
