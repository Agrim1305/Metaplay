// Passkey sign-in benchmark: correctness under attack, and latency.
//
// LOCAL MACHINE, SYNTHETIC AUTHENTICATOR, NOT REAL USERS. Runs the real app
// (`node bin/www`) against a throwaway local Postgres, using the software
// authenticator from test/helpers/soft-authenticator.js. Requests are sent
// one at a time, so these are latency numbers, not throughput.
//
// Per run:
//   1. fresh database, server started with the rate limit raised
//      (PASSKEY_LOGIN_RATE_LIMIT) so the limiter doesn't affect latency
//   2. register --users test users, half synced passkeys, half device-bound
//   3. --legit legitimate sign-ins (round-robin over users)
//   4. --attacks attack attempts, spread evenly over the 10 attack types
//      from test/passkeys.attacks.check.js
//   5. restart with the default rate limit and probe it from one IP
// Server-side latency comes from the audit log's duration_ms / verify_ms,
// not client timing.
//
// Run: npm run bench   (or: node scripts/passkey-benchmark.js --runs 3 --legit 200 --attacks 400)
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');
const { Client: PgClient } = require('pg');
const { createTestDb } = require('./create-test-db');
const { localDbEnv } = require('../test/helpers/guard');
const { startServer, Client, root } = require('../test/helpers/server');
const { SoftAuthenticator } = require('../test/helpers/soft-authenticator');

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? def : Number(process.argv[i + 1]);
};
const RUNS = arg('runs', 3);
const N = arg('legit', 200);
const M = arg('attacks', 400);
const USERS = arg('users', 20);
const RP_ID = 'metaplay.test';
const ORIGIN = 'https://metaplay.test';
const DEFAULT_LIMIT = 20;

// Nearest-rank percentile: the smallest value with at least p% of samples at
// or below it. No interpolation, so every reported value was really observed.
function pct(values, p) {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil((p / 100) * s.length) - 1)];
}
const summary = (values) => ({
  n: values.length,
  p50: pct(values, 50),
  p95: pct(values, 95),
  p99: pct(values, 99),
  max: Math.max(...values)
});
const round = (x) => Math.round(x * 1000) / 1000;
const roundAll = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, k === 'n' ? v : round(v)]));

