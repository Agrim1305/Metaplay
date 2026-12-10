require('dotenv').config();
require('./auth');

const express = require('express');
const path = require('path');
const logger = require('morgan');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const passport = require('passport');
const pool = require('./db');

const app = express();

// Render (and most PaaS hosts) sit behind reverse proxies. Without this,
// Express won't know the original request was HTTPS, and secure cookies break.
// It also decides req.ip, which the rate limiter and audit log key on: with N
// trusted hops, Express takes the client IP N entries from the right of
// X-Forwarded-For, skipping addresses our own proxies appended. Too low and
// every user shares a proxy's IP; too high and a client can spoof its IP with
// its own X-Forwarded-For. The right N is measured on Render, not guessed
// (docs/passkeys/README.md). Default 1 = the behaviour before this setting.
const rawHops = process.env.TRUST_PROXY_HOPS;
const TRUST_PROXY_HOPS = rawHops === undefined || rawHops === '' ? 1 : Number(rawHops);
if (!Number.isInteger(TRUST_PROXY_HOPS) || TRUST_PROXY_HOPS < 1 || TRUST_PROXY_HOPS > 5) {
  console.error(`[app] Refusing to start: TRUST_PROXY_HOPS must be a whole number from 1 to 5, got "${rawHops}".`);
  process.exit(1);
}
app.set('trust proxy', TRUST_PROXY_HOPS);
console.log(`[app] trust proxy hops: ${TRUST_PROXY_HOPS}`);

// Health checks for uptime monitoring. Registered before the logger, sessions
// and auth so monitor pings stay out of the logs, never touch the session
// store and work while signed out.
//
// Liveness only: proves the web process is up without touching Postgres.
// Monitored often (keeps the free Render instance warm). /healthz below
// also checks the database and is monitored less often, because Neon's
// free plan has 100 compute-hours a month and a 5-minute DB ping would
// keep it awake around the clock and exhaust them.
app.get('/livez', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.status(200).json({ status: 'ok', uptime_s: Math.round(process.uptime()) });
});

// Readiness: runs a real query so a dead database shows as down, and caps
// the wait so a hung connection can't hang the check.
const HEALTH_TIMEOUT_MS = 5000;
app.get('/healthz', async (req, res) => {
  const started = Date.now();
  res.set('Cache-Control', 'no-store');
  try {
    await Promise.race([
      pool.query('SELECT 1'),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), HEALTH_TIMEOUT_MS)
      )
    ]);
    res.status(200).json({
      status: 'ok',
      db: 'ok',
      db_ms: Date.now() - started,
      uptime_s: Math.round(process.uptime())
    });
  } catch (err) {
    console.error('[healthz] database check failed:', err.code || err.message);
    res.status(503).json({
      status: 'error',
      db: 'unreachable',
      db_ms: Date.now() - started,
      uptime_s: Math.round(process.uptime())
    });
  }
});

app.use(logger('dev'));
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

// ROUTE-GUARD HELPERS
const showAuthRequired = (res) => res.redirect('/pages/auth_required.html');
const showAccessDenied = (res) => res.redirect('/pages/accessDenied.html');

function ensureAuth(req, res, next) {
  const loggedInViaPassport = typeof req.isAuthenticated === 'function' && req.isAuthenticated();
  const loggedInViaSession = Boolean(req.session.username);

  if (loggedInViaPassport || loggedInViaSession) {
    return next();
  }
  return showAuthRequired(res);
}

function ensureAdmin(req, res, next) {
  const isLoggedIn = (typeof req.isAuthenticated === 'function' && req.isAuthenticated())
    || Boolean(req.session.username);

  if (!isLoggedIn) {
    return showAuthRequired(res);
  }

  const isAdmin = (req.user && req.user.Role === 'admin') || Boolean(req.session.isAdmin);

  return isAdmin ? next() : showAccessDenied(res);
}

// Protected routes (registered after the session middleware, further down).
// Keys must stay lowercase: the static wrapper below matches lowercased paths.
const protectedRoutes = {
  '/pages/dashboard.html': 'dashboard.html',
  '/pages/profile.html': 'profile.html',
  '/pages/game.html': 'game.html',
  '/pages/discover.html': 'discover.html',
  '/pages/social.html': 'social.html',
  '/pages/edit_profile.html': 'edit_profile.html',
  '/pages/my_reviews.html': 'my_reviews.html',
  '/pages/group_create.html': 'group_create.html',
  '/pages/seeall.html': 'seeAll.html',
  '/pages/admin.html': ['admin.html', ensureAdmin]
};

