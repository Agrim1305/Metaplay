// Client IP behind Render's proxies (TRUST_PROXY_HOPS). Runs `node bin/www`
// against local Postgres and reads req.ip from the passkey audit log.
//
// The X-Forwarded-For chain below is the one measured in production on
// 11 Dec 2026 (docs/passkeys/README.md), with a documentation-range address
// standing in for the real client:
//   X-Forwarded-For: [anything the client sent], <client>, 104.22.66.73, 10.27.69.11
// and the TCP connection itself comes from the nearest proxy (this test).
// Express counts that connection as hop 1, so the client is hop 3.
// Run: node test/client-ip.check.js
const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');
const { createTestDb } = require('../scripts/create-test-db');
const { startServer, serverEnv, Client, root } = require('./helpers/server');

const PROXIES = ['104.22.66.73', '10.27.69.11'];
const chain = (clientIp, spoofed) => [spoofed, clientIp, ...PROXIES].filter(Boolean).join(', ');
const LIMIT = 20; // passkey sign-in limit per IP per 5 minutes (routes/passkeys.js)

// The IP the app recorded for one request arriving with this X-Forwarded-For.
async function ipSeen(server, xff) {
  const before = server.audit().length;
  await new Client(server.base, { ip: xff }).post('/auth/passkey/login/verify', {}); // no challenge: audited failure
  for (const deadline = Date.now() + 3000; Date.now() < deadline;) {
    const lines = server.audit();
    if (lines.length > before) return lines[before].ip;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('audit line not found');
}

(async () => {
  const servers = [];
  let step = 'startup';
  try {
    await createTestDb();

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

    // Unset (= 1, the old production setting), the measured 3, and one too many.
    // DEBUG_CLIENT_IP is set on the 3-hop server to prove the removed
    // diagnostic route can't come back through the old flag.
    const oneHop = await startServer();
    const threeHops = await startServer({ env: { TRUST_PROXY_HOPS: '3', DEBUG_CLIENT_IP: '1' } });
    const fourHops = await startServer({ env: { TRUST_PROXY_HOPS: '4' } });
    servers.push(oneHop, threeHops, fourHops);

    step = 'the hop count is logged once at startup, default 1';
    assert.strictEqual(oneHop.output.match(/\[app\] trust proxy hops: 1\n/g).length, 1);
    assert.strictEqual(threeHops.output.match(/\[app\] trust proxy hops: 3\n/g).length, 1);

    step = 'the diagnostic route is gone, even with the old flag set';
    assert.strictEqual((await new Client(threeHops.base).get('/debug/client-ip')).status, 404);

    step = 'with 3 hops, the audit log records the real client IP';
    assert.strictEqual(await ipSeen(threeHops, chain('198.51.100.7')), '198.51.100.7');

    step = 'with 3 hops, a client-supplied left-most X-Forwarded-For value cannot spoof it';
    assert.strictEqual(await ipSeen(threeHops, chain('198.51.100.7', '6.6.6.6')), '198.51.100.7');

    step = 'with 1 hop, the audit log records a Render proxy (the production bug)';
    assert.strictEqual(await ipSeen(oneHop, chain('198.51.100.7')), '10.27.69.11');

    step = 'with one hop too many, the client chooses its own IP (why the count must be measured)';
    assert.strictEqual(await ipSeen(fourHops, chain('198.51.100.7', '6.6.6.6')), '6.6.6.6');

    step = 'with 1 hop the rate limit is global; with 3 it is per client';
    for (const [server, otherClientStatus] of [[oneHop, 429], [threeHops, 200]]) {
      const a = new Client(server.base, { ip: chain('198.51.100.20') });
      for (let i = 0; i < LIMIT; i++) await a.post('/auth/passkey/login/options');
      assert.strictEqual((await a.post('/auth/passkey/login/options')).status, 429, 'the busy client is limited');
      const b = new Client(server.base, { ip: chain('198.51.100.21') });
      assert.strictEqual((await b.post('/auth/passkey/login/options')).status, otherClientStatus);
    }

    for (const s of servers) await s.stop();
    console.log('client IP checks passed');
    process.exit(0);
  } catch (err) {
    console.log(`client IP checks FAILED at "${step}": ${err.message}`);
    for (const s of servers) { console.log(s.output.split('\n').slice(-15).join('\n')); s.child.kill('SIGKILL'); }
    process.exit(1);
  }
})();