async function oneRun(runNo) {
  const env = await createTestDb();
  const db = new PgClient({ host: env.PGHOST, port: Number(env.PGPORT), user: env.PGUSER, password: env.PGPASSWORD, database: env.PGDATABASE });
  await db.connect();
  const server = await startServer({
    env: { GOOGLE_CALLBACK_URL: `${ORIGIN}/auth/google/callback`, PASSKEY_LOGIN_RATE_LIMIT: '1000000' }
  });
  let ip = 0;
  const client = () => { ip += 1; return new Client(server.base, { ip: `10.${runNo}.${ip >> 8}.${ip & 255}` }); };
  const auth = (opts) => new SoftAuthenticator({ rpId: RP_ID, origin: ORIGIN, ...opts });

  // Users: even index synced (counter 0), odd index device-bound.
  const users = [];
  for (let i = 0; i < USERS; i++) {
    const c = client();
    const name = `bench_${runNo}_${i}`;
    await c.signUpAndSignIn(name);
    const a = auth(i % 2 === 0 ? { synced: true } : { counter: 1 });
    const res = await c.registerPasskey(a);
    if (res.status !== 200) throw new Error(`setup registration failed: ${res.status}`);
    const { rows } = await db.query('SELECT User_ID AS id FROM MPUser WHERE Username = $1', [name]);
    users.push({ client: c, auth: a, id: rows[0].id });
  }
  const other = (u) => users[(users.indexOf(u) + 1) % users.length];

  // ── Legitimate sign-ins ──
  const legit = [];
  for (let i = 0; i < N; i++) {
    const u = users[i % users.length];
    const c = client();
    const started = performance.now();
    const res = await c.passkeySignIn(u.auth);
    legit.push({ ip: c.ip, status: res.status, verifyMs: res.ms, ceremonyMs: performance.now() - started });
  }

  // ── Attacks ── each returns true if the server ACCEPTED it (a false accept).
  const ok = (r) => r.status === 200;
  const attacks = {
    replay: async (u, i) => {
      const victim = client();
      const opts = (await victim.post('/auth/passkey/login/options')).json;
      const oldCookie = victim.cookie;
      const captured = u.auth.signIn(opts);
      await victim.post('/auth/passkey/login/verify', { response: captured }); // the legitimate use
      const a = client();
      if (i % 2) a.cookie = oldCookie; else await a.post('/auth/passkey/login/options');
      return ok(await a.post('/auth/passkey/login/verify', { response: captured }));
    },
    expired_challenge: async (u) => {
      const c = client();
      const opts = (await c.post('/auth/passkey/login/options')).json;
      await db.query("UPDATE Passkey_Challenges SET Expires_At = NOW() - INTERVAL '1 second' WHERE Challenge = $1", [opts.challenge]);
      return ok(await c.post('/auth/passkey/login/verify', { response: u.auth.signIn(opts) }));
    },
    reused_challenge: async (u, i) => {
      const c = client();
      const opts = (await c.post('/auth/passkey/login/options')).json;
      if (i % 2) { // concurrent: the same assertion twice at once; accepted if both succeed
        const response = u.auth.signIn(opts);
        const rs = await Promise.all([1, 2].map(() => c.post('/auth/passkey/login/verify', { response })));
        return rs.every(ok);
      }
      await c.post('/auth/passkey/login/verify', { response: u.auth.signIn(opts, { tamperSignature: true }) });
      return ok(await c.post('/auth/passkey/login/verify', { response: u.auth.signIn(opts) }));
    },
    phishing_origin: async (u) => ok(await client().passkeySignIn(u.auth, { origin: 'https://metap1ay.test' })),
    wrong_rp_id: async (u) => ok(await client().passkeySignIn(u.auth, { rpId: 'evil.example' })),
    tampered: async (u, i) => ok(await client().passkeySignIn(u.auth, i % 2 ? { tamperClientData: true } : { tamperSignature: true })),
    cloned_counter: async (u, i) => {
      // Device-bound users only: a synced passkey's counter is always 0.
      const deviceBound = users.filter((_, j) => j % 2 === 1);
      const d = deviceBound[i % deviceBound.length];
      const { rows } = await db.query('SELECT Sign_Count AS c FROM Passkeys WHERE Credential_ID = $1', [d.auth.id]);
      const stored = Number(rows[0].c);
      return ok(await client().passkeySignIn(d.auth, { counter: i % 2 ? stored : Math.max(0, stored - 1) }));
    },
    cross_user_management: async (u, i) => {
      const victim = other(u);
      if (i % 2) {
        const list = await u.client.get('/auth/passkey');
        return list.json.some((p) => p.id === victim.auth.id);
      }
      const del = await u.client.del(`/auth/passkey/${encodeURIComponent(victim.auth.id)}`);
      const { rows } = await db.query('SELECT 1 FROM Passkeys WHERE Credential_ID = $1', [victim.auth.id]);
      return ok(del) || rows.length === 0;
    },
    registration: async (u, i) => {
      const kind = i % 3;
      if (kind === 0) { // not signed in
        const fake = { challenge: crypto.randomBytes(32).toString('base64url'), user: { id: 'eA' } };
        return ok(await client().post('/auth/passkey/register/verify', { response: auth().register(fake) }));
      }
      if (kind === 1) { // response for a different challenge
        return ok(await u.client.registerPasskey(auth(), { challenge: crypto.randomBytes(32).toString('base64url') }));
      }
      // duplicate credential ID: claim another user's credential with a new key
      const victim = other(u);
      const before = await db.query('SELECT Public_Key AS k, User_ID AS u FROM Passkeys WHERE Credential_ID = $1', [victim.auth.id]);
      const res = await u.client.registerPasskey(auth(), { credentialId: Buffer.from(victim.auth.id, 'base64url') });
      const after = await db.query('SELECT Public_Key AS k, User_ID AS u FROM Passkeys WHERE Credential_ID = $1', [victim.auth.id]);
      return ok(res) || after.rows[0].u !== before.rows[0].u || !after.rows[0].k.equals(before.rows[0].k);
    },
    missing_user_presence: async (u) => ok(await client().passkeySignIn(u.auth, { up: false }))
  };
  // Warm the server's Postgres pool (concurrent /healthz calls open several
  // connections). Otherwise the concurrent reused-challenge attack isn't
  // really concurrent: the second request waits for a new DB connection.
  await Promise.all([1, 2, 3, 4].map(() => fetch(`${server.base}/healthz`).then((r) => r.text())));
  const types = Object.keys(attacks);
  const attackResults = Object.fromEntries(types.map((t) => [t, { attempts: 0, accepted: 0 }]));
  for (let i = 0; i < M; i++) {
    const type = types[i % types.length];
    const u = users[Math.floor(i / types.length) % users.length];
    const accepted = await attacks[type](u, Math.floor(i / types.length));
    attackResults[type].attempts += 1;
    if (accepted) attackResults[type].accepted += 1;
  }

  // Server-side timings for the legitimate sign-ins, from the audit log.
  const byIp = new Map(server.audit().filter((a) => a.event === 'signin_success').map((a) => [a.ip, a]));
  const audited = legit.map((l) => byIp.get(l.ip)).filter(Boolean);
  await server.stop();

  // ── Rate limiter, default limits ──
  const limited = await startServer({ env: { GOOGLE_CALLBACK_URL: `${ORIGIN}/auth/google/callback` } });
  const probe = new Client(limited.base, { ip: '203.0.113.7' });
  const statuses = [];
  let retryAfter = null;
  for (let i = 0; i < DEFAULT_LIMIT + 5; i++) {
    const r = await probe.post('/auth/passkey/login/options');
    statuses.push(r.status);
    if (r.status === 429 && retryAfter === null) retryAfter = Number(r.headers.get('retry-after'));
  }
  const otherIp = (await new Client(limited.base, { ip: '203.0.113.8' }).post('/auth/passkey/login/options')).status;
  await limited.stop();
  await db.end();

  const falseRejects = legit.filter((l) => l.status !== 200).length;
  const falseAccepts = Object.values(attackResults).reduce((s, a) => s + a.accepted, 0);
  return {
    run: runNo,
    legit: { attempts: N, false_rejects: falseRejects, false_reject_rate: falseRejects / N, audit_lines_matched: audited.length },
    attacks: { attempts: M, false_accepts: falseAccepts, false_accept_rate: falseAccepts / M, by_type: attackResults },
    server_ms: {
      duration_ms: roundAll(summary(audited.map((a) => a.duration_ms))),
      verify_ms: roundAll(summary(audited.map((a) => a.verify_ms)))
    },
    client_ms: {
      verify_request: roundAll(summary(legit.map((l) => l.verifyMs))),
      full_ceremony: roundAll(summary(legit.map((l) => l.ceremonyMs)))
    },
    rate_limit: {
      limit: DEFAULT_LIMIT,
      window_s: 300,
      first_429_at_request: statuses.indexOf(429) + 1,
      all_after_limit_429: statuses.slice(DEFAULT_LIMIT).every((s) => s === 429),
      retry_after_s: retryAfter,
      other_ip_status: otherIp
    }
  };
}

