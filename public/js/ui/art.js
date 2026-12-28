// Pictures of games.
import { html, icon } from './dom.js';

// RAWG serves resized copies; the originals are often 2-4 MB.
export const sized = (url, w = 640) => (url && url.includes('/media/') && !url.includes('/media/resize/')
  ? url.replace('/media/', `/media/resize/${w}/-/`)
  : url || '');

// The picture itself. One that fails to load takes itself away and shows what is behind it.
export const coverImg = (url, w = 640, eager = false) => (url
  ? html`<img src="${sized(url, w)}" alt="" ${eager ? '' : html`loading="lazy"`} decoding="async" onerror="this.remove()">`
  : '');

// The picture for a game: its art over a flat dark tile with the genre's icon, so a game
// with no art (or an image that fails) shows the icon.
const GENRE_ICON = {
  'role-playing-games-rpg': 'rpg', 'massively-multiplayer': 'rpg', action: 'action', fighting: 'action', arcade: 'action', adventure: 'adventure',
  strategy: 'strategy', board: 'strategy', card: 'strategy', shooter: 'shooter', puzzle: 'puzzle', educational: 'puzzle',
  racing: 'racing', platformer: 'platformer', simulation: 'simulation', family: 'simulation', sports: 'sports',
};
export function artOf(game, w = 640, eager = false) {
  const known = (game.genres || []).map((g) => GENRE_ICON[g.slug]).find(Boolean);
  return html`<span class="no-art" aria-hidden="true">${icon(known || 'gamepad', { size: 44 })}</span>${coverImg(game.background_image, w, eager)}`;
}

// The same games, with the ones that have no picture last.
export const picturesFirst = (games) => [...games.filter((g) => g.background_image), ...games.filter((g) => !g.background_image)];
