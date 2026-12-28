// Beside the sign-in and sign-up forms: a wall of popular games' pictures, from the route that
// needs no sign-in. Without it the dark panel stays. Also the password's Show button.
import { html } from './dom.js';
import { coverImg } from './art.js';

const COLUMNS = 3;
const EACH = 6; // pictures in a column

const wall = document.getElementById('wall');
fetch('/rawg/public/trending').then((r) => r.json()).then((games) => {
  const width = matchMedia('(max-width: 820px)').matches ? 200 : 420;
  const at = (c, i) => games[(c + i * COLUMNS) % games.length].background_image;
  wall.innerHTML = html`<div class="wall-cols">${Array.from({ length: COLUMNS }, (_, c) => html`<div class="wall-col">${
    Array.from({ length: EACH }, (__, i) => html`<span>${coverImg(at(c, i), width, true)}</span>`)}</div>`)}</div>`;
}).catch(() => {});

const eye = document.querySelector('.eye');
if (eye) {
  const input = eye.parentNode.querySelector('input');
  const show = (on) => {
    input.type = on ? 'text' : 'password';
    eye.firstElementChild.textContent = on ? 'Hide' : 'Show';
  };
  eye.addEventListener('click', () => show(input.type === 'password'));
  // Sent hidden, so a password manager knows it for a password.
  input.form.addEventListener('submit', () => show(false), { capture: true });
}
