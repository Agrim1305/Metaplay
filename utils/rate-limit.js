const crypto = require('crypto');
const { rateLimit } = require('express-rate-limit');
const { rateLimitStore } = require('../config');

// The default store is in memory: fine for one instance, but each of several
// instances counts separately, so N instances allow N times the limit
// (docs/scale, E4). RATE_LIMIT_STORE=redis (opt-in) shares one count.
const sharedStore = (name) => {
  if (rateLimitStore !== 'redis') return {};
  const { RedisStore } = require('rate-limit-redis');
  const { command } = require('./redis');
  return { store: new RedisStore({ prefix: `rl:${name}:`, sendCommand: (...args) => command(args) }) };
};

const MINUTE_MS = 60 * 1000;
const TOO_MANY_SIGN_INS = { error: 'Too many sign-in attempts. Try again later.' };

// Counts requests per client IP unless `options` has a keyGenerator. req.ip
// depends on TRUST_PROXY_HOPS (app.js). `name` keeps the counts apart in Redis.
const limiter = (name, options) => rateLimit({
  ...sharedStore(name),
  message: TOO_MANY_SIGN_INS,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  ...options
});

// 10 wrong passwords per 15 minutes for one account, whatever IPs they come
// from. Each attempt counts as it arrives, so sending many at once doesn't get
// past the limit, and is taken back unless the answer is `failedStatus`.
// Requests without a password aren't attempts. Keys are hashed, so no username
// reaches Redis and a long one takes no space.
const failedPasswordLimiter = (name, account, failedStatus) => limiter(name, {
  skip: (req) => !req.body.password,
  windowMs: 15 * MINUTE_MS,
  limit: 10,
  keyGenerator: (req) => crypto.createHash('sha256').update(String(account(req))).digest('hex'),
  skipSuccessfulRequests: true,
  requestWasSuccessful: (req, res) => res.statusCode !== failedStatus
});

module.exports = { limiter, failedPasswordLimiter, MINUTE_MS, TOO_MANY_SIGN_INS };
