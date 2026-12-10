// Proves the two production guards:
// 1. db.js refuses to start without SSL (PGSSLMODE=disable) against Neon or
//    with NODE_ENV=production, before it creates a pool or opens a connection.
// 2. test/helpers/guard.js refuses to run tests/benchmarks against Neon or
//    with NODE_ENV=production.
// The Neon host below is made up; with the guard working nothing connects.
// Run: node test/guards.check.js
const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const run = (code, env) => spawnSync(process.execPath, ['-e', code], {
  cwd: root,
  env: { PATH: process.env.PATH, PGUSER: 'u', PGPASSWORD: 'p', PGDATABASE: 'd', ...env },
  encoding: 'utf8',
  timeout: 15000
});

const NEON = 'ep-guard-check.us-east-2.aws.neon.tech';

let r = run("require('./db')", { PGHOST: NEON, PGSSLMODE: 'disable' });
assert.strictEqual(r.status, 1, 'db.js must exit 1 for Neon without SSL');
assert.match(r.stderr, /Refusing to start: PGSSLMODE=disable/);
assert.doesNotMatch(r.stdout + r.stderr, /Connected to Postgres|Connection test failed/, 'must stop before connecting');

r = run("require('./db')", { PGHOST: 'localhost', PGSSLMODE: 'disable', NODE_ENV: 'production' });
assert.strictEqual(r.status, 1, 'db.js must exit 1 for NODE_ENV=production without SSL');
assert.match(r.stderr, /Refusing to start: PGSSLMODE=disable/);

r = run("require('./test/helpers/guard').localDbEnv()", { PGHOST: NEON });
assert.strictEqual(r.status, 1, 'test guard must refuse Neon');
assert.match(r.stderr, /\[guard\] Refusing to run: PGHOST is a Neon host/);

r = run("require('./test/helpers/guard').localDbEnv()", { PGHOST: 'localhost', NODE_ENV: 'production' });
assert.strictEqual(r.status, 1, 'test guard must refuse NODE_ENV=production');
assert.match(r.stderr, /NODE_ENV is "production"/);

r = run("require('./test/helpers/guard').localDbEnv()", { PGHOST: 'localhost' });
assert.strictEqual(r.status, 0, 'a local database must be allowed');

console.log('guard checks passed');
