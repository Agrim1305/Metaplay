// Checks /healthz against the real app with a stubbed database:
// a responsive DB must give 200, a hung DB must give 503 within the cap.
// Run: node test/healthz.check.js
const assert = require('assert');
const http = require('http');
const path = require('path');

const dbPath = path.resolve(__dirname, '..', 'db.js');
let mode = 'ok';
const fakePool = {
  query: () => (mode === 'ok' ? Promise.resolve({ rows: [] }) : new Promise(() => {})),
  connect: async () => ({ query: async () => ({ rows: [] }), release() {} }),
  on() {}
};
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakePool };
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test';
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'test';
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'test';
console.error = () => {}; // keep the expected failure log out of test output

const app = require(path.resolve(__dirname, '..', 'app.js'));

function get(port) {
  return new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}/healthz`, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ res, body: JSON.parse(body) }));
    }).on('error', reject);
  });
}

const server = app.listen(0, async () => {
  const { port } = server.address();
  try {
    mode = 'ok';
    let { res, body } = await get(port);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(body.db, 'ok');
    assert.strictEqual(res.headers['cache-control'], 'no-store');
    assert.ok(!res.headers['set-cookie'], 'health check must not create a session');

    mode = 'hang';
    ({ res, body } = await get(port));
    assert.strictEqual(res.statusCode, 503);
    assert.strictEqual(body.db, 'unreachable');
    assert.ok(body.db_ms < 6000, 'check must give up within the timeout');

    // /livez must stay up even while the database is down
    const live = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/livez`, resolve).on('error', reject);
    });
    assert.strictEqual(live.statusCode, 200);

    console.log('healthz checks passed');
    process.exit(0);
  } catch (err) {
    console.log('healthz checks FAILED:', err.message);
    process.exit(1);
  }
});
