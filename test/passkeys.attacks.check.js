// Adversarial tests for passkey (WebAuthn) sign-in.
//
// Runs the real app (`node bin/www`, as in production) against a throwaway
// local Postgres, with a software authenticator (test/helpers/
// soft-authenticator.js) standing in for a phone or security key. The real
// @simplewebauthn/server library does every check; nothing is mocked.
//
// Each attack must be rejected with a specific HTTP status AND a specific
// reason code. Client error messages are deliberately generic (see
// docs/passkeys/README.md), so the reason is read from the server's audit
// log line for that request.
//
// Run: node test/passkeys.attacks.check.js [--only <name substring>]
const assert = require('assert');
const crypto = require('crypto');
const { Client: PgClient } = require('pg');
const { createTestDb } = require('../scripts/create-test-db');
const { startServer, Client } = require('./helpers/server');
const { SoftAuthenticator } = require('./helpers/soft-authenticator');
const { sessionRows } = require('./helpers/sessions');

// The relying party comes from GOOGLE_CALLBACK_URL, as in production. The
// server never contacts this host; it only compares strings and hashes.
const RP_ID = 'metaplay.test';
const ORIGIN = 'https://metaplay.test';
const LOGIN_RATE_LIMIT = 20; // default in routes/passkeys.js
const FAILED = { error: 'Passkey sign-in failed.' };

let server;
let db;
let ipCounter = 0;
const clients = [];
const fx = {}; // shared fixtures: users and authenticators

// Every client gets its own IP (sent as X-Forwarded-For, which the app trusts
// one hop of, like Render's proxy), so the rate limiter doesn't interfere
// with attack tests. The rate-limit tests at the end pick IPs on purpose.
function newClient(ip) {
  ipCounter += 1;
  const c = new Client(server.base, { ip: ip || `10.0.${ipCounter >> 8}.${ipCounter & 255}` });
  clients.push(c);
  return c;
}
const authenticators = []; // every one made, so the log check can look for each credential ID
const newAuthenticator = (opts) => {
  const auth = new SoftAuthenticator({ rpId: RP_ID, origin: ORIGIN, ...opts });
  authenticators.push(auth);
  return auth;
};
const sha16 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);

async function waitAudit(mark, match) {
  const deadline = Date.now() + 3000;
  for (;;) {
    const found = server.audit().slice(mark).filter(match);
    if (found.length) return found[found.length - 1];
    if (Date.now() > deadline) throw new Error('expected audit event not logged');
    await new Promise((r) => setTimeout(r, 20));
  }
}

// Runs `fn`, asserts its HTTP status, and asserts the audit reason code.
async function expectRejected(client, fn, { status, reason, event = 'signin_failure', body }) {
  const mark = server.audit().length;
  const res = await fn();
  assert.strictEqual(res.status, status, `expected HTTP ${status}, got ${res.status} ${JSON.stringify(res.json)}`);
  if (body) assert.deepStrictEqual(res.json, body);
  const line = await waitAudit(mark, (a) => a.ip === client.ip && a.event === event);
  assert.strictEqual(line.result, 'failure');
  assert.strictEqual(line.reason, reason);
  return { res, line };
}

const userId = async (username) => (await db.query('SELECT User_ID AS id FROM MPUser WHERE Username = $1', [username])).rows[0].id;
const sessionsFor = async (id) => (await sessionRows(db)).filter((r) => String(r.sess.userId) === String(id)).length;
const passkeyRow = async (credId) => (await db.query('SELECT User_ID AS "userId", Public_Key AS "publicKey", Sign_Count AS "counter" FROM Passkeys WHERE Credential_ID = $1', [credId])).rows[0];

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ── Setup and the success paths ────────────────────────────────────────────

