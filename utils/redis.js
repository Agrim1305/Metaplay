// One shared Redis client, created only when SESSION_STORE, RATE_LIMIT_STORE
// or RAWG_CACHE_STORE is redis (docs/scale/README.md). By default nothing here
// runs and the app never connects to Redis.
const { redisUrl, sessionStore, rateLimitStore, rawgCacheStore } = require('../config');

const used = [sessionStore, rateLimitStore, rawgCacheStore].includes('redis');
let client = null;
let connected = false;

if (used) {
  // Required only when used, so the default path doesn't load the package.
  const { createClient } = require('redis');
  client = createClient({
    url: redisUrl,
    socket: {
      connectTimeout: 10000,
      // Before the first connection, give up at once (node-redis would
      // otherwise retry forever and the app would never start or exit).
      // After it, reconnect with backoff up to 2 s, as a blip shouldn't
      // take the instance down.
      reconnectStrategy: (retries, cause) => (connected ? Math.min(100 * 2 ** retries, 2000) : cause)
    }
  });
  client.on('error', (err) => console.error('[redis]', err.message));
}

// Like db.ready: bin/www listens only after this resolves; if Redis is
// configured but unreachable the process exits 1 without listening.
const ready = used
  ? client.connect().then(() => { connected = true; console.log('[redis] connected'); }).catch((err) => {
    console.error('[redis] connection failed:', err.message);
    process.exit(1);
  })
  : Promise.resolve();

module.exports = { client, ready };
