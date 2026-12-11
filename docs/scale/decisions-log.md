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

**Actual (E0).** `node scripts/scale/count-queries.js --runs 3 --repeats 5
--latency 95` at commit 8bc5254 (uncommitted: only `.gitignore`, unrelated),
2026-12-11, Node v24.14.0, Apple M4 (10 cores, 16 GB), macOS 27.0 arm64,
local PostgreSQL 16.11. 15 measured requests per type (3 runs × 5); results
in `docs/scale/results/e0-query-counts.json`. An identical 3-run set made
just before the code was committed gave the same counts in every sample and
times within 5 ms; it was replaced so the result names a commit.

Every request of every run gave the same counts, so the count columns are
exact. Times are the min to max of all 15 requests.

| Request | Queries before headers / total (predicted) | Actual | Client ms to headers | Client ms to end |
|---|---|---|---|---|
| static file | 0 / 0 | 0 / 0 | 3.1 to 4.6 | 3.3 to 5.0 |
| `GET /livez` | 0 / 0 | 0 / 0 | 1.1 to 2.4 | 1.2 to 2.7 |
| `GET /healthz` | 1 / 1 | 1 / 1 | 99.2 to 101.1 | 99.5 to 101.5 |
| signed out, no cookie, `/get-user` 401 | 0 / 0 | 0 / 0 | 2.9 to 3.7 | 3.1 to 3.9 |
| signed out, stale cookie, `/get-user` 401 | 1 / 1 | 1 / 1 | 99.2 to 101.0 | 99.3 to 101.2 |
| first request after sign-in, `/get-user` | 2 / 3 | 2 / 3 | 194.7 to 201.5 | 292.5 to 300.3 |
| signed in, cached, `/get-user` | 1 / 2 | 1 / 2 | 99.3 to 101.6 | 196.1 to 200.6 |
| signed in, cached `/rawg/games/:id` | 1 / 2 | 1 / 2 | 100.0 to 102.7 | 198.3 to 200.8 |
| signed in, `/user-games` | 2 / 3 | 2 / 3 | 196.9 to 200.7 | 295.3 to 301.2 |
| signed in, `/user-review` | 2 / 3 | 2 / 3 | 197.7 to 200.2 | 296.6 to 299.3 |
| signed in, `/pages/dashboard.html` | 1 / 2 | **1 / 1, then 1 after the body** | 100.6 to 103.6 | 100.8 to 103.8 |
| passkey `/login/options`, no cookie | 1 / 2 | 1 / 2 | 101.6 to 103.7 | 199.9 to 203.1 |
| passkey `/login/verify` | 5 / 6 | 5 / 6 | 493.5 to 498.3 | 591.7 to 597.4 |
| password `POST /auth`, no cookie | 2 / 3 | 2 / 3 | 273.3 to 278.6 | 371.9 to 378.2 |

The RAWG mock was called once per run (the warm-up that filled the cache).

**Where the prediction was wrong, and why.**

1. *Protected pages:* predicted the client waits for the touch; it doesn't.
   `/pages/dashboard.html` is sent with `res.sendFile`, which writes the body
   with `res.write` and then calls `res.end()` with nothing left to send.
   express-session can only hold the response back by keeping the last byte
   of the chunk passed to `res.end`; with no chunk, the client has the whole
   file (Content-Length is met) while the touch is still running. The touch
   still costs the database a query, but the page load doesn't wait for it.
   JSON responses (`res.json` passes the body to `res.end`) do wait.
