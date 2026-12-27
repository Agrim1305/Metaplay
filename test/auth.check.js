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
let app;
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

// ---------- OAuth state and the callback ----------
const FAILED_SIGN_IN = '/pages/login.html?error=google';
const SECRET = 'Zq7Vx2Kw9Jp4';
const INJECTED = `${SECRET}\n[auth] forged line`;
// Stands in for Google: `token` and `userinfo` are what its two endpoints answer.
function fakeGoogle({ token, userinfo } = {}) {
  const calls = [];
  google._oauth2.getOAuthAccessToken = (code, params, cb) => {
    calls.push(code);
    return token ? cb(token) : cb(null, 'access', 'refresh', {});
  };
  google._oauth2.get = (url, accessToken, cb) => (userinfo.data ? cb(userinfo) : cb(null, JSON.stringify(userinfo)));
  return calls;
}
async function startGoogle(client) {
  const res = await client.get('/auth/google');
  assert.strictEqual(res.status, 302);
  return new URL(res.headers.get('location'));
}
const callback = (client, params) => client.get(`/auth/google/callback?${new URLSearchParams(params)}`);
function assertRefused(res, label) {
  assert.deepStrictEqual([res.status, res.headers.get('location')], [302, FAILED_SIGN_IN], label);
}

test('oauth: a sign-in carries a state, and the callback accepts it once', async () => {
  const calls = fakeGoogle({ userinfo: { sub: 'g-flow', email: 'flow@example.test', email_verified: true, name: 'Flow' } });
  const client = new Client(base);
  const url = await startGoogle(client);
  assert.strictEqual(url.host, 'accounts.google.com');
  const state = url.searchParams.get('state');
  assert.ok(state && state.length >= 20, 'the redirect to Google has a state');

  const res = await callback(client, { code: 'c1', state });
  assert.deepStrictEqual([res.status, res.headers.get('location')], [302, '/pages/dashboard.html']);
  assert.strictEqual((await client.get('/get-user')).json.username, 'Flow');
  assertRefused(await callback(client, { code: 'c2', state }), 'the same state again');
  assert.deepStrictEqual(calls, ['c1']);
});

test('oauth: a callback without its own state is refused before Google is asked', async () => {
  const calls = fakeGoogle({ userinfo: { sub: 'g-evil', email: 'evil@example.test', email_verified: true } });
  const stolen = (await startGoogle(new Client(base))).searchParams.get('state');
  for (const params of [{ code: 'c' }, { code: 'c', state: 'wrong' }, { code: 'c', state: stolen }, { state: stolen }, {}]) {
    const client = new Client(base);
    await startGoogle(client);
    assertRefused(await callback(client, params), JSON.stringify(params));
    assertRefused(await callback(new Client(base), params), `no session, ${JSON.stringify(params)}`);
    assert.ok(!await isSignedIn(client));
  }
  assert.deepStrictEqual(calls, []);
});

