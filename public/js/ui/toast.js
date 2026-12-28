// A toast with an optional Undo action. One at a time, 5 seconds. It rises and leaves in CSS; one
// that takes another's place just changes its words.
import { html, el } from './dom.js';

const region = document.createElement('div');
region.className = 'toast-region';
region.setAttribute('role', 'status');
region.setAttribute('aria-live', 'polite');
document.body.append(region);

const LEAVES = 260; // ms, as in style.css

export function toast(message, { undo } = {}) {
  const t = el(html`<div class="toast"><span>${message}</span>${undo ? html`<button type="button">Undo</button>` : ''}</div>`);
  t.classList.toggle('stays', !!region.querySelector('.toast:not(.off)'));
  region.replaceChildren(t);
  const leave = () => { t.classList.add('off'); setTimeout(() => t.remove(), LEAVES); };
  // Not while you're pointing at it, on its button, or in another tab.
  let timer;
  const later = (ms) => { timer = setTimeout(() => (document.hidden || t.matches(':hover, :focus-within') ? later(1000) : leave()), ms); };
  later(5000);
  if (undo) {
    t.querySelector('button').addEventListener('click', () => {
      if (t.classList.contains('off')) return;
      clearTimeout(timer);
      leave();
      undo();
    });
  }
}
