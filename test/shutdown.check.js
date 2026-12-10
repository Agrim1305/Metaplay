// Graceful shutdown, against the real server started as production starts it
// (`node bin/www`) and a real local Postgres.
//
// To have a request genuinely in flight when SIGTERM arrives, the test takes
// an exclusive lock on the session table, so the app's session lookup for a
// signed-in request blocks inside Postgres. It sends SIGTERM 300 ms in, checks
// new connections are refused, then releases the lock at 1.5 s. The blocked
// request must still get its 200, and the process must close the session
// store and the pool and exit 0.
// Run: node test/shutdown.check.js
const assert = require('assert');
const { Client: PgClient } = require('pg');
const { createTestDb } = require('../scripts/create-test-db');
const { startServer, Client } = require('./helpers/server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  let server;
  try {
    const env = await createTestDb();
    server = await startServer();
    const user = new Client(server.base);
    await user.signUpAndSignIn('shutdown_user');

    const db = new PgClient({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE });
    await db.connect();
    await db.query('BEGIN');
    await db.query('LOCK TABLE session IN ACCESS EXCLUSIVE MODE');

    const inFlight = user.get('/get-user'); // blocks on the session lookup
    await sleep(300);
    server.child.kill('SIGTERM');
    await sleep(200);

    let refused = false;
    try { await fetch(`${server.base}/livez`); } catch { refused = true; }

    await sleep(1000);
    await db.query('COMMIT'); // release the lock: the request can finish
    await db.end();

    const res = await inFlight;
    const code = await server.exited;

    assert.strictEqual(res.status, 200, 'in-flight request must complete');
    assert.strictEqual(res.json.username, 'shutdown_user');
    assert.ok(refused, 'new connections must be refused during shutdown');
    assert.strictEqual(code, 0, 'process must exit 0');
    assert.ok(server.output.includes('[shutdown] SIGTERM received'));
    assert.ok(server.output.includes('[shutdown] clean exit'), 'session store and pool must close cleanly');

    console.log('shutdown checks passed');
    process.exit(0);
  } catch (err) {
    console.log('shutdown checks FAILED:', err.message);
    if (server) { console.log(server.output); server.child.kill('SIGKILL'); }
    process.exit(1);
  }
})();
