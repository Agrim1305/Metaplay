// One shared Redis client, created only when SESSION_STORE or RATE_LIMIT_STORE
// is redis (docs/scale/README.md). By default nothing here
// runs and the app never connects to Redis.
const { redisUrl, sessionStore, rateLimitStore } = require('../config');

const used = [sessionStore, rateLimitStore].includes('redis');
let client = null;
let connected = false;
let command = null;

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

  // The stores send every command through here. node-redis queues a command
  // sent while it is reconnecting and gives up after its 5 s command timeout,
  // so while Redis was down every sign-in waited 5 s and got a 500
  // (docs/scale/decisions-log.md, section 18). Once connected, a command sent
  // while reconnecting fails at once instead, and app.js answers 503. Before
  // the first connection commands queue as usual, so the limiter can load its
  // script while the client connects.
  const { ClientOfflineError } = require('redis');
  command = (args) => (connected && !client.isReady
    ? Promise.reject(new ClientOfflineError())
    : client.sendCommand(args));
}

// Like db.ready: bin/www listens only after this resolves; if Redis is
// configured but unreachable the process exits 1 without listening.
const ready = used
  ? client.connect().then(() => { connected = true; console.log('[redis] connected'); }).catch((err) => {
    console.error('[redis] connection failed:', err.message);
    process.exit(1);
  })
  : Promise.resolve();

module.exports = { client, ready, command };