// Browser half of the passkey library, served from node_modules so there is
// no build step and no third-party CDN on the sign-in page.
const webauthnBrowserBundle = path.join(
  path.dirname(require.resolve('@simplewebauthn/browser')),
  '..', 'dist', 'bundle', 'index.umd.min.js'
);
app.get('/vendor/simplewebauthn-browser.js', (req, res) => {
  res.sendFile(webauthnBrowserBundle, { maxAge: '1d' });
});

// STATIC "PUBLIC" FOLDER (CSS, JS, images, etc.)
// Served before session/auth middleware so static assets skip that work.
// Guarded pages (protectedRoutes above) are skipped so their ensureAuth/
// ensureAdmin routes handle them. The path is decoded, normalized and
// lowercased like serve-static resolves it, so /pages/%64ashboard.html or
// /pages/DASHBOARD.html can't reach the raw file either.
const serveStatic = express.static(path.resolve(__dirname, 'public'));
app.use((req, res, next) => {
  try {
    const file = path.posix.normalize(decodeURIComponent(req.path)).toLowerCase();
    if (file in protectedRoutes) return next();
  } catch (err) {
    // Malformed escape: leave it to serve-static, as before.
  }
  return serveStatic(req, res, next);
});

// Session configuration
// Sessions live in Postgres, not process memory, so users stay signed in
// across deploys and free-tier restarts. Expired rows are pruned once a day
// rather than the default 15 minutes: each prune is a query, and a query
// every 15 minutes would keep Neon's free compute awake around the clock.
const sessionStore = new PgSession({
  pool,
  tableName: 'session',
  createTableIfMissing: true,
  pruneSessionInterval: 60 * 60 * 24,
  errorLog: (...args) => console.error('[session-store]', ...args)
});
app.set('sessionStore', sessionStore);

app.use(
  session({
    store: sessionStore,
    // No hardcoded fallback: if SESSION_SECRET is unset the app should fail
    // loudly rather than silently use a guessable secret in production.
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      // Only require HTTPS-only cookies in production; stays false locally.
      secure: process.env.NODE_ENV === 'production',
      httpOnly: true,
      sameSite: 'lax',
      maxAge: 24 * 60 * 60 * 1000 // 24 hours
    },
    rolling: true, // Refresh session on activity
    name: 'sid', // Shorter cookie name
    unset: 'destroy' // Remove session from store when unset
  })
);

app.use(passport.initialize());
app.use(passport.session());

// Optimized user data caching middleware
app.use(async (req, res, next) => {
  // Skip if not authenticated
  if (!req.isAuthenticated() && !req.session.username) {
    return next();
  }

  // If we already have cached data, use it
  if (req.session.userData) {
    return next();
  }

  // Get user ID from either Passport or session
  const userId = (req.user && req.user.User_ID) || req.session.userId;
  if (!userId) {
    return next();
  }

  try {
    // Single query to get all user data
    const { rows } = await pool.query(
      `SELECT User_ID AS "User_ID", Username AS "Username", Email AS "Email",
              Bio AS "Bio", Role AS "Role"
       FROM MPUser WHERE User_ID = $1`,
      [userId]
    );
    const userData = rows[0];

    if (userData) {
      req.session.userData = userData;
      req.session.username = userData.Username;
      req.session.userId = userData.User_ID;
      req.session.isAdmin = userData.Role === 'admin';
    }
  } catch (err) {
    // Log so a broken session lookup is visible in production logs.
    console.error('User cache middleware error:', err.message);
  }
  return next();
});

Object.entries(protectedRoutes).forEach(([route, config]) => {
  const [file, ...middleware] = Array.isArray(config) ? config : [config];
  app.get(route, ensureAuth, ...middleware, (req, res) => {
    res.sendFile(path.resolve(__dirname, 'public', 'pages', file));
  });
});

// Public routes
const publicPages = [
  'index.html',
  'registration.html',
  'login.html',
  'auth_required.html'
];

publicPages.forEach((page) => {
  app.get([`/pages/${page}`, `/${page}`], (req, res) => {
    res.sendFile(path.resolve(__dirname, 'public', 'pages', page));
  });
});

// index.html
app.get('/', (req, res) => {
  res.sendFile(path.resolve(__dirname, 'public', 'pages', 'index.html'));
});

// ROUTERS (API HANDLERS & LOGIC)

