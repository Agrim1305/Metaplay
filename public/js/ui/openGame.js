// Opening a game from its picture: the picture's address and the name go along, so the Game page
// shows them at once (the script in game.html) while RAWG answers. Where the browser can, the
// picture also grows into that page. Only these clicks opt in to a view transition; every other
// link is a normal page load.
import { still } from './motion.js';

let undo = () => {};
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[href^="/pages/game.html?id="]');
  if (!a || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || a.target) return;
  undo();
  const box = a.closest('.row, .feat') || a;
  const img = box.querySelector('img');
  const name = box.querySelector('b, h2, .t-n span');
  if (!img || !img.naturalWidth || !name) return;
  const grow = 'onpagereveal' in window && !still();
  try {
    sessionStorage.setItem('open:game', JSON.stringify({ id: new URL(a.href).searchParams.get('id'), name: name.textContent, src: img.currentSrc, grow }));
  } catch { return; }
  if (!grow) return;
  const allow = document.createElement('style');
  allow.textContent = '@view-transition { navigation: auto }';
  document.head.append(allow);
  img.style.viewTransitionName = 'game-art';
  img.style.borderRadius = getComputedStyle(img.parentElement).borderRadius;
  undo = () => { allow.remove(); img.style.viewTransitionName = ''; img.style.borderRadius = ''; undo = () => {}; };
});
addEventListener('pagehide', () => undo()); // so coming back finds the page as it was
