// express-session store on Redis, for SESSION_STORE=redis (opt-in,
// docs/scale/README.md). connect-redis 11 is ESM-only and can't be required
// from this CommonJS app, and a store needs only four commands, so it lives
// here, with connect-redis's key layout: "sess:<id>" holding the session as
// JSON and expiring when its cookie does. Touch (rolling sessions) is one
// EXPIRE.
const session = require('express-session');

const DAY_S = 24 * 60 * 60;

// Seconds until the session's cookie expires; 0 or less means already gone.
const ttl = (sess) => (sess && sess.cookie && sess.cookie.expires
  ? Math.ceil((new Date(sess.cookie.expires).getTime() - Date.now()) / 1000)
  : DAY_S);

class RedisSessionStore extends session.Store {
  // command: utils/redis.js's, which fails at once while Redis is down.
  constructor({ command, prefix = 'sess:' }) {
    super();
    this.command = command;
    this.prefix = prefix;
  }

  get(sid, cb) {
    this.command(['GET', this.prefix + sid]).then((v) => cb(null, v ? JSON.parse(v) : null), cb);
  }

  set(sid, sess, cb = () => {}) {
    const seconds = ttl(sess);
    if (seconds <= 0) return this.destroy(sid, cb);
    return this.command(['SET', this.prefix + sid, JSON.stringify(sess), 'EX', String(seconds)]).then(() => cb(null), cb);
  }

  touch(sid, sess, cb = () => {}) {
    const seconds = ttl(sess);
    if (seconds <= 0) return this.destroy(sid, cb);
    return this.command(['EXPIRE', this.prefix + sid, String(seconds)]).then(() => cb(null), cb);
  }

  destroy(sid, cb = () => {}) {
    this.command(['DEL', this.prefix + sid]).then(() => cb(null), cb);
  }
}

module.exports = { RedisSessionStore };
