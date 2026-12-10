// Refuses to run tests or benchmarks against production.
//
// Production is Neon (PGHOST ends in neon.tech), and the repo's .env points
// there. Every script that touches a database calls this first, on the exact
// environment it is about to use, and stops with a reason if it looks like
// production.

function refuseProduction(env = process.env) {
  const problems = [];
  if ((env.PGHOST || '').includes('neon.tech')) {
    problems.push(`PGHOST is a Neon host (${env.PGHOST}), which is production`);
  }
  if (env.NODE_ENV === 'production') problems.push('NODE_ENV is "production"');
  if (problems.length) {
    console.error(`[guard] Refusing to run: ${problems.join('; ')}.`);
    console.error('[guard] Tests and benchmarks only run against a local throwaway Postgres. See README, "Running the tests".');
    process.exit(1);
  }
}

// Connection settings for the local test database. Every Postgres variable is
// set explicitly, so dotenv in the server can't fill a missing one in from
// .env (which points at production).
function localDbEnv() {
  const env = {
    PGHOST: process.env.PGHOST || 'localhost',
    PGPORT: process.env.PGPORT || '5432',
    PGUSER: process.env.PGUSER || process.env.USER || 'postgres',
    PGPASSWORD: process.env.PGPASSWORD || 'postgres',
    PGDATABASE: process.env.PGDATABASE || 'metaplay_test',
    PGSSLMODE: process.env.PGSSLMODE || 'disable'
  };
  refuseProduction({ ...process.env, ...env });
  return env;
}

module.exports = { refuseProduction, localDbEnv };
