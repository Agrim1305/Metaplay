// E9c: where one passkey sign-in's server time goes at production's
// database round trip (docs/scale/decisions-log.md, section 14).
//
// Local only: the app (`node bin/www`) against the throwaway test Postgres,
// through test/helpers/db-proxy.js, which delays every message from the app
// to Postgres by --latency ms and timestamps each query (from the moment the
// app sends it to Postgres's ReadyForQuery). The signature check time is the
// app's own audit field `verify_ms`. Everything else is what is left of the
// request after its queries and the signature check.
//
// First, an instrument check: --check `SELECT 1` round trips direct and
// through the proxy, so the proxy's added time can be compared with --latency.
// Then --signins sign-ins one at a time, each with a fresh client, the first
// one a warm-up.
// Run: node scripts/scale/latency-budget.js [--runs 3] [--latency 95] [--signins 21] [--check 100]
const fs = require('fs');
const path = require('path');
const { Client: PgClient } = require('pg');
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
const LATENCY = arg('latency', 95);
const SIGNINS = arg('signins', 21);
const CHECK = arg('check', 100);
const ORIGIN = 'https://metaplay.test';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r1 = (x) => Math.round(x * 10) / 10;
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)];

const LABELS = [
  [/INSERT INTO "session"/, 'session save'],
  [/SELECT sess FROM "session"/, 'session read'],
  [/DELETE FROM "session"/, 'old session delete'],
  [/UPDATE "session"/, 'session touch'],
  [/INSERT INTO Passkey_Challenges/i, 'challenge insert'],
  [/DELETE FROM Passkey_Challenges WHERE Challenge/i, 'challenge delete'],
  [/UPDATE Passkeys/i, 'counter update'],
  [/FROM Passkeys/i, 'credential read']
];
const label = (sql) => (LABELS.find(([re]) => re.test(sql)) || [null, sql.slice(0, 40)])[1];

async function roundTrips(cfg, n) {
  const c = new PgClient(cfg);
  await c.connect();
  const ms = [];
  for (let i = 0; i < n + 10; i++) {
    const t0 = performance.now();
    await c.query('SELECT $1::int', [i]);
    if (i >= 10) ms.push(performance.now() - t0);
  }
  await c.end();
  return r1(median(ms));
}

async function oneRun() {
  const db = await createTestDb();
  const rawg = await startRawgMock();
  const proxy = await dbProxy({ host: db.PGHOST, port: Number(db.PGPORT), latencyMs: LATENCY });
  const pgCfg = { user: db.PGUSER, password: db.PGPASSWORD, database: db.PGDATABASE };
  const check = {
    direct_p50_ms: await roundTrips({ ...pgCfg, host: db.PGHOST, port: Number(db.PGPORT) }, CHECK),
    proxy_p50_ms: await roundTrips({ ...pgCfg, host: '127.0.0.1', port: proxy.port }, CHECK)
  };
  check.added_ms = r1(check.proxy_p50_ms - check.direct_p50_ms);

  const server = await startServer({
    dbEnv: { ...db, PGHOST: '127.0.0.1', PGPORT: String(proxy.port) },
    // 21 sign-ins in a few minutes from one IP would hit the 20-per-5-minutes
    // sign-in limit; the benchmark knob lifts it (one memory-store increment
    // per request either way).
    env: { RAWG_BASE_URL: rawg.url, GOOGLE_CALLBACK_URL: `${ORIGIN}/auth/google/callback`, PASSKEY_LOGIN_RATE_LIMIT: '10000' }
  });
  const { base } = server;
  const setup = new Client(base);
  await setup.signUpAndSignIn('budget_user', 'correct horse battery staple');
  const auth = new SoftAuthenticator({ rpId: 'metaplay.test', origin: ORIGIN, synced: true });
  if ((await setup.registerPasskey(auth)).status !== 200) throw new Error('passkey registration failed');

  const signins = [];
  for (let i = 0; i < SIGNINS; i++) {
    await sleep(3 * LATENCY + 50); // nothing left over from the last one
    const c = new Client(base);
    const successes = () => server.audit().filter((a) => a.event === 'signin_success');
    const before = successes().length;
    const t0 = performance.now();
    const options = await c.post('/auth/passkey/login/options');
    const t1 = performance.now();
    const response = auth.signIn(options.json);
    const t2 = performance.now();
    const verify = await c.post('/auth/passkey/login/verify', { response });
    const t3 = performance.now();
    if (options.status !== 200 || verify.status !== 200) throw new Error(`sign-in failed: ${options.status} ${verify.status}`);
    for (const deadline = Date.now() + 3000; successes().length <= before;) {
      if (Date.now() > deadline) throw new Error('no audit line for the sign-in');
      await sleep(20);
    }
    const audit = successes()[before];
    const queries = (from, to) => proxy.trace().filter((q) => q.sentAt >= from && q.doneAt <= to)
      .map((q) => ({ query: label(q.sql), ms: r1(q.doneAt - q.sentAt) }));
    const part = (from, to, extra = 0) => {
      const qs = queries(from, to);
      const total = to - from;
      return { total_ms: r1(total), queries: qs, other_ms: r1(total - qs.reduce((a, q) => a + q.ms, 0) - extra) };
    };
    if (i === 0) continue; // warm-up
    signins.push({
      total_ms: r1(t3 - t0),
      options: part(t0, t1),
      client_signing_ms: r1(t2 - t1),
      verify: { ...part(t2, t3, audit.verify_ms), signature_check_ms: audit.verify_ms, audit_duration_ms: audit.duration_ms }
    });
  }
  await server.stop();
  proxy.close();
  rawg.close();
  return { check, signins };
}

(async () => {
  const runs = [];
  for (let r = 1; r <= RUNS; r++) {
    const run = await oneRun();
    runs.push(run);
    const s = run.signins;
    const med = (f) => median(s.map(f));
    console.log(`\nrun ${r}: proxy check +${run.check.added_ms} ms per round trip (direct ${run.check.direct_p50_ms}, proxied ${run.check.proxy_p50_ms}); ${s.length} sign-ins, medians:`);
    console.log(`  total ${med((x) => x.total_ms)} ms; options ${med((x) => x.options.total_ms)}, client signing ${med((x) => x.client_signing_ms)}, verify ${med((x) => x.verify.total_ms)}`);
    for (const [name, p] of [['options', 'options'], ['verify', 'verify']]) {
      const qs = s[0][p].queries.map((q, k) => `${q.query} ${med((x) => x[p].queries[k]?.ms ?? NaN)}`);
      console.log(`  ${name}: ${qs.join(', ')}; other ${med((x) => x[p].other_ms)}${p === 'verify' ? `; signature check ${med((x) => x.verify.signature_check_ms)}` : ''}`);
    }
  }
  const out = path.join(root, 'docs', 'scale', 'results', 'e9-latency-budget.json');
  fs.writeFileSync(out, `${JSON.stringify({ meta: runMeta({ latency_ms: LATENCY, signins: SIGNINS, check: CHECK }), runs }, null, 2)}\n`);
  console.log(`\nwrote ${path.relative(root, out)}`);
  process.exit(0);
})().catch((err) => {
  console.error('latency-budget failed:', err);
  process.exit(1);
});
