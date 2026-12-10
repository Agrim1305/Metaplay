// Preloaded with `node -r` by shutdown.check.js: replaces db.js with a fake
// pool whose queries take 1.5 s, so a request is still in flight when the
// test sends SIGTERM. Records whether pool.end() was called.
const path = require('path');
const dbPath = path.resolve(__dirname, '..', 'db.js');
const fakePool = {
  query: () => new Promise((resolve) => setTimeout(() => resolve({ rows: [] }), 1500)),
  connect: async () => ({ query: async () => ({ rows: [] }), release() {} }),
  end: async () => { console.log('[stub-db] pool.end called'); },
  on() {}
};
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakePool };
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test';
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'test';
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'test';
