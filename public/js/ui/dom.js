// Tiny DOM helpers. html`` escapes every interpolated value unless it is itself html``,
// so RAWG names, usernames and review text can never inject markup.

class Safe {
  constructor(s) { this.s = s; }
  toString() { return this.s; }
}

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

const fmt = (v) => {
  if (v == null || v === false) return '';
  if (Array.isArray(v)) return v.map(fmt).join('');
  if (v instanceof Safe) return v.s;
  return esc(v);
};

export const html = (strings, ...vals) => new Safe(strings.reduce((out, s, i) => out + s + (i < vals.length ? fmt(vals[i]) : ''), ''));

// First element of an html`` string.
export function el(markup) {
  const t = document.createElement('template');
  t.innerHTML = String(markup).trim();
  return t.content.firstElementChild;
}

// The few icons the site uses, on a 24px grid, drawn in the text colour. `stroke`
// shapes are lines; the rest are solid. An unknown name draws nothing.
const stroke = (d, w = 2.4) => `<path d="${d}" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`;
const solid = (d) => `<path d="${d}" fill="currentColor" fill-rule="evenodd"/>`;
const ICONS = {
  // status
  bookmark: solid('M6 3h12v18l-6-5-6 5z'),
  play_arrow: solid('M6 3.5v17l15-8.5z'),
  check: stroke('M3.5 12.5l6 6L21 6', 4),
  // controls
  search: stroke('M10.5 4a6.5 6.5 0 1 1 0 13a6.5 6.5 0 1 1 0-13M15.5 15.5L21 21', 2.6),
  schedule: stroke('M12 3a9 9 0 1 1 0 18a9 9 0 1 1 0-18M12 7v5l3.5 2.5'),
  key: stroke('M8 7.5a4.5 4.5 0 1 1 0 9a4.5 4.5 0 1 1 0-9M12.5 12H21v4M17 12v3', 2.6),
  add: stroke('M12 5v14M5 12h14', 2.8),
  close: stroke('M6 6l12 12M18 6L6 18', 2.8),
  arrow_back: stroke('M20 12H5M11 5.5L4.5 12l6.5 6.5', 2.8),
  person: solid('M12 3.5a4.5 4.5 0 1 1 0 9a4.5 4.5 0 1 1 0-9M3.5 21c0-4.4 3.8-7 8.5-7s8.5 2.6 8.5 7z'),
  person_remove: solid('M9.5 4a4.2 4.2 0 1 1 0 8.4a4.2 4.2 0 1 1 0-8.4M1.5 20.5c0-4 3.5-6.5 8-6.5s8 2.5 8 6.5zM15.5 7h7v2.6h-7z'),
  edit: solid('M4 16.5L15.5 5l3.5 3.5L7.5 20H4zM16.8 3.7l1.2-1.2 3.5 3.5-1.2 1.2z'),
  logout: stroke('M10 4H5v16h5M10 12h10.5M16 7.5l4.5 4.5-4.5 4.5', 2.6),
  admin: solid('M12 2.5l8 3v6c0 5-3.3 8.5-8 10-4.7-1.5-8-5-8-10v-6z'),
  // genres, for games with no art
  action: solid('M13.5 2L5 13.5h5.5L9 22l9.5-12.5H13z'),
  adventure: solid('M12 2.5a9.5 9.5 0 1 0 0 19a9.5 9.5 0 1 0 0-19M16.5 7.5l-3 6-6 3 3-6z'),
  rpg: solid('M4 3h3.5L17 12.5l2-2 1.5 1.5-3 3 3.5 3.5-2 2-3.5-3.5-3 3-1.5-1.5 2-2L4.5 7z'),
  strategy: solid('M7 3h3v2h1V3h2v2h1V3h3v5l-2 2v6l2 2v3H7v-3l2-2v-6L7 8z'),
  shooter: stroke('M12 5a7 7 0 1 1 0 14a7 7 0 1 1 0-14M12 2v6M12 16v6M2 12h6M16 12h6'),
  puzzle: solid('M4 7h5a2.5 2.5 0 1 1 5 0h5v5a2.5 2.5 0 1 0 0 5v4H4v-5a2.5 2.5 0 1 0 0-5z'),
  racing: solid('M5 3h15v10H7.5v8H5zM8.5 5.5v2.5h3V5.5zM14.5 5.5v2.5h3V5.5zM11.5 8v2.5h3V8z'),
  platformer: solid('M2 18h7v3H2zM8.5 12.5h7v3h-7zM15 7h7v3h-7zM4 12h3v4H4z'),
  simulation: solid('M12 3L2.5 11H5v9.5h5V15h4v5.5h5V11h2.5z'),
  sports: stroke('M12 3a9 9 0 1 1 0 18a9 9 0 1 1 0-18M3.5 9.5c5 1.5 12 1.5 17 0M12 3c-3.5 5-3.5 13 0 18'),
  gamepad: solid('M7 7h10a5.5 5.5 0 0 1 5.3 7l-.8 3a2.7 2.7 0 0 1-4.6 1L15 16H9l-1.9 2a2.7 2.7 0 0 1-4.6-1l-.8-3A5.5 5.5 0 0 1 7 7zM7 9.5v1.5H5.5v2H7v1.5h2V13h1.5v-2H9V9.5zM15.5 10.3a1.2 1.2 0 1 0 .01 0zM18 12.3a1.2 1.2 0 1 0 .01 0z'),
};

export const icon = (name, { size = 20, cls = '', label = '' } = {}) => (ICONS[name]
  ? html`<svg class="ic ${cls}" viewBox="0 0 24 24" style="width:${size}px;height:${size}px" ${label ? html`role="img" aria-label="${label}"` : html`aria-hidden="true"`}>${new Safe(ICONS[name])}</svg>`
  : '');

export const initials = (name = '') => {
  const parts = String(name).split(/[\s._-]+/).filter(Boolean);
  return ((parts.length > 1 ? parts[0][0] + parts[1][0] : String(name).slice(0, 2)) || '?').toUpperCase();
};

// A game's description as [its first two sentences or so, all of it]. RAWG marks headings with
// ###, which are left out. The two are the same when there is nothing more to read.
export function sentences(raw) {
  const text = raw.split(/\n+/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#')).join('\n\n');
  let short = '';
  for (const { segment } of new Intl.Segmenter('en', { granularity: 'sentence' }).segment(text)) {
    if (short.length >= 100 || (short && short.length + segment.trim().length > 240)) break;
    short += segment;
  }
  short = short.trim().replace(/\s+/g, ' ');
  return [short, short === text.replace(/\s+/g, ' ') ? short : text];
}

export const params = () => new URLSearchParams(location.search);

// "3 hours ago", "Yesterday", "12 Oct"
export function ago(date) {
  const d = new Date(date);
  const s = (Date.now() - d) / 1000;
  if (s < 60) return 'Just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} hour${s < 7200 ? '' : 's'} ago`;
  if (s < 172800) return 'Yesterday';
  if (s < 604800) return `${Math.floor(s / 86400)} days ago`;
  if (s < 2419200) return `${Math.floor(s / 604800)} week${s < 1209600 ? '' : 's'} ago`;
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
}
