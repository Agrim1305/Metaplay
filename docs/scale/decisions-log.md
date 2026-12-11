# Scale and capacity: decisions log

Same rules as docs/passkeys/decisions-log.md: each prediction is written and
committed before its measurement and never edited; the actual result and the
reason for any gap go underneath. Every experiment runs 3 times and reports
all runs, with machine, Node version, git commit and exact command. Nothing
here runs against production (Render or Neon); the only production numbers
are ones the owner measured by hand and pasted in, and they are labelled so.

## 1. Inputs measured in production by the owner (2026-12-11)

No prediction was committed before these. They are inputs to the model, not
tests of it.

**Singapore app to Sydney database, one query round trip.** After B0 was
deployed (commit cac2edf), `curl -s https://metaplay-g2q7.onrender.com/healthz`
once to wake the instance and Neon, then once more, then
`for i in 1 2 3 4 5 6 7 8 9 10; do curl -s .../healthz; echo; sleep 3; done`.
`db_ms` is measured inside the app: borrow a pool connection and run
`SELECT 1`. Readings 3 s apart keep the pool's connection open (it closes
idle connections after 30 s), so each is one query on an open connection.

| Reading | uptime_s | db_ms |
|---|---|---|
| warm-up (not used: new connection and possibly Neon waking) | 147 | 684 |
| single | 152 | 95 |
| loop 1 to 10 | 154 to 183 | 95, 95, 95, 95, 95, 98, 96, 96, 103, 95 |

Median of the 10 loop readings: **95 ms** (sorted: six 95s, 96, 96, 98, 103;
the 5th and 6th are both 95). Including the single reading it is still 95 ms.

**Request timings from Render's request log (morgan `:response-time`)**,
taken right after a passkey sign-in at 13:14:29: `/get-user` 95 ms; a cached
`/rawg/games` 96 ms; `/user-review` and `/user-games` about 190 ms; a
signed-out `/get-user` (401) 95 ms; static files under 1 ms. The sign-in's
audit line: `duration_ms` 394, `verify_ms` 4.5.

## 2. Database queries per request type

**Question.** The owner's hypothesis: every non-static request pays at least
one 95 ms round trip, even when the data is cached, because the Postgres
session store reads the session on every request, plus any per-request user
lookup. How many queries does each request type make, and which ones does the
client wait for?

**What the code says (read before measuring).**

- Static files and `/livez`, `/healthz` are served before the session
  middleware: no session work.
- express-session 1.19 with connect-pg-simple 10: a request with a session
  cookie runs `SELECT sess FROM session WHERE sid = $1` before any route.
  No cookie means no read.
- At the end of the response, express-session does one of three things: a
  changed session is saved (`INSERT ... ON CONFLICT DO UPDATE`); an unchanged
  session that came with a cookie is touched (`UPDATE session SET expire`,
  because `rolling: true` and the store implements touch); a new session
  that nothing was put in is not stored.
- The save and the touch happen inside express-session's `res.end`: it writes
  the headers and all but the last byte of the body, then sends the last byte
  only when the store call returns. So the client waits for them, but
  morgan's `:response-time`, which stops when the headers are written, does
  not include them. **morgan under-reports every signed-in request by one
  round trip.**
- `passport.session()` queries `MPUser` only when the session holds a
  passport user (Google sign-in). Password and passkey sessions don't.
- The user-data middleware queries `MPUser` once per session, on the first
  request after sign-in, and caches the row in the session, which makes that
  request save the session.
- `req.session.regenerate` (password and passkey sign-in) deletes the old
  session row, and the new session is saved at the end.
- `/auth/passkey/login/options` inserts a challenge; `/login/verify` deletes
  it, looks up the credential, updates the counter. `ensureTable()` and
  connect-pg-simple's table check run once per process, not per request.

**Prediction (written before measuring).** Queries per request, after a
warm-up request so per-process one-offs are excluded. "Before headers" is
what morgan's response time includes; "total" is what the client waits for.
All of them run one after another, none in parallel.

| Request | Before headers | Total | Which queries |
|---|---|---|---|
| static file (with or without a cookie) | 0 | 0 | |
| `GET /livez` | 0 | 0 | |
| `GET /healthz` | 1 | 1 | `SELECT 1` |
| signed out, no cookie: `GET /get-user` (401) | 0 | 0 | |
| signed out, stale cookie (session deleted at logout; the browser keeps the cookie): `GET /get-user` (401) | 1 | 1 | session read finds nothing; the new empty session isn't stored |
| first request after sign-in: `GET /get-user` | 2 | 3 | session read, `MPUser` read, session save |
| signed in, user data cached: `GET /get-user` | 1 | 2 | session read, touch |
| signed in, cached `GET /rawg/games/:id` (cache hit) | 1 | 2 | session read, touch |
| signed in: `GET /user-games`, `GET /user-review` | 2 | 3 | session read, route query, touch |
| signed in: `GET /pages/dashboard.html` | 1 | 2 | session read, touch |
| passkey `POST /login/options`, no cookie | 1 | 2 | challenge insert, session save |
| passkey `POST /login/verify` | 5 | 6 | session read, challenge delete, credential read, counter update, old-session delete, new-session save |
| password `POST /auth`, no cookie | 2 | 3 | user read, (bcrypt), old-session delete, new-session save |

A Google sign-in session adds one `MPUser` read to every signed-in row. That
can't be exercised without Google and is not measured.

**Latency model.** Time at the app ≈ queries × database round trip + CPU.
With the 95 ms round trip from entry 1:

| Request | morgan predicts | owner saw in production | client waits for (predicted) |
|---|---|---|---|
| `GET /get-user`, cached | 1 × 95 = 95 ms | 95 ms | 2 × 95 = 190 ms |
| cached `GET /rawg/games/:id` | 95 ms | 96 ms | 190 ms |
| `GET /user-games`, `/user-review` | 2 × 95 = 190 ms | about 190 ms | 285 ms |
| signed out, stale cookie | 95 ms | 95 ms | 95 ms |
| passkey verify, audit `duration_ms` (4 queries + 4.5 ms signature) | about 385 ms | 394 ms | 6 × 95 = 570 ms for the request |
| whole passkey ceremony (options + verify) | | | 8 × 95 = 760 ms, plus the client's own round trips to Render |

So the owner's hypothesis is right and, I predict, an understatement: the
production numbers match the "before headers" column exactly, and the client
waits one more round trip for the session touch or save on every signed-in
request.

**Measurement (E0).** `scripts/scale/count-queries.js`: the app (`node
bin/www`) against the local test Postgres through a TCP proxy that counts
queries on the wire (one per simple-query message, one per extended-protocol
Sync) and delays every message from the app to Postgres by 95 ms. For each
request type: one warm-up request, then 5 measured ones, one at a time,
recording the count when the response headers arrive and when the body has
finished, and the client's times to both. 3 runs. The RAWG case uses a local
RAWG mock (`RAWG_BASE_URL`, opt-in; default is the real API).

**Predictions for the measurement.** Counts exactly as in the table, in
every request of every run. Times to headers and to the end are the counts
above × 95 ms, plus under 10 ms.