test('oauth: a failure goes to the sign-in page and nothing from outside is logged', async () => {
  const before = output.length;
  for (const error of ['access_denied', 'server_error', SECRET]) {
    const client = new Client(base);
    const state = (await startGoogle(client)).searchParams.get('state');
    for (const extra of [{}, { code: SECRET, state }]) {
      assertRefused(await callback(client, { error, error_description: INJECTED, error_uri: INJECTED, ...extra }), error);
    }
  }
  const reply = (body) => ({ statusCode: 400, data: JSON.stringify(body) });
  const good = { sub: 'g-fail', email: `${SECRET}@example.test`, email_verified: true, name: SECRET };
  for (const [label, answers] of Object.entries({
    'token refused': { token: reply({ error: SECRET, error_description: INJECTED }) },
    'token reply is not JSON': { token: { statusCode: 500, data: INJECTED } },
    'network error': { token: new Error(INJECTED) },
    'userinfo refused': { userinfo: reply({ error: SECRET, error_description: INJECTED }) },
    'userinfo refused, other format': { userinfo: reply({ error: { message: INJECTED, code: SECRET } }) },
    'email not verified': { userinfo: { ...good, email_verified: false } },
    // Longer than the column, so Postgres rejects it.
    'database error': { userinfo: { ...good, name: SECRET.repeat(10) } }
  })) {
    fakeGoogle(answers);
    const client = new Client(base);
    const state = (await startGoogle(client)).searchParams.get('state');
    assertRefused(await callback(client, { code: SECRET, state }), label);
  }
  const store = app.get('sessionStore');
  const { get } = store;
  const client = new Client(base);
  await startGoogle(client);
  store.get = (sid, cb) => cb(new Error(INJECTED));
  try {
    assertRefused(await callback(client, { code: SECRET, state: 'x' }), 'session store down');
  } finally {
    store.get = get;
  }
  await new Promise((r) => { setTimeout(r, 50); }); // the last request's log line
  const logged = output.slice(before);
  assert.ok(!logged.includes(SECRET) && !logged.includes('forged'), logged);
  assert.match(logged, /^\[auth\] google sign-in failed: TokenError$/m);
  assert.match(logged, /^\[auth\] google sign-in failed: DatabaseError 22001$/m);
});

test('oauth: callback parameters sent to the start URL are refused the same way', async () => {
  const before = output.length;
  for (const params of [
    { error: 'server_error', error_description: INJECTED }, { error: 'access_denied', error_description: INJECTED },
    { error: SECRET, error_uri: INJECTED }, { code: SECRET, state: 'x' }
  ]) {
    assertRefused(await new Client(base).get(`/auth/google?${new URLSearchParams(params)}`), JSON.stringify(params));
  }
  await new Promise((r) => { setTimeout(r, 50); }); // the last request's log line
  const logged = output.slice(before);
  assert.ok(!logged.includes(SECRET) && !logged.includes('forged'), logged);
});

// ---------- Rate limits ----------
const TOO_MANY = { error: 'Too many sign-in attempts. Try again later.' };
const signIn = (username, password = PASSWORD, client = new Client(base)) => client.post('/auth', { username, password });

test('limits: 20 sign-ins per IP in 5 minutes', async () => {
  const user = await signedIn();
  const client = new Client(base);
  for (let i = 0; i < 20; i++) assert.strictEqual((await client.post('/auth', {})).status, 400);
  const res = await signIn(user.name, PASSWORD, client);
  assert.deepStrictEqual([res.status, res.json], [429, TOO_MANY]);
  assert.strictEqual((await signIn(user.name)).status, 200, 'another IP');
  assert.strictEqual((await client.post('/auth/passkey/login/options')).status, 200, 'only POST /auth is counted');
});

test('limits: 10 failed passwords per username in 15 minutes', async () => {
  const user = await signedIn();
  const passkey = await addPasskey(user);
  const fail = async (name, status = 401) => {
    const res = await signIn(name, 'wrong password');
    assert.strictEqual(res.status, status);
    return res.json;
  };
  for (let i = 0; i < 9; i++) await fail(i % 2 ? user.name : ` ${user.name} `);
  for (let i = 0; i < 3; i++) assert.strictEqual((await signIn(user.name)).status, 200, 'successes are not counted');
  await fail(user.name);
  const locked = await signIn(user.name);
  assert.deepStrictEqual([locked.status, locked.json], [429, TOO_MANY], 'locked, even with the right password');
  assert.strictEqual((await new Client(base).passkeySignIn(passkey)).status, 200, 'a passkey still works');

  for (let i = 0; i < 10; i++) await fail('nobody_by_this_name');
  assert.deepStrictEqual(await fail('nobody_by_this_name', 429), TOO_MANY, 'the same for a name that does not exist');
});

test('limits: guesses sent at the same moment are all counted', async () => {
  const user = await signedIn();
  const all = await Promise.all(Array.from({ length: 15 }, () => signIn(user.name, 'wrong password')));
  assert.strictEqual(all.filter((r) => r.status === 401).length, 10);
  assert.strictEqual(all.filter((r) => r.status === 429).length, 5);
});

