// Startup ordering: `node bin/www` listens only after db.js's startup check
// has passed, and exits 1 without ever listening when it fails. Otherwise a
// new instance that can't reach the database accepts connections (and can
// pass a TCP health check) before it crashes.
//
// Each case starts the app on a known port and tries to connect to it every
// 1 ms from spawn until it exits, or, for the slow database, until the first
// connection is accepted.
//   (d) nothing listening on the database port -> exit 1, never listened
//   (e) a database that never answers          -> exit 1 after pg's 10 s
//                                                 connection timeout, never listened
//   (f) a healthy database that takes 1.5 s    -> listens only after 1.5 s
// An untrusted or wrong-name certificate is covered in test/db-tls.check.js.
// Run: node test/startup.check.js
const assert = require('assert');
const net = require('net');
const { createTestDb } = require('../scripts/create-test-db');
const { localDbEnv } = require('./helpers/guard');
const { spawnApp, firstAccept, hasExited, freePort } = require('./helpers/server');
const { dbProxy } = require('./helpers/db-proxy');

// Runs the app against `dbEnv` until it exits, watching its port throughout.
async function neverListens(dbEnv) {
  const app = await spawnApp({ dbEnv });
  const timer = setTimeout(() => app.child.kill('SIGKILL'), 20000);
  const accepted = await firstAccept(app.port, () => hasExited(app.child), app.started);
  const code = await app.exited;
  clearTimeout(timer);
  return { accepted, code, output: app.output, ms: Math.round(performance.now() - app.started) };
}

(async () => {
  let step = 'setup';
  let last;
  let app;
  const cleanup = [];
  try {
    await createTestDb();
    const db = localDbEnv();

    step = '(d) nothing listening on the database port: exit 1, never listened';
    last = await neverListens({ ...db, PGHOST: '127.0.0.1', PGPORT: String(await freePort()) });
    assert.strictEqual(last.accepted, null, `accepted a connection ${last.accepted} ms after spawn`);
    assert.strictEqual(last.code, 1);
    assert.match(last.output, /\[db\] Connection test failed: ECONNREFUSED\n/);

    step = '(e) a database that never answers: exit 1 after the connect timeout, never listened';
    const silent = net.createServer(() => {}); // accepts, then says nothing
    await new Promise((r) => silent.listen(0, '127.0.0.1', r));
    cleanup.push(() => silent.close());
    last = await neverListens({ ...db, PGHOST: '127.0.0.1', PGPORT: String(silent.address().port) });
    assert.strictEqual(last.accepted, null, `accepted a connection ${last.accepted} ms after spawn`);
    assert.strictEqual(last.code, 1);
    assert.match(last.output, /\[db\] Connection test failed: Connection terminated due to connection timeout\n/);
    assert.ok(last.ms >= 10000, `exited after ${last.ms} ms, before the 10 s connection timeout`);

    step = '(f) a healthy database that takes 1.5 s: listens only after it has answered';
    const slow = await dbProxy({ host: db.PGHOST, port: Number(db.PGPORT), delayMs: 1500 });
    cleanup.push(() => slow.close());
    app = await spawnApp({ dbEnv: { ...db, PGHOST: '127.0.0.1', PGPORT: String(slow.port) } });
    const first = await firstAccept(app.port, () => hasExited(app.child), app.started);
    last = { accepted: first, output: app.output };
    assert.ok(first !== null, 'the app must start once the database answers');
    assert.ok(first >= 1500, `accepted a connection ${first} ms after spawn, before the database answered`);
    assert.match(app.output, /\[db\] Connected to Postgres/);
    const res = await fetch(`${app.base}/healthz`);
    assert.strictEqual(res.status, 200);
    assert.strictEqual((await res.json()).db, 'ok');
    console.log(`  (f) first connection accepted ${first} ms after spawn`);
    await app.stop();

    cleanup.forEach((f) => f());
    console.log('startup ordering checks passed');
    process.exit(0);
  } catch (err) {
    console.log(`startup ordering checks FAILED at "${step}": ${err.message}`);
    if (last) console.log(last.output.split('\n').slice(-8).join('\n'));
    if (app) app.child.kill('SIGKILL');
    process.exit(1);
  }
})();