function markdown(meta, runs) {
  const row = (label, f) => `| ${label} | ${runs.map(f).join(' | ')} |`;
  const head = `| | ${runs.map((r) => `Run ${r.run}`).join(' | ')} |\n|---|${runs.map(() => '---').join('|')}|`;
  const ms = (s) => `${s.p50} / ${s.p95} / ${s.p99} / ${s.max}`;
  return `# Passkey benchmark results

**Local machine, synthetic authenticator, not real users.** The real app
(\`node bin/www\`) and a local Postgres on one machine; the software
authenticator in \`test/helpers/soft-authenticator.js\` stands in for
devices. Requests are sequential (one at a time), so these are latency
numbers for an idle server, not throughput or production numbers. Production
adds the network, Render's proxy and Neon (a remote database that also
suspends when idle).

- Command: \`${meta.command}\`
- Commit: \`${meta.commit}\`${meta.dirty.length ? ` (uncommitted changes in: ${meta.dirty.join(', ')})` : ''}
- Date: ${meta.date}
- Node ${meta.node}, ${meta.postgres}
- Machine: ${meta.machine}
- N = ${meta.legit} legitimate sign-ins, M = ${meta.attacks} attack attempts (${meta.attacks / 10} per type), ${meta.users} users, per run

## Correctness

${head}
${row('False accepts (attacks accepted)', (r) => `${r.attacks.false_accepts} / ${r.attacks.attempts} (${(r.attacks.false_accept_rate * 100).toFixed(2)}%)`)}
${row('False rejects (legitimate refused)', (r) => `${r.legit.false_rejects} / ${r.legit.attempts} (${(r.legit.false_reject_rate * 100).toFixed(2)}%)`)}

Attack types (attempts per run, accepted in each run):

| Attack | ${runs.map((r) => `Run ${r.run}`).join(' | ')} |
|---|${runs.map(() => '---').join('|')}|
${Object.keys(runs[0].attacks.by_type).map((t) => `| ${t} | ${runs.map((r) => `${r.attacks.by_type[t].accepted} / ${r.attacks.by_type[t].attempts}`).join(' | ')} |`).join('\n')}

## Latency (ms): p50 / p95 / p99 / max

${head}
${row('Server: whole verify handler (audit duration_ms)', (r) => ms(r.server_ms.duration_ms))}
${row('Server: signature check only (audit verify_ms)', (r) => ms(r.server_ms.verify_ms))}
${row('Client: verify request round trip', (r) => ms(r.client_ms.verify_request))}
${row('Client: full ceremony (options + verify)', (r) => ms(r.client_ms.full_ceremony))}

Percentiles are nearest-rank over the ${meta.legit} legitimate sign-ins of each
run (no interpolation; each value was observed). Server numbers come from
the audit log lines matched to those requests.

## Rate limiter (default settings, tested separately)

${head}
${row('First 429 at request #', (r) => r.rate_limit.first_429_at_request)}
${row('Every request after the limit got 429', (r) => r.rate_limit.all_after_limit_429)}
${row('Retry-After on first 429 (s)', (r) => r.rate_limit.retry_after_s)}
${row('Another IP at the same time', (r) => r.rate_limit.other_ip_status)}

The main runs set PASSKEY_LOGIN_RATE_LIMIT very high so the limiter doesn't
distort latency; the limiter itself is probed here from one IP with the
default limit of ${DEFAULT_LIMIT} per 5 minutes.
`;
}

