// Accounts and sessions: Google account linking, OAuth state, sign-in and
// sign-up limits, password rules, and which sessions survive a change.
// The app runs inside this process, not as `node bin/www`, so Google's side can
// be replaced: nothing here contacts Google.
// Run: node test/auth.check.js [part of a test name]
const assert = require('assert');
const { Client: PgClient } = require('pg');
const { createTestDb } = require('../scripts/create-test-db');
const { serverEnv, freePort, Client } = require('./helpers/server');
const { SoftAuthenticator } = require('./helpers/soft-authenticator');
const { flushRedisOnce } = require('./helpers/sessions');

const PASSWORD = 'correct horse battery staple';
// Deleting a user's sessions covers the Postgres store only (utils/sessions.js).
const POSTGRES_SESSIONS = process.env.SESSION_STORE !== 'redis';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
let db; // a direct connection to the test database
let base;
let google; // the app's passport strategy
let output = ''; // everything the app printed

for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream);
  stream.write = (chunk, ...rest) => {
    output += chunk;
    return process.env.SHOW_APP_OUTPUT || /^ {2}(ok|FAILED) |^auth checks/.test(chunk) ? write(chunk, ...rest) : true;
  };
}

let n = 0;
const unique = (prefix) => `${prefix}${++n}`;

async function signedIn(name = unique('auth_user')) {
  const client = new Client(base);
  await client.signUpAndSignIn(name);
  const { rows } = await db.query('SELECT User_ID AS id FROM MPUser WHERE Username = $1', [name]);
  return Object.assign(client, { id: rows[0].id, name, email: `${name}@example.test` });
}
async function addPasskey(client) {
  const { origin } = new URL(process.env.GOOGLE_CALLBACK_URL);
  const auth = new SoftAuthenticator({ rpId: 'localhost', origin });
  assert.strictEqual((await client.registerPasskey(auth)).status, 200, 'passkey added');
  return auth;
}
const isSignedIn = async (client) => (await client.get('/get-user')).status === 200;
const userRow = async (id) => (await db.query(
  `SELECT User_ID AS id, Username AS username, Email AS email, Password AS password, Bio AS bio, Role AS role,
          Google_ID AS "googleId" FROM MPUser WHERE User_ID = $1`, [id]
)).rows[0];

// What Google's userinfo endpoint returns, parsed by the library itself.
const { parse } = require('passport-google-oauth20/lib/profile/openid');
const profile = (sub, email, extra = {}) => parse({ sub, email, email_verified: true, name: `Name ${sub}`, ...extra });
// Calls the strategy's verify function as passport does.
const verify = (p) => new Promise((resolve, reject) => {
  google._verify('access', 'refresh', p, (err, user) => (err ? reject(err) : resolve(user)));
});

// ---------- Google account linking ----------
test('google: an email Google has not verified is refused', async () => {
  const email = 'unverified@example.test';
  for (const email_verified of [false, undefined, 'false', 'true']) {
    assert.strictEqual(await verify(profile('g-unverified', email, { email_verified })), false, String(email_verified));
  }
  assert.strictEqual(await verify(profile('g-unverified', undefined)), false, 'no email at all');
  assert.strictEqual((await db.query('SELECT 1 FROM MPUser WHERE Email = $1', [email])).rowCount, 0);
});

test('google: a new user is created once, then found by Google_ID', async () => {
  const first = await verify(profile('g-new', 'New.User@example.test'));
  const row = await userRow(first.User_ID);
  assert.deepStrictEqual([row.email, row.password, row.googleId, row.role], ['new.user@example.test', '', 'g-new', 'user']);
  const again = await verify(profile('g-new', 'changed@example.test'));
  assert.strictEqual(again.User_ID, first.User_ID, 'the Google account decides, not its current email');
});

