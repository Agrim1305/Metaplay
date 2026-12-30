// API behaviour against the real server (`node bin/www`) and the local test
// database: errors that must not end the process, what each response may
// contain, and the RAWG proxy (against a local mock, never the real API).
// Run: node test/api.check.js [part of a test name]
const assert = require('assert');
const http = require('http');
const { execFileSync } = require('child_process');
const { Client: PgClient } = require('pg');
const { createTestDb } = require('../scripts/create-test-db');
const { startServer, serverEnv, Client, hasExited, root } = require('./helpers/server');

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
let db; // a direct connection to the test database

// Runs fn against a fresh server. The process must still be up afterwards.
async function withServer(options, fn) {
  const server = await startServer(options);
  try {
    await fn(server);
    assert.ok(!hasExited(server.child), 'the server process is still running');
  } catch (err) {
    err.message += `\n--- server output ---\n${server.output.slice(-1500)}`;
    throw err;
  } finally {
    if (!hasExited(server.child)) await server.stop();
  }
}

// Output to a pipe is asynchronous, so a line can arrive after the response.
async function waitForOutput(server, pattern, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!pattern.test(server.output)) {
    if (Date.now() > deadline || hasExited(server.child)) throw new Error(`not in the server output: ${pattern}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

let users = 0;
async function signedIn(server, { admin = false, name = `api_user${++users}` } = {}) {
  const client = new Client(server.base);
  await client.signUpAndSignIn(name);
  if (admin) {
    await db.query("UPDATE MPUser SET Role = 'admin' WHERE Username = $1", [name]);
  }
  const { rows } = await db.query('SELECT User_ID AS id FROM MPUser WHERE Username = $1', [name]);
  return Object.assign(client, { id: rows[0].id, name });
}

// ---------- Async errors ----------
test('async errors: a rejected handler reaches the error handler', async () => {
  require('../utils/async-errors');
  const express = require('express');
  const app = express();
  app.get('/rejects', async () => { throw new Error('rejected'); });
  app.get('/rejects-empty', () => Promise.reject());
  app.get('/throws', () => { throw new Error('thrown'); });
  app.get('/ok', async (req, res) => res.send('ok'));
  app.use((req, res) => res.status(404).send('fell through'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => res.status(500).send(err.message));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const get = async (p) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}${p}`);
      return [res.status, await res.text()];
    };
    assert.deepStrictEqual(await get('/rejects'), [500, 'rejected']);
    assert.strictEqual((await get('/rejects-empty'))[0], 500, 'a rejection without a reason is still an error');
    assert.deepStrictEqual(await get('/throws'), [500, 'thrown']);
    assert.deepStrictEqual(await get('/ok'), [200, 'ok'], 'the error handler is skipped when nothing failed');
    assert.deepStrictEqual(await get('/none'), [404, 'fell through']);
  } finally {
    server.close();
  }
});

test('async errors: a search term that is not a string gets 400', () => withServer({}, async (server) => {
  const user = await signedIn(server);
  for (const path of ['/api/groups/search', '/api/users/search']) {
    for (const q of ['q[]=a', 'q[a]=b', 'q=a&q=b']) {
      assert.strictEqual((await user.get(`${path}?${q}`)).status, 400, `${path}?${q}`);
    }
  }
  assert.strictEqual((await user.get('/api/groups/search')).status, 200, 'no search term still lists groups');
  assert.strictEqual((await user.get('/api/groups/search?q=')).status, 200);
}));

test('async errors: an admin field that is not a string gets 400', () => withServer({}, async (server) => {
  const admin = await signedIn(server, { admin: true });
  for (const field of ['username', 'email', 'bio', 'role']) {
    const res = await admin.request('PUT', `/admin/users/${admin.id}`, { [field]: 5 });
    assert.strictEqual(res.status, 400, field);
  }
  const ok = await admin.request('PUT', `/admin/users/${admin.id}`, { username: null, bio: ' hello ' });
  assert.strictEqual(ok.status, 200, 'null still means "leave unchanged"');
  const { rows } = await db.query('SELECT Bio AS bio FROM MPUser WHERE User_ID = $1', [admin.id]);
  assert.strictEqual(rows[0].bio, 'hello');
}));