test('limits: 10 sign-ups per IP in an hour', async () => {
  const client = new Client(base);
  for (let i = 0; i < 10; i++) assert.strictEqual((await client.post('/signup', {})).status, 400);
  const body = () => { const name = unique('limited'); return { username: name, email: `${name}@example.test`, password: PASSWORD }; };
  const res = await client.post('/signup', body());
  assert.deepStrictEqual([res.status, res.json], [429, { error: 'Too many sign-ups. Try again later.' }]);
  assert.strictEqual((await new Client(base).post('/signup', body())).status, 201, 'another IP');
});

test('limits: 20 Google sign-ins started per IP in 5 minutes', async () => {
  const client = new Client(base);
  for (let i = 0; i < 20; i++) await startGoogle(client);
  assert.strictEqual((await client.get('/auth/google')).status, 429);
  await startGoogle(new Client(base));
});

test('sign-in: a hash is compared even when there is none for that name', async () => {
  const noPassword = await verify(profile('g-nohash', 'nohash@example.test'));
  const bcrypt = require('bcrypt');
  const { compare } = bcrypt;
  const hashes = [];
  bcrypt.compare = (password, hash) => { hashes.push(hash); return compare(password, hash); };
  try {
    for (const name of ['nobody_at_all', noPassword.Username]) {
      const res = await signIn(name);
      assert.deepStrictEqual([res.status, res.json], [401, { error: 'Invalid username or password.' }]);
    }
    // Even if someone found a password for the fixed hash, it opens nothing.
    bcrypt.compare = async () => true;
    for (const name of ['nobody_at_all', noPassword.Username]) assert.strictEqual((await signIn(name)).status, 401);
  } finally {
    bcrypt.compare = compare;
  }
  assert.strictEqual(hashes.length, 2);
  for (const h of hashes) assert.strictEqual(bcrypt.getRounds(h), 10, 'the same cost as a real one');
});

// ---------- Password length ----------
const LENGTH = { error: 'Password must be 8 to 72 characters. Accented letters and emoji count as more than one.' };
// [password, accepted]: bytes are counted, because bcrypt ignores all after 72.
const LENGTHS = [
  ['1234567', false], ['12345678', true], ['x'.repeat(72), true], ['x'.repeat(73), false],
  ['é'.repeat(36), true], ['é'.repeat(37), false], ['🎮🎮', true], [12345678, false], [['12345678'], false]
];

test('password: 8 to 72 bytes at sign-up', async () => {
  for (const [password, ok] of LENGTHS) {
    const username = unique('length');
    const res = await new Client(base).post('/signup', { username, email: `${username}@example.test`, password });
    assert.strictEqual(res.status, ok ? 201 : 400, JSON.stringify(password));
    if (ok) assert.strictEqual((await signIn(username, password)).status, 200);
    else assert.deepStrictEqual(res.json, LENGTH);
  }
});

test('password: 8 to 72 bytes when it is changed', async () => {
  for (const [password, ok] of LENGTHS) {
    const user = await signedIn();
    const res = await user.request('PUT', '/profile', { currentPassword: PASSWORD, password });
    assert.strictEqual(res.status, ok ? 200 : 400, JSON.stringify(password));
    if (!ok) assert.deepStrictEqual(res.json, LENGTH);
    assert.strictEqual((await signIn(user.name, ok ? password : PASSWORD)).status, 200);
  }
});

test('password: one set before the length rule still signs in', async () => {
  const user = await signedIn();
  for (const password of ['short', 'x'.repeat(100)]) {
    await db.query('UPDATE MPUser SET Password = $1 WHERE User_ID = $2', [await require('bcrypt').hash(password, 10), user.id]);
    assert.strictEqual((await signIn(user.name, password)).status, 200);
  }
});

