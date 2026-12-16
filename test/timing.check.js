// Opt-in request timing: SERVER_TIMING and LOG_FINISH_TIME (utils/server-timing.js).
//
// Runs the real app against the local test database through test/helpers/
// db-proxy.js with 40 ms added to every query, so the session save after the
// headers shows up as a gap between morgan's two times. Checks:
//   - both off (the default): no Server-Timing header, the usual log line;
//   - both on: successful options and verify carry Server-Timing with the
//     queries finished before the headers (1 and 5); a failed verify has none;
//     each log line adds a finish time, and verify's is at least one added
//     round trip after its headers.
//
// Run: node test/timing.check.js
const assert = require('assert');
const { createTestDb } = require('../scripts/create-test-db');
const { startServer, Client } = require('./helpers/server');
const { dbProxy } = require('./helpers/db-proxy');
const { SoftAuthenticator } = require('./helpers/soft-authenticator');

const ORIGIN = 'https://metaplay.test';
const LATENCY = 40;
// CI's Redis job runs this with SESSION_STORE=redis: verify then makes 3
// queries before its headers, not 5, and saves the session to Redis, so no
// database round trip follows the headers.
const PG_SESSIONS = (process.env.SESSION_STORE || 'postgres') === 'postgres';

async function withServer(env, fn) {
  const db = await createTestDb();
  const proxy = await dbProxy({ host: db.PGHOST, port: Number(db.PGPORT), latencyMs: LATENCY });
  const server = await startServer({
    dbEnv: { ...db, PGHOST: '127.0.0.1', PGPORT: String(proxy.port) },
    env: { GOOGLE_CALLBACK_URL: `${ORIGIN}/auth/google/callback`, ...env }
  });
  try {
    const setup = new Client(server.base);
    await setup.signUpAndSignIn('timing_user');
    const auth = new SoftAuthenticator({ rpId: 'metaplay.test', origin: ORIGIN, synced: true });
    assert.strictEqual((await setup.registerPasskey(auth)).status, 200);
    await fn(server, auth);
  } finally {
    await server.stop();
    proxy.close();
  }
}

// morgan's line for the nth verify request, e.g.
// "POST /auth/passkey/login/verify 200 212.123 ms - 54 (finish 253.456 ms)".
// morgan writes it once the response has finished, so it can reach this
// process's pipe after the client already has the response.
async function verifyLine(server, n) {
  for (const deadline = Date.now() + 3000; ;) {
    const lines = server.output.split('\n').filter((l) => l.includes('/auth/passkey/login/verify'));
    if (lines.length >= n) return lines[n - 1];
    if (Date.now() > deadline) throw new Error(`no log line for verify request ${n}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

(async () => {
  await withServer({}, async (server, auth) => {
    const verify = await new Client(server.base).passkeySignIn(auth);
    assert.strictEqual(verify.status, 200);
    assert.strictEqual(verify.headers.get('server-timing'), null, 'no Server-Timing by default');
    const line = await verifyLine(server, 1);
    assert.ok(line && !line.includes('finish'), `default log line: ${line}`);
    console.log(`  off: ${line.trim()}`);
  });

  await withServer({ SERVER_TIMING: 'on', LOG_FINISH_TIME: 'on' }, async (server, auth) => {
    const c = new Client(server.base);
    const options = await c.post('/auth/passkey/login/options');
    assert.strictEqual(options.status, 200);
    assert.match(options.headers.get('server-timing'), /^app;dur=[\d.]+;desc="to headers", db;dur=[\d.]+;desc="1 queries"$/);

    const verify = await c.post('/auth/passkey/login/verify', { response: auth.signIn(options.json) });
    assert.strictEqual(verify.status, 200);
    const timing = verify.headers.get('server-timing');
    const [, app, db, n] = timing.match(/^app;dur=([\d.]+);desc="to headers", db;dur=([\d.]+);desc="(\d+) queries"$/);
    assert.strictEqual(Number(n), PG_SESSIONS ? 5 : 3, timing);
    assert.ok(Number(db) >= Number(n) * LATENCY && Number(app) >= Number(db), timing);

    const bad = await new Client(server.base).passkeySignIn(auth, { tamperSignature: true });
    assert.notStrictEqual(bad.status, 200);
    assert.strictEqual(bad.headers.get('server-timing'), null, 'no Server-Timing on a failed sign-in');

    const line = await verifyLine(server, 1);
    assert.match(line, / 200 /);
    const [, headers, finish] = line.match(/ ([\d.]+) ms - .*\(finish ([\d.]+) ms\)/);
    if (PG_SESSIONS) assert.ok(Number(finish) - Number(headers) >= LATENCY, `the session save comes after the headers: ${line}`);
    console.log(`  on:  ${line.trim()}`);
    console.log(`       Server-Timing: ${timing}`);
  });

  console.log('timing checks passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
