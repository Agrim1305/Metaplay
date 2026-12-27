// A small pixel creature drawn from the username, mirrored left to right, in one of
// five colours. The same name always gives the same creature.
import { html } from './dom.js';

const COLORS = ['#FF4D6D', '#FFB547', '#5AB8FF', '#5BE3A8', '#C79BFF'];

// FNV-1a, so names one letter apart still look different.
const hash = (s) => [...String(s)].reduce((h, c) => Math.imul(h ^ c.codePointAt(0), 16777619) >>> 0, 2166136261);

// Which pixels of the 8 x 8 grid are on: columns 1 to 3 come from the name, 4 to 6 mirror them.
// The middle column stays on through the body, so a creature is always in one piece.
export function avatarCells(name) {
  let h = hash(name);
  const color = COLORS[h % COLORS.length];
  const cells = [];
  for (let y = 1; y <= 6; y++) {
    for (let x = 1; x <= 3; x++) {
      h = Math.imul(h ^ (h >>> 13), 1540483477) >>> 0;
      const eye = x === 2 && y === 3;
      const body = x === 3 && y >= 2 && y <= 5;
      if (eye || body || (h >>> 7) % 100 < 58) cells.push([x, y], [7 - x, y]);
    }
  }
  return { color, cells };
}

// Pass label: '' when the name is already written next to it.
export function avatar(name, size = 46, label = name) {
  const { color, cells } = avatarCells(name);
  const px = (x, y, fill, s) => html`<rect x="${x}" y="${y}" width="${s}" height="${s}" fill="${fill}"/>`;
  return html`<svg class="av" width="${size}" height="${size}" viewBox="0 0 8 8" shape-rendering="crispEdges" ${label ? html`role="img" aria-label="${label}"` : html`aria-hidden="true"`}>
    <rect width="8" height="8" fill="#23252D"/>${cells.map(([x, y]) => px(x, y, color, 1.03))}${px(2, 3, '#fff', 1)}${px(5, 3, '#fff', 1)}</svg>`;
}
