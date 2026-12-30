// The layout maths behind the diagrams (public/js/ui). No browser needed.
// Run: node test/diagrams.check.mjs
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { ringArc, scoreColor, ring } from '../public/js/ui/ring.js';
import { byScore } from '../public/js/ui/scoreLine.js';
import { squarify, fitTiles, treemap } from '../public/js/ui/treemap.js';
import { stacks } from '../public/js/ui/scoreStacks.js';
import { grid, whoLiked } from '../public/js/ui/whoLiked.js';
import { lengthRows } from '../public/js/ui/lengthBars.js';
import { avatarCells } from '../public/js/ui/avatar.js';
import { picturesFirst } from '../public/js/ui/art.js';
import { sentences } from '../public/js/ui/dom.js';
import { weekOf, perDay, hasRealDate } from '../public/js/ui/releaseSchedule.js';
import { findShort, shortestFirst } from '../public/js/ui/shortGames.js';
import { batch, isoDay, library, me, myReviews } from '../public/js/ui/api.js';

const close = (a, b) => assert.ok(Math.abs(a - b) < 0.01, `${a} is not ${b}`);

// Ring: half the score is half the circle, and it never draws past the end.
const [half, whole] = ringArc(50, 100);
close(half, whole / 2);
close(ringArc(120, 100)[0], whole);
assert.deepStrictEqual([4, 5, 7, 8].map(scoreColor), ['var(--coral)', 'var(--amber)', 'var(--amber)', 'var(--mint)']);
assert.strictEqual(String(ring(null, 100, 'Critics')), '', 'no score, no ring');
assert.match(String(ring(4.1, 5, 'Players')), /aria-label="Players: 4\.1 out of 5"/);

// Score line: friends stand above their own number; no score, no place.
const line = byScore([{ username: 'Maya', rating: 9 }, { username: 'Jules', rating: 9 }, { username: 'Tomas', rating: null }]);
assert.deepStrictEqual([line.length, line[8], line.flat().length], [10, ['Maya', 'Jules'], 2]);

// Treemap: areas match the sizes, the tiles fill the box, and none overlap.
const sizes = [72, 61, 26, 18, 14, 12, 9, 7];
const tiles = squarify(sizes.map((size) => ({ size })), 1280, 560);
const total = sizes.reduce((a, b) => a + b);
tiles.forEach((t, i) => {
  close((t.w * t.h) / (1280 * 560), sizes[i] / total);
  assert.ok(t.x > -0.01 && t.y > -0.01 && t.x + t.w < 1280.01 && t.y + t.h < 560.01, 'inside the box');
  tiles.slice(i + 1).forEach((o) => assert.ok(
    t.x + t.w < o.x + 0.01 || o.x + o.w < t.x + 0.01 || t.y + t.h < o.y + 0.01 || o.y + o.h < t.y + 0.01, 'no overlap'));
});
const game = (id, playtime) => ({ id, name: `Game ${id}`, playtime });
assert.deepStrictEqual(fitTiles([game(1, 0), game(2, null)], 280, 376), [], 'no playtime, no tile');
assert.strictEqual(String(treemap([])), '');
assert.strictEqual(fitTiles(Array.from({ length: 60 }, (_, i) => game(i, 30)), 1280, 560).length, 12, 'at most 12');
const small = fitTiles([game(1, 300), ...Array.from({ length: 11 }, (_, i) => game(i + 2, 1 + i))], 280, 376);
assert.deepStrictEqual([fitTiles(Array.from({ length: 9 }, (_, i) => game(i, 30)), 800, 230, 5).length, fitTiles([game(1, 90), game(2, 6)], 820, 230, 8, 557).length], [5, 1], 'as many as asked, and none too thin where the box is narrower');
assert.ok(small.length < 12 && small.every((t) => t.w >= 44 && t.h >= 44), 'tiles too small to tap are left out');

// How you score: ten stacks, five pictures at most, the rest counted.
const s = stacks(Array.from({ length: 8 }, (_, i) => ({ game: game(i), rating: 8 })));
assert.deepStrictEqual([s.length, s[7].shown.length, s[7].more, s[0].shown.length, s[0].more], [10, 5, 3, 0, 0]);

// Who liked what: a blank where there is no score, and it says so.
const people = [{ userId: 1, username: 'Maya' }, { userId: 2, username: 'Sam', you: true }];
const scores = [{ userId: 1, gameId: 7, rating: 9 }, { userId: 2, gameId: 8, rating: 4 }];
assert.deepStrictEqual(grid(people, [game(7), game(8)], scores).map((r) => r.cells), [[9, null], [null, 4]]);
assert.strictEqual(String(whoLiked(people, [game(7), game(8)], scores)).match(/No score/g).length, 2);

// How long is it: this game among up to four others, spread from longest to shortest.
const mine = [61, 40, 26, 18, 9, 7, 0].map((h, i) => game(i + 10, h));
const rows = lengthRows(game(1, 72), mine);
assert.deepStrictEqual(rows.map((r) => r.hours), [72, 61, 26, 18, 7]);
assert.deepStrictEqual([rows[0].me, rows[0].width, rows.filter((r) => r.me).length], [true, 82, 1]);
assert.deepStrictEqual(lengthRows(game(1, 0), mine), [], 'no usual length, no bars');
assert.strictEqual(lengthRows(game(1, 5), []).length, 1);

