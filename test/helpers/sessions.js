// Sessions in whichever store the app was started with (SESSION_STORE), so
// tests that count or list sessions run unchanged with Postgres or Redis.
async function sessionRows(db) {
  if (process.env.SESSION_STORE !== 'redis') return (await db.query('SELECT sid, sess FROM session')).rows;
  const { createClient } = require('redis');
  const r = createClient({ url: process.env.REDIS_URL });
  await r.connect();
  const keys = await r.keys('sess:*');
  const rows = await Promise.all(keys.map(async (k) => ({ sid: k.slice('sess:'.length), sess: JSON.parse(await r.get(k)) })));
  await r.close();
  return rows;
}

// Empties the test Redis once per test process, so sessions and rate-limit
// counts from an earlier run can't leak in. No-op without REDIS_URL.
let flushed;
function flushRedisOnce() {
  if (!process.env.REDIS_URL) return Promise.resolve();
  flushed ||= (async () => {
    const { createClient } = require('redis');
    const r = createClient({ url: process.env.REDIS_URL });
    await r.connect();
    await r.flushDb();
    await r.close();
  })();
  return flushed;
}

module.exports = { sessionRows, flushRedisOnce };