test('setup: relying party comes from GOOGLE_CALLBACK_URL', async () => {
  const opts = await newClient().post('/auth/passkey/login/options');
  assert.strictEqual(opts.status, 200);
  assert.strictEqual(opts.json.rpId, RP_ID);
  assert.ok(opts.json.challenge.length >= 43, 'challenge must be at least 32 random bytes');
});

test('setup: normal registration succeeds (device-bound and synced)', async () => {
  for (const [name, auth] of [
    ['alice', newAuthenticator({ counter: 5 })], // device-bound, counter starts at 5
    ['bob', newAuthenticator({ synced: true })] // synced passkey, counter always 0
  ]) {
    const client = newClient();
    await client.signUpAndSignIn(name);
    const mark = server.audit().length;
    const res = await client.registerPasskey(auth);
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
    const id = await userId(name);
    const row = await passkeyRow(auth.id);
    assert.strictEqual(row.userId, id);
    const line = await waitAudit(mark, (a) => a.event === 'register_success' && a.ip === client.ip);
    assert.strictEqual(line.user_id, id);
    assert.strictEqual(line.credential, sha16(auth.id));
    fx[name] = { client, auth, id };
  }
});

test('normal sign-in succeeds', async () => {
  const c = newClient();
  const mark = server.audit().length;
  const res = await c.passkeySignIn(fx.alice.auth);
  assert.strictEqual(res.status, 200, JSON.stringify(res.json));
  assert.strictEqual(res.json.username, 'alice');
  assert.strictEqual((await c.get('/get-user')).json.username, 'alice');
  const line = await waitAudit(mark, (a) => a.event === 'signin_success' && a.ip === c.ip);
  assert.strictEqual(line.result, 'success');
  assert.strictEqual(line.user_id, fx.alice.id);
  assert.strictEqual(line.credential, sha16(fx.alice.auth.id));
  assert.ok(line.duration_ms > 0 && line.verify_ms > 0 && line.verify_ms <= line.duration_ms);
  assert.strictEqual((await passkeyRow(fx.alice.auth.id)).counter, String(fx.alice.auth.counter));
});

test('session fixation: sign-in issues a new session ID and kills the old one', async () => {
  const c = newClient();
  const opts = await reOptions(c);
  const before = c.cookie;
  const res = await c.post('/auth/passkey/login/verify', { response: fx.bob.auth.signIn(opts) });
  assert.strictEqual(res.status, 200, JSON.stringify(res.json));
  assert.ok(c.cookie && c.cookie !== before, 'session ID must change on sign-in');
  // An attacker who planted or knew the old session ID gets nothing.
  const attacker = newClient();
  attacker.cookie = before;
  assert.strictEqual((await attacker.get('/get-user')).status, 401);
  assert.strictEqual((await attacker.get('/auth/passkey')).status, 401);
  assert.strictEqual((await c.get('/get-user')).json.username, 'bob');
});
// Fresh options on the same session (used where a test needs them in hand).
async function reOptions(c) {
  const o = await c.post('/auth/passkey/login/options');
  return o.json;
}

test('synced passkey that always reports counter 0 is accepted every time', async () => {
  for (let i = 0; i < 3; i++) {
    const res = await newClient().passkeySignIn(fx.bob.auth);
    assert.strictEqual(res.status, 200, JSON.stringify(res.json));
  }
  assert.strictEqual((await passkeyRow(fx.bob.auth.id)).counter, '0');
});

// ── 1. Replay ──────────────────────────────────────────────────────────────

test('1. replay: resubmitting an accepted assertion is rejected', async () => {
  const victim = newClient();
  const opts = await reOptions(victim);
  const oldCookie = victim.cookie;
  const captured = fx.alice.auth.signIn(opts);
  assert.strictEqual((await victim.post('/auth/passkey/login/verify', { response: captured })).status, 200);

  // a) Replayed on the session it was made for: that session no longer exists.
  const a = newClient();
  a.cookie = oldCookie;
  await expectRejected(a, () => a.post('/auth/passkey/login/verify', { response: captured }),
    { status: 400, reason: 'no_challenge' });

  // b) Replayed on a fresh session: its challenge doesn't match the new one.
  const b = newClient();
  await reOptions(b);
  await expectRejected(b, () => b.post('/auth/passkey/login/verify', { response: captured }),
    { status: 401, reason: 'challenge_mismatch', body: FAILED });
});

