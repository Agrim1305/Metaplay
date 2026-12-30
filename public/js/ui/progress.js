// What you play: one genre per game, the first one RAWG lists. [{ name, slug, count }], most first.
export function genreCounts(games) {
  const m = new Map();
  for (const g of games) {
    const [x] = g.genres || [];
    if (x) m.set(x.slug, { name: x.name, slug: x.slug, count: (m.get(x.slug) || { count: 0 }).count + 1 });
  }
  return [...m.values()].sort((a, b) => b.count - a.count);
}