// ---------- Database pool ----------
test('pool: idle connections closed by the database do not end the process', () => withServer({}, async (server) => {
  const { rowCount } = await db.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
     WHERE datname = current_database() AND pid <> pg_backend_pid()`
  );
  assert.ok(rowCount > 0, 'the app had an idle connection to close');
  await waitForOutput(server, /^\[db\] connection error: 57P01$/m);
  assert.strictEqual((await fetch(`${server.base}/healthz`)).status, 200, 'the pool opens a new connection');
}));

// Reads the setting: waiting out the real timeout would add minutes.
test('pool: idle connections are kept for 240 s', () => {
  const out = execFileSync('node', ['-e', "console.log('idle', require('./db').options.idleTimeoutMillis); process.exit()"],
    { cwd: root, env: serverEnv({ port: 0 }), encoding: 'utf8' });
  assert.match(out, /^idle 240000$/m);
});

// Sends a request whose transaction writes one row, then blocks on `table`
// (locked here), and closes its database connection at that point.
async function cutMidTransaction(table, send) {
  await db.query('BEGIN');
  try {
    await db.query(`LOCK TABLE ${table} IN SHARE MODE`); // blocks writes only
    const pending = send();
    pending.catch(() => {}); // awaited below
    for (let cut = 0, i = 0; !cut; i++) {
      assert.ok(i < 150, 'the request reached the locked table');
      await new Promise((r) => setTimeout(r, 20));
      cut = (await db.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`)).rowCount;
    }
    return await pending;
  } finally {
    await db.query('ROLLBACK');
  }
}

// One connection per pool, so a broken one put back would serve the next request.
const ONE_CONNECTION = { env: { PG_POOL_MAX: '1' } };

test('pool: a connection lost while creating a group', () => withServer(ONE_CONNECTION, async (server) => {
  const user = await signedIn(server);
  const create = () => user.post('/api/groups', { name: 'Cut off' });
  const groups = async () => (await db.query(
    "SELECT count(*)::int AS n FROM MPGroup WHERE Group_Name = 'Cut off'"
  )).rows[0].n;
  const res = await cutMidTransaction('Group_Membership', create);
  assert.deepStrictEqual([res.status, res.json], [500, { error: 'Failed to create group' }]);
  assert.strictEqual(await groups(), 0, 'no group without its owner as a member');
  await waitForOutput(server, /^\[error\] POST \/api\/groups 57P01 /m); // the first error, not ROLLBACK's
  assert.strictEqual((await create()).status, 201, 'the next request works');
  assert.strictEqual(await groups(), 1);
}));

test('pool: a connection lost while accepting a friend request', () => withServer(ONE_CONNECTION, async (server) => {
  const [a, b] = [await signedIn(server), await signedIn(server)];
  const { rows: [{ id }] } = await db.query(
    'INSERT INTO FriendRequests (Sender_ID, Receiver_ID) VALUES ($1, $2) RETURNING Request_ID AS id', [b.id, a.id]
  );
  const accept = () => a.post(`/api/friends/request/${id}`, { action: 'accept' });
  const state = async () => (await db.query(
    `SELECT Status AS status, (SELECT count(*)::int FROM Friends WHERE User_ID_1 = $2 AND User_ID_2 = $3) AS friends
     FROM FriendRequests WHERE Request_ID = $1`, [id, b.id, a.id]
  )).rows[0];
  const res = await cutMidTransaction('Friends', accept);
  assert.deepStrictEqual([res.status, res.json], [500, { error: 'Failed to handle friend request' }]);
  assert.deepStrictEqual(await state(), { status: 'pending', friends: 0 });
  await waitForOutput(server, /^\[error\] POST \/api\/friends\/request\/:requestId 57P01 /m);
  assert.strictEqual((await accept()).status, 200, 'the next request works');
  assert.deepStrictEqual(await state(), { status: 'accepted', friends: 1 });
}));