// Any "home" API calls
app.use('/', require('./routes/index'));

// Authentication & user management
app.use('/signup', require('./routes/signup'));
const loginRouter = require('./routes/login');
app.use('/auth', loginRouter);

// Passkey (WebAuthn) registration, sign-in and management
app.use('/auth/passkey', require('./routes/passkeys'));

// Admin
const adminRouter = require('./routes/admin');
app.use('/admin', adminRouter);

// Profile
app.use('/profile', require('./routes/profile'));

// User-Game relationships
app.use('/user-games', require('./routes/user_game'));

// Game profile & reviews
app.use('/game-profile', require('./routes/game_profile'));
app.use('/game-reviews', require('./routes/game_review'));
app.use('/user-review', require('./routes/userReview'));

// RAWG proxy
app.use('/rawg', require('./routes/rawg'));

// Social features (friends and groups)
app.use('/api', require('./routes/social'));

// Google OAuth routes
app.get(
  '/auth/google',
  passport.authenticate('google', { scope: ['profile', 'email'], prompt: 'select_account' })
);

app.get(
  '/auth/google/callback',
  passport.authenticate('google', { failureRedirect: '/pages/login.html' }),
  (req, res) => {
    req.session.username = req.user.Username;
    req.session.userId = req.user.User_ID;
    req.session.isAdmin = req.user.Role === 'admin';
    return res.redirect('/pages/dashboard.html');
  }
);

// Logout
app.get('/auth/logout', (req, res, next) => {
  req.logout((err) => {
    if (err) return next(err);
    return req.session.destroy(() => res.redirect('/'));
  });
});

// /get-user endpoint with caching
app.get('/get-user', (req, res) => {
  res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate');
  res.setHeader('Expires', '0');
  res.setHeader('Pragma', 'no-cache');

  if (req.session.userData) {
    const me = req.session.userData;
    return res.json({
      userId: me.User_ID,
      username: me.Username,
      email: me.Email,
      bio: me.Bio,
      role: me.Role
    });
  }

  if (req.user) {
    const me = req.user;
    return res.json({
      userId: me.User_ID,
      username: me.Username,
      email: me.Email,
      bio: me.Bio,
      role: me.Role
    });
  }

  if (req.session.username) {
    return res.json({
      userId: req.session.userId,
      username: req.session.username,
      email: null,
      bio: null,
      role: req.session.isAdmin ? 'admin' : 'user'
    });
  }

  return res.status(401).json({ error: 'Not logged in' });
});

// ── TEMPORARY DIAGNOSTIC: REMOVE after TRUST_PROXY_HOPS is measured ──────
// Shows how a request reached the app, so the proxy hop count on Render can be
// read instead of guessed. Registered only when DEBUG_CLIENT_IP=1 (otherwise
// the URL is a plain 404), and answers only a signed-in admin.
if (process.env.DEBUG_CLIENT_IP === '1') {
  console.log('[app] DEBUG_CLIENT_IP=1: /debug/client-ip is enabled (temporary)');
  app.get('/debug/client-ip', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!req.session.userId && !req.user) return res.status(401).json({ error: 'Sign in first.' });
    const isAdmin = (req.user && req.user.Role === 'admin') || Boolean(req.session.isAdmin);
    if (!isAdmin) return res.status(403).json({ error: 'Admins only.' });

    const xff = (req.get('x-forwarded-for') || '').split(',').map((s) => s.trim()).filter(Boolean);
    const header = (name) => ({ present: req.get(name) !== undefined, value: req.get(name) || null });
    return res.json({
      trust_proxy_hops: TRUST_PROXY_HOPS,
      req_ip: req.ip,
      req_ips: req.ips,
      socket_address: req.socket.remoteAddress,
      // Left = farthest from the app (should include your public IP), right =
      // nearest. For each entry: the TRUST_PROXY_HOPS that would make it req.ip.
      x_forwarded_for: xff.map((address, i) => ({ address, hops_to_select_this: xff.length - i })),
      true_client_ip: header('true-client-ip'),
      cf_connecting_ip: header('cf-connecting-ip'),
      x_real_ip: header('x-real-ip')
    });
  });
}
// ── END TEMPORARY DIAGNOSTIC ─────────────────────────────────────────────

// 404 & global error handler
app.use((req, res) => res.status(404).send('404 Not Found'));

// All four args required for Express to treat this as an error handler.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).send('500 Server Error');
});

module.exports = app;
