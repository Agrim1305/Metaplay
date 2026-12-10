// Client IP behind several proxies (TRUST_PROXY_HOPS), and the temporary
// /debug/client-ip route. Runs `node bin/www` against local Postgres.
//
// The test plays a chain of two proxies, like the one seen on Render:
//   real client 198.51.100.x  ->  edge proxy  ->  internal proxy 10.24.162.131  ->  app
// Each proxy appends the address it received from, so the app sees
//   X-Forwarded-For: [anything the client sent], 198.51.100.x, 10.24.162.131
// and the TCP connection itself comes from the innermost proxy (this test).
// Run: node test/client-ip.check.js
const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');
const { Client: PgClient } = require('pg');
const { createTestDb } = require('../scripts/create-test-db');
const { startServer, serverEnv, Client, root } = require('./helpers/server');

const PROXY = '10.24.162.131';
const chain = (clientIp, spoofed) => [spoofed, clientIp, PROXY].filter(Boolean).join(', ');
const LIMIT = 20; // passkey sign-in limit per IP per 5 minutes (routes/passkeys.js)

(async () => {
  const servers = [];
  let step = 'startup';
  try {
    const env = await createTestDb();
    const db = new PgClient({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE });
    await db.connect();

    step = 'TRUST_PROXY_HOPS is validated before the app starts';
    for (const bad of ['0', '-1', '6', '2.5', 'two']) {
      const r = spawnSync('node', [path.join('bin', 'www')], {
        cwd: root,
        env: serverEnv({ port: 0, extra: { TRUST_PROXY_HOPS: bad } }),
        encoding: 'utf8',
        timeout: 15000
      });
      assert.strictEqual(r.status, 1, `TRUST_PROXY_HOPS=${bad} must refuse to start`);
      // The hop count must be the only problem, so this can't pass by
      // crashing for some other reason (it once did, on a missing env var).
      assert.deepStrictEqual(r.stderr.trim().split('\n'),
        [`[config] Refusing to start: TRUST_PROXY_HOPS must be a whole number from 1 to 5, got "${bad}".`]);
    }

    // Server 1: today's production setting (unset = 1 hop), diagnostics off.
    // Server 2: 2 hops, diagnostics on.
    const oneHop = await startServer();
    const twoHops = await startServer({ env: { TRUST_PROXY_HOPS: '2', DEBUG_CLIENT_IP: '1' } });
    servers.push(oneHop, twoHops);

    step = 'the hop count is logged once at startup, default 1';
    assert.strictEqual(oneHop.output.match(/\[app\] trust proxy hops: 1\n/g).length, 1);
    assert.strictEqual(twoHops.output.match(/\[app\] trust proxy hops: 2\n/g).length, 1);
    assert.ok(!oneHop.output.includes('DEBUG_CLIENT_IP'), 'diagnostic off by default');

    // Users: an admin and a regular user, on the 2-hop server.
    step = 'set up users';
    const admin = new Client(twoHops.base, { ip: chain('198.51.100.7') });
    const user = new Client(twoHops.base, { ip: chain('198.51.100.8') });
    await admin.post('/signup', { username: 'ip_admin', email: 'ip_admin@example.test', password: 'pw-123456789' });
    await db.query("UPDATE MPUser SET Role = 'admin' WHERE Username = 'ip_admin'");
    assert.strictEqual((await admin.post('/auth', { username: 'ip_admin', password: 'pw-123456789' })).status, 200);
    await user.signUpAndSignIn('ip_user');

    step = '/debug/client-ip: 404 without the flag, 401 signed out, 403 for non-admins';
    const adminOnOneHop = new Client(oneHop.base);
    await adminOnOneHop.post('/auth', { username: 'ip_admin', password: 'pw-123456789' });
    assert.strictEqual((await adminOnOneHop.get('/debug/client-ip')).status, 404, 'no flag: 404 even for an admin');
    assert.strictEqual((await new Client(twoHops.base).get('/debug/client-ip')).status, 401);
    assert.strictEqual((await user.get('/debug/client-ip')).status, 403);

    step = 'with 2 hops, req.ip is the real client IP';
    let d = (await admin.get('/debug/client-ip')).json;
    assert.strictEqual(d.trust_proxy_hops, 2);
    assert.strictEqual(d.req_ip, '198.51.100.7');
    assert.deepStrictEqual(d.x_forwarded_for, [
      { address: '198.51.100.7', hops_to_select_this: 2 },
      { address: PROXY, hops_to_select_this: 1 }
    ]);
    assert.deepStrictEqual(d.true_client_ip, { present: false, value: null });

    step = 'a client-supplied left-most X-Forwarded-For value cannot spoof the IP';
    admin.ip = chain('198.51.100.7', '6.6.6.6');
    d = (await admin.get('/debug/client-ip')).json;
    assert.strictEqual(d.req_ip, '198.51.100.7');
    assert.strictEqual(d.x_forwarded_for[0].address, '6.6.6.6', 'the spoofed value is visible but not used');
    // Why the count must not be set too high: one hop more would pick it.
    assert.strictEqual(d.x_forwarded_for[0].hops_to_select_this, 3);

    step = 'the diagnostic reports the other client-IP headers when present';
    const res = await fetch(`${twoHops.base}/debug/client-ip`, {
      headers: { Cookie: admin.cookie, 'X-Forwarded-For': chain('198.51.100.7'), 'True-Client-IP': '1.2.3.4', 'X-Real-IP': '5.6.7.8' }
    });
    d = await res.json();
    assert.deepStrictEqual(d.true_client_ip, { present: true, value: '1.2.3.4' });
    assert.deepStrictEqual(d.x_real_ip, { present: true, value: '5.6.7.8' });
    assert.deepStrictEqual(d.cf_connecting_ip, { present: false, value: null });
    assert.strictEqual(d.req_ip, '198.51.100.7', 'those headers do not change req.ip');

    step = 'the audit log records the real client IP with 2 hops, and the proxy with 1';
    for (const [server, expected] of [[twoHops, '198.51.100.9'], [oneHop, PROXY]]) {
      const c = new Client(server.base, { ip: chain('198.51.100.9', '6.6.6.6') });
      await c.post('/auth/passkey/login/verify', {}); // no challenge: logged as a failure
      const line = await server.waitForAudit((a) => a.event === 'signin_failure');
      assert.strictEqual(line.ip, expected);
    }

    step = 'with 1 hop the rate limit is global (the production bug); with 2 it is per client';
    for (const [server, otherClientStatus] of [[oneHop, 429], [twoHops, 200]]) {
      const a = new Client(server.base, { ip: chain('198.51.100.20') });
      for (let i = 0; i < LIMIT; i++) await a.post('/auth/passkey/login/options');
      assert.strictEqual((await a.post('/auth/passkey/login/options')).status, 429, 'the busy client is limited');
      const b = new Client(server.base, { ip: chain('198.51.100.21') });
      assert.strictEqual((await b.post('/auth/passkey/login/options')).status, otherClientStatus);
    }

    await db.end();
    for (const s of servers) await s.stop();
    console.log('client IP checks passed');
    process.exit(0);
  } catch (err) {
    console.log(`client IP checks FAILED at "${step}": ${err.message}`);
    for (const s of servers) { console.log(s.output.split('\n').slice(-15).join('\n')); s.child.kill('SIGKILL'); }
    process.exit(1);
  }
})();
