// Authentication utility functions
const pool = require('../db');
const { logError } = require('./log-error');

// Check if user is logged in
function isLoggedIn(req) {
  // Check session cache
  if (req.session && req.session.userData) {
    return true;
  }
  // Then check session flags
  if (req.session && req.session.username) {
    return true;
  }
  // Finally check Passport
  return typeof req.isAuthenticated === 'function' && req.isAuthenticated();
}

// Whether the signed-in user is an admin now. Read from the database every
// time: the session only knows the role from when they signed in.
// Returns a promise: always await it.
async function isAdmin(req) {
  const { rows } = await pool.query(
    'SELECT Role AS "role" FROM MPUser WHERE User_ID = $1',
    [getLoggedInUserId(req)]
  );
  return rows.length > 0 && rows[0].role === 'admin';
}

// Get user ID from either Passport or session
function getLoggedInUserId(req) {
  // Check session cache
  if (req.session && req.session.userData) {
    return req.session.userData.User_ID;
  }

  // Then check session flag
  if (req.session && req.session.userId) {
    return req.session.userId;
  }

  // Finally check Passport user
  return req.user && req.user.User_ID;
}

// Middleware to ensure user is authenticated
function ensureAuth(req, res, next) {
  if (isLoggedIn(req)) {
    return next();
  }
  return res.status(401).json({ error: 'Not logged in' });
}

// Middleware to ensure user is admin
async function ensureAdmin(req, res, next) {
  let admin;
  try {
    admin = await isAdmin(req);
  } catch (err) {
    logError(req, err);
    return res.status(500).json({ error: 'Internal server error.' });
  }
  return admin ? next() : res.status(403).json({ error: 'Access denied' });
}

// Export authentication utility functions
module.exports = {
  isLoggedIn,
  isAdmin,
  getLoggedInUserId,
  ensureAuth,
  ensureAdmin
};
