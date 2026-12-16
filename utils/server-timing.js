// Opt-in timing for the passkey sign-in requests (SERVER_TIMING=on; off by
// default). Successful responses to /auth/passkey/login/options and
// /auth/passkey/login/verify get a header a browser's DevTools shows:
//
//   Server-Timing: app;dur=<ms>;desc="to headers", db;dur=<ms>;desc="<n> queries"
//
// app: from this middleware (just after the request log starts its clock) to
// the response headers. db: time inside pool.query, waits for a free pool
// connection included, for the queries that finished before the headers.
// The first sign-in request after a restart also counts the challenge table's
// one-time setup query (routes/passkeys.js).
//
// What it can't include: the header goes out with the headers, and
// express-session saves a new or changed session inside res.end, after them.
// For verify that is the new session's save, one more database round trip
// (docs/scale/decisions-log.md, E0). LOG_FINISH_TIME=on logs the full time to
// the last byte; read the two together.
//
// Failed responses get no header: their query count differs by failure path
// (unknown credential, bad signature, expired challenge), so it would tell a
// caller which check failed.
const { AsyncLocalStorage } = require('async_hooks');

const current = new AsyncLocalStorage();

// Counts and times every pool.query made inside a timed request.
function timeQueries(pool) {
  const query = pool.query.bind(pool);
  pool.query = (...args) => {
    const t = current.getStore();
    if (!t) return query(...args);
    const start = performance.now();
    const done = () => {
      t.dbMs += performance.now() - start;
      t.queries += 1;
    };
    const cb = args[args.length - 1];
    if (typeof cb === 'function') {
      args[args.length - 1] = (...result) => { done(); cb(...result); };
      return query(...args);
    }
    const p = query(...args);
    p.then(done, done);
    return p;
  };
}

function serverTiming(req, res, next) {
  const t = { start: performance.now(), dbMs: 0, queries: 0 };
  const writeHead = res.writeHead;
  res.writeHead = function timedWriteHead(status, ...rest) {
    const code = typeof status === 'number' ? status : res.statusCode;
    if (code >= 200 && code < 300) {
      res.setHeader('Server-Timing', `app;dur=${(performance.now() - t.start).toFixed(1)};desc="to headers", `
        + `db;dur=${t.dbMs.toFixed(1)};desc="${t.queries} queries"`);
    }
    return writeHead.call(this, status, ...rest);
  };
  current.run(t, next);
}

module.exports = { timeQueries, serverTiming };
