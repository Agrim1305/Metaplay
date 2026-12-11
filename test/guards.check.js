// Startup refusals and the production guards:
// 1. config.js refuses to start on each missing or invalid setting, with one
//    "[config] Refusing to start: ..." line per problem.
// 2. Production can't run without SSL: PGSSLMODE=disable is refused against
//    Neon or with NODE_ENV=production, even when db.js is loaded directly,
//    before any connection is opened. Test mode can't point at Neon at all.
// 3. .env is ignored when NODE_ENV=test and loaded otherwise.
// 4. test/helpers/guard.js refuses tests/benchmarks against Neon or with
//    NODE_ENV=production.
// Children run in an empty temp directory, so the developer's .env is never
// read. The Neon host below is made up; with the guards working nothing
// connects.
// Run: node test/guards.check.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const NEON = 'ep-guard-check.us-east-2.aws.neon.tech';
const VALID = {
  PATH: process.env.PATH,
  NODE_ENV: 'test',
  PGHOST: 'localhost',
  PGUSER: 'u',
  PGPASSWORD: 'p',
  PGDATABASE: 'd',
  SESSION_SECRET: 's',
  GOOGLE_CLIENT_ID: 'id',
  GOOGLE_CLIENT_SECRET: 'secret',
  GOOGLE_CALLBACK_URL: 'http://localhost:3000/auth/google/callback'
};

const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metaplay-guards-'));
const run = (code, env, cwd = emptyDir) => spawnSync(process.execPath, ['-e', code], {
  cwd, env, encoding: 'utf8', timeout: 15000
});
const requireConfig = `require(${JSON.stringify(path.join(root, 'config'))})`;
const requireDb = `require(${JSON.stringify(path.join(root, 'db'))})`;
const without = (name) => { const e = { ...VALID }; delete e[name]; return e; };

// Exactly one refusal line, the expected one, and exit code 1.
function refuses(r, message) {
  assert.strictEqual(r.status, 1, `expected exit 1 for: ${message}\n${r.stderr}`);
  assert.deepStrictEqual(r.stderr.trim().split('\n'), [`[config] Refusing to start: ${message}`]);
}

// A complete, valid configuration starts.
let r = run(requireConfig, VALID);
assert.strictEqual(r.status, 0, r.stderr);
assert.strictEqual(r.stderr, '');

// 1. Each required setting.
for (const name of ['PGHOST', 'PGUSER', 'PGPASSWORD', 'PGDATABASE', 'SESSION_SECRET',
  'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_CALLBACK_URL']) {
  refuses(run(requireConfig, without(name)), `${name} is not set.`);
}
refuses(run(requireConfig, { ...VALID, GOOGLE_CALLBACK_URL: 'metaplay.example/cb' }),
  'GOOGLE_CALLBACK_URL must be a full URL, got "metaplay.example/cb".');
refuses(run(requireConfig, { ...VALID, WEBAUTHN_ORIGIN: 'not a url' }), 'WEBAUTHN_ORIGIN must be a full URL, got "not a url".');
refuses(run(requireConfig, { ...VALID, RAWG_BASE_URL: 'rawg-mock:4000' }), 'RAWG_BASE_URL must be an http(s) URL, got "rawg-mock:4000".');
refuses(run(requireConfig, { ...VALID, PGPORT: 'abc' }), 'PGPORT must be a port number, got "abc".');
refuses(run(requireConfig, { ...VALID, TRUST_PROXY_HOPS: '0' }), 'TRUST_PROXY_HOPS must be a whole number from 1 to 5, got "0".');
refuses(run(requireConfig, { ...VALID, PASSKEY_LOGIN_RATE_LIMIT: '-5' }),
  'PASSKEY_LOGIN_RATE_LIMIT must be a positive whole number, got "-5".');
// Scale settings (docs/scale/README.md): opt-in, and checked like the rest.
refuses(run(requireConfig, { ...VALID, SESSION_STORE: 'memcached' }), 'SESSION_STORE must be one of postgres, redis, got "memcached".');
refuses(run(requireConfig, { ...VALID, RATE_LIMIT_STORE: 'redis' }),
  'REDIS_URL is required when SESSION_STORE, RATE_LIMIT_STORE or RAWG_CACHE_STORE is redis.');