2. *Times:* predicted counts × 95 ms plus under 10 ms. That held for
   one-query requests (+4.2 to 6.5 ms) and missed for the rest: three-query
   requests took +7.5 to 16.2 ms, `/login/verify` +21.7 to 27.4 ms, and
   password sign-in +86.9 to 93.2 ms. The local overhead is per query (about
   4 to 5 ms each: the local query, the proxy's timer, Node scheduling), not
   per request; password sign-in adds `bcrypt.compare`. Production's 95 ms
   already includes its own per-query overhead, since `/healthz` times the
   whole `SELECT 1` inside the app, so the model below uses 95 ms per query
   with nothing added.

**What this means for production (the model E5 and E9 use).** Time a request
spends at the app ≈ queries × 95 ms + CPU (bcrypt; 4.5 ms for the passkey
signature). Network time to and from the user is extra.

| Request | morgan shows: before-headers queries × 95 | Owner saw | User waits at the app: total × 95 |
|---|---|---|---|
| signed in, `/get-user` | 95 | 95 | 190 |
| signed in, cached `/rawg/games` | 95 | 96 | 190 |
| `/user-games`, `/user-review` | 190 | about 190 | 285 |
| signed out with a stale cookie, 401 | 95 | 95 | 95 |
| protected page | 95 | not reported | 95 |
| passkey `/login/verify` (audit `duration_ms` covers 4 of its queries) | 4 × 95 + 4.5 = 384.5 | 394 | 6 × 95 + 4.5 = 574.5 |
| whole passkey sign-in, options + verify | | | 8 × 95 + 4.5 = 764.5 |

All five production readings the owner gave are matched by the
before-headers count to within 10 ms. So:

- **The hypothesis is right.** A signed-in request reads the session from
  Postgres before any route runs (95 ms), even when the answer is cached in
  memory. The user-data middleware queries only once per session, so it is
  not the per-request cost; the session store is.
- **Production logs understate user-visible latency.** Every signed-in JSON
  response also waits for the session touch (rolling sessions), which happens
  after morgan stops its clock: signed-in `/get-user` is 190 ms at the app,
  not the 95 ms the log shows. An SRE reading the logs would be off by half.
- **The signed-out 401 in 95 ms** means that browser sent a cookie for a
  session that no longer exists (logout deletes the row but leaves the
  cookie), so it paid a session read for nothing. With no cookie it takes 0
  queries.

**Levers, for E5 and E9 to measure (none applied to production):**

- Database in the app's region: every query drops from 95 ms to the local
  figure. This is the biggest lever; it means moving Neon's region or the
  app's.
- Sessions in Redis in the app's region (E5): signed-in `/get-user` and
  cached RAWG go from 2 database round trips to 0, `/user-games` from 3 to 1.
- No touch (`disableTouch`, or `rolling: false`): removes one round trip,
  but sessions would then expire 24 h after sign-in instead of 24 h after
  last use. That is a security and usability decision, not a speed tweak.

## 3. The harness (B2) and what it proves

Built at commit 82f8847: `docker-compose.scale.yml`, `scripts/scale/`,
`scripts/load/signin-load.js`. Facts checked before any experiment
(smoke runs, not results):

- **Client address through three hops.** A smoke run with 2 instances, 20
  sign-ins/s for 7 s: the audit lines recorded 140 distinct client
  addresses for 140 ceremonies, all of them the simulated `10.x.y.z`
  addresses, none a proxy's. A client-sent `X-Forwarded-For: 6.6.6.6` and
  `6.6.6.6, 7.7.7.7` with simulated source 10.9.9.9: all three audit lines
  say `"ip":"10.9.9.9"`. So TRUST_PROXY_HOPS=3 behaves as in production.
- **Round robin.** Same smoke run: 70 and 70 requests on the two instances.
- **No production path.** The app containers run `node bin/www` with
  NODE_ENV=test against the compose Postgres; the image has no .env
  (`scripts/scale/Dockerfile.dockerignore`); `run.js` passes
  `--env-file scripts/scale/compose.env` so compose doesn't read the repo
  .env either, and gives docker only PATH, HOME and the experiment's
  settings. NODE_ENV=test changes one thing in the app: the session cookie
  isn't marked Secure.
- **Fixed CPU limits** (docker `cpus`): Postgres 2, load generator 2, each
  app instance 1, nginx 1, Redis 1, RAWG mock 1. docker stats reports CPU
  as a percentage of one CPU, so Postgres can reach 200%, an instance 100%.
  The Docker VM has 10 CPUs and 7.7 GB; the M4's cores are 4 performance
  and 6 efficiency cores, and the VM doesn't say which a container gets.

## 4. E1 baseline and E2 profile: predictions

**E1 question.** How many passkey sign-ins/s can one instance (1 CPU) serve
with p99 under 500 ms and errors under 0.1%, the database next to it?

**What informed the prediction.** The smoke run above: 20 ceremonies/s over
2 instances used 6% CPU per instance (about 10 ceremonies/s each), Postgres
5%, the load generator 9%. That is about 0.6% of a CPU per ceremony/s,
including idle overhead.

**Prediction.**

1. Max passing rate: **140 to 200 sign-ins/s** per instance, the same within
   15% in all 3 runs.
2. At the highest passing step the instance's CPU is at or above 90% of its
   limit, Postgres under 60% (of 200%), the load generator under 100% (of
   200%) with send-lag p99 under 10 ms. So the limit is the app instance's
   one CPU, not the database or the generator.
3. Past saturation p99 jumps by more than 10× within one step (an open-loop
   queue grows without bound once arrivals exceed service rate).
4. False accepts 0 and false rejects 0 at every step, including failing ones.

**E2 question.** Where does the instance's CPU go at saturation?

**E2 method.** One run at E1's saturation rate with `node --cpu-prof` in
the app container; the profile is summarised by self time per function,
then grouped by package (express and middleware, express-session and
connect-pg-simple, pg, @simplewebauthn and node crypto, morgan and audit
logging, Node HTTP and JSON).

**E2 prediction.**

5. No single package takes more than 35% of CPU; the signature check
   (@simplewebauthn plus crypto verify) takes under 15%. The bottleneck is
   per-request framework work on one event loop (HTTP parsing, middleware,
   session cookie signing, pg protocol, JSON, logging), spread across many
   small functions, not cryptography.
