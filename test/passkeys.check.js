// Access rules for the passkey routes, against the real app with a stubbed
// database (no browser needed, so it runs in CI). The full register and
// sign-in flow was tested end to end with Chrome's virtual authenticator.
// Run: node test/passkeys.check.js
const assert = require('assert');
const http = require('http');
const path = require('path');

const dbPath = path.resolve(__dirname, '..', 'db.js');
// Keeps session rows in memory so challenges survive between requests;
// every other query returns no rows (no users, no passkeys).
const sessions = new Map();
const fakePool = {
  query: async (sql, params = []) => {
    if (/INSERT INTO .*session/.test(sql)) { sessions.set(params[2], params[0]); return { rows: [{ sid: params[2] }] }; }
    if (/SELECT sess FROM/.test(sql)) {
      const sess = sessions.get(params[0]);
      return { rows: sess ? [{ sess: typeof sess === 'string' ? JSON.parse(sess) : sess }] : [] };
    }
    if (/DELETE FROM .*session/.test(sql)) { sessions.delete(params[0]); return { rows: [], rowCount: 1 }; }
    return { rows: [], rowCount: 0 };
  },
  connect: async () => ({ query: async () => ({ rows: [] }), release() {} }),
  on() {}
};
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakePool };
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test';
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'test';
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'test';
process.env.GOOGLE_CALLBACK_URL = 'https://metaplay.example/auth/google/callback';
console.error = () => {};

const app = require(path.resolve(__dirname, '..', 'app.js'));

function request(port, method, p, { cookie, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : undefined;
    const req = http.request({
      host: '127.0.0.1', port, method, path: p,
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {})
      }
    }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, json, cookie: (res.headers['set-cookie'] || [])[0] });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const server = app.listen(0, async () => {
  const { port } = server.address();
  try {
    // Signed-out users can't register or manage passkeys.
    assert.strictEqual((await request(port, 'POST', '/auth/passkey/register/options')).status, 401);
    assert.strictEqual((await request(port, 'POST', '/auth/passkey/register/verify', { body: {} })).status, 401);
    assert.strictEqual((await request(port, 'GET', '/auth/passkey')).status, 401);
    assert.strictEqual((await request(port, 'DELETE', '/auth/passkey/abc')).status, 401);

    // Sign-in options are bound to the site from GOOGLE_CALLBACK_URL.
    const opts = await request(port, 'POST', '/auth/passkey/login/options');
    assert.strictEqual(opts.status, 200);
    assert.strictEqual(opts.json.rpId, 'metaplay.example');
    assert.ok(opts.json.challenge && opts.json.challenge.length >= 32, 'challenge must be long and random');
    assert.ok(opts.cookie, 'challenge must be held in the session');

    // Verify without a challenge is refused (no replay)...
    const noChallenge = await request(port, 'POST', '/auth/passkey/login/verify', { body: { response: { id: 'x' } } });
    assert.strictEqual(noChallenge.status, 400);

    // ...a challenge is single use...
    const sid = opts.cookie.split(';')[0];
    const first = await request(port, 'POST', '/auth/passkey/login/verify', { cookie: sid, body: { response: { id: 'unknown' } } });
    assert.strictEqual(first.status, 401, 'unknown credential must be refused');
    const second = await request(port, 'POST', '/auth/passkey/login/verify', { cookie: sid, body: { response: { id: 'unknown' } } });
    assert.strictEqual(second.status, 400, 'a used challenge must not work twice');

    // ...and malformed input gets a 400, not a crash.
    const opts2 = await request(port, 'POST', '/auth/passkey/login/options');
    const bad = await request(port, 'POST', '/auth/passkey/login/verify', { cookie: opts2.cookie.split(';')[0], body: { response: 'nope' } });
    assert.strictEqual(bad.status, 400);

    console.log('passkey checks passed');
    process.exit(0);
  } catch (err) {
    console.log('passkey checks FAILED:', err.message);
    process.exit(1);
  }
});
