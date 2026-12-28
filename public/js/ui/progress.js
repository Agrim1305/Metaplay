// Genre counts from RAWG game objects: [{ name, slug, count }] sorted by count.
export function genreCounts(games) {
  const m = new Map();
  for (const g of games) {
    for (const x of g.genres || []) {
      const cur = m.get(x.slug) || { name: x.name, slug: x.slug, count: 0 };
      cur.count += 1;
      m.set(x.slug, cur);
    }
  }
  return [...m.values()].sort((a, b) => b.count - a.count);
}
