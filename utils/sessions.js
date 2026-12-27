const { sessionStore } = require('../config');

// Signs a user out everywhere: deletes their sessions, except the one whose
// id is keepSid. Pass the client of the transaction that changes the account,
// so both happen or neither does. A session names its user in up to three
// places, depending on how they signed in.
// Postgres store only. With SESSION_STORE=redis this does nothing, and the
// user's other sessions last until they expire: Redis can't look a session up
// by user (docs/passkeys/decisions-log.md, entry 9).
// ponytail: reads every session row; add an index on the user id if the
// table gets big.
async function deleteUserSessions(client, userId, keepSid = '') {
  if (sessionStore === 'redis') return 0;
  const { rowCount } = await client.query(
    `DELETE FROM session
     WHERE sid <> $2 AND $1 IN (sess->>'userId', sess->'userData'->>'User_ID', sess->'passport'->>'user')`,
    [String(userId), keepSid]
  );
  return rowCount;
}

const RECENT_MS = 10 * 60 * 1000;

// Fills a new session after a sign-in. `how` is 'password', 'passkey' or 'google'.
function recordSignIn(req, user, how) {
  req.session.username = user.Username;
  req.session.userId = user.User_ID;
  req.session.isAdmin = user.Role === 'admin';
  req.session.signedInAt = Date.now();
  req.session.signedInWith = how;
}

// Whether this session began with a sign-in (of that kind, if given) in the
// last 10 minutes. False for sessions made before the time was stored.
function signedInRecently(req, how) {
  const { signedInAt, signedInWith } = req.session;
  return Date.now() - signedInAt < RECENT_MS && (!how || signedInWith === how);
}

module.exports = { deleteUserSessions, recordSignIn, signedInRecently };
