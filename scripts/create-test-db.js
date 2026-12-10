// Creates a throwaway local test database from Schema.sql, dropping it first
// if it exists. Refuses production (see test/helpers/guard.js) and refuses to
// drop any database whose name doesn't end in _test.
// Run: npm run db:test:create
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const { localDbEnv } = require('../test/helpers/guard');

async function createTestDb() {
  const env = localDbEnv();
  const name = env.PGDATABASE;
  if (!/^[a-z0-9_]+_test$/.test(name)) {
    console.error(`[db:test] Refusing to drop "${name}": test database names must end in _test.`);
    process.exit(1);
  }
  const connect = async (database) => {
    const c = new Client({
      host: env.PGHOST,
      port: Number(env.PGPORT),
      user: env.PGUSER,
      password: env.PGPASSWORD,
      database,
      ssl: env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false }
    });
    await c.connect();
    return c;
  };

  const admin = await connect('postgres');
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  const db = await connect(name);
  await db.query(fs.readFileSync(path.resolve(__dirname, '..', 'Schema.sql'), 'utf8'));
  await db.end();
  return env;
}

if (require.main === module) {
  createTestDb()
    .then((env) => console.log(`[db:test] Created ${env.PGDATABASE} on ${env.PGHOST}:${env.PGPORT} from Schema.sql`))
    .catch((err) => { console.error('[db:test] Failed:', err.message); process.exit(1); });
}

module.exports = { createTestDb };