refuses(run(requireConfig, { ...VALID, RAWG_CACHE_STORE: 'redis', REDIS_URL: 'localhost:6379' }), 'REDIS_URL must be a redis:// or rediss:// URL.');
refuses(run(requireConfig, { ...VALID, PG_POOL_MAX: '0' }), 'PG_POOL_MAX must be a whole number from 1 to 100, got "0".');
refuses(run(requireConfig, { ...VALID, ADMISSION_MAX_INFLIGHT: '-1' }), 'ADMISSION_MAX_INFLIGHT must be a whole number from 0 to 100000, got "-1".');
r = run(`console.log(JSON.stringify(${requireConfig}))`, VALID);
assert.deepStrictEqual(
  (({ sessionStore, rateLimitStore, rawgCacheStore, pgPoolMax, admissionMaxInflight }) => ({ sessionStore, rateLimitStore, rawgCacheStore, pgPoolMax, admissionMaxInflight }))(JSON.parse(r.stdout)),
  { sessionStore: 'postgres', rateLimitStore: 'memory', rawgCacheStore: 'memory', pgPoolMax: 10, admissionMaxInflight: 0 },
  'unset scale settings keep today\'s behaviour'
);
// Several problems are all reported, not just the first.
r = run(requireConfig, { ...without('SESSION_SECRET'), TRUST_PROXY_HOPS: 'x' });
assert.strictEqual(r.status, 1);
assert.strictEqual(r.stderr.trim().split('\n').length, 2);

// 2. Production never runs without SSL, even via db.js directly.
const SSL = 'PGSSLMODE=disable is only for a local or CI database, never Neon or production.';
r = run(requireDb, { ...VALID, NODE_ENV: '', PGHOST: NEON, PGSSLMODE: 'disable' });
refuses(r, SSL);
assert.doesNotMatch(r.stdout + r.stderr, /Connected to Postgres|Connection test failed/, 'must stop before connecting');
refuses(run(requireDb, { ...VALID, NODE_ENV: 'production', PGSSLMODE: 'disable' }), SSL);
refuses(run(requireDb, { ...VALID, PGHOST: NEON }), 'NODE_ENV=test must never use the Neon (production) database.');

// 3. .env is ignored in test mode and loaded otherwise. A decoy .env (fake
// values, in a temp directory) supplies the one missing setting.
const decoyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metaplay-dotenv-'));
fs.writeFileSync(path.join(decoyDir, '.env'), 'SESSION_SECRET=from-decoy-dotenv\n');
refuses(run(requireConfig, without('SESSION_SECRET'), decoyDir), 'SESSION_SECRET is not set.');
r = run(`${requireConfig}; console.log(process.env.SESSION_SECRET)`, { ...without('SESSION_SECRET'), NODE_ENV: '' }, decoyDir);
assert.strictEqual(r.status, 0, r.stderr);
assert.strictEqual(r.stdout.trim(), 'from-decoy-dotenv', 'outside tests, .env is loaded');

// 4. The test/benchmark guard.
const requireGuard = `require(${JSON.stringify(path.join(root, 'test', 'helpers', 'guard'))}).localDbEnv()`;
r = run(requireGuard, { PATH: process.env.PATH, PGHOST: NEON });
assert.strictEqual(r.status, 1, 'test guard must refuse Neon');
assert.match(r.stderr, /\[guard\] Refusing to run: PGHOST is a Neon host/);
r = run(requireGuard, { PATH: process.env.PATH, PGHOST: 'localhost', NODE_ENV: 'production' });
assert.strictEqual(r.status, 1, 'test guard must refuse NODE_ENV=production');
assert.match(r.stderr, /NODE_ENV is "production"/);
r = run(requireGuard, { PATH: process.env.PATH, PGHOST: 'localhost' });
assert.strictEqual(r.status, 0, 'a local database must be allowed');

fs.rmSync(emptyDir, { recursive: true });
fs.rmSync(decoyDir, { recursive: true });
console.log('guard and config checks passed');