// ---------- Social ----------
test('social: other users\' emails are neither returned nor searchable', () => withServer({}, async (server) => {
  const [a, b, c] = [await signedIn(server), await signedIn(server), await signedIn(server)];
  await db.query('INSERT INTO Friends (User_ID_1, User_ID_2) VALUES ($1, $2)', [a.id, b.id]);
  await db.query('INSERT INTO FriendRequests (Sender_ID, Receiver_ID) VALUES ($1, $2)', [c.id, a.id]);
  for (const [path, name] of [
    [`/api/users/search?q=${b.name}`, b.name], ['/api/friends', b.name], ['/api/friends/requests', c.name]
  ]) {
    const { json } = await a.get(path);
    assert.deepStrictEqual(json.map((u) => u.Username), [name], path);
    assert.ok(!/email|example\.test/i.test(JSON.stringify(json)), `${path} has no email`);
  }
  assert.deepStrictEqual((await a.get('/api/users/search?q=example.test')).json, [], 'emails are not searched');
}));

test('social: friends\' scores never include a stranger or a pending request', () => withServer({}, async (server) => {
  const people = [];
  for (let i = 0; i < 6; i++) people.push(await signedIn(server));
  const [a, friend1, friend2, sent, received, other] = people;
  // Friends rows can point either way.
  await db.query('INSERT INTO Friends (User_ID_1, User_ID_2) VALUES ($1, $2), ($3, $1)', [a.id, friend1.id, friend2.id]);
  await db.query('INSERT INTO FriendRequests (Sender_ID, Receiver_ID) VALUES ($1, $2), ($3, $1)', [a.id, sent.id, received.id]);
  await db.query('INSERT INTO Friends (User_ID_1, User_ID_2) VALUES ($1, $2)', [friend1.id, other.id]); // a friend of a friend
  await db.query('INSERT INTO Games (Game_ID) SELECT generate_series(1, 12) ON CONFLICT DO NOTHING');
  const score = (who, game, rating) => db.query('INSERT INTO Game_Reviews (User_ID, Game_ID, Rating) VALUES ($1, $2, $3)', [who.id, game, rating]);
  for (const who of people) await score(who, 1, 7);
  await score(a, 2, 9);
  await score(friend2, 2, 8);
  for (const who of [sent, received, other]) await score(who, 11, 1); // three strangers' scores don't make a game popular
  for (let game = 3; game <= 10; game++) await score(friend1, game, 5);

  const { status, json } = await a.get('/api/friends/scores');
  assert.strictEqual(status, 200);
  assert.deepStrictEqual([...new Set(json.map((r) => r.userId))].sort((x, y) => x - y), [a.id, friend1.id, friend2.id].sort((x, y) => x - y));
  const games = [...new Set(json.map((r) => r.gameId))];
  assert.strictEqual(games.length, 8, 'at most 8 games');
  assert.deepStrictEqual(games.slice(0, 2), [1, 2], 'the games most of you scored come first');
  assert.ok(!games.includes(11), 'a game only strangers scored');
  assert.deepStrictEqual(json.filter((r) => r.gameId === 2).map((r) => [r.userId, r.rating, r.you]).sort((x, y) => x[0] - y[0]), [[a.id, 9, true], [friend2.id, 8, false]]);
  assert.deepStrictEqual(Object.keys(json[0]).sort(), ['gameId', 'rating', 'title', 'userId', 'username', 'you']);

  assert.deepStrictEqual((await sent.get('/api/friends/scores')).json.map((r) => r.userId), [sent.id, sent.id], 'without friends, only your own');

  // Your own newer scores must not push out the one game a friend has scored.
  const [busy, quiet] = [await signedIn(server), await signedIn(server)];
  await db.query('INSERT INTO Friends (User_ID_1, User_ID_2) VALUES ($1, $2)', [busy.id, quiet.id]);
  await db.query("INSERT INTO Game_Reviews (User_ID, Game_ID, Rating, Created_At) VALUES ($1, 12, 6, now() - interval '1 year')", [quiet.id]);
  for (let game = 1; game <= 9; game++) await score(busy, game, 9);
  const mixed = (await busy.get('/api/friends/scores')).json;
  assert.deepStrictEqual([mixed[0].gameId, mixed[0].userId], [12, quiet.id], 'a game a friend scored comes before games only you scored');
  assert.strictEqual(new Set(mixed.map((r) => r.gameId)).size, 8);
}));

