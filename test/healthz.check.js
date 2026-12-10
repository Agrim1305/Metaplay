// /healthz and /livez against the real server (`node bin/www`).
// 1. With the local test database: /healthz is 200 and creates no session.
// 2. With a database that accepts connections but never answers (a local TCP
//    listener that stays silent): /healthz gives 503 within its 5 s cap, and
//    /livez stays 200 because it never touches the database.
// Run: node test/healthz.check.js
const assert = require('assert');
const net = require('net');
const { createTestDb } = require('../scripts/create-test-db');
const { localDbEnv } = require('./helpers/guard');
const { startServer } = require('./helpers/server');

(async () => {
  let server;
  let silent;
  try {
    await createTestDb();
    server = await startServer();
    let res = await fetch(`${server.base}/healthz`);
    let body = await res.json();
    assert.strictEqual(res.status, 200);
    assert.strictEqual(body.db, 'ok');
    assert.strictEqual(res.headers.get('cache-control'), 'no-store');
    assert.strictEqual(res.headers.getSetCookie().length, 0, 'health check must not create a session');
    await server.stop();

    // A "database" that accepts the TCP connection and then says nothing.
    const sockets = [];
    silent = net.createServer((s) => sockets.push(s));
    await new Promise((r) => silent.listen(0, '127.0.0.1', r));
    server = await startServer({
      readyPath: '/livez',
      dbEnv: { ...localDbEnv(), PGHOST: '127.0.0.1', PGPORT: String(silent.address().port) }
    });
    const started = Date.now();
    res = await fetch(`${server.base}/healthz`);
    body = await res.json();
    assert.strictEqual(res.status, 503);
    assert.strictEqual(body.db, 'unreachable');
    assert.ok(Date.now() - started < 6000, 'check must give up within the timeout');
    assert.strictEqual((await fetch(`${server.base}/livez`)).status, 200, '/livez must stay up while the database is down');

    server.child.kill('SIGKILL');
    sockets.forEach((s) => s.destroy());
    silent.close();
    console.log('healthz checks passed');
    process.exit(0);
  } catch (err) {
    console.log('healthz checks FAILED:', err.message);
    if (server) { console.log(server.output); server.child.kill('SIGKILL'); }
    process.exit(1);
  }
})();
