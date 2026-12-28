// Browser test: the Want / Playing / Finished control when your library fails to load.
//   1. GET /user-games fails once: the Game page says so, and doesn't show the game as not added
//   2. a click still works: it asks for the library again, then saves
//   3. when the library keeps failing, a click says "Couldn't update"
//
// Run (from the repo root): npm run test:e2e
//   Locally you can use your installed Chrome: PW_CHANNEL=chrome npm run test:e2e
const assert = require('assert');
const { chromium } = require('playwright');
const { createTestDb } = require('../../scripts/create-test-db');
const { startServer, Client } = require('../helpers/server');

const GAME = { id: 7, name: 'Test Game', genres: [], platforms: [], released: '2020-01-01', rating: 4 };

(async () => {
  let server;
  let browser;
  let step = 'startup';
  try {
    await createTestDb();
    server = await startServer();
    const client = new Client(server.base);
    await client.signUpAndSignIn('statususer');
    const [name, value] = client.cookie.split('=');

    browser = await chromium.launch({ channel: process.env.PW_CHANNEL || undefined });
    const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
    context.setDefaultTimeout(5000);
    await context.addCookies([{ name, value, url: server.base }]);
    // Nothing leaves this machine, and RAWG is made up.
    await context.route((url) => url.origin !== server.base, (r) => r.abort());
    await context.route('**/rawg/games/7', (r) => r.fulfill({ json: GAME }));
    await context.route('**/rawg/games/7/screenshots', (r) => r.fulfill({ json: { results: [] } }));
    const page = await context.newPage();

    let failures = 0; // how many more times GET /user-games fails
    await page.route('**/user-games', (r) => {
      if (r.request().method() !== 'GET' || failures-- <= 0) return r.continue();
      return r.fulfill({ status: 500, json: { error: 'Database error' } });
    });
    const pressed = (label) => page.locator(`#status button[aria-pressed="true"]:has-text("${label}")`);
    const open = async (fails) => {
      failures = fails;
      await page.goto(`${server.base}/pages/game.html?id=7`);
      await page.waitForSelector('#status .seg');
    };

    step = 'the library fails once: the page says so';
    await open(1);
    await page.waitForSelector('#status :text("Couldn’t load your status")');
    assert.strictEqual(await page.locator('#status .seg.unset').count(), 0, 'not shown as a game you haven’t added');

    step = 'and a click works without a reload';
    await page.click('#status button:has-text("Playing")');
    await pressed('Playing').waitFor();
    assert.strictEqual(await page.locator('#status :text("Couldn’t load your status")').count(), 0, 'the message goes away');
    await page.reload();
    await pressed('Playing').waitFor();

    step = 'choosing the status it already had shows it, and does not remove the game';
    await open(1);
    await page.waitForSelector('#status :text("Couldn’t load your status")');
    await page.click('#status button:has-text("Playing")');
    await pressed('Playing').waitFor();

    step = 'the library keeps failing: a click says so';
    await open(Infinity);
    await page.waitForSelector('#status :text("Couldn’t load your status")');
    await page.click('#status button:has-text("Finished")');
    await page.waitForSelector('.toast:has-text("Couldn’t update Test Game")');
    assert.strictEqual(await page.locator('#status button[aria-pressed="true"]').count(), 0);

    step = 'Try again loads it';
    failures = 0;
    await page.click('#status button:has-text("Try again")');
    await pressed('Playing').waitFor();

    console.log('status e2e checks passed');
  } catch (err) {
    console.error(`FAILED at: ${step}`);
    console.error(err);
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
    if (server) await server.stop();
  }
})();