// ── 2. Expired challenge ───────────────────────────────────────────────────
// No sleeping: the challenge's expiry is moved in the database, whose clock
// is the one the server checks against.

test('2. expired challenge: challenges expire after 5 minutes', async () => {
  const c = newClient();
  const opts = await reOptions(c);
  const { rows } = await db.query(
    'SELECT EXTRACT(EPOCH FROM Expires_At - NOW())::float AS s FROM Passkey_Challenges WHERE Challenge = $1',
    [opts.challenge]
  );
  assert.ok(rows[0].s > 295 && rows[0].s <= 300, `expiry should be 5 minutes, was ${rows[0].s}s`);

  await db.query("UPDATE Passkey_Challenges SET Expires_At = NOW() - INTERVAL '1 second' WHERE Challenge = $1", [opts.challenge]);
  await expectRejected(c, () => c.post('/auth/passkey/login/verify', { response: fx.alice.auth.signIn(opts) }),
    { status: 400, reason: 'challenge_expired' });
});

test('2b. a challenge with seconds left is still accepted (expiry boundary)', async () => {
  const c = newClient();
  const opts = await reOptions(c);
  await db.query("UPDATE Passkey_Challenges SET Expires_At = NOW() + INTERVAL '5 seconds' WHERE Challenge = $1", [opts.challenge]);
  const res = await c.post('/auth/passkey/login/verify', { response: fx.alice.auth.signIn(opts) });
  assert.strictEqual(res.status, 200, JSON.stringify(res.json));
});

// ── 3. Reused challenge ────────────────────────────────────────────────────

test('3. reused challenge: a second verify against the same challenge is rejected', async () => {
  const c = newClient();
  const opts = await reOptions(c);
  await expectRejected(c, () => c.post('/auth/passkey/login/verify', { response: fx.alice.auth.signIn(opts, { tamperSignature: true }) }),
    { status: 401, reason: 'bad_signature', body: FAILED });
  // A valid assertion for the same challenge is now too late.
  await expectRejected(c, () => c.post('/auth/passkey/login/verify', { response: fx.alice.auth.signIn(opts) }),
    { status: 400, reason: 'no_challenge' });
});

// Two verifies with the same valid assertion, on the same session, sent at
// the same time over separate connections. Exactly one may win.
//
// Proof the pair really overlapped on the server: the loser must fail with
// challenge_not_found, meaning it loaded the session while the challenge was
// still in it (so before the winner finished) and lost the DELETE in
// Postgres. If it arrived after the winner, it would see no_challenge.
async function raceTrials(who, trials) {
  // Warm up first: concurrent /healthz calls make the server's Postgres pool
  // open several connections. Without this, the first trial's second request
  // waits ~5 ms for a new database connection and arrives after the winner.
  await Promise.all([1, 2, 3, 4].map(() => fetch(`${server.base}/healthz`).then((r) => r.text())));
  const outcomes = [];
  for (let i = 0; i < trials; i++) {
    const c = newClient();
    const opts = await reOptions(c);
    const response = fx[who].auth.signIn(opts);
    const before = await sessionsFor(fx[who].id);
    const results = await Promise.all([1, 2].map(() => c.post('/auth/passkey/login/verify', { response })));
    const created = (await sessionsFor(fx[who].id)) - before;
    const loser = await waitAudit(0, (l) => l.ip === c.ip && l.event === 'signin_failure').catch(() => null);
    outcomes.push({ statuses: results.map((r) => r.status).sort().join('+'), created, loserReason: loser && loser.reason });
  }
  return outcomes;
}

