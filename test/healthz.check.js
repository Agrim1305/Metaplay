// /healthz and /livez against the real server (`node bin/www`).
// 1. With the local test database: /healthz is 200 and creates no session.
// 2. With a database that stops answering after the app has started (a proxy
//    in front of the test database that goes silent): /healthz gives 503
//    within its 5 s cap, and /livez stays 200 because it never touches the
//    database. (A database that is down at startup stops the app starting at
//    all: test/startup.check.js.)
// Run: node test/healthz.check.js
const assert = require('assert');
const { createTestDb } = require('../scripts/create-test-db');
const { localDbEnv } = require('./helpers/guard');
const { startServer } = require('./helpers/server');
const { dbProxy } = require('./helpers/db-proxy');

(async () => {
  let server;
  let proxy;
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

    // The database answers while the app starts, then stops answering.
    const db = localDbEnv();
    proxy = await dbProxy({ host: db.PGHOST, port: Number(db.PGPORT) });
    server = await startServer({ dbEnv: { ...db, PGHOST: '127.0.0.1', PGPORT: String(proxy.port) } });
    proxy.silence();
    const started = Date.now();
    res = await fetch(`${server.base}/healthz`);
    body = await res.json();
    assert.strictEqual(res.status, 503);
    assert.strictEqual(body.db, 'unreachable');
    assert.ok(Date.now() - started < 6000, 'check must give up within the timeout');
    assert.strictEqual((await fetch(`${server.base}/livez`)).status, 200, '/livez must stay up while the database is down');

    server.child.kill('SIGKILL');
    proxy.close();
    console.log('healthz checks passed');
    process.exit(0);
  } catch (err) {
    console.log('healthz checks FAILED:', err.message);
    if (server) { console.log(server.output); server.child.kill('SIGKILL'); }
    process.exit(1);
  }
})();