test('social: %, _ and \\ in a search match only themselves', () => withServer({}, async (server) => {
  const user = await signedIn(server, { name: 'wild_card' });
  await signedIn(server, { name: 'wildXcard' });
  await db.query("INSERT INTO MPGroup (Group_Name) VALUES ('100% club'), ('100 club'), ('back\\slash')");
  const search = async (path, q) => (await user.get(`${path}?q=${encodeURIComponent(q)}`)).json
    .map((r) => r.Username || r.name);
  assert.deepStrictEqual(await search('/api/users/search', 'd_c'), ['wild_card']);
  assert.deepStrictEqual(await search('/api/users/search', 'd%c'), []);
  assert.deepStrictEqual(await search('/api/users/search', 'WILDx'), ['wildXcard'], 'still ignores case');
  assert.deepStrictEqual(await search('/api/groups/search', '0%'), ['100% club']);
  assert.deepStrictEqual(await search('/api/groups/search', '0_c'), []);
  assert.deepStrictEqual(await search('/api/groups/search', 'k\\s'), ['back\\slash']);
}));

test('pages: old links to one of your lists go to it on Profile', () => withServer({}, async (server) => {
  const user = await signedIn(server);
  for (const tab of ['completed', 'playing', 'wishlist']) {
    const res = await user.get(`/pages/dashboard.html?tab=${tab}`);
    assert.deepStrictEqual([res.status, res.headers.get('location')], [302, `/pages/profile.html?tab=${tab}`]);
  }
  for (const other of ['', '?tab=', '?tab=//evil.test', '?tab[]=playing&tab[]=x']) assert.strictEqual((await user.get(`/pages/dashboard.html${other}`)).status, 200, other);
  const visitor = await new Client(server.base).get('/pages/dashboard.html?tab=playing');
  assert.ok(!String(visitor.headers.get('location')).includes('profile'), 'sign in first');
}));

test('vendor: GSAP comes from our own server, at the pinned version and with its licence', () => withServer({}, async (server) => {
  const version = require('../package.json').dependencies.gsap;
  assert.match(version, /^\d+\.\d+\.\d+$/);
  for (const [file, name] of [['gsap', 'GSAP'], ['Flip', 'Flip']]) {
    const res = await fetch(`${server.base}/vendor/${file}.min.js`);
    const text = await res.text();
    assert.strictEqual(res.status, 200);
    assert.ok(text.includes(`${name} ${version}`) && text.includes('@license'), file);
  }
}));

// ---------- RAWG proxy ----------
// A stand-in for RAWG that can fail: statuses[path] is the status to answer
// with. Records every call and the most in progress at once.
async function withRawg(fn) {
  const mock = { calls: [], peak: 0, statuses: {} };
  let inProgress = 0;
  const upstream = http.createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://mock');
    mock.calls.push({ path: pathname, query: Object.fromEntries(searchParams) });
    inProgress += 1;
    mock.peak = Math.max(mock.peak, inProgress);
    setTimeout(() => {
      inProgress -= 1;
      const id = Number(pathname.split('/')[2]);
      res.writeHead(mock.statuses[pathname] || (mock.fail && mock.fail(Object.fromEntries(searchParams))) || 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(id ? { id, name: `Game ${id}` } : { results: mock.results || [] }));
    }, 10);
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  try {
    await withServer({ env: { RAWG_BASE_URL: `http://127.0.0.1:${upstream.address().port}` } }, async (server) => {
      const user = await signedIn(server);
      await fn(user, mock, (ids) => user.post('/rawg/games/batch', { ids }));
    });
  } finally {
    upstream.close();
  }
}
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

