// Browser end-to-end test for passkeys, using Chrome's virtual authenticator
// (DevTools Protocol "WebAuthn" domain) instead of a real phone or key.
//
// Starts the app the way production does (`node bin/www`) against a
// throwaway local Postgres, then drives the real pages:
//   1. sign up two users through the registration page
//   2. user 1 adds a passkey on Edit profile
//   3. the same device can't register a second passkey (excludeCredentials)
//   4. sign out, sign in with only the passkey (no username or password)
//   5. "last used" shows on Edit profile
//   6. user 2 can't see or delete user 1's passkey
//   7. user 1 removes it
//   8. the removed passkey can no longer sign in
//   9. the server output never contains the raw credential ID
// Screenshots go to docs/passkeys/screenshots/.
//
// Run (from the repo root): npm run test:e2e
//   CI installs Chromium with `npx playwright install chromium`. Locally you
//   can use your installed Chrome instead: PW_CHANNEL=chrome npm run test:e2e
const assert = require('assert');
const path = require('path');
const { chromium } = require('playwright');
const { Client } = require('pg');
const { createTestDb } = require('../../scripts/create-test-db');
const { startServer } = require('../helpers/server');

const shots = path.resolve(__dirname, '..', '..', 'docs', 'passkeys', 'screenshots');
const PASSWORD = 'correct horse battery staple';