test('3b. concurrent verify race: one assertion creates exactly one session', async () => {
  const report = {};
  for (const who of ['bob', 'alice']) { // synced (counter 0), then device-bound
    const outcomes = await raceTrials(who, 20);
    report[who] = {
      bothSucceeded: outcomes.filter((o) => o.statuses === '200+200').length,
      sessionsCreated: outcomes.map((o) => o.created)
    };
    Object.defineProperty(report[who], 'outcomes', { value: outcomes }); // asserted, not printed
  }
  console.log(`    race report (20 trials each): ${JSON.stringify(report)}`);
  for (const who of ['bob', 'alice']) {
    assert.strictEqual(report[who].bothSucceeded, 0, `${who}: both requests succeeded in ${report[who].bothSucceeded} trials`);
    assert.ok(report[who].sessionsCreated.every((n) => n === 1), `${who}: sessions created per trial ${report[who].sessionsCreated}`);
    assert.ok(report[who].outcomes.every((o) => o.statuses === '200+400' && o.loserReason === 'challenge_not_found'),
      `${who}: every trial must be one 200 and one 400 challenge_not_found: ${JSON.stringify(report[who].outcomes)}`);
  }
});

// ── 4. Phishing relay ──────────────────────────────────────────────────────

test('4. phishing relay: correctly signed assertion from a look-alike origin is rejected', async () => {
  for (const origin of ['https://metap1ay.test', 'https://metaplay.test.evil.example', 'http://metaplay.test']) {
    const c = newClient();
    await expectRejected(c, () => c.passkeySignIn(fx.alice.auth, { origin }),
      { status: 401, reason: 'origin_mismatch', body: FAILED });
  }
});

// ── 5. Wrong RP ID ─────────────────────────────────────────────────────────

test('5. wrong RP ID: authenticatorData bound to another site is rejected', async () => {
  const c = newClient();
  await expectRejected(c, () => c.passkeySignIn(fx.alice.auth, { rpId: 'evil.example' }),
    { status: 401, reason: 'rp_id_mismatch', body: FAILED });
});

// ── 6. Tampering ───────────────────────────────────────────────────────────

test('6. tampered signature or clientDataJSON is rejected', async () => {
  let c = newClient();
  await expectRejected(c, () => c.passkeySignIn(fx.alice.auth, { tamperSignature: true }),
    { status: 401, reason: 'bad_signature', body: FAILED });
  c = newClient();
  await expectRejected(c, () => c.passkeySignIn(fx.alice.auth, { tamperClientData: true }),
    { status: 401, reason: 'bad_signature', body: FAILED });
  c = newClient();
  await expectRejected(c, () => c.passkeySignIn(fx.alice.auth, { type: 'webauthn.create' }),
    { status: 401, reason: 'wrong_ceremony_type', body: FAILED });
});

// ── 7. Cloned authenticator ────────────────────────────────────────────────

test('7. cloned authenticator: a counter that does not go up is rejected', async () => {
  const stored = Number((await passkeyRow(fx.alice.auth.id)).counter);
  assert.ok(stored > 0, 'alice has a non-zero counter');
  for (const counter of [stored - 1, stored]) { // backwards, and repeated
    const c = newClient();
    await expectRejected(c, () => c.passkeySignIn(fx.alice.auth, { counter }),
      { status: 401, reason: 'counter_regression', body: FAILED });
  }
  assert.strictEqual(Number((await passkeyRow(fx.alice.auth.id)).counter), stored, 'counter must not change on failure');
  assert.strictEqual((await newClient().passkeySignIn(fx.alice.auth)).status, 200, 'the real authenticator still works');
});

// ── 8. Cross-user management ───────────────────────────────────────────────

