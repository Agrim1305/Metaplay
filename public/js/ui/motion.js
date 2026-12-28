// Everything that moves with GSAP, and its timings. Hover, press, the top bar and toasts are CSS.
// A page is finished without this file's help: GSAP loads beside it, and until it is here (or if it
// never comes, or you asked for less motion) every function below leaves things in their final state.
const page = typeof document !== 'undefined'; // the checks in test/ import some of these files in Node
const calm = page ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: true };
let byKey = false; // the last thing pressed was a key: what follows changes at once
if (page) {
  addEventListener('keydown', () => { byKey = true; }, true);
  addEventListener('pointerdown', () => { byKey = false; }, true);
}

export const still = () => calm.matches || byKey;
const opens = () => !calm.matches && !!window.gsap && !document.hidden; // a page opening
export const moves = () => opens() && !byKey; // an answer to something you did

const load = (file) => new Promise((ok, no) => {
  const s = document.createElement('script');
  s.src = `/vendor/${file}`;
  s.async = false; // in order: a plugin after GSAP itself
  s.onload = ok;
  s.onerror = no;
  document.head.append(s);
});
// Called by the pages that use it. Never rejects.
export async function startMotion({ flip = false } = {}) {
  if (calm.matches) return;
  try {
    await Promise.all([load('gsap.min.js'), flip && load('Flip.min.js')]);
    if (flip) window.gsap.registerPlugin(window.Flip);
    window.gsap.defaults({ duration: 0.4, ease: 'power3.out' });
  } catch { /* nothing moves */ }
}

// True once per browser session for each name.
function first(name) {
  try {
    if (sessionStorage.getItem(`moved:${name}`)) return false;
    sessionStorage.setItem(`moved:${name}`, '1');
    return true;
  } catch { return false; }
}

// ---------- Answers to a press ----------
// Want: the bookmark drops in.
export const dropIn = (icon) => moves() && window.gsap.fromTo(icon, { y: -5, scale: 1.25 },
  { y: 0, scale: 1, duration: 0.45, ease: 'back.out(2.2)', overwrite: true, clearProps: 'transform' });

// Played any of these?: the tick draws itself.
export function drawTick(path) {
  if (!moves()) return;
  const length = path.getTotalLength();
  window.gsap.fromTo(path, { strokeDasharray: length, strokeDashoffset: length },
    { strokeDashoffset: 0, duration: 0.28, ease: 'power2.out', overwrite: true, clearProps: 'strokeDasharray,strokeDashoffset' });
}

// Buttons have a CSS transition on transform for the press; it would drag behind GSAP's own.
const cellsMove = (cells, from, to) => {
  if (!moves() || !cells.length) return;
  window.gsap.set(cells, { transition: 'none' });
  window.gsap.fromTo(cells, from, { ...to, overwrite: true, clearProps: 'transform,opacity,transition' });
};
// A score: the cells up to it fill, one after the other.
export const fillCells = (cells) => cellsMove(cells, { scale: 0.92 }, { scale: 1, duration: 0.3, stagger: 0.015 });
// "I beat it": the ten cells come up.
export const showCells = (cells) => cellsMove(cells, { opacity: 0, y: 8 }, { opacity: 1, y: 0, duration: 0.25, stagger: 0.018 });

// Cards after one left or came back: change() alters the page, the others close or open the gap.
export function closeGap(box, change) {
  const state = moves() && window.Flip && window.Flip.getState(box.children);
  if (state) window.Flip.killFlipsOf(box.children, true); // a second change halfway: from where they are
  const back = change();
  if (!state) return;
  window.Flip.from(state, {
    targets: box.children,
    duration: back ? 0.35 : 0.4,
    ease: back ? 'power3.out' : 'power3.inOut',
    onEnter: (cards) => window.gsap.fromTo(cards, { opacity: 0, scale: 0.97 }, { opacity: 1, scale: 1, duration: 0.25, clearProps: 'opacity,transform' }),
  });
}

// Tabs: a pill slides from the old one to the new one. It is only there while it slides; at rest
// the chosen button has the colour itself.
export function slidePill(bar, from, to) {
  let pill = bar.querySelector('.pill');
  const rest = () => { if (pill) { window.gsap.killTweensOf(pill); pill.remove(); } bar.classList.remove('sliding'); };
  if (!from || !to || !moves()) { rest(); return; }
  if (from === to) return;
  if (!pill) {
    pill = document.createElement('i');
    pill.className = 'pill';
    bar.append(pill);
    window.gsap.set(pill, { x: from.offsetLeft, width: from.offsetWidth });
  }
  bar.classList.add('sliding');
  window.gsap.to(pill, { x: to.offsetLeft, width: to.offsetWidth, duration: 0.28, overwrite: true, onComplete: rest });
}
export const showGames = (tiles) => moves() && tiles.length && window.gsap.from(tiles,
  { opacity: 0, y: 6, duration: 0.22, stagger: 0.02, clearProps: 'opacity,transform' });

// ---------- A page opening ----------
export const fillRings = (box) => {
  const arcs = box.querySelectorAll('.arc');
  if (opens() && arcs.length) window.gsap.from(arcs, { attr: { 'stroke-dasharray': '0 300' }, duration: 0.8, delay: 0.15, stagger: 0.06 });
};

// Profile, once per browser session: bars grow and counts run up.
export function growBars(name, bars, across = false) {
  if (!opens() || !bars.length || !first(name)) return;
  window.gsap.from(bars, { [across ? 'scaleX' : 'scaleY']: 0, transformOrigin: across ? '0 50%' : '50% 100%',
    duration: 0.6, stagger: across ? 0.04 : 0.03, clearProps: 'transform,transformOrigin' });
}
export function countUp(name, nodes) {
  if (!opens() || !first(name)) return;
  for (const node of nodes) {
    const to = Number(node.textContent);
    const at = { n: 0 };
    window.gsap.to(at, { n: to, duration: 0.6, snap: 'n', onUpdate: () => { node.textContent = at.n; } });
  }
}

// The wall beside sign in settles, then leans a few pixels away from the mouse.
export function settleWall(columns, pictures) {
  if (!opens()) return;
  const { gsap } = window;
  gsap.from(columns, { yPercent: (i) => [7, -7, 7][i], duration: 1.1, ease: 'expo.out', stagger: 0.05 });
  gsap.from(pictures, { opacity: 0, duration: 0.5, ease: 'none', stagger: { each: 0.035, from: 'center', grid: 'auto' }, clearProps: 'opacity' });
  gsap.matchMedia().add('(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)', () => {
    const lean = [...columns].map((c) => gsap.quickTo(c, 'y', { duration: 0.9, ease: 'power3' }));
    const move = (e) => lean.forEach((to, i) => to((e.clientY / innerHeight - 0.5) * [-14, 22, -18][i]));
    addEventListener('pointermove', move, { passive: true });
    return () => removeEventListener('pointermove', move);
  });
}
