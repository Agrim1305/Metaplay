// "Played any of these?": well-known games you haven't added. One tap saves a game as finished,
// another takes it back. A tile stays where it is while you pick.
import { html, el, icon } from './dom.js';
import { artOf } from './art.js';
import { changeStatus, onStatus } from './statusControl.js';
import { drawTick } from './motion.js';

// counted(n) is told how many of these games are finished now.
export function picker(games, counted) {
  const on = new Set();
  return games.map((game) => {
    const b = el(html`<button type="button" class="t" aria-pressed="false">
      <span class="pic">${artOf(game, 420)}<span class="add">${icon('add', { size: 16 })}${icon('check', { size: 16 })}</span></span>
      <span class="t-n"><span>${game.name}</span></span></button>`);
    let done = false;
    b.addEventListener('click', () => changeStatus(game, done ? null : 'completed'));
    onStatus(game.id, (status) => {
      if (status === 'completed' && !done) drawTick(b.querySelector('.add .ic:last-child path'));
      done = status === 'completed';
      b.setAttribute('aria-pressed', String(done));
      if (done) on.add(game.id); else on.delete(game.id);
      counted(on.size);
    }, b);
    return b;
  });
}
