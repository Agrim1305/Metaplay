// RAWG can't filter or sort by length, so "Short" looks through its pages for games that
// usually take 10 hours or less.
export const SHORT = 10;
const isShort = (g) => g.playtime > 0 && g.playtime <= SHORT;

// getPage(n) -> { results, next }. Looks from page `from` until it has enough short games, has
// read `most` pages, or RAWG has no more. `seen` is everything it read, `next` the page to go
// on from (null at the end). A page that fails later on keeps what was already found.
// ponytail: at most 5 pages a time, and "Load more" goes on from there.
export async function findShort(getPage, from = 1, enough = 12, most = 5) {
  const seen = [];
  let page = from;
  let more = true;
  while (more && page < from + most && seen.filter(isShort).length < enough) {
    let data;
    try { data = await getPage(page); } catch (err) { if (!seen.length) throw err; break; }
    seen.push(...data.results);
    more = !!data.next;
    page += 1;
  }
  return { short: seen.filter(isShort), seen, next: more ? page : null };
}

// What to show when none of them is short: the shortest first, unknown lengths last.
export const shortestFirst = (games) => games.slice().sort((a, b) => (a.playtime || Infinity) - (b.playtime || Infinity) || 0);
