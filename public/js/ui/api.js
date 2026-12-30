// Fetch helpers plus the two pieces of per-user state most pages share:
// the signed-in user and the library (game id -> status).

// The DB keeps the original status names; the UI says Want, Playing and Finished.
export const STATUS = {
  wishlist: { db: 'wishlist', label: 'Want', icon: 'bookmark', cls: 'c-wish' },
  playing: { db: 'collection', label: 'Playing', icon: 'play_arrow', cls: 'c-play' },
  completed: { db: 'played', label: 'Finished', icon: 'check', cls: 'c-done' },
};
export const fromDb = { wishlist: 'wishlist', collection: 'playing', played: 'completed' };

export async function api(url, { method = 'GET', body } = {}) {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) {
    location.href = '/pages/login.html';
    throw Object.assign(new Error('Not logged in'), { status: 401 });
  }
  if (!res.ok) {
    let data = {};
    try { data = await res.json(); } catch { /* not JSON */ }
    throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status, signInAgain: data.signInAgain });
  }
  return res.json();
}

// Asks once and keeps the answer. A failure isn't kept: the next call asks again.
const once = (ask) => {
  let kept;
  return () => (kept ||= ask().catch((err) => { kept = null; throw err; }));
};

export const me = once(() => api('/get-user'));

export const library = once(() => api('/user-games')
  .then((rows) => new Map(rows.map((r) => [r.gameId, fromDb[r.status]]))));

// game id -> { rating, review, updatedAt }. loadReviews fails when they can't load;
// myReviews is empty then, for pages where scores are an extra.
export const loadReviews = once(() => api('/user-review').then((rows) => new Map(rows.map((r) => [r.gameId, r]))));
export const myReviews = () => loadReviews().catch(() => new Map());

// RAWG details for many games. Returns { [id]: game }, missing ids dropped. The server takes
// 40 ids per call, so longer lists go in groups of 40, one after the other. A later group that
// fails doesn't throw away the games already loaded; it throws only when nothing loaded.
export async function batch(ids) {
  const unique = [...new Set(ids)];
  const data = {};
  for (let i = 0; i < unique.length; i += 40) {
    try {
      Object.assign(data, await api('/rawg/games/batch', { method: 'POST', body: { ids: unique.slice(i, i + 40) } }));
    } catch (err) {
      if (!Object.keys(data).length) throw err;
      break;
    }
  }
  for (const k of Object.keys(data)) if (!data[k] || !data[k].id) delete data[k];
  return data;
}

// RAWG details this page has, by game id. details() asks only for the ones it doesn't have yet,
// and a game RAWG doesn't know isn't asked for twice. Throws when it got none of them.
export const games = new Map();
const tried = new Set();
export async function details(ids) {
  const missing = ids.filter((id) => !games.has(id) && !tried.has(id));
  if (!missing.length) return;
  Object.values(await batch(missing)).forEach((g) => games.set(g.id, g));
  missing.forEach((id) => tried.add(id));
}

// One of the lists on Home (utils/home-lists.js). They are made for a day, and the day is yours,
// not the server's: at midnight in Adelaide it is still yesterday in London.
export const homeList = (list) => api(`/rawg/home/${list}?today=${isoDay(new Date())}`);

// RAWG list endpoint through the proxy. Throws with .status 429/504 on upstream trouble.
export const rawg = (query) => api(`/rawg/games?${new URLSearchParams(query)}`);

export const isoDay = (d) => {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};
export const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };

export const gameHref = (id) => `/pages/game.html?id=${id}`;
export const genreOf = (g) => (g.genres && g.genres[0] ? g.genres[0].name : '');
// "Adventure, about 30 hours", or as much of it as RAWG knows. The hours are the game's usual
// length, never yours.
export const about = (g) => {
  const said = [genreOf(g), g.playtime ? `about ${g.playtime} hour${g.playtime === 1 ? '' : 's'}` : ''].filter(Boolean).join(', ');
  return said.charAt(0).toUpperCase() + said.slice(1);
};
export const yearOf = (g) => (g.released ? g.released.slice(0, 4) : '');
export const platformsOf = (g, max = 4) => (g.parent_platforms || g.platforms || [])
  .map((p) => p.platform.name).slice(0, max).join(', ');

export const upstreamMessage = (err) => (err && err.status === 429
  ? 'RAWG is rate-limiting us right now.'
  : err && (err.status === 504 || err.status === 502) ? 'RAWG is slow to respond.' : 'Couldn’t load games.');
