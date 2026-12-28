// Out this week: Monday to Sunday, and what to show on each day.
import { isoDay, addDays } from './api.js';

// The seven days of the week `today` is in, Monday first.
export function weekOf(today) {
  const monday = addDays(today, -((today.getDay() + 6) % 7));
  return Array.from({ length: 7 }, (_, i) => addDays(monday, i));
}

// games: most wanted first (RAWG's order). Each day gets every game you want that comes out
// then; a day with none of yours gets the biggest release, and some days have nothing.
export function perDay(days, games, isWanted) {
  const once = [...new Map(games.map((g) => [g.id, g])).values()];
  return days.map((date) => {
    const out = once.filter((g) => g.released === isoDay(date));
    const mine = out.filter((g) => isWanted(g.id));
    return { date, games: mine.length ? mine : out.slice(0, 1) };
  });
}