// Avatar: same name, same creature; mirrored; inside the grid.
assert.deepStrictEqual(avatarCells('Maya'), avatarCells('Maya'));
assert.notDeepStrictEqual(avatarCells('Maya'), avatarCells('Jules'));
const { cells } = avatarCells('Priyanka');
const has = new Set(cells.map(String));
cells.forEach(([x, y]) => assert.ok(has.has(String([7 - x, y])) && x > 0 && x < 7 && y > 0 && y < 7));

// A description is cut after whole sentences; RAWG's ### headings are left out.
const S = 'It is a long game about a city. ';
assert.deepStrictEqual(sentences(''), ['', '']);
assert.deepStrictEqual(sentences('###Plot\nOne. Two.'), ['One. Two.', 'One. Two.']);
const [cut, everything] = sentences(`${S.repeat(9)}\n### More\n${S}`);
assert(cut.length <= 240 && cut.endsWith('.') && everything.length > cut.length && !everything.includes('#'));

// Out this week: Monday to Sunday, also when today is Sunday; your games first, else the biggest one.
const week = weekOf(new Date(2026, 11, 27));
assert.deepStrictEqual([isoDay(week[0]), isoDay(week[6])], ['2026-12-21', '2026-12-27']);
assert.strictEqual(isoDay(weekOf(new Date(2026, 11, 28))[0]), '2026-12-28');
const outs = [[1, 22], [2, 22], [3, 24], [4, 24], [3, 24], [5, 30]].map(([id, d]) => ({ id, released: `2026-12-${d}` }));
assert.deepStrictEqual(perDay(week, outs, (id) => id === 4).map((d) => d.games.map((g) => g.id)), [[], [1], [], [4], [], [], []]);

// Only exact dates count as coming out, the same ones Home's "Coming soon" keeps.
const dated = [['2027-02-23'], ['2027-12-31'], ['2027-03-31'], ['2028-02-28'], ['2027-02-12', true], [null]].map(([released, tba], id) => ({ id, released, tba, background_image: 'a' }));
assert.deepStrictEqual(dated.filter(hasRealDate).map((g) => g.id), [0, 3]);
assert.deepStrictEqual(createRequire(import.meta.url)('../utils/home-lists.js').homeGames('soon', dated).map((g) => g.id), [0, 3]);

// Short: looks through pages until it has enough, goes on from where it stopped, and always
// says what it read, so a page is never empty while there are longer games to show.
const pages = (list) => async (n) => ({ results: list[n - 1].map((h, i) => game(n * 100 + i, h)), next: n < list.length });
const spy = (getPage) => { const got = []; return [got, (n) => { got.push(n); return getPage(n); }]; };
let [read, get] = spy(pages([[50, 0, 10], [11, 4], [3, 90], [2]]));
let found = await findShort(get, 1, 3);
assert.deepStrictEqual([read, found.short.map((g) => g.playtime), found.next], [[1, 2, 3], [10, 4, 3], 4]);
found = await findShort(get, found.next, 3);
assert.deepStrictEqual([found.short.length, found.next], [1, null]);
[read, get] = spy(pages(Array.from({ length: 9 }, () => [40, 0, 20])));
found = await findShort(get, 1, 3);
assert.deepStrictEqual([read.length, found.short.length, found.seen.length, found.next], [5, 0, 15, 6], 'stops after five pages');
assert.deepStrictEqual(shortestFirst(found.seen.slice(0, 3)).map((g) => g.playtime), [20, 40, 0]);
found = await findShort(async (n) => { if (n > 1) throw new Error('RAWG'); return { results: [game(1, 5)], next: true }; });
assert.deepStrictEqual([found.short.length, found.next], [1, 2], 'a later page that fails keeps the first');
await assert.rejects(findShort(async () => { throw new Error('RAWG'); }));

// Discover's Best view: games without a picture go last, both halves keep their order, none is lost.
const mixed = [{ id: 1, background_image: null }, { id: 2, background_image: 'a' }, { id: 3 }, { id: 4, background_image: 'b' }, { id: 5, background_image: '' }];
assert.deepStrictEqual(picturesFirst(mixed).map((g) => g.id), [2, 4, 1, 3, 5]);
assert.strictEqual(mixed[0].id, 1, 'the list it was given is left alone');

// batch() asks in groups of 40, and keeps what loaded when a later group fails.
const asked = [];
globalThis.fetch = async (url, { body }) => {
  const { ids } = JSON.parse(body);
  asked.push(ids.length);
  return { ok: asked.length < 3, status: 502, json: async () => Object.fromEntries(ids.map((id) => [id, { id }])) };
};
const got = await batch(Array.from({ length: 95 }, (_, i) => i + 1));
assert.deepStrictEqual([asked, Object.keys(got).length], [[40, 40, 15], 80]);
await assert.rejects(batch([1]), 'throws when nothing loaded');

// One failed request doesn't stick: the next call asks again, and an answer is kept.
for (const [ask, good] of [[library, [{ gameId: 1, status: 'played' }]], [me, { username: 'Sam' }], [myReviews, [{ gameId: 1, rating: 8 }]]]) {
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return { ok: calls > 1, status: 500, json: async () => good }; };
  if (ask === myReviews) assert.strictEqual((await ask()).size, 0); else await assert.rejects(ask());
  const second = await ask();
  assert.ok(second.size === 1 || second.username === 'Sam', 'the second call asks again');
  assert.strictEqual(await ask(), second);
  assert.strictEqual(calls, 2);
}

console.log('diagrams.check.mjs: all assertions passed');