(async () => {
  let server;
  let browser;
  let step = 'startup';
  try {
    const db = await createTestDb();
    // Every session insert waits 300 ms, like a slow disk or a distant
    // database. A page that moves on before its new session is saved then
    // lands on auth_required.html every run, not once in a while in CI
    // (docs/scale/decisions-log.md section 20).
    const pg = new Client({
      host: db.PGHOST, port: Number(db.PGPORT), user: db.PGUSER, password: db.PGPASSWORD, database: db.PGDATABASE
    });
    await pg.connect();
    await pg.query(`CREATE FUNCTION slow_session_insert() RETURNS trigger LANGUAGE plpgsql
      AS $$ BEGIN PERFORM pg_sleep(0.3); RETURN NEW; END $$`);
    await pg.query('CREATE TRIGGER slow_session_insert BEFORE INSERT ON "session" FOR EACH ROW EXECUTE FUNCTION slow_session_insert()');
    // The default GOOGLE_CALLBACK_URL from the helper is http://localhost:<port>,
    // so the relying party is "localhost": a secure context for WebAuthn.
    server = await startServer();
    const base = `http://localhost:${server.port}`;

    browser = await chromium.launch({ channel: process.env.PW_CHANNEL || undefined });
    const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
    // Nothing leaves this machine: block every request that isn't to the app
    // (fonts, and the dashboard's RAWG game data proxy).
    await context.route((url) => url.host !== `localhost:${server.port}`, (r) => r.abort());
    await context.route('**/rawg/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"results":[]}' }));
    const page = await context.newPage();

    // A virtual platform authenticator (like Touch ID) that always says the
    // user is present and verified.
    const cdp = await context.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true
      }
    });

    const shot = async (name) => {
      // On Edit profile, show the passkey section rather than the top of the form.
      if (page.url().includes('edit_profile')) await page.locator('#pk-msg').scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(shots, `${name}.png`) });
    };
    const api = (method, url) => page.evaluate(async ([m, u]) => {
      const res = await fetch(u, { method: m, credentials: 'same-origin' });
      return { status: res.status, json: await res.json().catch(() => null) };
    }, [method, url]);
    const signOut = async () => {
      await page.goto(`${base}/auth/logout`);
      assert.strictEqual((await api('GET', '/get-user')).status, 401, 'signed out');
    };
    const signUp = async (username) => {
      await page.goto(`${base}/pages/registration.html`);
      await page.fill('input[name=username]', username);
      await page.fill('input[name=email]', `${username}@example.test`);
      await page.fill('input[name=password]', PASSWORD);
      await page.click('#form button[type=submit]');
      await page.waitForURL('**/pages/dashboard.html');
    };
    const editProfile = async () => {
      await page.goto(`${base}/pages/edit_profile.html`);
      await page.waitForSelector('#pk:not([hidden])');
    };
    const passkeyItems = () => page.locator('#pk-list .pk-item');

    step = '0. a failed Google sign-in ends on the sign-in page with a message';
    await page.goto(`${base}/auth/google/callback?error=access_denied&error_description=from-the-url`);
    assert.strictEqual(new URL(page.url()).pathname, '/pages/login.html');
    await page.waitForFunction(() => document.getElementById('msg').textContent.startsWith('Google sign-in didn’t finish.'));

    step = '1. sign up two users';
    await signUp('e2e_one');
    await shot('01-signed-up');
    await signOut();
    await signUp('e2e_two');
    await signOut();

    step = '2. add a passkey on Edit profile';
    await page.goto(`${base}/pages/login.html`);
    await page.fill('input[name=username]', 'e2e_one');
    await page.fill('input[name=password]', PASSWORD);
    await page.click('#form button[type=submit]');
    await page.waitForURL('**/pages/dashboard.html');
    await editProfile();
    await page.click('#pk-add');
    await page.waitForFunction(() => document.getElementById('pk-msg').textContent.includes('Passkey added.'));
    await assertCount(passkeyItems(), 1);
    assert.match(await passkeyItems().first().textContent(), /Not used yet/);
    await shot('02-passkey-added');
    const [mine] = (await api('GET', '/auth/passkey')).json;
    const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
    assert.strictEqual(credentials.length, 1, 'one credential on the virtual device');

    step = '3. same device cannot register twice';
    await page.click('#pk-add');
    await page.waitForFunction(() => document.getElementById('pk-msg').textContent.includes('already has a MetaPlay passkey'));
    await assertCount(passkeyItems(), 1);
    await shot('03-same-device-blocked');

    step = '3b. a sign-in from over 10 minutes ago has to be repeated first';
    await pg.query("UPDATE session SET sess = jsonb_set(sess::jsonb, '{signedInAt}', '0')::json");
    await pg.end();
    await page.click('#pk-add');
    await page.waitForFunction(() => document.getElementById('pk-msg').textContent.includes('Sign in again to add a passkey.'));
    await page.click('#pk-msg a');
    await page.waitForLoadState('networkidle');
    assert.strictEqual(new URL(page.url()).pathname, '/pages/login.html', 'stays on the form while signed in');
    await page.fill('input[name=username]', 'e2e_one');
    await page.fill('input[name=password]', PASSWORD);
    await page.click('#form button[type=submit]');
    await page.waitForURL('**/pages/dashboard.html');
    await editProfile();
    await page.click('#pk-add'); // past the check now: the device itself says no
    await page.waitForFunction(() => document.getElementById('pk-msg').textContent.includes('already has a MetaPlay passkey'));

    step = '4. sign out, sign in with only the passkey';
    await signOut();
    await page.goto(`${base}/pages/login.html`);
    await page.click('#passkey'); // no username, no password typed
    await page.waitForURL('**/pages/dashboard.html');
    assert.strictEqual((await api('GET', '/get-user')).json.username, 'e2e_one');
    await shot('04-signed-in-with-passkey');

    step = '5. "last used" updates';
    await editProfile();
    await assertCount(passkeyItems(), 1);
    assert.match(await passkeyItems().first().textContent(), /Last used/);
    assert.ok((await api('GET', '/auth/passkey')).json[0].lastUsedAt, 'lastUsedAt is set');
    await shot('05-last-used');

    step = "6. another user can't see or delete it";
    await signOut();
    await page.goto(`${base}/pages/login.html`);
    await page.fill('input[name=username]', 'e2e_two');
    await page.fill('input[name=password]', PASSWORD);
    await page.click('#form button[type=submit]');
    await page.waitForURL('**/pages/dashboard.html');
    assert.deepStrictEqual((await api('GET', '/auth/passkey')).json, [], "user 2 sees none of user 1's passkeys");
    const del = await api('DELETE', `/auth/passkey/${encodeURIComponent(mine.id)}`);
    assert.strictEqual(del.status, 404, "user 2 can't delete user 1's passkey");
    await editProfile();
    await assertCount(passkeyItems(), 0);
    await shot('06-other-user-sees-nothing');

    step = '7. owner removes it';
    await signOut();
    await page.goto(`${base}/pages/login.html`);
    await page.click('#passkey'); // still works: user 2's delete did nothing
    await page.waitForURL('**/pages/dashboard.html');
    assert.strictEqual((await api('GET', '/get-user')).json.username, 'e2e_one');
    await editProfile();
    await passkeyItems().first().getByRole('button', { name: 'Remove' }).click();
    await passkeyItems().first().getByRole('button', { name: 'Confirm remove' }).click();
    await page.waitForFunction(() => document.getElementById('pk-msg').textContent.includes('Passkey removed.'));
    await assertCount(passkeyItems(), 0);
    await shot('07-removed');

    step = '8. removed passkey can no longer sign in';
    await signOut();
    await page.goto(`${base}/pages/login.html`);
    await page.click('#passkey'); // the device still has it; the server must refuse
    await page.waitForFunction(() => document.getElementById('msg').textContent.includes('Passkey sign-in failed.'));
    assert.ok(page.url().endsWith('/pages/login.html'), 'still on the login page');
    assert.strictEqual((await api('GET', '/get-user')).status, 401);
    await shot('08-removed-passkey-refused');
    const refused = server.audit().filter((a) => a.event === 'signin_failure');
    assert.strictEqual(refused[refused.length - 1].reason, 'unknown_credential');

    step = '9. the request log redacts the credential ID';
    assert.match(server.output, /DELETE \/auth\/passkey\/\[redacted\] \S*200/);
    assert.ok(!server.output.includes(mine.id), 'raw credential ID in the server output');

    console.log('passkey e2e checks passed (screenshots in docs/passkeys/screenshots/)');
    await browser.close();
    await server.stop();
    process.exit(0);
  } catch (err) {
    console.log(`passkey e2e FAILED at step "${step}": ${err.message}`);
    if (server) console.log(server.output.split('\n').slice(-30).join('\n'));
    if (browser) await browser.close();
    if (server) server.child.kill('SIGKILL');
    process.exit(1);
  }
})();

async function assertCount(locator, n) {
  for (let i = 0; i < 50; i++) {
    if ((await locator.count()) === n) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.strictEqual(await locator.count(), n);
}