(async () => {
  try {
    const runs = [];
    for (let r = 1; r <= RUNS; r++) {
      process.stdout.write(`run ${r}/${RUNS}... `);
      const result = await oneRun(r);
      runs.push(result);
      console.log(`false accepts ${result.attacks.false_accepts}/${M}, false rejects ${result.legit.false_rejects}/${N}, server p50 ${result.server_ms.duration_ms.p50} ms`);
    }
    const e = localDbEnv();
    const pg = new PgClient({ host: e.PGHOST, port: Number(e.PGPORT), user: e.PGUSER, password: e.PGPASSWORD, database: 'postgres' });
    await pg.connect();
    const postgres = (await pg.query('SHOW server_version')).rows[0].server_version;
    await pg.end();
    const git = (cmd) => execSync(`git ${cmd}`, { cwd: root, encoding: 'utf8' }).trim();
    const cpu = os.cpus();
    const meta = {
      label: 'local machine, synthetic authenticator, not real users',
      command: `node scripts/passkey-benchmark.js ${process.argv.slice(2).join(' ')}`.trim(),
      commit: git('rev-parse HEAD'),
      dirty: execSync('git status --porcelain --untracked-files=no', { cwd: root, encoding: 'utf8' })
        .split('\n').filter(Boolean).map((l) => l.slice(3)),
      date: new Date().toISOString(),
      node: process.version,
      postgres: `PostgreSQL ${postgres} (local)`,
      machine: `${cpu[0].model}, ${cpu.length} cores, ${Math.round(os.totalmem() / 2 ** 30)} GB RAM, ${os.type()} ${os.release()} ${os.arch()}`,
      legit: N,
      attacks: M,
      users: USERS,
      runs: RUNS
    };
    const outDir = path.join(root, 'docs', 'passkeys');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'results.json'), `${JSON.stringify({ meta, runs }, null, 2)}\n`);
    fs.writeFileSync(path.join(outDir, 'results.md'), markdown(meta, runs));
    console.log('wrote docs/passkeys/results.json and results.md');
    process.exit(0);
  } catch (err) {
    console.error('benchmark failed:', err.stack);
    process.exit(1);
  }
})();
