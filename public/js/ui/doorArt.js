// The picture beside the sign-in and sign-up forms: a popular game's art, from the route that
// needs no sign-in. If it can't load, the dark tile behind it stays.
import { coverImg } from './art.js';

fetch('/rawg/public/trending').then((r) => r.json()).then((games) => {
  document.querySelector('.hero-art').innerHTML = coverImg(games.find((g) => g.background_image).background_image, 1280, true);
}).catch(() => {});
