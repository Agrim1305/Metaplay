// config.js loads and validates the PG* settings, including the rule that
// production never runs without SSL. Required here too so nothing can open
// the pool without those checks.
const { sslDisabled, pgPoolMax } = require('./config');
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

const pool = new Pool({
  host: PGHOST,
  user: PGUSER,
  password: PGPASSWORD,
  database: PGDATABASE,
  port: PGPORT ? Number(PGPORT) : 5432,
  // TLS with full verification: the certificate must chain to Node's default
  // CA store and match PGHOST, so an interceptor can't pose as the database.
  // Neon's certificate is publicly trusted, so no CA file is needed; a private
  // CA would go in NODE_EXTRA_CA_CERTS. test/db-tls.check.js proves refusal.
  ssl: !sslDisabled,
  // PG_POOL_MAX (default 10): connections per instance. Every instance's pool
  // counts against the database's connection limit (docs/scale/README.md).
  max: pgPoolMax,
  // A new connection to production costs about 680 ms, a query on an open one
  // about 95 ms, so keep idle ones for 4 minutes: under the 5 minutes after
  // which Neon suspends (docs/scale/decisions-log.md, section 21).
  idleTimeoutMillis: 240000,
  connectionTimeoutMillis: 10000
});

// A connection that drops (a database restart, for example) is an 'error'
// event, which ends the process if nobody listens. The pool only listens
// while a client is idle, so every client gets its own listener here, which
// also covers one checked out for a transaction (routes/social.js).
pool.on('connect', (client) => {
  client.on('error', (err) => console.error('[db] connection error:', err.code || err.message));
});
// The pool repeats an idle client's error, already logged above; without a
// listener that would end the process too.
pool.on('error', () => {});

// Startup check. bin/www starts listening only once this resolves, so an
// instance that can't reach the database never accepts a connection; on
// failure the process exits 1 without ever listening (test/startup.check.js).
pool.ready = (async () => {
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