test("8. user B can't list or delete user A's passkey", async () => {
  const bob = fx.bob.client;
  const list = await bob.get('/auth/passkey');
  assert.strictEqual(list.status, 200);
  assert.deepStrictEqual(list.json.map((p) => p.id), [fx.bob.auth.id], "bob's list must contain only bob's passkey");

  const mark = server.audit().length;
  const del = await bob.del(`/auth/passkey/${encodeURIComponent(fx.alice.auth.id)}`);
  assert.strictEqual(del.status, 404);
  const line = await waitAudit(mark, (a) => a.event === 'delete' && a.ip === bob.ip);
  assert.deepStrictEqual([line.result, line.reason, line.user_id], ['failure', 'not_found', fx.bob.id]);
  assert.ok(await passkeyRow(fx.alice.auth.id), "alice's passkey must still exist");
  assert.strictEqual((await newClient().passkeySignIn(fx.alice.auth)).status, 200, 'and still work');
});

// ── 9. Registration ceremony ───────────────────────────────────────────────

test('9a. registration without being signed in is rejected', async () => {
  const c = newClient();
  for (const p of ['/auth/passkey/register/options', '/auth/passkey/register/verify']) {
    const res = await c.post(p, { response: {} });
    assert.strictEqual(res.status, 401);
    assert.deepStrictEqual(res.json, { error: 'Sign in first.' });
  }
});

test('9b. registration response for a different challenge is rejected', async () => {
  const alice = fx.alice.client;
  const auth = newAuthenticator();
  const res = await expectRejected(alice, () => alice.registerPasskey(auth, { challenge: crypto.randomBytes(32).toString('base64url') }),
    { status: 400, reason: 'challenge_mismatch', event: 'register_failure', body: { error: 'Passkey not accepted.' } });
  assert.strictEqual(res.line.user_id, fx.alice.id);
  assert.strictEqual(await passkeyRow(auth.id), undefined, 'nothing may be stored');
});

test("9c. duplicate credential ID can't take over another user's passkey", async () => {
  const before = await passkeyRow(fx.alice.auth.id);
  const bob = fx.bob.client;
  // Bob's own new key pair, claiming alice's credential ID.
  const forged = newAuthenticator();
  await expectRejected(bob, () => bob.registerPasskey(forged, { credentialId: Buffer.from(fx.alice.auth.id, 'base64url') }),
    { status: 400, reason: 'duplicate_credential', event: 'register_failure', body: { error: 'Passkey not accepted.' } });
  const after = await passkeyRow(fx.alice.auth.id);
  assert.strictEqual(after.userId, fx.alice.id);
  assert.ok(Buffer.compare(after.publicKey, before.publicKey) === 0, "alice's public key must be unchanged");
});

test('9d. registration without user presence is rejected', async () => {
  const alice = fx.alice.client;
  await expectRejected(alice, () => alice.registerPasskey(newAuthenticator(), { up: false }),
    { status: 400, reason: 'user_not_present', event: 'register_failure' });
});

// ── 10. User presence ──────────────────────────────────────────────────────

test('10. sign-in without the user presence flag is rejected', async () => {
  const c = newClient();
  await expectRejected(c, () => c.passkeySignIn(fx.alice.auth, { up: false }),
    { status: 401, reason: 'user_not_present', body: FAILED });
});

// ── Consistent errors ──────────────────────────────────────────────────────

test("unknown credential gets the same response as a bad signature", async () => {
  const c = newClient();
  await expectRejected(c, () => c.passkeySignIn(newAuthenticator()),
    { status: 401, reason: 'unknown_credential', body: FAILED });
});

// ── Rate limiting ──────────────────────────────────────────────────────────

