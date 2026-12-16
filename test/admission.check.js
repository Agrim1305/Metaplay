// Opt-in admission control (ADMISSION_MAX_INFLIGHT, app.js): it sheds new
// sign-ins and finishes ceremonies in progress (docs/scale/decisions-log.md,
// section 19). With a cap of 1 and 100 ms added to every query, while one
// options request is in progress:
//   - another options request gets 503 with Retry-After, at once;
//   - a verify for a ceremony started earlier is still admitted and succeeds.
//
// Run: node test/admission.check.js
const assert = require('assert');
const { createTestDb } = require('../scripts/create-test-db');
const { startServer, Client } = require('./helpers/server');
const { dbProxy } = require('./helpers/db-proxy');
const { SoftAuthenticator } = require('./helpers/soft-authenticator');

const ORIGIN = 'https://metaplay.test';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const db = await createTestDb();
  const proxy = await dbProxy({ host: db.PGHOST, port: Number(db.PGPORT), latencyMs: 100 });
  const server = await startServer({
    dbEnv: { ...db, PGHOST: '127.0.0.1', PGPORT: String(proxy.port) },
    env: { GOOGLE_CALLBACK_URL: `${ORIGIN}/auth/google/callback`, ADMISSION_MAX_INFLIGHT: '1' }
  });
  try {
    const setup = new Client(server.base);
    await setup.signUpAndSignIn('admission_user');
    const auth = new SoftAuthenticator({ rpId: 'metaplay.test', origin: ORIGIN, synced: true });
    assert.strictEqual((await setup.registerPasskey(auth)).status, 200);

    // A ceremony started before the server got busy.
    const started = new Client(server.base);
    const options = await started.post('/auth/passkey/login/options');
    assert.strictEqual(options.status, 200);

    // One options request in progress (two queries, about 200 ms) fills the cap.
    const busy = new Client(server.base).post('/auth/passkey/login/options');
    await sleep(50);

    const t0 = Date.now();
    const refused = await new Client(server.base).post('/auth/passkey/login/options');
    const ms = Date.now() - t0;
    assert.strictEqual(refused.status, 503, 'a new sign-in is refused at the cap');
    assert.strictEqual(refused.headers.get('retry-after'), '1');
    assert.ok(ms < 50, `refused at once, took ${ms} ms`);
    console.log(`  ok new options at the cap: 503, Retry-After 1, ${ms} ms`);

    const verify = await started.post('/auth/passkey/login/verify', { response: auth.signIn(options.json) });
    assert.strictEqual(verify.status, 200, 'the ceremony in progress still finishes');
    assert.strictEqual((await busy).status, 200);
    console.log('  ok verify for a ceremony in progress: admitted at the cap, 200');
    console.log('admission checks passed');
  } finally {
    await server.stop();
    proxy.close();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
