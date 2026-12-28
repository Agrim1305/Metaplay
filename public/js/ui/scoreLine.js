// Ten numbered cells that fill up to your score, with friends' avatars above the number
// they gave. The control is one native slider laid over the cells, so on a phone the
// target is the whole line and not ten narrow buttons, and the arrow keys work.
import { html, el } from './dom.js';
import { avatar } from './avatar.js';
import { scoreColor } from './ring.js';
import { fillCells } from './motion.js';

// friends: [{ username, rating }] -> ten lists of names, one per score.
export function byScore(friends) {
  const out = Array.from({ length: 10 }, () => []);
  for (const f of friends) if (f.rating >= 1 && f.rating <= 10) out[f.rating - 1].push(f.username);
  return out;
}

const above = (names) => html`<div class="p">${names.length ? html`
  ${avatar(names[0], 46, '')}<span class="who">${names[0]}</span>${names.length > 1 ? html`<span class="more">+${names.length - 1}</span>` : ''}` : ''}</div>`;

export function scoreLine(value, onChange, friends = []) {
  const cols = byScore(friends);
  const said = cols.flatMap((names, i) => names.map((n) => `${n} gave it ${i + 1}`)).join(', ');
  const root = el(html`<div class="score-line">
    ${said ? html`<p class="sr-only">${said}.</p><div class="sl-row sl-friends" aria-hidden="true">${cols.map(above)}</div>` : ''}
    <div class="sl-cells">
      <div class="sl-row" aria-hidden="true">${cols.map((_, i) => html`<span class="c num">${i + 1}</span>`)}</div>
      <input type="range" min="1" max="10" step="1" aria-label="Your score out of 10">
    </div>
  </div>`);
  const input = root.querySelector('input');
  const cells = root.querySelectorAll('.c');
  let score = 0;

  const paint = () => {
    root.style.setProperty('--fill', scoreColor(score));
    cells.forEach((c, i) => c.classList.toggle('on', i < score));
    input.setAttribute('aria-valuetext', score ? `${score} out of 10` : 'No score yet');
  };
  root.setValue = (v) => { score = v || 0; input.value = score || 1; paint(); };
  const pick = (v) => { if (v !== score) { root.setValue(v); fillCells([...cells].slice(0, v)); onChange(score); } };

  input.addEventListener('input', () => pick(Number(input.value)));
  // A slider always has a value, so with no score yet it sits on 1 and picking 1 changes
  // nothing: a press and the first key have to set the score themselves. (A finger on a
  // slider sends touchend and no click.)
  for (const press of ['click', 'touchend']) input.addEventListener(press, () => pick(Number(input.value)));
  input.addEventListener('keydown', (e) => {
    if (score || !/^(Arrow|Enter$| $)/.test(e.key)) return;
    e.preventDefault();
    pick(1);
  });
  root.setValue(value);
  return root;
}
