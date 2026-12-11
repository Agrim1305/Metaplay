// Startup configuration: loaded first (app.js line 1) and validated in one
// place, before auth, the database or anything else is required. Every
// missing or invalid value is reported, then the process exits, so a bad
// deploy fails at once with a clear reason instead of crashing somewhere
// later (or, worse, starting with a dangerous setting).
//
// .env is loaded only outside tests. The developer's .env points at
// production, and a test that silently picks values up from it passes
// locally and fails in CI (docs/passkeys/decisions-log.md, entry 5).
if (process.env.NODE_ENV !== 'test') require('dotenv').config();

const env = process.env;
const problems = [];

for (const name of ['PGHOST', 'PGUSER', 'PGPASSWORD', 'PGDATABASE', 'SESSION_SECRET',
  'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_CALLBACK_URL']) {
  if (!env[name]) problems.push(`${name} is not set.`);
}
if (env.PGPORT && !/^\d{1,5}$/.test(env.PGPORT)) problems.push(`PGPORT must be a port number, got "${env.PGPORT}".`);
if (env.GOOGLE_CALLBACK_URL && !URL.canParse(env.GOOGLE_CALLBACK_URL)) {
  problems.push(`GOOGLE_CALLBACK_URL must be a full URL, got "${env.GOOGLE_CALLBACK_URL}".`);
}
if (env.WEBAUTHN_ORIGIN && !URL.canParse(env.WEBAUTHN_ORIGIN)) {
  problems.push(`WEBAUTHN_ORIGIN must be a full URL, got "${env.WEBAUTHN_ORIGIN}".`);
}
// For load tests only (a local RAWG mock); unset = the real RAWG API.
if (env.RAWG_BASE_URL && !/^https?:\/\/[^/]/.test(env.RAWG_BASE_URL)) {
  problems.push(`RAWG_BASE_URL must be an http(s) URL, got "${env.RAWG_BASE_URL}".`);
}

// Production database guard. Local and CI Postgres have no TLS and opt out
// with PGSSLMODE=disable; production must never run without it. Test mode
// (which skips .env) must never point at the production database either.
const onNeon = (env.PGHOST || '').includes('neon.tech');
const sslDisabled = env.PGSSLMODE === 'disable';
if (sslDisabled && (onNeon || env.NODE_ENV === 'production')) {
  problems.push('PGSSLMODE=disable is only for a local or CI database, never Neon or production.');
}
if (env.NODE_ENV === 'test' && onNeon) problems.push('NODE_ENV=test must never use the Neon (production) database.');

// Proxies in front of the app; see app.js. Unset = 1, the original behaviour.
const rawHops = env.TRUST_PROXY_HOPS;
const trustProxyHops = rawHops === undefined || rawHops === '' ? 1 : Number(rawHops);
if (!Number.isInteger(trustProxyHops) || trustProxyHops < 1 || trustProxyHops > 5) {
  problems.push(`TRUST_PROXY_HOPS must be a whole number from 1 to 5, got "${rawHops}".`);
}

// Benchmark-only override of the passkey sign-in rate limit.
const rawLimit = env.PASSKEY_LOGIN_RATE_LIMIT;
if (rawLimit !== undefined && !/^[1-9]\d*$/.test(rawLimit)) {
  problems.push(`PASSKEY_LOGIN_RATE_LIMIT must be a positive whole number, got "${rawLimit}".`);
}

if (problems.length) {
  problems.forEach((p) => console.error(`[config] Refusing to start: ${p}`));
  process.exit(1);
}

module.exports = { trustProxyHops, sslDisabled };
