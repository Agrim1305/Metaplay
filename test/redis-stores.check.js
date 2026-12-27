// Opt-in Redis stores (docs/scale/README.md, E4 and E5) with two app
// instances sharing one Postgres and one Redis, as two Render instances would:
//   1. SESSION_STORE=redis: a session made on A works on B; no Postgres row.
//   2. Sign-in on A replaces the session: the old ID is dead on B as well.
//   3. RATE_LIMIT_STORE=redis: L requests spread over A and B, then 429 on
//      both. Control, the default memory store: each instance allows L, so the
//      pair allows 2L. That is the cross-instance bypass E4 measures.
//   4. Redis configured but unreachable: exit 1, never accepts a connection.
//   5. Redis goes away after start-up (docs/scale/decisions-log.md, section
//      18): sign-in fails fast and closed, with 503 within 1 s and nothing
//      200, with both stores on Redis (A) and with only the limiter (B); in A
//      a verify with an existing session also gets 503. When Redis returns, a
//      sign-in succeeds within 5 s (reconnect backoff is at most 2 s).
// Needs a local Redis in REDIS_URL. Without it this check is skipped, so the
// default `npm test` needs no Redis; CI's test-redis job sets it.
const assert = require('assert');
const { Client: PgClient } = require('pg');
const { createTestDb } = require('../scripts/create-test-db');
const { startServer, spawnApp, firstAccept, hasExited, Client } = require('./helpers/server');
const { SoftAuthenticator } = require('./helpers/soft-authenticator');
const { tcpProxy } = require('./helpers/tcp-proxy');

if (!process.env.REDIS_URL) {
  console.log('redis store checks skipped (REDIS_URL not set)');
  process.exit(0);
}

const L = 5;
// Both instances must agree on the relying party, as in production.
const RP = { GOOGLE_CALLBACK_URL: 'https://metaplay.test/auth/google/callback' };
const REDIS = { ...RP, SESSION_STORE: 'redis', RATE_LIMIT_STORE: 'redis', REDIS_URL: process.env.REDIS_URL, PASSKEY_LOGIN_RATE_LIMIT: String(L) };
const MEMORY = { ...RP, SESSION_STORE: 'redis', RATE_LIMIT_STORE: 'memory', REDIS_URL: process.env.REDIS_URL, PASSKEY_LOGIN_RATE_LIMIT: String(L) };