test('rawg: a batch takes at most 40 different games, 5 at a time', () => withRawg(async (user, mock, batch) => {
  assert.strictEqual((await batch(range(1, 41))).status, 400, '41 games');
  assert.strictEqual(mock.calls.length, 0, 'refused before calling RAWG');
  const res = await batch([...range(1, 40), 1, 2, 3]);
  assert.strictEqual(res.status, 200, '40 games and some repeats');
  assert.deepStrictEqual(Object.keys(res.json).map(Number), range(1, 40));
  assert.strictEqual(mock.calls.length, 40, 'one call per game');
  assert.strictEqual(mock.peak, 5);
}));

test('rawg: a batch ignores ids that are not positive integers', () => withRawg(async (user, mock, batch) => {
  const res = await batch(['abc', '7/screenshots', '7?x=1', -1, 0, 1.5, 1e21, null, {}, 7]);
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(Object.keys(res.json), ['7']);
  assert.deepStrictEqual(mock.calls.map((c) => c.path), ['/games/7']);
}));

test('rawg: a batch remembers games RAWG does not have', () => withRawg(async (user, mock, batch) => {
  mock.statuses = { '/games/8': 404, '/games/9': 500 };
  for (let i = 0; i < 2; i++) assert.deepStrictEqual((await batch([8, 9])).json, {});
  const count = (path) => mock.calls.filter((c) => c.path === path).length;
  assert.strictEqual(count('/games/8'), 1, 'a 404 is cached');
  assert.strictEqual(count('/games/9'), 2, 'other errors are not');
  assert.strictEqual((await user.get('/rawg/games/8')).status, 404, 'the details route still answers 404');
}));

test('rawg: a batch is an error only when RAWG answered for none of the games', () => withRawg(async (user, mock, batch) => {
  mock.statuses = { '/games/8': 500, '/games/9': 500, '/games/10': 404 };
  assert.strictEqual((await batch([8, 9])).status, 502, 'every game failed');
  const some = await batch([8, 9, 7]);
  assert.deepStrictEqual([some.status, Object.keys(some.json)], [200, ['7']], 'one loaded');
  const missing = await batch([10]);
  assert.deepStrictEqual([missing.status, missing.json], [200, {}], 'RAWG does not have it');
  assert.deepStrictEqual((await batch([10, 8])).json, {}, 'nor on a repeat');
  assert.deepStrictEqual([(await batch(['x'])).status, (await batch(['x'])).json], [200, {}], 'nothing to ask for');
}));

test('rawg: listings forward only the parameters the pages use', () => withRawg(async (user, mock) => {
  const used = {
    page: '2', page_size: '24', search: 'a b', search_precise: 'true', genres: 'action,indie',
    parent_platforms: '1,2', dates: '2026-01-01,2026-02-01', ordering: '-added'
  };
  await user.get(`/rawg/games?${new URLSearchParams({ ...used, key: 'other', extra: '1' })}`);
  assert.deepStrictEqual(mock.calls[0].query, { ...used, key: 'unused-in-tests' });
  await user.get(`/rawg/games?${new URLSearchParams({ extra: '2', ...used })}`);
  assert.strictEqual(mock.calls.length, 1, 'an ignored parameter does not miss the cache');
  await user.get('/rawg/games?page[]=1&page[a]=2');
  assert.deepStrictEqual(mock.calls[1].query, { key: 'unused-in-tests' }, 'only plain strings are forwarded');
}));

const today = () => new Date().toISOString().slice(0, 10);
const HOME = ['month', 'popular', 'week', 'recent', 'soon', 'best', 'known'];
const listed = (id, more) => ({
  id, name: `Game ${id}`, released: today(), background_image: `https://media.rawg.io/${id}.jpg`, metacritic: 80, playtime: 9, added: 5, rating: 4.4, ratings_count: 50,
  genres: [{ id: 4, name: 'Action', slug: 'action', games_count: 9 }, { id: 5, name: 'RPG', slug: 'rpg' }], ...more
});

