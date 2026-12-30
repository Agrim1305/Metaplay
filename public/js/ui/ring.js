// A score as a ring: critics out of 100, RAWG players out of 5, friends out of 10.
import { html } from './dom.js';

// Score colours, on a scale of 10: 1 to 4 coral, 5 to 7 amber, 8 to 10 mint.
export const scoreColor = (outOfTen) => (outOfTen < 5 ? 'var(--coral)' : outOfTen < 8 ? 'var(--amber)' : 'var(--mint)');

const R = 44;
const ROUND = 2 * Math.PI * R;
// How much of the circle to draw: [drawn, whole].
export const ringArc = (value, max) => [Math.min(Math.max(value / max, 0), 1) * ROUND, ROUND];

// Nothing at all when there is no score. label '' leaves only the ring.
export function ring(value, max, label, width = 112) {
  if (!value) return '';
  const text = max === 100 ? String(Math.round(value)) : Number(value).toFixed(1).replace('.0', '');
  const [on, all] = ringArc(value, max);
  return html`<span class="ring" style="width:${width}px">
    <svg viewBox="0 0 100 100" role="img" aria-label="${label || 'Critics'}: ${text} out of ${max}">
      <circle cx="50" cy="50" r="${R}" fill="#0E0F13" stroke="var(--track)" stroke-width="9"/>
      <circle class="arc" cx="50" cy="50" r="${R}" fill="none" stroke="${scoreColor((value / max) * 10)}" stroke-width="9" stroke-linecap="round" stroke-dasharray="${on.toFixed(1)} ${all.toFixed(1)}" transform="rotate(-90 50 50)"/>
      <text x="50" y="${text.length > 2 ? 62 : 64}" text-anchor="middle" class="num" font-size="${text.length > 2 ? 38 : 46}" fill="#F4EEF0">${text}</text>
    </svg>${label ? html`<span aria-hidden="true">${label}</span>` : ''}</span>`;
}