test('rate limit: login/options and login/verify return 429 with Retry-After', async () => {
  for (const route of ['/auth/passkey/login/options', '/auth/passkey/login/verify']) {
    const c = newClient(`203.0.113.${route.endsWith('options') ? 1 : 2}`);
    const statuses = [];
    let limited;
    for (let i = 0; i < LOGIN_RATE_LIMIT + 1; i++) {
      const res = await c.post(route, { response: { id: 'x' } });
      statuses.push(res.status);
      limited = res;
    }
    assert.ok(statuses.slice(0, LOGIN_RATE_LIMIT).every((s) => s !== 429), `first ${LOGIN_RATE_LIMIT} allowed on ${route}`);
    assert.strictEqual(limited.status, 429, `request ${LOGIN_RATE_LIMIT + 1} on ${route} must be limited`);
    const retryAfter = Number(limited.headers.get('retry-after'));
    assert.ok(retryAfter > 0 && retryAfter <= 300, `Retry-After must be 1..300 s, was ${limited.headers.get('retry-after')}`);
    assert.deepStrictEqual(limited.json, { error: 'Too many sign-in attempts. Try again later.' });
    const line = await waitAudit(0, (a) => a.ip === c.ip && a.reason === 'rate_limited');
    assert.strictEqual(line.event, 'signin_failure');
  }
});

test('rate limit: keys on the client IP the proxy saw, not a spoofable one', async () => {
  // Render's proxy appends the address it saw to X-Forwarded-For. With trust
  // proxy = 1 the app uses that last entry; anything to its left is whatever
  // the client sent and must not change the key.
  const real = '203.0.113.50';
  for (let i = 0; i < LOGIN_RATE_LIMIT; i++) {
    await newClient(`198.18.0.${i}, ${real}`).post('/auth/passkey/login/options');
  }
  const spoofer = newClient(`198.18.1.1, ${real}`);
  assert.strictEqual((await spoofer.post('/auth/passkey/login/options')).status, 429, 'rotating the spoofed part must not reset the limit');
  assert.strictEqual((await newClient('203.0.113.51').post('/auth/passkey/login/options')).status, 200, 'other clients are unaffected');
});

// ── Logs ───────────────────────────────────────────────────────────────────