test('rawg: Home lists are asked for once an hour, for one day, by everyone together', () => withRawg(async (user, mock) => {
  mock.results = [listed(1)];
  const get = (day) => user.get(`/rawg/home/popular?today=${day}`);
  await Promise.all([get(today()), get(today()), get(today())]);
  await get(today());
  assert.strictEqual(mock.calls.length, 1, 'one call, also for requests that arrive together');
  // Just after midnight in Adelaide it is still yesterday in UTC, and the other way round in Hawaii.
  const next = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const last = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  await get(next);
  await get(last);
  assert.deepStrictEqual(mock.calls.map((c) => c.query.dates.split(',')[1]), [today(), next, last], 'each day has its own list');
  for (const odd of ['1999-01-01', '2026-02-31', 'x', '', '2026-01-01%2C2099-01-01']) await get(odd);
  assert.strictEqual(mock.calls.length, 3, 'any other date is today, so nobody can fill the cache');
}));

test('rawg: one Home list failing leaves the others alone, and it is asked for again', () => withRawg(async (user, mock) => {
  mock.results = [listed(1)];
  const year = new Date(Date.now() - 365 * 86400000).toISOString().slice(0, 10);
  mock.fail = (query) => (query.dates || '').startsWith(year) && 500;
  const all = () => Promise.all(HOME.map((l) => user.get(`/rawg/home/${l}?today=${today()}`)));
  assert.deepStrictEqual((await all()).map((r) => r.status), [200, 200, 200, 200, 200, 500, 200]);
  assert.strictEqual(mock.calls.length, 7);
  mock.fail = null;
  assert.deepStrictEqual((await all()).map((r) => r.status), [200, 200, 200, 200, 200, 200, 200]);
  assert.strictEqual(mock.calls.length, 8, 'only the failed one');
  mock.fail = () => 401;
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  assert.strictEqual((await user.get(`/rawg/home/month?today=${tomorrow}`)).status, 502, 'our key being refused is not a sign-out');
}));

test('rawg: Home lists need a sign-in, and carry only what Home shows, never the key', () => withRawg(async (user, mock) => {
  mock.results = [listed(1, { next: 'https://api.rawg.io/api/games?key=unused-in-tests' }), listed(2, { background_image: null })];
  for (const list of HOME) {
    const res = await user.get(`/rawg/home/${list}?today=${today()}`);
    assert.ok(!JSON.stringify([res.json, [...res.headers]]).includes('unused-in-tests'), list);
    if (list === 'soon') continue; // empty when today is the last day of a month
    assert.deepStrictEqual(res.json, [{
      id: 1, name: 'Game 1', released: today(), background_image: 'https://media.rawg.io/1.jpg', metacritic: 80, playtime: 9,
      genres: [{ name: 'Action', slug: 'action' }], ...(list === 'best' && { rating: 4.4 })
    }], `${list}: these fields, and only games with a picture`);
  }
  for (const list of ['nope', 'constructor', '__proto__']) assert.strictEqual((await user.get(`/rawg/home/${list}`)).status, 404);
  assert.strictEqual(mock.calls.length, 7);
  user.cookie = null;
  assert.strictEqual((await user.get('/rawg/home/week')).status, 401);
}));

test('rawg: 401 and 403 from RAWG become 502 on every route', () => withRawg(async (user, mock, batch) => {
  for (const status of [401, 403]) {
    mock.statuses = { '/games': status, '/genres': status, '/games/5': status, '/games/5/screenshots': status };
    for (const path of ['/rawg/public/trending', '/rawg/games', '/rawg/genres', '/rawg/games/5', '/rawg/games/5/screenshots']) {
      const res = await user.get(path);
      assert.strictEqual(res.status, 502, `${path} on ${status}`);
      assert.ok(!JSON.stringify(res.json).includes(status), `${path} does not pass ${status} on in the body`);
    }
    assert.strictEqual((await batch([5, 6])).status, 502, `batch on ${status}`);
  }
  mock.statuses = { '/games/5': 429 };
  assert.strictEqual((await user.get('/rawg/games/5')).status, 429, 'other statuses pass through');
}));

test('rawg: genres are asked for once and carry only what Discover shows', () => withRawg(async (user, mock) => {
  mock.results = [{ id: 4, slug: 'action', name: 'Action', games_count: 9, image_background: 'https://media.rawg.io/a.jpg', games: [{ id: 1 }] }];
  for (let i = 0; i < 2; i++) {
    assert.deepStrictEqual((await user.get('/rawg/genres')).json, [{ slug: 'action', name: 'Action', image_background: 'https://media.rawg.io/a.jpg' }]);
  }
  assert.strictEqual(mock.calls.length, 1);
}));

