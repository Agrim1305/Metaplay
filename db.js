require('dotenv').config();

const { Pool, types } = require('pg');

// TIMESTAMP columns hold UTC wall-clock time (the DB runs in GMT). Read them as
// UTC so "edited 2 days ago" is right on any machine, not just a UTC server.
types.setTypeParser(1114, (s) => new Date(`${s.replace(' ', 'T')}Z`));

const {
  PGHOST,
  PGUSER,
  PGPASSWORD,
  PGDATABASE,
  PGPORT
} = process.env;

if (!PGHOST || !PGUSER || !PGPASSWORD || !PGDATABASE) {
  console.error('[db] Missing required Postgres environment variables');
  console.error('[db] Need: PGHOST, PGUSER, PGPASSWORD, PGDATABASE');
  process.exit(1);
}

// Local and CI Postgres have no TLS, so they opt out with PGSSLMODE=disable.
// Production must never run without it: refuse to start if the opt-out is
// set against Neon or with NODE_ENV=production.
const sslDisabled = process.env.PGSSLMODE === 'disable';
if (sslDisabled && (PGHOST.includes('neon.tech') || process.env.NODE_ENV === 'production')) {
  console.error('[db] Refusing to start: PGSSLMODE=disable is only for a local or CI database, never Neon or production.');
  process.exit(1);
}

const pool = new Pool({
  host: PGHOST,
  user: PGUSER,
  password: PGPASSWORD,
  database: PGDATABASE,
  port: PGPORT ? Number(PGPORT) : 5432,
  ssl: sslDisabled ? false : { rejectUnauthorized: false },
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

(async () => {
  try {
    const client = await pool.connect();
    const { rows } = await client.query('SELECT current_database() as db, current_user as "user"');
    client.release();
    console.log(`[db] Connected to Postgres: ${rows[0].db} as ${rows[0].user}`);
  } catch (err) {
    console.error('[db] Connection test failed:', err.code || err.message);
    console.error('[db] host=%s user=%s db=%s', PGHOST, PGUSER, PGDATABASE);
    console.error(err);
    process.exit(1);
  }
})();

module.exports = pool;