// ---------- Sessions and the admin role ----------
const setRole = (user, role) => db.query('UPDATE MPUser SET Role = $1 WHERE User_ID = $2', [role, user.id]);
const put = (client, path, body) => client.request('PUT', path, body);
// A user signed in twice: { here, elsewhere }.
async function signedInTwice() {
  const here = await signedIn();
  const elsewhere = new Client(base);
  assert.strictEqual((await signIn(here.name, PASSWORD, elsewhere)).status, 200);
  assert.ok(await isSignedIn(elsewhere));
  return { here, elsewhere };
}
async function signedInAdmin() {
  const admin = await signedIn();
  await setRole(admin, 'admin');
  return admin;
}

test('session: a profile change shows at once', async () => {
  const user = await signedIn();
  await user.get('/get-user'); // caches the user in the session
  const username = unique('renamed');
  assert.strictEqual((await put(user, '/profile', { username, bio: 'new bio' })).status, 200);
  const { json } = await user.get('/get-user');
  assert.deepStrictEqual([json.username, json.bio, json.userId], [username, 'new bio', user.id]);
});

test('session: a new password signs out the user\'s other sessions', async () => {
  const { here, elsewhere } = await signedInTwice();
  const other = await signedIn();
  assert.strictEqual((await put(here, '/profile', { bio: 'x' })).status, 200);
  assert.ok(await isSignedIn(elsewhere), 'a new bio does not');
  const res = await put(here, '/profile', { currentPassword: PASSWORD, password: 'another long password' });
  assert.strictEqual(res.status, 200);
  assert.ok(await isSignedIn(here), 'the one that changed it stays');
  if (POSTGRES_SESSIONS) assert.ok(!await isSignedIn(elsewhere));
  assert.ok(await isSignedIn(other), 'so does everyone else');
});

test('session: a role change signs the user out, other edits do not', async () => {
  const admin = await signedInAdmin();
  const { here, elsewhere } = await signedInTwice();
  assert.strictEqual((await put(admin, `/admin/users/${here.id}`, { bio: 'x', role: 'user' })).status, 200);
  assert.ok(await isSignedIn(here), 'the admin page sends the role with every edit');
  // 0<id> is the same user to Postgres.
  assert.strictEqual((await put(admin, `/admin/users/0${here.id}`, { role: 'admin' })).status, 200);
  if (POSTGRES_SESSIONS) assert.ok(!await isSignedIn(here) && !await isSignedIn(elsewhere));
  assert.ok(await isSignedIn(admin));

  assert.strictEqual((await put(admin, `/admin/users/${admin.id}`, { role: 'user' })).status, 200);
  const { status, json } = await admin.get('/get-user');
  assert.deepStrictEqual([status, json.role], [200, 'user'], 'an admin who changes their own role stays signed in');
  assert.strictEqual((await put(admin, '/admin/users/999999', { role: 'user' })).status, 403);
});

test('session: deleting a user signs them out', async () => {
  const admin = await signedInAdmin();
  const { here, elsewhere } = await signedInTwice();
  assert.strictEqual((await admin.del(`/admin/users/0${here.id}`)).status, 200);
  if (POSTGRES_SESSIONS) assert.ok(!await isSignedIn(here) && !await isSignedIn(elsewhere));
  assert.strictEqual((await admin.del(`/admin/users/${here.id}`)).status, 404);
  assert.ok(await isSignedIn(admin));
  assert.strictEqual((await admin.del(`/admin/users/${admin.id}`)).status, 200);
  assert.ok(!await isSignedIn(admin), 'also when an admin deletes themselves');
});

test('admin: every check reads the role from the database', async () => {
  const user = await signedInAdmin();
  await user.get('/get-user'); // caches role "admin" in the session
  const statuses = async () => [
    (await user.get('/admin/users')).status,
    (await user.get('/pages/admin.html')).headers.get('location'),
    (await user.post('/game-profile', { gameId: 1 })).status !== 403,
    (await user.del('/game-profile/1')).status !== 403
  ];
  assert.deepStrictEqual(await statuses(), [200, null, true, true]);
  await setRole(user, 'user');
  assert.deepStrictEqual(await statuses(), [403, '/pages/accessDenied.html', false, false], 'demoted');
  await setRole(user, 'admin');
  assert.deepStrictEqual(await statuses(), [200, null, true, true], 'promoted again');
});

