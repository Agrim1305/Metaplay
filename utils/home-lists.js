// The game lists on Home: what to ask RAWG for, and which answers to keep.
// Days are plain YYYY-MM-DD strings and the arithmetic is in UTC, so the
// server's own time zone never matters. The visitor's does: "today" is theirs.
const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);

// The visitor's date, from their browser. No time zone is more than a day away
// from UTC, so anything else (nonsense, a wrong clock) counts as today in UTC.
// That also bounds how many different days can be asked for and cached.
function visitorDay(given, now = Date.now()) {
  const utc = Date.parse(iso(now));
  const day = /^\d{4}-\d\d-\d\d$/.test(given) ? Date.parse(given) : NaN;
  return Math.abs(day - utc) <= DAY ? day : utc;
}

const sundayOf = (day) => day + ((7 - new Date(day).getUTCDay()) % 7) * DAY;
const LISTS = {
  month: { dates: (d) => [d - 30 * DAY, d], take: 1 },
  popular: { dates: (d) => [d - 90 * DAY, d], take: 7 }, // six, and one spare for the feature
  week: { dates: (d) => [sundayOf(d) - 6 * DAY, sundayOf(d)], take: 5, byDate: true },
  soon: { dates: (d) => [sundayOf(d) + DAY, sundayOf(d) + 365 * DAY], take: 5, byDate: true, exact: true },
  best: { dates: (d) => [d - 365 * DAY, d], take: 5, ask: { ordering: '-metacritic', metacritic: '1,100' } },
  known: { take: 40 }, // enough to choose from after leaving out the ones you have
};

// The RAWG query for one list on one day, or null for a list there isn't.
function homeQuery(list, day) {
  if (!Object.hasOwn(LISTS, list)) return null;
  const { dates, ask } = LISTS[list];
  return { ordering: '-added', page_size: '40', ...(dates && { dates: dates(day).map(iso).join(',') }), ...ask };
}

// RAWG stores "some time in 2027" as 31 December and "March" or "the first
// quarter" as 31 March, often without setting tba. 31 December is never
// trusted. Another month's last day is a normal release day once it has come,
// but not months ahead.
const isPlaceholder = (g, ahead) => !g.released || g.tba || g.released.endsWith('-12-31')
  || (ahead && iso(Date.parse(g.released) + DAY).endsWith('-01'));

// RAWG's answer, cut down to the games and the fields Home shows.
function homeGames(list, results) {
  const { dates, take, byDate, exact, ask } = LISTS[list];
  const games = results
    .filter((g) => g.background_image && !(dates && isPlaceholder(g, exact)) && (!ask || g.metacritic))
    .slice(0, take)
    .map((g) => ({
      id: g.id,
      name: g.name,
      released: g.released,
      background_image: g.background_image,
      metacritic: g.metacritic,
      playtime: g.playtime,
      genres: (g.genres || []).slice(0, 1).map(({ name, slug }) => ({ name, slug })),
    }));
  return byDate ? games.sort((a, b) => a.released.localeCompare(b.released)) : games;
}

module.exports = { visitorDay, homeQuery, homeGames };
