// API behaviour against the real server (`node bin/www`) and the local test
// database: errors that must not end the process, what each response may
// contain, and the RAWG proxy (against a local mock, never the real API).
// Run: node test/api.check.js [part of a test name]
const assert = require('assert');
const { Client: PgClient } = require('pg');
const { createTestDb } = require('../scripts/create-test-db');
const { startServer, Client, hasExited } = require('./helpers/server');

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
    // Sign in again: the session keeps the role it was created with.
    await db.query("UPDATE MPUser SET Role = 'admin' WHERE Username = $1", [name]);
    await client.post('/auth', { username: name, password: 'correct horse battery staple' });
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
  await waitForOutput(server, /^\[db\] idle connection error: 57P01$/m);
  assert.strictEqual((await fetch(`${server.base}/healthz`)).status, 200, 'the pool opens a new connection');
}));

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