test('sign-in: 500 when the session cannot be replaced', async () => {
  const user = await signedIn();
  const store = app.get('sessionStore');
  const client = new Client(base);
  const { destroy } = store;
  store.destroy = (sid, cb) => cb(new Error('store down'));
  try {
    const res = await signIn(user.name, PASSWORD, client);
    assert.deepStrictEqual([res.status, res.json], [500, { error: 'Internal server error.' }]);
  } finally {
    store.destroy = destroy;
  }
  assert.ok(!await isSignedIn(client));
});

// ---------- Edit profile ----------
// Signs in through the real Google routes. Accounts made this way have no password.
async function signedInWithGoogle(sub = unique('g-user-')) {
  fakeGoogle({ userinfo: { sub, email: `${sub}@example.test`, email_verified: true, name: sub } });
  const client = new Client(base);
  const state = (await startGoogle(client)).searchParams.get('state');
  assert.strictEqual((await callback(client, { code: 'c', state })).headers.get('location'), '/pages/dashboard.html');
  const { json } = await client.get('/get-user');
  return Object.assign(client, { id: json.userId, name: json.username, email: json.email, sub });
}
// Changes a client's stored session, in whichever store the app uses.
async function editSession(client, edit) {
  const store = app.get('sessionStore');
  const sid = decodeURIComponent(client.cookie.split('=')[1]).slice(2).split('.')[0];
  const session = await new Promise((resolve, reject) => { store.get(sid, (e, s) => (e ? reject(e) : resolve(s))); });
  edit(session);
  await new Promise((resolve, reject) => { store.set(sid, session, (e) => (e ? reject(e) : resolve())); });
}
const minutesAgo = (minutes) => Date.now() - minutes * 60 * 1000;
const NEW_PASSWORD = 'another long password';

test('profile: a new password needs the current one', async () => {
  const user = await signedIn();
  const change = (currentPassword) => put(user, '/profile', { currentPassword, password: NEW_PASSWORD, bio: 'changed' });
  let res = await change();
  assert.deepStrictEqual([res.status, res.json], [400, { error: 'Enter your current password to change it.' }]);
  assert.strictEqual((await change(5)).status, 400);
  res = await change('wrong password');
  assert.deepStrictEqual([res.status, res.json], [403, { error: 'Current password is wrong.' }]);
  assert.strictEqual((await userRow(user.id)).bio, '', 'nothing else is changed either');
  assert.strictEqual((await signIn(user.name)).status, 200);
  assert.strictEqual((await change(PASSWORD)).status, 200);
  assert.strictEqual((await signIn(user.name, NEW_PASSWORD)).status, 200);
});

test('profile: 10 wrong current passwords in 15 minutes', async () => {
  const user = await signedIn();
  const change = async (currentPassword) => (await put(user, '/profile', { currentPassword, password: NEW_PASSWORD })).status;
  for (let i = 0; i < 10; i++) assert.strictEqual(await change('wrong password'), 403);
  assert.strictEqual(await change(PASSWORD), 429);
  assert.strictEqual((await put(user, '/profile', { bio: 'still works' })).status, 200);
  assert.strictEqual((await signIn(user.name)).status, 200, 'counted apart from sign-in');
});

test('profile: without a password, one can be set for 10 minutes after a Google sign-in', async () => {
  const set = (client) => put(client, '/profile', { password: NEW_PASSWORD });
  const refused = async (client, label) => {
    const res = await set(client);
    assert.deepStrictEqual([res.status, res.json],
      [403, { error: 'Sign in with Google again to set a password.', signInAgain: true }], label);
    assert.strictEqual((await userRow(client.id)).password, '');
  };
  const user = await signedInWithGoogle();
  await editSession(user, (s) => { s.signedInAt = minutesAgo(10.1); });
  await refused(user, 'over 10 minutes ago');
  await editSession(user, (s) => { delete s.signedInAt; });
  await refused(user, 'a session from before the sign-in time was stored');
  await editSession(user, (s) => { s.signedInAt = Date.now(); s.signedInWith = 'passkey'; });
  await refused(user, 'signed in another way');

  const fresh = await signedInWithGoogle(user.sub);
  assert.strictEqual(fresh.id, user.id);
  await editSession(fresh, (s) => { s.signedInAt = minutesAgo(9.5); });
  assert.strictEqual((await set(fresh)).status, 200);
  assert.strictEqual((await signIn(user.name, NEW_PASSWORD)).status, 200);
  assert.strictEqual((await set(fresh)).status, 400, 'from then on the current password is needed');
});

