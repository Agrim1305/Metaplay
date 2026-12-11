// Fresh scale database: Schema.sql (including the session and passkey
// tables, so N instances starting at once don't race to create them), then
// --users load-test users, each with one passkey from scripts/scale/users.js.
// Refuses anything but the compose Postgres or localhost.
// Run (inside the compose network): node scripts/scale/seed.js --users 2000
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const { scaleUser } = require('./users');

const i = process.argv.indexOf('--users');
const USERS = i === -1 ? 2000 : Number(process.argv[i + 1]);

(async () => {
  const { PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE } = process.env;
  if (!['postgres', 'localhost', '127.0.0.1'].includes(PGHOST)) throw new Error(`seed refuses PGHOST=${PGHOST}`);
  const db = new Client({ host: PGHOST, port: Number(PGPORT || 5432), user: PGUSER, password: PGPASSWORD, database: PGDATABASE });
  await db.connect();
  await db.query(fs.readFileSync(path.join(__dirname, '..', '..', 'Schema.sql'), 'utf8'));
  const { rows } = await db.query(
    `INSERT INTO MPUser (Username, Email, Password, Bio, Role)
     SELECT 'scale_' || n, 'scale_' || n || '@metaplay.test', '', 'load test user', 'user'
     FROM generate_series(0, $1::int - 1) n
     RETURNING User_ID AS id, Username AS name`,
    [USERS]
  );
  const ids = new Map(rows.map((r) => [r.name, r.id]));
  const creds = [], users = [], keys = [];
  for (let n = 0; n < USERS; n++) {
    const a = scaleUser(n);
    creds.push(a.id);
    users.push(ids.get(`scale_${n}`));
    keys.push(a.coseKey());
  }
  await db.query(
    `INSERT INTO Passkeys (Credential_ID, User_ID, Public_Key, Sign_Count, Transports, Device_Type, Backed_Up, Name)
     SELECT c, u, k, 0, 'internal', 'multiDevice', TRUE, 'Load test'
     FROM unnest($1::text[], $2::int[], $3::bytea[]) AS t(c, u, k)`,
    [creds, users, keys]
  );
  await db.query('VACUUM ANALYZE');
  console.log(`[seed] ${USERS} users with passkeys in ${PGDATABASE}@${PGHOST}`);
  await db.end();
})().catch((err) => {
  console.error('[seed] failed:', err.message);
  process.exit(1);
});
