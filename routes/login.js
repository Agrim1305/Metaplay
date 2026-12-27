// Routes for user login

const express = require('express');
const bcrypt = require('bcrypt');
const router = express.Router();
const pool = require('../db');
const { logError } = require('../utils/log-error');
const { limiter, failedPasswordLimiter, MINUTE_MS } = require('../utils/rate-limit');

// Compared when there is no such username or the account has no password, so
// both take as long as a wrong password. A bcrypt hash of random bytes nobody
// kept, at the cost routes/signup.js uses.
const DUMMY_HASH = '$2b$10$HsKDPfPbv2wLyNUJ6eHmuO.rld2y2zhJun4iG05n1dr5wA.gZCO1i';

const usernameOf = (req) => (typeof req.body.username === 'string' ? req.body.username.trim() : '');

// The per-username limit lets anyone lock a user out of password sign-in for
// a while (docs/passkeys/decisions-log.md, entry 9).
const limits = [
  limiter('login-ip', { windowMs: 5 * MINUTE_MS, limit: 20 }),
  failedPasswordLimiter('login-username', usernameOf, 401)
];

// Handle user login
router.post('/', limits, async (req, res) => {
  const username = usernameOf(req);
  const { password } = req.body;

  if (!username || !password || typeof password !== 'string') {
    return res
      .status(400)
      .json({ error: 'Username and password are required.' });
  }

  try {
    // Get user from database
    const { rows } = await pool.query(
      `SELECT User_ID AS "User_ID", Username AS "Username",
              Password AS "Password", Role AS "Role"
       FROM MPUser WHERE Username = $1`,
      [username]
    );

    const user = rows[0];
    const hash = user && user.Password; // '' for an account without a password

    const passwordMatches = await bcrypt.compare(password, hash || DUMMY_HASH);
    if (!hash || !passwordMatches) {
      return res
        .status(401)
        .json({ error: 'Invalid username or password.' });
    }

    // Regenerate session to prevent session fixation
    return new Promise((resolve) => {
      req.session.regenerate((err) => {
        if (err) {
          // Even if regeneration fails, proceed to set session values
        }

        // Store user info in session
        req.session.username = user.Username;
        req.session.userId = user.User_ID;
        req.session.isAdmin = (user.Role === 'admin');

        // Send success response
        resolve(res.json({
          message: 'Login successful!',
          username: user.Username,
          isAdmin: user.Role === 'admin'
        }));
      });
    });
  } catch (err) {
    logError(req, err);
    return res
      .status(500)
      .json({ error: 'Internal server error.' });
  }
});

module.exports = router;
