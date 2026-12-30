// Must stay first: loads and validates all configuration before anything else.
const config = require('./config');
require('./auth');

require('./utils/async-errors'); // before express is used
const express = require('express');
const path = require('path');
const logger = require('morgan');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const passport = require('passport');
const { DatabaseError } = require('pg');
const pool = require('./db');
const { isAdmin } = require('./utils/auth');
const { recordSignIn } = require('./utils/sessions');
const { limiter, MINUTE_MS } = require('./utils/rate-limit');

const app = express();

// Render (and most PaaS hosts) sit behind reverse proxies. Without this,
// Express won't know the original request was HTTPS, and secure cookies break.
// It also decides req.ip, which the rate limiter and audit log key on: with N
// trusted hops, Express takes the client IP N entries from the right of
// X-Forwarded-For, skipping addresses our own proxies appended. Too low and
// every user shares a proxy's IP; too high and a client can spoof its IP with
// its own X-Forwarded-For. Measured on Render on 11 Dec 2026: 3 hops, so
// production sets TRUST_PROXY_HOPS=3 (docs/passkeys/README.md). Unset = 1;
// config.js validates it.
app.set('trust proxy', config.trustProxyHops);
console.log(`[app] trust proxy hops: ${config.trustProxyHops}`);

// Health checks for uptime monitoring. Registered before the logger, sessions
// and auth so monitor pings stay out of the logs, never touch the session
// store and work while signed out.
//
// Liveness only: proves the web process is up without touching Postgres.
// Render's Health Check Path is /livez. bin/www listens only after the
// startup database check passes, so an instance answering here also reached
// the database when it started. Render probes every few seconds; /healthz
// there would run a query each time and keep Neon awake around the clock
// (decisions log, entry 8). /healthz below also checks the database and is
// monitored less often, because Neon's free plan has 100 compute-hours a
// month and a 5-minute DB ping would keep it awake and exhaust them.
app.get('/livez', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.status(200).json({
    status: 'ok',
    uptime_s: Math.round(process.uptime()),
    commit: process.env.RENDER_GIT_COMMIT || null // set by Render on every deploy
  });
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

// The path as every log line shows it: without the query string, which can
// carry a search term or the one-time code on /auth/google/callback, and
// without passkey credential IDs. DELETE /auth/passkey/:id carries a raw one, a
// stable per-user identifier, so every path under /auth/passkey/ except the
// register/ and login/ routes is logged as /auth/passkey/[redacted] (any case,
// trailing slash or not, as Express routes them). Redefining morgan's own :url
// token, not adding one to a single format, keeps both out of any format.
const loggedPath = (req) => (req.originalUrl || req.url).split('?')[0]
  .replace(/^(\/auth\/passkey\/)(?!(?:register|login)\/).+/i, '$1[redacted]');
logger.token('url', loggedPath);
// LOG_FINISH_TIME=on (off by default) adds the time to the response's last
// byte. :response-time stops at the headers, and express-session saves a new
// or changed session after them (for passkey verify, one more database round
// trip). morgan writes each line when the response finishes, so :finish-time
// is read then.
if (config.logFinishTime) {
  logger.token('finish-time', (req) => {
    const [s, ns] = process.hrtime(req._startAt);
    return (s * 1e3 + ns / 1e6).toFixed(3);
  });
  app.use(logger(':method :url :status :response-time ms - :res[content-length] (finish :finish-time ms)'));
} else {
  app.use(logger('dev'));
}
// SERVER_TIMING=on (off by default): a Server-Timing header on successful
// passkey sign-in requests (utils/server-timing.js says what it can't include).
if (config.serverTiming) {
  const { timeQueries, serverTiming } = require('./utils/server-timing');
  timeQueries(pool);
  app.use(['/auth/passkey/login/options', '/auth/passkey/login/verify'], serverTiming);
}

// Admission control, opt-in (ADMISSION_MAX_INFLIGHT, default 0 = off). Past
// that many requests in progress, answer 503 with Retry-After at once instead
// of queueing work that would finish too late to be useful. It sits after
// /livez and /healthz, so health checks are never refused, and before the
// session, so a refused request costs no database query.
// It sheds new ceremonies, not ones in progress: a passkey verify (the user
// has already touched the sensor) is always admitted and counted, so with the
// cap reached it can go over by one at most briefly. Keyed on the path, so a
// bogus verify is also admitted; the per-IP sign-in limit still applies.
const FINISH = new Set(['/auth/passkey/login/verify', '/auth/passkey/register/verify']);
if (config.admissionMaxInflight > 0) {
  let inflight = 0;
  app.use((req, res, next) => {
    if (inflight >= config.admissionMaxInflight && !FINISH.has(req.path)) {
      res.set('Retry-After', '1');
      return res.status(503).json({ error: 'Server busy. Try again shortly.' });
    }
    inflight += 1;
    res.once('close', () => { inflight -= 1; });
    return next();
  });
}
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
// A body the parsers refuse (broken, too large, unknown encoding) is the
// client's mistake: answer with the parser's own 4xx. Registered right here so
// that only errors from before the routes arrive. Nothing is logged but the
// request line, because the parser's message quotes the body.
app.use((err, req, res, next) => {
  if (!(err.status >= 400 && err.status < 500)) return next(err);
  return res.status(err.status).json({
    error: err.status === 413 ? 'Request body is too large.' : 'Request body could not be read.'
  });
});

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

// For the admin page. Its route runs ensureAuth first.
async function ensureAdmin(req, res, next) {
  return (await isAdmin(req)) ? next() : showAccessDenied(res);
}

// Protected routes (registered after the session middleware, further down).
// Keys must stay lowercase: the static wrapper below matches lowercased paths.
// "Your games" moved from Home to Profile, so old links to one of its lists go on to it there.
const LISTS = ['completed', 'playing', 'wishlist'];
const oldListLinks = (req, res, next) => (LISTS.includes(req.query.tab)
  ? res.redirect(`/pages/profile.html?tab=${req.query.tab}`) : next());
const protectedRoutes = {
  '/pages/dashboard.html': ['dashboard.html', oldListLinks],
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

// GSAP and its Flip plugin, the same way (public/js/ui/motion.js loads them).
for (const file of ['gsap.min.js', 'Flip.min.js']) {
  const bundle = path.join(path.dirname(require.resolve('gsap')), file);
  app.get(`/vendor/${file}`, (req, res) => res.sendFile(bundle, { maxAge: '1d' }));
}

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
// SESSION_STORE=redis (opt-in, docs/scale/README.md) keeps sessions in Redis
// instead; Redis expires them itself, so there is nothing to prune.
const sessionStore = config.sessionStore === 'redis'
  ? new (require('./utils/redis-session-store').RedisSessionStore)({ command: require('./utils/redis').command })
  : new PgSession({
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
// Every way a Google sign-in can fail ends at this address. The page turns the
// flag into its own fixed text; nothing from Google's reply or the query string
// is passed on.
const GOOGLE_FAILED = '/pages/login.html?error=google';
// Starting a sign-in saves its state in a session row, so it is limited like
// the passkey routes that do the same.
app.get(
  '/auth/google',
  limiter('google-start', { windowMs: 5 * MINUTE_MS, limit: 20 }),
  passport.authenticate('google', { scope: ['profile', 'email'], prompt: 'select_account', failureRedirect: GOOGLE_FAILED })
);

app.get(
  '/auth/google/callback',
  // No code (the user cancelled, or the URL was typed in): passport would start
  // a new sign-in instead of refusing.
  (req, res, next) => (req.query.code ? next() : res.redirect(GOOGLE_FAILED)),
  passport.authenticate('google', { failureRedirect: GOOGLE_FAILED }),
  (req, res, next) => {
    recordSignIn(req, req.user, 'google');
    // Saved before the redirect, which the browser follows at once
    // (docs/scale/decisions-log.md section 20).
    req.session.save((err) => (err ? next(err) : res.redirect('/pages/dashboard.html')));
  }
);
// For both routes: passport reads `error` and `code` from the query on the first
// one too. Also catches a session that can't be loaded, which fails before them.
// Only the error's class is logged, plus the SQLSTATE for a database error:
// the message and `code` of the others are copied from the query string or
// from Google's reply.
app.use('/auth/google', (err, req, res, next) => {
  if (res.headersSent) return next(err);
  console.error('[auth] google sign-in failed:', err.constructor.name, ...(err instanceof DatabaseError ? [err.code] : []));
  return res.redirect(GOOGLE_FAILED);
});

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

// 404 & global error handler
app.use((req, res) => res.status(404).send('404 Not Found'));

// Opt-in Redis stores only (section 18 of docs/scale/decisions-log.md): with
// Redis down, sign-in fails fast and closed. A store error becomes 503 with
// Retry-After instead of a 500. Covers commands refused while reconnecting,
// ones cut off mid-flight, and node-redis's 5 s timeout (a silent network
// partition); rate-limit-redis wraps a failed script load, hence err.cause.
if (require('./utils/redis').client) {
  const { ClientOfflineError, ClientClosedError, SocketClosedUnexpectedlyError, TimeoutError } = require('redis');
  const DOWN = [ClientOfflineError, ClientClosedError, SocketClosedUnexpectedlyError, TimeoutError];
  const redisDown = (e) => !!e && (DOWN.some((C) => e instanceof C) || redisDown(e.cause));
  app.use((err, req, res, next) => {
    if (res.headersSent || !redisDown(err)) return next(err);
    console.error(`[redis] unavailable (${err.constructor.name}): ${req.method} ${loggedPath(req)} answered 503`);
    res.set('Retry-After', '5');
    return res.status(503).json({ error: 'Sign-in is unavailable. Try again shortly.' });
  });
}

// All four args required for Express to treat this as an error handler.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).send('500 Server Error');
});

module.exports = app;
