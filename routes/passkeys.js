// Passkeys (WebAuthn): register a passkey while signed in, then sign in with
// it instead of a password.
//
// The server never stores a secret here. Each passkey is a key pair made on
// the user's device; we keep only the public key, and sign-in means the
// device signs a one-time challenge that we check against it. A database
// leak therefore gives an attacker nothing they can sign in with, and a
// phishing site can't use a passkey because the browser binds it to this
// site's domain.

const express = require('express');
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
function saveChallenge(req, key, challenge) {
  req.session[key] = { challenge, at: Date.now() };
}
function takeChallenge(req, key) {
  const saved = req.session[key];
  delete req.session[key];
  if (!saved || Date.now() - saved.at > CHALLENGE_TTL_MS) return null;
  return saved.challenge;
}

const splitTransports = (s) => (s ? s.split(',').filter(Boolean) : undefined);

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
    saveChallenge(req, 'passkeyReg', options.challenge);
    return res.json(options);
  } catch (err) {
    console.error('[passkeys] register/options failed:', err.message);
    return res.status(500).json({ error: 'Could not start passkey setup.' });
  }
});

router.post('/register/verify', requireUser, async (req, res) => {
  const userId = currentUserId(req);
  const expectedChallenge = takeChallenge(req, 'passkeyReg');
  if (!expectedChallenge) {
    return res.status(400).json({ error: 'Passkey setup expired. Try again.' });
  }
  const { response } = req.body || {};
  if (!response || typeof response !== 'object') {
    return res.status(400).json({ error: 'Missing passkey response.' });
  }

  const { origin, rpID } = relyingParty();
  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedChallenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: false
    });
  } catch (err) {
    return res.status(400).json({ error: `Passkey not accepted: ${err.message}` });
  }
  if (!verification.verified || !verification.registrationInfo) {
    return res.status(400).json({ error: 'Passkey not accepted.' });
  }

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
    if (err.code === '23505') {
      return res.status(409).json({ error: 'That passkey is already registered.' });
    }
    console.error('[passkeys] register/verify insert failed:', err.message);
    return res.status(500).json({ error: 'Could not save the passkey.' });
  }
  return res.json({ message: 'Passkey added.', name });
});

// ── Sign-in (signed out) ────────────────────────────────────────────────

router.post('/login/options', async (req, res) => {
  try {
    const { rpID } = relyingParty();
    // No allowCredentials: the browser offers whichever MetaPlay passkeys
    // the device has, so the user doesn't type a username first.
    const options = await generateAuthenticationOptions({ rpID, userVerification: 'preferred' });
    saveChallenge(req, 'passkeyAuth', options.challenge);
    return res.json(options);
  } catch (err) {
    console.error('[passkeys] login/options failed:', err.message);
    return res.status(500).json({ error: 'Could not start passkey sign-in.' });
  }
});

router.post('/login/verify', async (req, res) => {
  const expectedChallenge = takeChallenge(req, 'passkeyAuth');
  if (!expectedChallenge) {
    return res.status(400).json({ error: 'Passkey sign-in expired. Try again.' });
  }
  const { response } = req.body || {};
  if (!response || typeof response.id !== 'string') {
    return res.status(400).json({ error: 'Missing passkey response.' });
  }

  let row;
  try {
    await ensureTable();
    const { rows } = await pool.query(
      `SELECT p.Credential_ID AS "id", p.Public_Key AS "publicKey", p.Sign_Count AS "counter",
              p.Transports AS "transports", u.User_ID AS "userId", u.Username AS "username",
              u.Role AS "role"
       FROM Passkeys p JOIN MPUser u ON u.User_ID = p.User_ID
       WHERE p.Credential_ID = $1`,
      [response.id]
    );
    [row] = rows;
  } catch (err) {
    console.error('[passkeys] login/verify lookup failed:', err.message);
    return res.status(500).json({ error: 'Passkey sign-in failed.' });
  }
  if (!row) {
    return res.status(401).json({ error: 'This passkey isn’t registered with MetaPlay.' });
  }

  const { origin, rpID } = relyingParty();
  let verification;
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
    // Includes a signature counter that went backwards, a sign of a cloned
    // authenticator.
    console.error('[passkeys] login/verify rejected:', err.message);
    return res.status(401).json({ error: 'Passkey sign-in failed.' });
  }
  if (!verification.verified) {
    return res.status(401).json({ error: 'Passkey sign-in failed.' });
  }

  try {
    await pool.query(
      'UPDATE Passkeys SET Sign_Count = $1, Last_Used_At = NOW() WHERE Credential_ID = $2',
      [verification.authenticationInfo.newCounter, row.id]
    );
  } catch (err) {
    console.error('[passkeys] counter update failed:', err.message);
  }

  // Same session setup as password sign-in (routes/login.js), including a
  // new session ID to prevent session fixation.
  return req.session.regenerate((err) => {
    if (err) {
      console.error('[passkeys] session regenerate failed:', err.message);
      return res.status(500).json({ error: 'Passkey sign-in failed.' });
    }
    req.session.username = row.username;
    req.session.userId = row.userId;
    req.session.isAdmin = row.role === 'admin';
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
    console.error('[passkeys] list failed:', err.message);
    return res.status(500).json({ error: 'Could not load passkeys.' });
  }
});

router.delete('/:id', requireUser, async (req, res) => {
  try {
    await ensureTable();
    // Scoped to the signed-in user, so nobody can delete someone else's.
    const { rowCount } = await pool.query(
      'DELETE FROM Passkeys WHERE Credential_ID = $1 AND User_ID = $2',
      [req.params.id, currentUserId(req)]
    );
    if (!rowCount) return res.status(404).json({ error: 'Passkey not found.' });
    return res.json({ message: 'Passkey removed.' });
  } catch (err) {
    console.error('[passkeys] delete failed:', err.message);
    return res.status(500).json({ error: 'Could not remove the passkey.' });
  }
});

module.exports = router;
