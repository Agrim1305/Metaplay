// Passkeys (WebAuthn): register a passkey while signed in, then sign in with
// it instead of a password.
//
// The server never stores a secret here. Each passkey is a key pair made on
// the user's device; we keep only the public key, and sign-in means the
// device signs a one-time challenge that we check against it. A database
// leak therefore gives an attacker nothing they can sign in with, and a
// phishing site can't use a passkey because the browser binds it to this
// site's domain.

const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse
} = require('@simplewebauthn/server');
const pool = require('../db');

const router = express.Router();

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_PASSKEYS_PER_USER = 10;

// The "relying party" is the site a passkey is bound to. In production it
// comes from GOOGLE_CALLBACK_URL, which Render already has, so no new
// setting is needed; WEBAUTHN_ORIGIN / WEBAUTHN_RP_ID override it.
function relyingParty() {
  const base = process.env.GOOGLE_CALLBACK_URL || 'http://localhost:3000';
  const origin = process.env.WEBAUTHN_ORIGIN || new URL(base).origin;
  const rpID = process.env.WEBAUTHN_RP_ID || new URL(origin).hostname;
  return { origin, rpID, rpName: 'MetaPlay' };
}

// Created on first use, like the session table, so a deploy can't fail on a
// forgotten migration. Schema.sql has the same definition.
let tableReady;
function ensureTable() {
  if (!tableReady) {
    tableReady = pool.query(`
      CREATE TABLE IF NOT EXISTS Passkeys (
        Credential_ID TEXT PRIMARY KEY,
        User_ID INT NOT NULL REFERENCES MPUser(User_ID) ON DELETE CASCADE,
        Public_Key BYTEA NOT NULL,
        Sign_Count BIGINT NOT NULL DEFAULT 0,
        Transports TEXT,
        Device_Type TEXT,
        Backed_Up BOOLEAN NOT NULL DEFAULT FALSE,
        Name TEXT NOT NULL DEFAULT 'Passkey',
        Created_At TIMESTAMP NOT NULL DEFAULT NOW(),
        Last_Used_At TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS IDX_Passkeys_User ON Passkeys (User_ID);
      CREATE TABLE IF NOT EXISTS Passkey_Challenges (
        Challenge TEXT PRIMARY KEY,
        Purpose TEXT NOT NULL CHECK (Purpose IN ('register', 'login')),
        Expires_At TIMESTAMPTZ NOT NULL
      );
    `).catch((err) => {
      tableReady = undefined; // retry on the next request
      throw err;
    });
  }
  return tableReady;
}

const currentUserId = (req) => (req.user && req.user.User_ID) || req.session.userId;

function requireUser(req, res, next) {
  if (!currentUserId(req)) return res.status(401).json({ error: 'Sign in first.' });
  return next();
}

// Challenges are single use and expire, so a captured response can't be
// replayed later.
//
// The session remembers which challenge this browser was given; the
// Passkey_Challenges table decides whether it can still be used. Keeping the
// "used" state in the session alone was not enough: two requests on the same
// session load it at the same time, both see the challenge, and both sign
// in (docs/passkeys/decisions-log.md, entry 1). A single DELETE ... RETURNING
// lets Postgres guarantee at most one request gets the row.
const sessionKey = (purpose) => (purpose === 'register' ? 'passkeyReg' : 'passkeyAuth');

async function saveChallenge(req, purpose, challenge) {
  await ensureTable();
  // Also clears expired challenges nobody came back for, so the table stays
  // small without a timer (a timer would keep Neon awake).
  await pool.query(
    `WITH expired AS (DELETE FROM Passkey_Challenges WHERE Expires_At < NOW())
     INSERT INTO Passkey_Challenges (Challenge, Purpose, Expires_At)
     VALUES ($1, $2, NOW() + $3 * INTERVAL '1 millisecond')`,
    [challenge, purpose, CHALLENGE_TTL_MS]
  );
  req.session[sessionKey(purpose)] = challenge;
}

// Returns { challenge } if it can be used, otherwise { reason }.
async function takeChallenge(req, purpose) {
  const challenge = req.session[sessionKey(purpose)];
  delete req.session[sessionKey(purpose)];
  if (typeof challenge !== 'string') return { reason: 'no_challenge' };
  await ensureTable();
  const { rows } = await pool.query(
    `DELETE FROM Passkey_Challenges WHERE Challenge = $1 AND Purpose = $2
     RETURNING Expires_At > NOW() AS "fresh"`,
    [challenge, purpose]
  );
  if (!rows.length) return { reason: 'challenge_not_found' }; // already used
  if (!rows[0].fresh) return { reason: 'challenge_expired' };
  return { challenge };
}