test('rawg: the cache keeps 300 entries and drops the oldest', () => withRawg(async (user, mock, batch) => {
  await user.get('/rawg/games/1');
  await user.get('/rawg/games/2');
  for (let from = 3; from <= 301; from += 40) await batch(range(from, Math.min(from + 39, 301)));
  assert.strictEqual(mock.calls.length, 301);
  await user.get('/rawg/games/2');
  assert.strictEqual(mock.calls.length, 301, 'the second oldest is still cached');
  await user.get('/rawg/games/1');
  assert.strictEqual(mock.calls.length, 302, 'the oldest was dropped');
}));

// ---------- Error logging ----------
const TABLES = ['MPUser', 'Friends', 'FriendRequests', 'MPGroup', 'Group_Membership', 'Games', 'Game_Profile',
  'Game_Reviews', 'User_Game'];
const review = { gameId: 1, rating: 5 };
// Every route that answers 500 from a catch block, except /rawg/games/batch,
// whose catch nothing can reach: [method, route pattern, body, real path].
const FAILING = [
  ['POST', '/signup/', { username: 'x', email: 'x@example.test', password: 'long enough' }],
  ['POST', '/auth/', { username: 'x', password: 'x' }],
  ['PUT', '/profile/', { username: 'x' }],
  ['GET', '/admin/users'],
  ['PUT', '/admin/users/:id', { bio: 'x' }],
  ['DELETE', '/admin/users/:id'],
  ['GET', '/user-games/'],
  ['POST', '/user-games/', { gameId: 1, status: 'played' }],
  ['DELETE', '/user-games/:gameId'],
  ['GET', '/game-profile/:gameId'],
  ['POST', '/game-profile/', { gameId: 1 }],
  ['DELETE', '/game-profile/:gameId'],
  ['GET', '/game-reviews/:gameId'],
  ['POST', '/game-reviews/:gameId', review],
  ['GET', '/user-review/'],
  ['GET', '/user-review/:gameId'],
  ['POST', '/user-review/', review],
  ['PUT', '/user-review/:gameId', review],
  ['DELETE', '/user-review/:gameId'],
  ['GET', '/api/games/:id/friends'],
  ['GET', '/api/friends/scores'],
  ['GET', '/api/me/stats'],
  ['GET', '/api/feed'],
  ['GET', '/api/users/search', undefined, '/api/users/search?q=private'],
  ['GET', '/api/friends/requests'],
  ['GET', '/api/friends/requests/sent'],
  ['POST', '/api/friends/request', { receiverId: 999 }],
  ['POST', '/api/friends/request/:requestId', { action: 'accept' }],
  ['GET', '/api/friends'],
  ['DELETE', '/api/friends/:friendId'],
  ['GET', '/api/groups/search', undefined, '/api/groups/search?q=private'],
  ['GET', '/api/groups'],
  ['POST', '/api/groups', { name: 'private' }],
  ['POST', '/api/groups/:groupId/join'],
  ['DELETE', '/api/groups/:groupId/leave']
];
const errorLines = (server) => server.output.split('\n').filter((l) => l.startsWith('[error] '));

test('error log: every 500 logs its method, route pattern and reason', () => withServer({}, async (server) => {
  const admin = await signedIn(server, { admin: true });
  await admin.get('/get-user'); // caches the user in the session
  for (const t of TABLES) await db.query(`ALTER TABLE ${t} RENAME TO ${t}_away`);
  try {
    for (const [method, route, body, path = route.replace(/:\w+/g, '1')] of FAILING) {
      assert.strictEqual((await admin.request(method, path, body)).status, 500, `${method} ${path}`);
    }
  } finally {
    for (const t of TABLES) await db.query(`ALTER TABLE ${t}_away RENAME TO ${t}`);
  }
  await waitForOutput(server, /^\[error\] DELETE \/api\/groups\/:groupId\/leave /m);
  // 42P01: undefined_table
  assert.deepStrictEqual(
    errorLines(server).map((l) => l.replace(/ relation "\w+" does not exist$/, '')),
    // The admin routes fail in their guard, which reads the role first.
    FAILING.map(([method, route]) => `[error] ${method} ${route.replace(/^\/admin\/.*/, '/admin/*')} 42P01`)
  );
}));

