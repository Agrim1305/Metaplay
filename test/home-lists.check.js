// Which days Home's lists cover, and which release dates they trust.
// Run: node test/home-lists.check.js
const assert = require('assert');
const { visitorDay, homeQuery, homeGames } = require('../utils/home-lists');

const at = (time) => Date.parse(time);
const dates = (list, day) => homeQuery(list, at(day)).dates;

// 28 December 2026 is a Monday, 3 January 2027 the Sunday after it.
assert.strictEqual(dates('week', '2026-12-28'), '2026-12-28,2027-01-03');
assert.strictEqual(dates('week', '2027-01-03'), '2026-12-28,2027-01-03', 'Sunday belongs to the week it ends');
assert.strictEqual(dates('week', '2027-01-04'), '2027-01-04,2027-01-10');
assert.strictEqual(dates('soon', '2026-12-28'), '2027-01-04,2028-01-03', 'starts where this week stops');
assert.strictEqual(dates('soon', '2027-01-03'), '2027-01-04,2028-01-03');
assert.strictEqual(dates('month', '2026-12-28'), '2026-11-28,2026-12-28');
assert.strictEqual(dates('popular', '2026-12-28'), '2026-09-29,2026-12-28');
assert.strictEqual(dates('best', '2026-12-28'), '2025-12-28,2026-12-28');
assert.strictEqual(dates('known', '2026-12-28'), undefined);
assert.strictEqual(homeQuery('toString', 0), null);

// Around midnight the visitor's own date counts. 14:30 UTC on Sunday is 01:00 on Monday in Adelaide,
// so a new week has started there and not yet in London.
const now = at('2027-01-03T14:30:00Z');
assert.strictEqual(homeQuery('week', visitorDay('2027-01-04', now)).dates, '2027-01-04,2027-01-10');
assert.strictEqual(homeQuery('week', visitorDay('2027-01-03', now)).dates, '2026-12-28,2027-01-03');
// Dates no time zone can be on are read as today in UTC.
for (const bad of ['2027-01-05', '2027-01-01', '2027-02-30', 'soon', undefined, ['2027-01-03', 'x']]) {
  assert.strictEqual(visitorDay(bad, now), at('2027-01-03'), String(bad));
}

const game = (id, released, more) => ({ id, name: `Game ${id}`, released, background_image: 'a', genres: [], ...more });
const ids = (list, games) => homeGames(list, games).map((g) => g.id);
const mixed = [
  game(1, '2027-12-31'), game(2, '2027-02-23'), game(3, '2027-03-31'), game(4, '2027-01-19'), game(5, '2027-02-12', { tba: true }),
  game(6, null), game(7, '2027-02-28'), game(8, '2027-05-20', { background_image: null }), game(9, '2028-02-28'),
];
assert.deepStrictEqual(ids('soon', mixed), [4, 2, 9], 'exact dates with a picture, in date order; 28 February 2028 is not its month\'s last day');
assert.deepStrictEqual(ids('week', [game(1, '2027-01-31'), game(2, '2027-01-29'), game(3, '2026-12-31')]), [2, 1], 'a month\'s last day is fine this week, 31 December never');
assert.deepStrictEqual(ids('best', [game(1, '2026-05-01'), game(2, '2026-05-01', { metacritic: 91 })]), [2], 'no critic score, no place');
assert.deepStrictEqual(ids('soon', Array.from({ length: 9 }, (_, i) => game(i, `2027-01-${20 - i}`))), [4, 3, 2, 1, 0], 'the five most added, then sorted');
assert.deepStrictEqual(ids('month', [game(1, '2026-12-11'), game(2, '2026-12-12')]), [1]);
assert.deepStrictEqual(ids('known', [game(1, '2013-12-31')]), [1], 'old games keep their date');

console.log('home list checks passed');
