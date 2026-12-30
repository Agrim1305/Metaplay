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
const byDate = (a, b) => a.released.localeCompare(b.released);
// RAWG's critic scores come late or never, so the year's best go by its players. With fewer
// ratings than this, one person moves a game's place: of the 40 most added games of 2026, nine
// had 50 or more in December and the rest had 7 to 48.
const RATINGS = 50;
// "Latest" on RAWG is mostly games nobody there has added yet.
const ADDED = 5;
// Each list starts as RAWG's 40 most added games for its dates. keep: which of them count.
// rank: the order to take them in. sort: the order to show the taken ones in.
const LISTS = {
  month: { dates: (d) => [d - 30 * DAY, d], take: 1 },
  popular: { dates: (d) => [d - 90 * DAY, d], take: 7 }, // six, and one spare for the feature
  week: { dates: (d) => [sundayOf(d) - 6 * DAY, sundayOf(d)], take: 5, sort: byDate },
  // Shown when nothing comes out this week: five, and spares for the feature and New and popular.
  recent: { dates: (d) => [d - 60 * DAY, d], take: 12, keep: (g) => g.added >= ADDED, rank: (a, b) => byDate(b, a) },
  soon: { dates: (d) => [sundayOf(d) + DAY, sundayOf(d) + 365 * DAY], take: 5, sort: byDate, exact: true },
  best: { dates: (d) => [d - 365 * DAY, d], take: 5, keep: (g) => g.ratings_count >= RATINGS, rank: (a, b) => b.rating - a.rating },
  known: { take: 40 }, // enough to choose from after leaving out the ones you have
};

// The RAWG query for one list on one day, or null for a list there isn't.
function homeQuery(list, day) {
  if (!Object.hasOwn(LISTS, list)) return null;
  const { dates } = LISTS[list];
  return { ordering: '-added', page_size: '40', ...(dates && { dates: dates(day).map(iso).join(',') }) };
}

// RAWG stores "some time in 2027" as 31 December and "March" or "the first
// quarter" as 31 March, often without setting tba. 31 December is never
// trusted. Another month's last day is a normal release day once it has come,
// but not months ahead.
const isPlaceholder = (g, ahead) => !g.released || g.tba || g.released.endsWith('-12-31')
  || (ahead && iso(Date.parse(g.released) + DAY).endsWith('-01'));

// RAWG's answer, cut down to the games and the fields Home shows.
function homeGames(list, results) {
  const { dates, take, keep = () => true, rank = () => 0, sort = () => 0, exact } = LISTS[list];
  return results
    .filter((g) => g.background_image && !(dates && isPlaceholder(g, exact)) && keep(g))
    .sort(rank)
    .slice(0, take)
    .sort(sort)
    .map((g) => ({
      id: g.id,
      name: g.name,
      released: g.released,
      background_image: g.background_image,
      metacritic: g.metacritic,
      playtime: g.playtime,
      genres: (g.genres || []).slice(0, 1).map(({ name, slug }) => ({ name, slug })),
      ...(list === 'best' && { rating: g.rating }),
    }));
}

module.exports = { visitorDay, homeQuery, homeGames };