const splitTransports = (s) => (s ? s.split(',').filter(Boolean) : undefined);

// ── Audit log ───────────────────────────────────────────────────────────
// One JSON line per passkey event on stdout, which Render keeps. Never
// logs challenges, signatures, public keys, session IDs or cookies; the
// credential ID is reduced to a SHA-256 prefix. duration_ms covers the whole
// server-side check (challenge, database, signature); verify_ms is the
// library's verification call alone.
const nsToMs = (ns) => Math.round(Number(ns) / 1000) / 1000;
function audit(req, {
  event, reason = null, userId = null, credentialId = null, started, verifyNs = null
}) {
  console.log(JSON.stringify({
    log: 'passkey_audit',
    ts: new Date().toISOString(),
    event,
    result: reason ? 'failure' : 'success',
    reason,
    user_id: userId,
    credential: credentialId
      ? crypto.createHash('sha256').update(credentialId).digest('hex').slice(0, 16)
      : null,
    ip: req.ip,
    duration_ms: nsToMs(process.hrtime.bigint() - started),
    verify_ms: verifyNs === null ? null : nsToMs(verifyNs)
  }));
}

// The library throws plain Errors whose messages include the challenge and
// origin values, so they are mapped to a fixed reason code and never sent
// to the client or logged. test/passkeys.attacks.check.js pins each one.
function reasonFor(err) {
  const m = (err && err.message) || '';
  if (/response challenge/.test(m)) return 'challenge_mismatch';
  if (/response origin/.test(m)) return 'origin_mismatch';
  if (/RP ID hash/.test(m)) return 'rp_id_mismatch';
  if (/response type/.test(m)) return 'wrong_ceremony_type';
  if (/User not present|User presence was required/.test(m)) return 'user_not_present';
  if (/could not be verified/.test(m)) return 'user_not_verified';
  if (/counter value/.test(m)) return 'counter_regression';
  return 'invalid_response';
}

// ── Rate limits ─────────────────────────────────────────────────────────
// Sign-in is open to anyone, and every login/options call creates a session
// row and a challenge in Postgres, so both sign-in routes are limited per
// client IP. req.ip depends on TRUST_PROXY_HOPS in app.js, which must match
// the number of proxies in front of the app, or every user shares one key
// (too low) or clients can spoof theirs (too high). The default store is in
// memory: fine for one instance, but each of several instances counts
// separately, so N instances allow N times the limit (docs/scale, E4).
// RATE_LIMIT_STORE=redis (opt-in) shares one count across instances.
// PASSKEY_LOGIN_RATE_LIMIT raises the limit for the benchmark only.
// Reasoning: docs/passkeys/decisions-log.md.
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_LIMIT = Number(process.env.PASSKEY_LOGIN_RATE_LIMIT) || 20;
const { rateLimitStore } = require('../config');
const sharedStore = (name) => {
  if (rateLimitStore !== 'redis') return {};
  const { RedisStore } = require('rate-limit-redis');
  const { command } = require('../utils/redis');
  return { store: new RedisStore({ prefix: `rl:${name}:`, sendCommand: (...args) => command(args) }) };
};
const loginLimiter = (name) => rateLimit({
  ...sharedStore(name),
  windowMs: LOGIN_WINDOW_MS,
  limit: LOGIN_LIMIT,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (req, res, next, options) => {
    audit(req, { event: 'signin_failure', reason: 'rate_limited', started: process.hrtime.bigint() });
    res.status(options.statusCode).json({ error: 'Too many sign-in attempts. Try again later.' });
  }
});
const optionsLimiter = loginLimiter('options');
const verifyLimiter = loginLimiter('verify');

// ── Registration (signed in) ────────────────────────────────────────────

