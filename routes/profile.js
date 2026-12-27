// Routes for managing user profiles

const express = require('express');
const bcrypt = require('bcrypt');
const pool = require('../db');
const { ensureAuth, getLoggedInUserId } = require('../utils/auth');
const { logError } = require('../utils/log-error');
const { inTransaction } = require('../utils/transaction');
const { deleteUserSessions, signedInRecently } = require('../utils/sessions');
const { failedPasswordLimiter } = require('../utils/rate-limit');
const { PASSWORD_LENGTH, validNewPassword } = require('../utils/password');

const router = express.Router();
const WRONG_PASSWORD = { error: 'Current password is wrong.' }; // not 401: the pages take that as signed out

// Apply ensureAuth to all /profile routes
router.use(ensureAuth);
router.get('/', (req, res) => res.redirect('/get-user'));

// Someone with a stolen session must not be able to guess the password here.
const currentPasswordLimiter = failedPasswordLimiter('profile-password', getLoggedInUserId, 403);

// Update the current user's Username, Password, and/or Bio. A field that is
// missing or null stays as it is; an empty bio clears it.
router.put('/', currentPasswordLimiter, async (req, res) => {
  const userId = getLoggedInUserId(req);
  if (!userId) {
    // Shouldn't happen because ensureAuth already ran
    return res.status(401).json({ error: 'Not logged in' });
  }

  // Extract fields from the request body
  let { username: newUsername, bio: newBio } = req.body;
  const { password: newPassword, currentPassword } = req.body;
  if ([newUsername, newBio, currentPassword].some((v) => v !== null && v !== undefined && typeof v !== 'string')) {
    return res.status(400).json({ error: 'Fields must be strings.' });
  }
  const hasBio = typeof newBio === 'string';

  // Trim if strings
  if (typeof newUsername === 'string') {
    newUsername = newUsername.trim();
  }
  if (hasBio) {
    newBio = newBio.trim();
  }

  // If no fields were provided, abort
  if (!newUsername && !newPassword && !hasBio) {
    return res.status(400).json({ error: 'Nothing to update' });
  }
  if (newPassword && !validNewPassword(newPassword)) return res.status(400).json({ error: PASSWORD_LENGTH });

  try {
    const fields = [];
    const values = [];
    let idx = 1;

    // If newUsername is provided, check uniqueness among other users
    if (newUsername) {
      // Make sure no one else (except this user) already has newUsername
      const { rows: existingRows } = await pool.query(
        'SELECT 1 FROM MPUser WHERE Username = $1 AND User_ID <> $2',
        [newUsername, userId]
      );
      if (existingRows.length > 0) {
        return res.status(409).json({ error: 'Username already taken.' });
      }
      fields.push(`Username = $${idx++}`);
      values.push(newUsername);
    }

    // A new password needs the current one. An account without one was made or
    // linked by Google, so there the proof is a fresh Google sign-in: a session
    // alone, which can be stolen, must not become a password.
    let currentHash;
    if (newPassword) {
      const { rows } = await pool.query('SELECT Password AS "hash" FROM MPUser WHERE User_ID = $1', [userId]);
      currentHash = rows.length ? rows[0].hash : '';
      if (currentHash) {
        if (!currentPassword) return res.status(400).json({ error: 'Enter your current password to change it.' });
        if (!await bcrypt.compare(currentPassword, currentHash)) return res.status(403).json(WRONG_PASSWORD);
      } else if (!signedInRecently(req, 'google')) {
        return res.status(403).json({ error: 'Sign in with Google again to set a password.', signInAgain: true });
      }
      const saltRounds = 10;
      const hashedPwd = await bcrypt.hash(newPassword, saltRounds);
      fields.push(`Password = $${idx++}`);
      values.push(hashedPwd);
    }

    if (hasBio) {
      fields.push(`Bio = $${idx++}`);
      values.push(newBio);
    }

    // Append userId for the WHERE clause
    values.push(userId);

    // Build the final SQL: UPDATE MPUser SET <field1 = $N>, <field2 = $N+1>, ... WHERE User_ID = $M
    let sql = `
      UPDATE MPUser
         SET ${fields.join(', ')}
       WHERE User_ID = $${idx++}
    `;
    // Only if the password is still the one checked above: a Google link may
    // have removed it since.
    if (newPassword) {
      sql += ` AND Password = $${idx}`;
      values.push(currentHash);
    }
    const updated = await inTransaction(async (client) => {
      const { rowCount } = await client.query(sql, values);
      // Whoever knew the old password may be signed in somewhere.
      if (rowCount && newPassword) await deleteUserSessions(client, userId, req.sessionID);
      return rowCount;
    });
    if (!updated && newPassword) return res.status(403).json(WRONG_PASSWORD);

    // The next request reads the user again and fills the session (app.js).
    delete req.session.userData;

    return res.json({ message: 'Profile updated successfully.' });
  } catch (err) {
    logError(req, err);
    return res.status(500).json({ error: 'Update failed.' });
  }
});

module.exports = router;