(async () => {
  const dbEnv = await createTestDb();
  const db = new PgClient({ host: dbEnv.PGHOST, port: Number(dbEnv.PGPORT), user: dbEnv.PGUSER, password: dbEnv.PGPASSWORD, database: dbEnv.PGDATABASE });
  await db.connect();
  const servers = [];
  const start = async (env) => { const s = await startServer({ env, dbEnv }); servers.push(s); return s; };
  try {
    const [a, b] = await Promise.all([start(REDIS), start(REDIS)]);
    const auth = new SoftAuthenticator({ rpId: 'metaplay.test', origin: 'https://metaplay.test' });
    const owner = new Client(a.base);
    await owner.signUpAndSignIn('redis_store_user');
    const reg = await owner.registerPasskey(auth);
    assert.strictEqual(reg.status, 200, `passkey registration: ${JSON.stringify(reg.json)}`);

    // 1. Session made on A, used on B.
    const user = new Client(a.base);
    assert.strictEqual((await user.passkeySignIn(auth)).status, 200, 'passkey sign-in on A');
    const onB = await fetch(`${b.base}/get-user`, { headers: { Cookie: user.cookie } });
    assert.strictEqual(onB.status, 200, 'the session from A must work on B');
    assert.strictEqual((await onB.json()).username, 'redis_store_user');
    assert.strictEqual((await db.query('SELECT count(*)::int AS n FROM session')).rows[0].n, 0, 'no session row in Postgres');
    console.log('  ok 1. session made on A works on B; Postgres has no session rows');

    // 2. Sign-in replaces the session; the old ID is dead on B too.
    const fixation = new Client(a.base);
    await fixation.post('/auth/passkey/login/options');
    const before = fixation.cookie;
    assert.ok(before, 'options must set a session cookie');
    assert.strictEqual((await fixation.passkeySignIn(auth)).status, 200);
    assert.notStrictEqual(fixation.cookie, before, 'sign-in must issue a new session ID');
    const old = await fetch(`${b.base}/get-user`, { headers: { Cookie: before } });
    assert.strictEqual(old.status, 401, 'the pre-sign-in session must not be signed in on B');
    console.log('  ok 2. sign-in on A replaces the session; the old ID is not signed in on B');

    // 3. Shared rate limit, against the memory-store control.
    const burst = async (x, y, ip, n) => {
      const statuses = [];
      for (let i = 0; i < n; i++) {
        const c = new Client([x, y][i % 2].base, { ip });
        statuses.push((await c.post('/auth/passkey/login/options')).status);
      }
      return statuses;
    };
    const shared = await burst(a, b, '203.0.113.7', 2 * L + 1);
    assert.deepStrictEqual(shared.slice(0, L), Array(L).fill(200), `first ${L} allowed across A and B`);
    assert.ok(shared.slice(L).every((s) => s === 429), `then 429 on both instances: ${shared}`);
    const [c, d] = await Promise.all([start(MEMORY), start(MEMORY)]);
    const perInstance = await burst(c, d, '203.0.113.8', 2 * L + 1);
    assert.deepStrictEqual(perInstance.slice(0, 2 * L), Array(2 * L).fill(200), `memory store: ${2 * L} allowed across two instances`);
    assert.strictEqual(perInstance[2 * L], 429);
    console.log(`  ok 3. Redis store: ${L} allowed across two instances; memory store (control): ${2 * L}`);

    // 4. Unreachable Redis: exits 1 and never listens.
    const bad = await spawnApp({ env: { ...REDIS, REDIS_URL: 'redis://127.0.0.1:1' }, dbEnv });
    const timer = setTimeout(() => bad.child.kill('SIGKILL'), 20000);
    const accepted = await firstAccept(bad.port, () => hasExited(bad.child), bad.started);
    const code = await bad.exited;
    clearTimeout(timer);
    assert.strictEqual(accepted, null, 'must never accept a connection');
    assert.strictEqual(code, 1, `must exit 1:\n${bad.output}`);
    assert.match(bad.output, /\[redis\] connection failed/);
    console.log('  ok 4. unreachable Redis: exit 1, never listened');

    // 5. Redis cut after start-up, through a proxy that refuses connections.
    const { hostname, port } = new URL(process.env.REDIS_URL);
    const proxy = await tcpProxy({ host: hostname, port: Number(port || 6379) });
    const viaProxy = { REDIS_URL: `redis://127.0.0.1:${proxy.port}`, PASSKEY_LOGIN_RATE_LIMIT: '1000' };
    const [both, limiterOnly] = await Promise.all([
      start({ ...REDIS, ...viaProxy }),
      start({ ...REDIS, ...viaProxy, SESSION_STORE: 'postgres' })
    ]);
    const midCeremony = new Client(both.base);
    const opts = await midCeremony.post('/auth/passkey/login/options');
    assert.strictEqual(opts.status, 200);
    await proxy.cut();
    await new Promise((r) => setTimeout(r, 200));
    const timed = async (fn) => { const t0 = Date.now(); const r = await fn(); return { r, ms: Date.now() - t0 }; };
    for (const [name, s] of [['A', both], ['B', limiterOnly]]) {
      const { r, ms } = await timed(() => new Client(s.base).post('/auth/passkey/login/options'));
      assert.strictEqual(r.status, 503, `${name}: options with Redis down`);
      assert.strictEqual(r.headers.get('retry-after'), '5');
      assert.ok(ms < 1000, `${name}: options took ${ms} ms`);
      console.log(`  ok 5. ${name}, Redis down: options 503 with Retry-After in ${ms} ms`);
    }
    const { r: v, ms } = await timed(() => midCeremony.post('/auth/passkey/login/verify', { response: auth.signIn(opts.json) }));
    assert.strictEqual(v.status, 503, 'A: verify with an existing session, Redis down');
    assert.ok(ms < 1000, `A: verify took ${ms} ms`);
    console.log(`  ok 5. A, Redis down: verify with a session 503 in ${ms} ms`);
    // The 503's own log line has no query string and no credential ID either.
    assert.strictEqual((await midCeremony.del('/auth/passkey/hidden-id?q=hidden-term')).status, 503);
    assert.match(both.output, /\[redis\] unavailable \(\w+\): DELETE \/auth\/passkey\/\[redacted\] answered 503/);
    assert.ok(!both.output.includes('hidden-'), 'neither reaches the log');
    console.log('  ok 5. A, Redis down: the log has no query string or credential ID');
    await proxy.restore();
    const t0 = Date.now();
    for (;;) {
      if ((await new Client(limiterOnly.base).passkeySignIn(auth)).status === 200
        && (await new Client(both.base).passkeySignIn(auth)).status === 200) break;
      assert.ok(Date.now() - t0 < 5000, 'a sign-in must succeed within 5 s of Redis returning');
      await new Promise((r) => setTimeout(r, 100));
    }
    console.log(`  ok 5. Redis back: sign-in succeeds on A and B after ${Date.now() - t0} ms`);
    await proxy.close();
    console.log('redis store checks passed');
  } finally {
    await Promise.all(servers.map((s) => s.stop()));
    await db.end();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