test('google: whoever registered the email first is locked out', async () => {
  const squatter = await signedIn();
  const passkey = await addPasskey(squatter);
  const other = await signedIn(); // must be left alone
  const otherPasskey = await addPasskey(other);
  const second = new Client(base);
  assert.strictEqual((await second.passkeySignIn(passkey)).status, 200);
  assert.ok(await isSignedIn(second));
  const before = output.length;

  const owner = await verify(profile('g-owner', squatter.email.toUpperCase()));
  assert.strictEqual(owner.User_ID, squatter.id, 'the same account');
  const row = await userRow(squatter.id);
  assert.deepStrictEqual([row.password, row.googleId], ['', 'g-owner']);

  for (const password of [PASSWORD, '']) {
    const status = (await new Client(base).post('/auth', { username: squatter.name, password })).status;
    assert.strictEqual(status, password ? 401 : 400, 'password');
  }
  assert.strictEqual((await new Client(base).passkeySignIn(passkey)).status, 401, 'passkey');
  if (POSTGRES_SESSIONS) {
    assert.ok(!await isSignedIn(squatter), 'the password session');
    assert.ok(!await isSignedIn(second), 'the passkey session');
  }
  assert.ok(await isSignedIn(other), 'someone else stays signed in');
  assert.strictEqual((await new Client(base).passkeySignIn(otherPasskey)).status, 200);

  const lines = output.slice(before).split('\n').filter((l) => l.includes('google_account_linked'));
  assert.strictEqual(lines.length, 1, 'one audit line');
  const line = JSON.parse(lines[0]);
  assert.deepStrictEqual([line.log, line.user_id, line.password_removed, line.passkeys_removed],
    ['auth_audit', squatter.id, true, 1]);
  assert.ok(!/example\.test|auth_user|g-owner/i.test(lines[0]), 'no email, username or Google ID');
});

test('google: an email that belongs to another Google account is refused', async () => {
  const user = await verify(profile('g-first', 'taken@example.test'));
  assert.strictEqual(await verify(profile('g-second', 'taken@example.test')), false);
  assert.strictEqual((await userRow(user.User_ID)).googleId, 'g-first');
});

test('google: two sign-ins at once link the account once', async () => {
  const user = await signedIn();
  const before = output.length;
  const both = await Promise.all([1, 2].map(() => verify(profile('g-twice', user.email))));
  assert.deepStrictEqual(both.map((u) => u.User_ID), [user.id, user.id]);
  assert.strictEqual(output.slice(before).split('google_account_linked').length - 1, 1);
});

test('google: a link that fails half way changes nothing', async () => {
  const user = await signedIn();
  await addPasskey(user);
  const { password } = await userRow(user.id);
  await db.query('ALTER TABLE Passkeys RENAME TO Passkeys_away');
  try {
    await assert.rejects(verify(profile('g-half', user.email)));
  } finally {
    await db.query('ALTER TABLE Passkeys_away RENAME TO Passkeys');
  }
  const row = await userRow(user.id);
  assert.deepStrictEqual([row.password, row.googleId], [password, null]);
  assert.ok(await isSignedIn(user));
});

(async () => {
  await createTestDb();
  await flushRedisOnce();
  const port = await freePort();
  Object.assign(process.env, serverEnv({ port }));
  const app = require('../app');
  await Promise.all([require('../db').ready, require('../utils/redis').ready]);
  google = require('passport')._strategy('google');
  await new Promise((r) => { app.listen(port, '127.0.0.1', r); });
  base = `http://127.0.0.1:${port}`;
  db = new PgClient({
    host: process.env.PGHOST,
    port: Number(process.env.PGPORT),
    user: process.env.PGUSER,
    password: process.env.PGPASSWORD,
    database: process.env.PGDATABASE
  });
  await db.connect();

  const only = process.argv[2] || '';
  let failed = 0;
  for (const { name, fn } of tests.filter((t) => t.name.includes(only))) {
    try {
      await fn();
      console.log(`  ok ${name}`);
    } catch (err) {
      failed += 1;
      console.log(`  FAILED ${name}\n    ${err.message.replace(/\n/g, '\n    ')}`);
    }
  }
  console.log(failed ? `auth checks FAILED: ${failed}` : 'auth checks passed');
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  process.stderr.write(`auth checks could not run: ${err.stack}\n`);
  process.exit(1);
});