router.post('/register/options', requireUser, async (req, res) => {
  const userId = currentUserId(req);
  try {
    await ensureTable();
    const { rows: users } = await pool.query(
      'SELECT Username AS "Username" FROM MPUser WHERE User_ID = $1',
      [userId]
    );
    if (!users.length) return res.status(401).json({ error: 'Sign in first.' });

    const { rows: existing } = await pool.query(
      'SELECT Credential_ID AS "id", Transports AS "transports" FROM Passkeys WHERE User_ID = $1',
      [userId]
    );
    if (existing.length >= MAX_PASSKEYS_PER_USER) {
      return res.status(400).json({ error: `You can have up to ${MAX_PASSKEYS_PER_USER} passkeys.` });
    }

    const { rpID, rpName } = relyingParty();
    const options = await generateRegistrationOptions({
      rpName,
      rpID,
      userName: users[0].Username,
      userID: new TextEncoder().encode(String(userId)),
      attestationType: 'none',
      // Stops the same device registering twice.
      excludeCredentials: existing.map((c) => ({ id: c.id, transports: splitTransports(c.transports) })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' }
    });
    await saveChallenge(req, 'register', options.challenge);
    return res.json(options);
  } catch (err) {
    console.error('[passkeys] register/options failed:', err.code || err.message);
    return res.status(500).json({ error: 'Could not start passkey setup.' });
  }
});

router.post('/register/verify', requireUser, async (req, res) => {
  const started = process.hrtime.bigint();
  const userId = currentUserId(req);
  const { response } = req.body || {};
  const credentialId = response && typeof response.id === 'string' ? response.id : null;
  const fail = (status, reason, error) => {
    audit(req, { event: 'register_failure', reason, userId, credentialId, started });
    return res.status(status).json({ error });
  };

  let taken;
  try {
    taken = await takeChallenge(req, 'register');
  } catch (err) {
    console.error('[passkeys] register/verify challenge lookup failed:', err.code || err.message);
    return fail(500, 'server_error', 'Could not save the passkey.');
  }
  if (taken.reason) return fail(400, taken.reason, 'Passkey setup expired. Try again.');
  const expectedChallenge = taken.challenge;
  if (!response || typeof response !== 'object') {
    return fail(400, 'malformed_response', 'Missing passkey response.');
  }

  const { origin, rpID } = relyingParty();
  let verification;
  const verifyStart = process.hrtime.bigint();
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedChallenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: false
    });
  } catch (err) {
    return fail(400, reasonFor(err), 'Passkey not accepted.');
  }
  if (!verification.verified || !verification.registrationInfo) {
    return fail(400, 'invalid_response', 'Passkey not accepted.');
  }
  const verifyNs = process.hrtime.bigint() - verifyStart;

  const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
  const rawName = typeof req.body.name === 'string' ? req.body.name.trim().slice(0, 50) : '';
  const name = rawName || (credentialBackedUp ? 'Synced passkey' : 'Passkey on this device');

  try {
    await ensureTable();
    await pool.query(
      `INSERT INTO Passkeys
         (Credential_ID, User_ID, Public_Key, Sign_Count, Transports, Device_Type, Backed_Up, Name)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        credential.id,
        userId,
        Buffer.from(credential.publicKey),
        credential.counter,
        (credential.transports || []).join(','),
        credentialDeviceType,
        credentialBackedUp,
        name
      ]
    );
  } catch (err) {
    // A credential ID that is already registered (to anyone). Browsers stop
    // the same device registering twice (excludeCredentials), so this only
    // happens with a crafted request; it gets the generic answer.
    if (err.code === '23505') return fail(400, 'duplicate_credential', 'Passkey not accepted.');
    console.error('[passkeys] register/verify insert failed:', err.code || err.message);
    return fail(500, 'server_error', 'Could not save the passkey.');
  }
  audit(req, {
    event: 'register_success', userId, credentialId: credential.id, started, verifyNs
  });
  return res.json({ message: 'Passkey added.', name });
});

// ── Sign-in (signed out) ────────────────────────────────────────────────

router.post('/login/options', optionsLimiter, async (req, res) => {
  try {
    const { rpID } = relyingParty();
    // No allowCredentials: the browser offers whichever MetaPlay passkeys
    // the device has, so the user doesn't type a username first.
    const options = await generateAuthenticationOptions({ rpID, userVerification: 'preferred' });
    await saveChallenge(req, 'login', options.challenge);
    return res.json(options);
  } catch (err) {
    console.error('[passkeys] login/options failed:', err.code || err.message);
    return res.status(500).json({ error: 'Could not start passkey sign-in.' });
  }
});

// Every verification failure gets the same status and message, so the
// response doesn't say whether a credential exists or which check failed.
// The specific reason goes to the audit log only.
const SIGNIN_FAILED = 'Passkey sign-in failed.';

router.post('/login/verify', verifyLimiter, async (req, res) => {
  const started = process.hrtime.bigint();
  const { response } = req.body || {};
  const credentialId = response && typeof response.id === 'string' ? response.id : null;
  let userId = null;
  const fail = (status, reason, error = SIGNIN_FAILED) => {
    audit(req, { event: 'signin_failure', reason, userId, credentialId, started });
    return res.status(status).json({ error });
  };

  let taken;
  try {
    taken = await takeChallenge(req, 'login');
  } catch (err) {
    console.error('[passkeys] login/verify challenge lookup failed:', err.code || err.message);
    return fail(500, 'server_error');
  }
  if (taken.reason) return fail(400, taken.reason, 'Passkey sign-in expired. Try again.');
  const expectedChallenge = taken.challenge;
  if (!credentialId) return fail(400, 'malformed_response', 'Missing passkey response.');

  let row;
  try {
    await ensureTable();
    const { rows } = await pool.query(
      `SELECT p.Credential_ID AS "id", p.Public_Key AS "publicKey", p.Sign_Count AS "counter",
              p.Transports AS "transports", u.User_ID AS "userId", u.Username AS "username",
              u.Role AS "role"
       FROM Passkeys p JOIN MPUser u ON u.User_ID = p.User_ID
       WHERE p.Credential_ID = $1`,
      [credentialId]
    );
    [row] = rows;
  } catch (err) {
    console.error('[passkeys] login/verify lookup failed:', err.code || err.message);
    return fail(500, 'server_error');
  }
  if (!row) return fail(401, 'unknown_credential');
  userId = row.userId;

  const { origin, rpID } = relyingParty();
  let verification;
  const verifyStart = process.hrtime.bigint();
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: false,
      credential: {
        id: row.id,
        publicKey: new Uint8Array(row.publicKey),
        counter: Number(row.counter),
        transports: splitTransports(row.transports)
      }
    });
  } catch (err) {
    // Includes a signature counter that didn't go up: a sign of a cloned
    // authenticator.
    return fail(401, reasonFor(err));
  }
  if (!verification.verified) return fail(401, 'bad_signature');
  const verifyNs = process.hrtime.bigint() - verifyStart;

  try {
    await pool.query(
      'UPDATE Passkeys SET Sign_Count = $1, Last_Used_At = NOW() WHERE Credential_ID = $2',
      [verification.authenticationInfo.newCounter, row.id]
    );
  } catch (err) {
    console.error('[passkeys] counter update failed:', err.code || err.message);
  }

  // Same session setup as password sign-in (routes/login.js), including a
  // new session ID to prevent session fixation.
  return req.session.regenerate((err) => {
    if (err) {
      console.error('[passkeys] session regenerate failed:', err.message);
      return fail(500, 'server_error');
    }
    req.session.username = row.username;
    req.session.userId = row.userId;
    req.session.isAdmin = row.role === 'admin';
    audit(req, {
      event: 'signin_success', userId: row.userId, credentialId: row.id, started, verifyNs
    });
    return res.json({ message: 'Signed in with passkey.', username: row.username });
  });
});

// ── Manage (signed in) ──────────────────────────────────────────────────

router.get('/', requireUser, async (req, res) => {
  try {
    await ensureTable();
    const { rows } = await pool.query(
      `SELECT Credential_ID AS "id", Name AS "name", Device_Type AS "deviceType",
              Backed_Up AS "backedUp", Created_At AS "createdAt", Last_Used_At AS "lastUsedAt"
       FROM Passkeys WHERE User_ID = $1 ORDER BY Created_At`,
      [currentUserId(req)]
    );
    return res.json(rows);
  } catch (err) {
    console.error('[passkeys] list failed:', err.code || err.message);
    return res.status(500).json({ error: 'Could not load passkeys.' });
  }
});

router.delete('/:id', requireUser, async (req, res) => {
  const started = process.hrtime.bigint();
  const userId = currentUserId(req);
  const credentialId = req.params.id;
  try {
    await ensureTable();
    // Scoped to the signed-in user, so nobody can delete someone else's.
    // Someone else's ID and a made-up one both get the same 404.
    const { rowCount } = await pool.query(
      'DELETE FROM Passkeys WHERE Credential_ID = $1 AND User_ID = $2',
      [credentialId, userId]
    );
    if (!rowCount) {
      audit(req, { event: 'delete', reason: 'not_found', userId, credentialId, started });
      return res.status(404).json({ error: 'Passkey not found.' });
    }
    audit(req, { event: 'delete', userId, credentialId, started });
    return res.json({ message: 'Passkey removed.' });
  } catch (err) {
    console.error('[passkeys] delete failed:', err.code || err.message);
    audit(req, { event: 'delete', reason: 'server_error', userId, credentialId, started });
    return res.status(500).json({ error: 'Could not remove the passkey.' });
  }
});

module.exports = router;
module.exports.ensureTable = ensureTable;