test('profile: a Google link during a password change wins', async () => {
  const user = await signedIn();
  const bcrypt = require('bcrypt');
  const { compare } = bcrypt;
  bcrypt.compare = async (...args) => {
    const matches = await compare(...args);
    await verify(profile('g-meanwhile', user.email));
    return matches;
  };
  try {
    assert.strictEqual((await put(user, '/profile', { currentPassword: PASSWORD, password: NEW_PASSWORD })).status, 403);
  } finally {
    bcrypt.compare = compare;
  }
  assert.strictEqual((await userRow(user.id)).password, '');
});

test('profile: only the fields that are sent change', async () => {
  const user = await signedIn();
  const bio = async () => (await userRow(user.id)).bio;
  assert.strictEqual((await put(user, '/profile', { bio: ' about me ' })).status, 200);
  for (const body of [{ username: unique('kept') }, { username: unique('kept'), bio: null }]) {
    assert.strictEqual((await put(user, '/profile', body)).status, 200);
    assert.strictEqual(await bio(), 'about me', JSON.stringify(body));
  }
  for (const body of [{}, { bio: null }, { bio: 5 }, { username: ['x'] }]) {
    assert.strictEqual((await put(user, '/profile', body)).status, 400, JSON.stringify(body));
  }
  assert.strictEqual((await put(user, '/profile', { bio: '' })).status, 200);
  assert.strictEqual(await bio(), '', 'an empty bio clears it');
});

// ---------- Adding a passkey ----------
test('passkey: adding one needs a sign-in in the last 10 minutes', async () => {
  const { origin } = new URL(process.env.GOOGLE_CALLBACK_URL);
  const device = () => new SoftAuthenticator({ rpId: 'localhost', origin });
  const refused = (res, label) => assert.deepStrictEqual([res.status, res.json],
    [403, { error: 'Sign in again to add a passkey.', signInAgain: true }], label);
  const count = async (user) => (await user.get('/auth/passkey')).json.length;

  const user = await signedIn();
  const first = await addPasskey(user); // right after a password sign-in
  const options = await user.post('/auth/passkey/register/options');
  assert.strictEqual(options.status, 200);
  const response = device().register(options.json);
  for (const [label, edit] of [
    ['over 10 minutes ago', (s) => { s.signedInAt = minutesAgo(10.1); }],
    ['a session from before the time was stored', (s) => { delete s.signedInAt; delete s.signedInWith; }]
  ]) {
    await editSession(user, edit);
    refused(await user.post('/auth/passkey/register/options'), `options, ${label}`);
    refused(await user.post('/auth/passkey/register/verify', { response }), `verify, ${label}`);
    assert.strictEqual(await count(user), 1);
  }

  const withPasskey = new Client(base);
  assert.strictEqual((await withPasskey.passkeySignIn(first)).status, 200);
  await addPasskey(withPasskey);
  await editSession(withPasskey, (s) => { s.signedInAt = minutesAgo(9.5); });
  await addPasskey(withPasskey);
  await addPasskey(await signedInWithGoogle());

  // Removing one is allowed from the old session.
  assert.strictEqual(await count(user), 3);
  assert.strictEqual((await user.del(`/auth/passkey/${first.id}`)).status, 200);
  assert.strictEqual(await count(user), 2);
});

(async () => {
  await createTestDb();
  await flushRedisOnce();
  const port = await freePort();
  Object.assign(process.env, serverEnv({ port }));
  app = require('../app');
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
