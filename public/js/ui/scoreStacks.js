// How you score: the numbers 1 to 10 with small game pictures stacked on each.
import { gameHref } from './api.js';
import { html } from './dom.js';
import { artOf } from './art.js';
import { scoreColor } from './ring.js';

const PER_STACK = 5;
// rated: [{ game, rating }] -> ten stacks: { score, shown (at most 5), more }.
export function stacks(rated) {
  return Array.from({ length: 10 }, (_, i) => {
    const all = rated.filter((r) => r.rating === i + 1).map((r) => r.game);
    return { score: i + 1, shown: all.slice(0, PER_STACK), more: Math.max(0, all.length - PER_STACK) };
  });
}

export function scoreStacks(rated) {
  const cols = stacks(rated);
  // A phone fits five columns: with more scores in use (or none) it shows all ten, five and five.
  const used = cols.filter((c) => c.shown.length).length;
  return html`<ul class="stk ${used > 5 || !used ? 'stk-all' : ''}">${cols.map((c) => html`
    <li class="col ${c.shown.length ? '' : 'no'}">
      <span class="sr-only">${c.shown.length + c.more} ${c.shown.length === 1 ? 'game' : 'games'} scored ${c.score}</span>
      ${c.more ? html`<span class="stk-more">+${c.more}</span>` : ''}
      ${c.shown.map((g) => html`<a class="stk-pic" href="${gameHref(g.id)}">${artOf(g, 420)}<b><span>${g.name}</span></b></a>`)}
      <span class="n num" aria-hidden="true" ${c.shown.length ? html`style="background:${scoreColor(c.score)};color:var(--bg)"` : ''}>${c.score}</span>
    </li>`)}</ul>`;
}
