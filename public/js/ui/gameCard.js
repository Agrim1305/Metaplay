// A game picture: 16:9 art with its name, and your score or status on a chip. The chip is a
// button that opens the status menu, so it works by touch and keyboard. A game that is not
// in your library has no chip; its own page has the status control.
import { STATUS, gameHref } from './api.js';
import { html, el, icon } from './dom.js';
import { artOf } from './art.js';
import { onStatus, openStatusMenu } from './statusControl.js';
import { scoreColor } from './ring.js';

export { gameHref };

export const metaBadge = (m) => (m ? html`<span class="meta-badge" title="Metacritic ${m}"><span class="sr-only">Metacritic </span>${m}</span>` : '');

// What a chip shows: the score if there is one, otherwise the status icon.
export function chipFace(status, rating) {
  if (rating) return html`<span class="face num" style="background:${scoreColor(rating)};color:var(--bg)">${rating}</span>`;
  const s = STATUS[status];
  return s ? html`<span class="face">${icon(s.icon, { size: 22, cls: s.cls })}</span>` : '';
}

// opts.reviews: Map id -> review (for the score), opts.width: size of picture to ask RAWG for
export function gameCard(game, { reviews, width = 640 } = {}) {
  const card = el(html`
    <article class="pic">
      <a class="pic-link" href="${gameHref(game.id)}">${artOf(game, width)}<b class="on-pic"><span>${game.name}</span></b></a>
      <button type="button" class="pic-chip" aria-haspopup="menu" hidden></button>
    </article>`);
  const chip = card.querySelector('.pic-chip');
  chip.addEventListener('click', () => openStatusMenu(chip, game));
  onStatus(game.id, (status) => {
    const r = reviews && reviews.get(game.id);
    const rating = r && r.rating;
    chip.hidden = !status && !rating;
    chip.innerHTML = chipFace(status, rating);
    chip.setAttribute('aria-label', `${game.name}: ${[status && STATUS[status].label, rating && `you scored it ${rating}`].filter(Boolean).join(', ')}. Change status`);
  }, card);
  return card;
}
