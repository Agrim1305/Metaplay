// E0: database queries per request type (docs/scale/decisions-log.md, entry 2).
//
// Local only: the app (`node bin/www`) against the throwaway test Postgres,
// through test/helpers/db-proxy.js, which counts completed queries on the
// wire and delays every message from the app to Postgres by --latency ms
// (95 = the Singapore-to-Sydney round trip measured in production). RAWG is
// the local mock. For each request type: one warm-up, then --repeats measured
// requests, one at a time, each recording
//   headers  queries completed when the response headers arrived (what
//            morgan's :response-time covers)
//   end      queries completed when the body had finished (what the client
//            waits for)
//   after    queries completed in the 3 round trips after that (should be 0)
// and the client's time to headers and to the end.
// Run: node scripts/scale/count-queries.js [--runs 3] [--repeats 5] [--latency 95]
const fs = require('fs');
const path = require('path');
const { createTestDb } = require('../create-test-db');
const { startServer, Client } = require('../../test/helpers/server');
const { dbProxy } = require('../../test/helpers/db-proxy');
const { SoftAuthenticator } = require('../../test/helpers/soft-authenticator');
const { startRawgMock } = require('./rawg-mock');
const { runMeta, root } = require('./meta');

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? def : Number(process.argv[i + 1]);
};
const RUNS = arg('runs', 3);
const REPEATS = arg('repeats', 5);
const LATENCY = arg('latency', 95);
const ORIGIN = 'https://metaplay.test';
const USER = 'e0_user';
const PASSWORD = 'correct horse battery staple';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)];
const r1 = (x) => Math.round(x * 10) / 10;

async function oneRun() {
  const db = await createTestDb();
  const rawg = await startRawgMock();
  const proxy = await dbProxy({ host: db.PGHOST, port: Number(db.PGPORT), latencyMs: LATENCY });
  const server = await startServer({
    dbEnv: { ...db, PGHOST: '127.0.0.1', PGPORT: String(proxy.port) },
    env: { RAWG_BASE_URL: rawg.url, GOOGLE_CALLBACK_URL: `${ORIGIN}/auth/google/callback` }
  });
  const { base } = server;

  async function measure({ method = 'GET', path: p, cookie, body }) {
    const q0 = proxy.queries();
    const t0 = performance.now();
    const res = await fetch(base + p, {
      method,
      redirect: 'manual',
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    const headers = proxy.queries() - q0;
    const msHeaders = performance.now() - t0;
    await res.arrayBuffer();
    const end = proxy.queries() - q0;
    const msEnd = performance.now() - t0;
    await sleep(3 * LATENCY + 50);
    return { status: res.status, headers, end, after: proxy.queries() - q0 - end, msHeaders, msEnd };
  }

  // One signed-in user with a passkey; user data cached in the session.
  const signedIn = new Client(base);
  await signedIn.signUpAndSignIn(USER, PASSWORD);
  const auth = new SoftAuthenticator({ rpId: 'metaplay.test', origin: ORIGIN, synced: true });
  if ((await signedIn.registerPasskey(auth)).status !== 200) throw new Error('passkey registration failed');
  await signedIn.get('/get-user');

  const login = async () => {
    const c = new Client(base);
    if ((await c.post('/auth', { username: USER, password: PASSWORD })).status !== 200) throw new Error('login failed');
    return c;
  };
  const asUser = (p) => async () => ({ path: p, cookie: signedIn.cookie });
  // Each entry builds a fresh request (its setup isn't measured).
  const types = [
    ['static file (signed in)', asUser('/stylesheets/style.css')],
    ['GET /livez', async () => ({ path: '/livez' })],
    ['GET /healthz', async () => ({ path: '/healthz' })],
    ['signed out, no cookie: GET /get-user', async () => ({ path: '/get-user' })],
    ['signed out, stale cookie: GET /get-user', async () => {
      const c = await login();
      await c.get('/auth/logout');
      return { path: '/get-user', cookie: c.cookie };
    }],
    ['first request after sign-in: GET /get-user', async () => ({ path: '/get-user', cookie: (await login()).cookie })],
    ['signed in, cached: GET /get-user', asUser('/get-user')],
    ['signed in, cache hit: GET /rawg/games/:id', asUser('/rawg/games/3498')],
    ['signed in: GET /user-games', asUser('/user-games')],
    ['signed in: GET /user-review', asUser('/user-review')],
    ['signed in: GET /pages/dashboard.html', asUser('/pages/dashboard.html')],
    ['passkey POST /login/options, no cookie', async () => ({ method: 'POST', path: '/auth/passkey/login/options', body: {} })],
    ['passkey POST /login/verify', async () => {
      const c = new Client(base);
      const options = await c.post('/auth/passkey/login/options');
      return { method: 'POST', path: '/auth/passkey/login/verify', cookie: c.cookie, body: { response: auth.signIn(options.json) } };
    }],
    ['password POST /auth, no cookie', async () => ({ method: 'POST', path: '/auth', body: { username: USER, password: PASSWORD } })]
  ];

  const result = {};
  for (const [name, build] of types) {
    await measure(await build()); // warm-up: per-process one-offs, RAWG cache fill
    const samples = [];
    for (let i = 0; i < REPEATS; i++) samples.push(await measure(await build()));
    result[name] = {
      status: samples.map((s) => s.status),
      headers: samples.map((s) => s.headers),
      end: samples.map((s) => s.end),
      after: samples.map((s) => s.after),
      ms_headers: samples.map((s) => r1(s.msHeaders)),
      ms_end: samples.map((s) => r1(s.msEnd))
    };
  }
  const rawgCalls = rawg.calls().total;
  await server.stop();
  proxy.close();
  rawg.close();
  return { types: result, rawg_calls: rawgCalls };
}

(async () => {
  const runs = [];
  for (let r = 1; r <= RUNS; r++) {
    const run = await oneRun();
    runs.push(run);
    console.log(`\nrun ${r} (latency ${LATENCY} ms; queries at headers / at end / after; median ms to headers / end)`);
    for (const [name, t] of Object.entries(run.types)) {
      const uniq = (xs) => [...new Set(xs)].join(',');
      console.log(`  ${name.padEnd(46)} ${String(uniq(t.status)).padEnd(4)} q ${uniq(t.headers)} / ${uniq(t.end)} / ${uniq(t.after)}   ms ${median(t.ms_headers)} / ${median(t.ms_end)}`);
    }
    console.log(`  RAWG mock calls: ${run.rawg_calls}`);
  }
  const out = path.join(root, 'docs', 'scale', 'results', 'e0-query-counts.json');
  const meta = runMeta({ latency_ms: LATENCY, repeats: REPEATS, runs: RUNS, database: 'local Postgres via counting proxy' });
  fs.writeFileSync(out, `${JSON.stringify({ meta, runs }, null, 2)}\n`);
  console.log(`\nwrote ${path.relative(root, out)}`);
  process.exit(0);
})().catch((err) => {
  console.error('count-queries failed:', err);
  process.exit(1);
});