test('error log: a value the database rejected is not logged', () => withServer({}, async (server) => {
  const user = await signedIn(server);
  const value = 'someone@example.test" and\nmore';
  const res = await user.post('/user-review', { ...review, gameName: 'x', releaseDate: value });
  assert.strictEqual(res.status, 500);
  await waitForOutput(server, /^\[error\] POST \/user-review\/ 22007 .+$/m);
  assert.deepStrictEqual(errorLines(server),
    ['[error] POST /user-review/ 22007 invalid input syntax for type date: [value]']);
  assert.ok(!server.output.includes('someone@'));
}));

test('error log: a body that cannot be read gets a 4xx and is not logged', () => withServer({}, async (server) => {
  const secret = 'Zq7Vx2Kw9Jp4';
  const json = 'application/json';
  const cases = [
    [400, json, `{"username":"u","password":${secret}}`],
    [400, json, `{"password":"${secret}`],
    [413, json, JSON.stringify({ password: secret.repeat(10000) })],
    [413, 'application/x-www-form-urlencoded', `password=${secret.repeat(10000)}`],
    [415, `${json}; charset=${secret}`, `{"password":"${secret}"}`]
  ];
  for (const [status, type, body] of cases) {
    const res = await fetch(`${server.base}/auth`, { method: 'POST', headers: { 'Content-Type': type }, body });
    const error = status === 413 ? 'Request body is too large.' : 'Request body could not be read.';
    assert.strictEqual(res.status, status, `${type}: ${body.slice(0, 40)}`);
    assert.deepStrictEqual(await res.json(), { error });
  }
  await waitForOutput(server, /POST \/auth \S*415/); // the last request's log line
  for (let i = 0; i + 4 <= secret.length; i++) {
    const part = new RegExp(secret.slice(i, i + 4), 'i');
    assert.ok(!part.test(server.output), 'no part of the body in the output');
  }
  assert.ok(!/SyntaxError|PayloadTooLarge|UnsupportedMedia/.test(server.output), 'no stack trace');
}));

// ---------- Request log ----------
test('request log: no query strings, and passkey ids stay redacted', () => withServer({}, async (server) => {
  const user = await signedIn(server);
  const secret = 'Zq7Vx2Kw9Jp4';
  // error=access_denied: the callback answers without contacting Google.
  const callback = await user.get(`/auth/google/callback?error=access_denied&code=${secret}`);
  assert.strictEqual(callback.headers.get('location'), '/pages/login.html?error=google');
  assert.strictEqual((await user.get(`/api/users/search?q=${secret}`)).status, 200);
  await user.get(`/?q=${secret}`);
  await user.del(`/auth/passkey/${secret}?q=${secret}`);
  await user.get(`/none?q=${secret}`);
  await waitForOutput(server, /GET \/none \S*404/); // the last request's log line
  assert.match(server.output, /GET \/auth\/google\/callback \S*302/);
  assert.match(server.output, /GET \/api\/users\/search \S*200/);
  assert.match(server.output, /DELETE \/auth\/passkey\/\[redacted\] /);
  assert.ok(!server.output.includes(secret));
}));

// ---------- Liveness ----------
test('livez: reports the deployed commit, null when unknown', async () => {
  const commit = async (server) => (await (await fetch(`${server.base}/livez`)).json()).commit;
  await withServer({ env: { RENDER_GIT_COMMIT: 'abc123' } }, async (s) => assert.strictEqual(await commit(s), 'abc123'));
  await withServer({}, async (s) => assert.strictEqual(await commit(s), null));
});

(async () => {
  const env = await createTestDb();
  db = new PgClient({
    host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE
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
  await db.end();
  console.log(failed ? `api checks FAILED: ${failed}` : 'api checks passed');
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
