// Browser test: the pages with real-looking data. RAWG is made up, and every game has every score.
//   1. no page is wider than the screen at 320, 390 and 768
//   2. Home in a week without releases shows what is just out, and never calls it this week
//   3. Best of the past year shows players' ratings
//   4. Profile links to all your scores, also when you have written no reviews
//
// Run (from the repo root): npm run test:e2e
//   Locally you can use your installed Chrome: PW_CHANNEL=chrome npm run test:e2e
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { Client: Db } = require('pg');
const { createTestDb } = require('../../scripts/create-test-db');
const { startServer, Client } = require('../helpers/server');

const PUBLIC = path.resolve(__dirname, '..', '..', 'public');
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const game = (id, more) => ({
  id, name: `Game ${id} with quite a long name: Definitive Edition`, released: day(-id), added: 1000 - id, playtime: 10 + id,
  background_image: `https://media.rawg.io/media/games/${id}.jpg`, metacritic: 60 + (id % 40), rating: 4.2, ratings_count: 100,
  genres: [{ id: 4, name: 'Action', slug: 'action' }], platforms: [], parent_platforms: [], description_raw: 'A game.', ...more
});
const some = (from, n, more) => Array.from({ length: n }, (_, i) => game(from + i, more));

(async () => {
  let server;
  let browser;
  let db;
  let step = 'startup';
  try {
    const env = await createTestDb();
    server = await startServer();
    db = new Db({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE, ssl: env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false } });
    await db.connect();
    browser = await chromium.launch({ channel: process.env.PW_CHANNEL || undefined });

    // A signed-in person with `finished` finished games, a score for each, and words for the first `written`.
    const people = {};
    const person = async (name, { finished = 0, written = 0 } = {}) => {
      const client = new Client(server.base);
      await client.signUpAndSignIn(name);
      people[name] = client;
      client.id = (await db.query('SELECT User_ID AS id FROM MPUser WHERE Username = $1', [name])).rows[0].id;
      for (const g of some(1, finished + 4)) {
        await db.query('INSERT INTO Games (Game_ID, Title, Release_Date, Rating) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [g.id, g.name, g.released, g.rating]);
        const status = g.id <= finished ? 'played' : g.id % 2 ? 'collection' : 'wishlist';
        if (finished) await db.query('INSERT INTO User_Game (User_ID, Game_ID, Status) VALUES ($1, $2, $3)', [client.id, g.id, status]);
        if (g.id <= finished) await db.query('INSERT INTO Game_Reviews (User_ID, Game_ID, Rating, Review) VALUES ($1, $2, $3, $4)', [client.id, g.id, 1 + (g.id % 10), g.id <= written ? 'The rain does half the work.' : null]);
      }
      return client;
    };
    // A page for that person (or nobody), with the Home lists given.
    const home = { month: some(1, 1), popular: some(1, 7), week: some(20, 5), soon: some(30, 5, { released: day(20) }), best: some(40, 5, { rating: 4.44 }), known: some(50, 40) };
    const open = async (client, width, lists = home) => {
      const context = await browser.newContext({ viewport: { width, height: 800 } });
      context.setDefaultTimeout(8000);
      if (client) {
        const [name, value] = client.cookie.split('=');
        await context.addCookies([{ name, value, url: server.base }]);
      }
      await context.route((url) => url.origin !== server.base, (r) => r.abort()); // nothing leaves this machine
      await context.route('https://media.rawg.io/**', (r) => r.fulfill({ path: path.join(PUBLIC, 'images', 'favicon-32.png') }));
      await context.route('**/rawg/games?*', (r) => r.fulfill({ json: { count: 40, results: some(60, 24) } }));
      await context.route('**/rawg/games/batch', (r) => r.fulfill({ json: Object.fromEntries(r.request().postDataJSON().ids.map((id) => [id, game(id)])) }));
      await context.route(/\/rawg\/games\/\d+$/, (r) => r.fulfill({ json: game(1) }));
      await context.route('**/screenshots', (r) => r.fulfill({ json: { results: some(1, 3).map((g) => ({ id: g.id, image: g.background_image })) } }));
      await context.route('**/rawg/genres', (r) => r.fulfill({ json: Array.from({ length: 19 }, (_, i) => ({ slug: `g${i}`, name: `Genre ${i}`, image_background: game(i).background_image })) }));
      await context.route('**/rawg/public/trending', (r) => r.fulfill({ json: some(1, 24) }));
      await context.route('**/rawg/home/*', (r) => {
        const list = lists[new URL(r.request().url()).pathname.split('/').pop()];
        return list ? r.fulfill({ json: list }) : r.fulfill({ status: 502, json: { error: 'RAWG fetch failed' } });
      });
      return context.newPage();
    };
    const show = async (page, url) => {
      await page.goto(server.base + url);
      await page.waitForFunction(() => !document.querySelector('[aria-busy="true"]'));
    };

    step = 'people';
    const player = await person('player', { finished: 12, written: 6 });
    const friend = await person('friend', { finished: 12 });
    const newcomer = await person('newcomer');
    await db.query('INSERT INTO Friends (User_ID_1, User_ID_2) VALUES ($1, $2)', [player.id, friend.id]);
    await db.query("UPDATE MPUser SET Role = 'admin' WHERE User_ID = $1", [player.id]);
    await player.post('/auth', { username: 'player', password: 'correct horse battery staple' });

    step = 'page widths';
    const MOVED = ['my_reviews.html', 'seeAll.html']; // only send you to another page
    const SIGNED_OUT = ['index.html', 'login.html', 'registration.html', 'auth_required.html'];
    const pages = fs.readdirSync(path.join(PUBLIC, 'pages')).filter((f) => f.endsWith('.html') && !MOVED.includes(f));
    const visits = pages.flatMap((file) => {
      if (file === 'index.html') return [[null, '/']];
      const url = `/pages/${file}`;
      if (SIGNED_OUT.includes(file)) return [[null, url]];
      if (file === 'game.html') return [[player, `${url}?id=1`]];
      if (file === 'profile.html') return [[player, url], [player, `${url}?view=reviews`], [newcomer, url]];
      if (file === 'discover.html') return [[player, url], [player, `${url}?sort=new`], [player, `${url}?search=game`]];
      if (file === 'dashboard.html') return [[player, url], [newcomer, url]];
      return [[player, url]];
    });
    const wrong = [];
    for (const width of [320, 390, 768]) {
      await Promise.all([[null, visits.filter(([who]) => !who)], [player, visits.filter(([who]) => who === player)], [newcomer, visits.filter(([who]) => who === newcomer)]].map(async ([who, urls]) => {
        const page = await open(who, width);
        for (const [, url] of urls) {
          await show(page, url);
          if (url === '/pages/dashboard.html') assert.strictEqual(await page.locator('#popular .num:has-text("Critics")').count(), 6, 'every game shows its critic score');
          const found = await page.evaluate(() => ({
            wide: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            // Positioned against something outside the box that scrolls, so the box doesn't hold it.
            escaped: [...document.querySelectorAll('body *')].filter((e) => {
              if (getComputedStyle(e).position !== 'absolute' || !e.offsetParent) return false;
              for (let box = e.parentElement; box && box !== document.body && box !== e.offsetParent; box = box.parentElement) {
                const { overflowX, overflowY } = getComputedStyle(box);
                if (/auto|scroll/.test(overflowX + overflowY)) return true;
              }
              return false;
            }).length
          }));
          if (found.wide > 0 || found.escaped) wrong.push(`${url} at ${width}, ${who ? who === player ? 'player' : 'newcomer' : 'signed out'}: ${found.wide}px too wide, ${found.escaped} outside their scrolling box`);
        }
        await page.context().close();
      }));
    }
    assert.deepStrictEqual(wrong, []);

    step = 'Best of the past year: players\' ratings';
    const page = await open(player, 1280);
    await show(page, '/pages/dashboard.html');
    assert.strictEqual(await page.textContent('#week-h'), 'Out this week');
    const spoken = await page.locator('#best .row').first().ariaSnapshot();
    assert.ok(spoken.includes('Players’ rating 4.4 out of 5'), spoken);
    assert.strictEqual(await page.locator('#best .row').first().locator('.num[aria-hidden] >> text=/^4.4/').count(), 1);

    step = 'a week without releases: Just out';
    const titles = (p) => p.locator('#week .row b').allTextContents();
    const quiet = { ...home, week: [], recent: [...some(1, 7), ...some(70, 5, { released: '2026-12-14' })] };
    const calm = await open(player, 1280, quiet);
    await show(calm, '/pages/dashboard.html');
    assert.strictEqual(await calm.textContent('#week-h'), 'Just out');
    assert.deepStrictEqual(await titles(calm), some(70, 5).map((g) => g.name), 'nothing that is in the feature or New and popular');
    assert.strictEqual(await calm.locator('#week .row a span').first().textContent(), '14 December');
    assert.ok(!/this week/i.test(await calm.textContent('main')), 'nothing older is called this week');

    step = 'New and popular failing leaves Just out alone, and the other way round';
    const half = await open(player, 1280, { ...quiet, popular: null });
    await show(half, '/pages/dashboard.html');
    assert.strictEqual((await titles(half)).length, 5);
    await half.waitForSelector('#popular button:has-text("Try again")');
    const other = await open(player, 1280, { ...quiet, recent: null });
    await show(other, '/pages/dashboard.html');
    await other.waitForSelector('#week button:has-text("Try again")');
    assert.strictEqual(await other.locator('#popular .t').count(), 6);

    step = 'nothing at all lately';
    const bare = await open(player, 1280, { ...quiet, recent: [] });
    await show(bare, '/pages/dashboard.html');
    assert.strictEqual(await bare.textContent('#week'), 'Nothing big comes out this week.');

    step = 'All scores, without a written review';
    const scored = await open(friend, 1280);
    await show(scored, '/pages/profile.html');
    assert.ok(await scored.isHidden('#reviews-sec'), 'no written reviews');
    await scored.click('#scores-sec a:has-text("All scores")');
    await scored.waitForURL('**/pages/profile.html?view=reviews');
    await scored.locator('.rv li').nth(11).waitFor(); // the page fills in after it has loaded
    assert.strictEqual(await scored.locator('.rv li').count(), 12);
    const none = await open(newcomer, 1280);
    await show(none, '/pages/profile.html');
    assert.strictEqual(await none.locator('a:visible:has-text("All scores")').count(), 0, 'no scores, no link');

    console.log(`pages e2e checks passed (${visits.length} pages at 3 widths)`);
  } catch (err) {
    console.error(`FAILED at: ${step}`);
    console.error(err);
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
    if (db) await db.end();
    if (server) await server.stop();
  }
})();