// Request-log (morgan) lines written since output offset `mark` that match
// `re`, without colour codes, once there are `n` (morgan writes after the
// response is sent).
async function requestLines(mark, re, n) {
  const deadline = Date.now() + 3000;
  for (;;) {
    const lines = server.output.slice(mark).split('\n')
      .map((l) => l.replace(/\x1b\[\d+m/g, '')) // eslint-disable-line no-control-regex
      .filter((l) => re.test(l));
    if (lines.length >= n || Date.now() > deadline) return lines;
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('request log: DELETE /auth/passkey/:id never logs the credential ID', async () => {
  const c = newClient();
  await c.signUpAndSignIn('carol');
  const [one, two] = [newAuthenticator(), newAuthenticator()];
  for (const auth of [one, two]) assert.strictEqual((await c.registerPasskey(auth)).status, 200);

  const mark = server.output.length;
  assert.strictEqual((await c.del(`/auth/passkey/${one.id}`)).status, 200);
  // Express routes match case-insensitively and ignore a trailing slash, so
  // this deletes too and must be redacted as well.
  assert.strictEqual((await c.del(`/AUTH/Passkey/${two.id}/`)).status, 200);
  assert.strictEqual((await c.del(`/auth/passkey/${one.id}?again=1`)).status, 404);

  const lines = await requestLines(mark, /^DELETE /, 3);
  assert.deepStrictEqual(lines.map((l) => l.split(' ').slice(0, 3).join(' ')), [
    'DELETE /auth/passkey/[redacted] 200',
    'DELETE /AUTH/Passkey/[redacted] 200',
    'DELETE /auth/passkey/[redacted] 404' // sent with ?again=1; query strings are not logged
  ]);
  for (const auth of [one, two]) assert.ok(!server.output.includes(auth.id), 'raw credential ID in the server output');

  // Paths that carry no ID are logged as before.
  const others = await requestLines(0, /^POST \/auth\/passkey\/(register|login)\/(options|verify) \d/, 4);
  assert.deepStrictEqual(new Set(others.map((l) => l.split(' ')[1])), new Set(['/auth/passkey/register/options',
    '/auth/passkey/register/verify', '/auth/passkey/login/options', '/auth/passkey/login/verify']));
});

test('audit log: one well-formed line per event, and no secrets anywhere in the output', async () => {
  const lines = server.audit();
  assert.ok(lines.length > 50, `expected many audit lines, got ${lines.length}`);
  const events = new Set(lines.map((l) => l.event));
  for (const e of ['register_success', 'register_failure', 'signin_success', 'signin_failure', 'delete']) {
    assert.ok(events.has(e), `missing ${e} events`);
  }
  for (const l of lines) {
    assert.ok(!Number.isNaN(Date.parse(l.ts)), 'ts is a timestamp');
    assert.ok(['success', 'failure'].includes(l.result));
    assert.ok(l.result === 'success' ? l.reason === null : typeof l.reason === 'string');
    assert.ok(l.credential === null || /^[0-9a-f]{16}$/.test(l.credential), 'credential is a hash prefix');
    assert.strictEqual(typeof l.ip, 'string');
    assert.strictEqual(typeof l.duration_ms, 'number');
  }

  // Collect every secret the test has seen, and look for each one in the
  // server's entire stdout/stderr (audit lines, request logs, errors).
  const secrets = [];
  for (const c of clients) {
    for (const h of c.history) {
      if (h.options && h.options.challenge) secrets.push(['challenge', h.options.challenge]);
      if (h.sent && h.sent.response.signature) secrets.push(['signature', h.sent.response.signature]);
    }
    if (c.cookie) {
      const value = c.cookie.slice('sid='.length);
      secrets.push(['cookie', value], ['cookie', decodeURIComponent(value)]);
    }
  }
  (await sessionRows(db)).forEach((r) => secrets.push(['session ID', r.sid]));
  for (const { auth } of [fx.alice, fx.bob]) {
    const { x, y } = auth.publicKey.export({ format: 'jwk' });
    const cose = auth.coseKey();
    secrets.push(['public key', x], ['public key', y], ['public key', cose.toString('base64url')],
      ['public key', cose.toString('base64')], ['public key', cose.toString('hex')]);
  }
  assert.ok(secrets.length > 100, `expected many secrets to check, got ${secrets.length}`);
  for (const [kind, value] of secrets) {
    assert.ok(!server.output.includes(value), `a ${kind} appears in the server output`);
  }
  // Nor any raw credential ID (a stable per-user identifier): not in audit
  // lines, request-log lines or errors. Attack test 8 deletes alice's by URL.
  assert.ok(authenticators.length >= 6, `expected many credential IDs to check, got ${authenticators.length}`);
  for (const auth of authenticators) {
    assert.ok(!server.output.includes(auth.id), 'a raw credential ID appears in the server output');
  }
});

// ── Runner ─────────────────────────────────────────────────────────────────

(async () => {
  const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
  let current = 'startup';
  try {
    const env = await createTestDb();
    db = new PgClient({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE });
    await db.connect();
    server = await startServer({ env: { GOOGLE_CALLBACK_URL: `${ORIGIN}/auth/google/callback` } });
    for (const t of tests) {
      if (only && !t.name.startsWith('setup:') && !t.name.includes(only)) continue;
      current = t.name;
      await t.fn();
      console.log(`  ok  ${t.name}`);
    }
    console.log('passkey attack checks passed');
    await server.stop();
    await db.end();
    process.exit(0);
  } catch (err) {
    console.log(`  FAILED  ${current}\n    ${err.stack.split('\n').slice(0, 3).join('\n    ')}`);
    if (server) {
      console.log('--- last server output ---');
      console.log(server.output.split('\n').slice(-25).join('\n'));
      server.child.kill('SIGKILL');
    }
    process.exit(1);
  }
})();
