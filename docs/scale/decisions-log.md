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

**E1 actual.** `node scripts/scale/run.js --name e1-baseline --instances 1
--rates 50,100,125,150,175,200,225,250,300,350 --runs 3 --duration 30
--warmup 5`, started 2026-12-11T03:11Z at commit aaa5508 (uncommitted: only
`.gitignore`), image node:22-slim, Docker 29.1.3 (VM 10 CPUs, 8 GB), host
Apple M4, macOS 27.0, host Node v24.14.0. Results:
`docs/scale/results/e1-baseline.json`. During the runs I edited source files
(the image was already built, so the containers didn't see them) and ran
`node test/guards.check.js` once on the host, a burst of about 2 s that may
have landed in one step of run 1 or 2.

All three runs passed every step: **max passing rate 350/s, the top of the
ladder, so one instance's limit was not found.** Per run: 54,856 legitimate
sign-ins, all 200; 2,888 attacks (tampered, phishing, replayed), all 401; 0
errors. 67,372 verify requests per run, all on the one instance; the audit
lines held 12,250 distinct client addresses per run, all simulated.

| Run | p99 (ms) at 50 / 100 / 125 / 150 / 175 / 200 / 225 / 250 / 300 / 350 per s |
|---|---|
| 1 | 19.5 / 13.7 / 15.2 / 12.6 / 113 / 10.7 / 17.3 / 36.1 / 8.6 / 22.7 |
| 2 | 18.4 / 10.5 / 73.5 / 60.6 / 9.9 / 11.7 / 265.9 / 9.3 / 178.2 / 112.9 |
| 3 | 17.9 / 108.1 / 12.6 / 91.4 / 201.6 / 9.4 / 9.4 / 239.2 / 96.5 / 198.5 |

At 350/s (runs 1, 2, 3): p50 2.8 / 2.7 / 2.9 ms, p95 5.4 / 5.6 / 8.3 ms, max
210.6 / 233.3 / 368 ms; app CPU mean 39 / 40 / 42% (max 46 / 67 / 63%),
Postgres 18 / 18 / 19%, load generator 30 / 28 / 30%, nginx 7%, send-lag p99
1.9 / 2.0 / 2.4 ms. Two single sign-ins took over 500 ms: 563.2 ms (run 2,
225/s) and 526.8 ms (run 3, 250/s).

Predictions:

1. *140 to 200/s:* **wrong**, by at least 1.75×. My estimate came from the
   smoke run, where 2 instances at 10 sign-ins/s each used 6% CPU; I took
   that as 0.6% per sign-in/s, about 6 ms of CPU per sign-in. Most of that 6%
   was fixed idle overhead. E1's slope from 50/s (16%) to 350/s (39 to 42%) is
   about 0.08% per sign-in/s: **about 0.8 ms of CPU per sign-in**, both
   requests included.
2. *CPU at 90% or more at the highest passing step:* **wrong** for the same
   reason (39 to 42%). The parts about Postgres (under 60%), the load
   generator (under 100%) and send lag (under 10 ms) held: neither was close
   to a limit.
3. *p99 jumps more than 10× past saturation:* **not tested**, saturation was
   not reached. Carried to E1b.
4. *0 false accepts, 0 false rejects:* **held**, 8,664 attacks and 164,568
   legitimate sign-ins over the three runs.

**Surprises.**

- *p99 is noisy and doesn't follow load:* 8.6 to 265.9 ms with no trend,
  while p95 stays at 15.9 ms or under. The steps with high p99 are the ones
  where the app's CPU *max* sample jumps (62 to 82%) while the mean doesn't.
  Hypothesis, to test in E1b: CFS throttling. The container's limit is
  100 ms of CPU per 100 ms period. Node's GC and libuv threads run alongside
  the main thread, so a burst can use up a period's quota early, and then the
  whole container waits for the next period: a stall of up to about 100 ms,
  more if it repeats. `run.js` now records each container's cgroup throttle
  counters (`nr_throttled`, `throttled_usec`) per step.
- *p50 falls as load rises:* 10.4 to 10.5 ms at 50/s, 2.7 to 2.9 ms at
  350/s, in all three runs. Likely the CPUs idling or clocking down between
  requests at low rates (each request then pays a wake-up), but that is not
  verified. It means low-rate latency on this laptop overstates per-request
  cost.

## 5. E1b, the baseline continued: prediction

Same as E1 with `--rates 400,500,600,700,800,900,1000,1100,1200,1400`
(stops after 2 failing steps in a row), 3 runs, now with cgroup throttle
counters per step.

1. Max passing rate **700 to 1,000/s** in every run, within 15% across
   runs. Extrapolating E1 (CPU ≈ 12% + 0.08% per sign-in/s) puts 100% of
   one CPU at about 1,100/s; queueing and throttling should break the p99
   SLO before that.
2. At the first failing step: app CPU mean at least 85%; Postgres at most
   70% (of 200%); load generator at most 120% (of 200%) with send-lag p99
   under 10 ms; nginx under 50%. So the limit is the instance's one CPU,
   and neither the generator nor Postgres.
3. From E1: past saturation p99 rises above 500 ms within one step.
4. Throttling: the app container is throttled in every step (more than 0
   throttled periods), and in each run the steps with p99 over 100 ms have
   more throttled time than that run's median step.
5. 0 false accepts and 0 false rejects at every step, failing ones included.

**E1b actual.** `node scripts/scale/run.js --name e1b-baseline --instances 1
--rates 400,500,600,700,800,900,1000,1100,1200,1400 --runs 3 --duration 30
--warmup 5`, started 2026-12-11T03:33Z at commit f638fb6 (uncommitted: only
`.gitignore`), same machine and Docker as E1. Results:
`docs/scale/results/e1b-baseline.json`. Nothing else ran on the host.

| Run | 400/s | 500/s | 600/s | 700/s | 800/s | Max passing |
|---|---|---|---|---|---|---|
| 1 | pass, p99 143.2 | pass, p99 128.7 | **fail**, p50 1,343.9, p99 2,862.2, 0 errors | fail, p99 5,177.4, 19.3% errors | (stopped) | **500** |
| 2 | **fail**, p99 908.5, 0 errors | pass, p99 176.2 | pass, p99 20.5 | fail, p99 10,029.9, 32.7% errors | fail, 38.5% errors | **600** |
| 3 | pass, p99 93.3 | pass, p99 281.5 | pass, p99 272.4 | fail, p99 5,255, 12.0% errors | fail, 34.5% errors | **600** |

App CPU mean at 600/s: 90% in run 1 (the collapsed step), 71% in runs 2 and
3; at 700/s 93% in every run. Postgres 45 to 55% (of 200%) at 700 and 800;
nginx 16 to 21%; load generator mean 47 to 81% (of 200%). Send-lag p99 was
1.6 to 2.7 ms in every step but one: 313 ms in run 2 at 700/s, where the
generator's CPU peaked at 171%. Past saturation, successful sign-ins took
4.3 to 5.1 s (p50), and failures were 500s from the app, 502s from nginx and
connections closed mid-request; no request reached the generator's 10 s
timeout. Over the three runs: 233,700 legitimate sign-ins and 12,300
attacks; **0 false accepts and 0 false rejects**, overloaded steps
included.

Predictions:

1. *700 to 1,000/s, within 15% across runs:* **wrong.** 500, 600 and
   600/s, and 500 is 17% below 600. The straight-line extrapolation from E1
   (100% CPU at about 1,100/s) was too optimistic: CPU per sign-in grows
   with load (71% at 570 ok/s means about 1.25 ms per sign-in, against the
   0.8 ms slope below 350/s).
2. *Limit is the app's CPU:* **held**, with one exception. At every
   saturated step the app was at 90 to 95% mean CPU (its limit is 100%)
   while Postgres was under 55% of its 200% and nginx under 21%. The
   exception is the generator in run 2 at 700/s (send-lag p99 313 ms, CPU
   peak 171%): that step's numbers partly measure the generator, so I don't
   use them. The 700/s steps in runs 1 and 3 (lag p99 1.6 and 1.9 ms) show
   the same failure without it.
3. *p99 above 500 ms within one step past saturation:* **held** in every
   run (for example 272.4 to 5,255 ms in run 3).
4. *Throttling:* first part **held**: the app was throttled in every step,
   8 to 61 of about 355 periods below saturation, and 236 to 369 of about
   375 at saturation (nearly every period). Second part **wrong**: below
   saturation, throttling doesn't predict the p99 spikes. Run 1 at 500/s
   had p99 128.7 ms with only 8 throttled periods; at 600/s, run 2 had 22
   throttled periods and p99 20.5 ms, run 3 28 periods and p99 272.4 ms. So
   the sub-saturation p99 spikes are still unexplained. GC pauses and the
   Docker VM's scheduling across performance and efficiency cores are the
   remaining suspects; the E2 profile includes GC time.
5. *0 false accepts and 0 false rejects:* **held.**

**What this means.**

- **One instance with one CPU on this laptop serves 500 to 600 passkey
  sign-ins/s within the SLO** (database next to it). That is the per-instance
  supply figure for the capacity plan, with the caveat that the laptop's
  core is not a Render core.
- **The knee is sharp and the failure is not graceful.** A step over the
  limit doesn't just get slower: one in five to one in three sign-ins fails
  and the rest wait about 5 s.
- **The same rate can go either way.** At 600/s, run 1 collapsed (CPU 90%,
  p50 1.3 s) while runs 2 and 3 were fine (71%, p50 2.6 to 2.7 ms). Once a
  backlog formed it didn't drain, and each sign-in cost more CPU while it
  lasted. That is a metastable failure: a burst at a rate the system
  normally handles can tip it into a state it doesn't leave. Running close
  to the knee is therefore unsafe even if the average fits; this is what
  E7's admission control is for.
- **Why the failures take about 5 s** (500s and 502s, not timeouts) is not
  yet known; E7 will capture the app and nginx error logs during overload.

## 6. E3 scale-out: prediction

**Question.** Does sign-in throughput grow with instances, and where does
it stop growing: at something in the design (one database) or at
something in this laptop (10 CPUs shared by everything, and the fixed
limits I gave the load generator, Postgres and nginx)?

**Method.** 1 instance is E1b. Then 2, 4 and 8 instances, 3 runs each,
same limits (each instance 1 CPU, Postgres 2, load generator 2, nginx 1),
rate ladders:

- 2 instances: `--rates 800,1000,1100,1200,1300,1400,1600`
- 4 instances: `--rates 1600,2000,2200,2400,2600,2800,3200`
- 8 instances: `--rates 2400,2800,3200,3600,4000,4400,4800`

**Stop rule (fixed before measuring).** After each level, look at its
first failing step in each run. The sweep stops, and the next level is not
run, if in 2 of 3 runs either the containers' mean CPU adds up to 900% or
more (90% of the VM's 10 CPUs), or the load generator, Postgres or nginx is
at 85% or more of its own limit. A limit reached that way is reported as
the laptop's or the harness's, not the design's.

**CPU budget from E1b** (per 1,000 sign-ins/s: each instance's share about
125%, Postgres about 53%, load generator about 63%, nginx about 20%):

| Instances | Rate if linear (600/s each) | Apps | Postgres (limit 200%) | Load gen (limit 200%) | nginx (limit 100%) | Total (VM 1,000%) |
|---|---|---|---|---|---|---|
| 4 | 2,400 | 300% | 127% | 151% | 48% | about 626% |
| 8 | 4,800 | 600% | 254% | 302% | 96% | about 1,252% |

**Prediction.**

1. 2 instances: max passing **1,000 to 1,200/s** in every run (1.7 to 2.0×
   one instance).
2. 4 instances: max passing **1,800 to 2,400/s** (3.0 to 4.0×); at the
   first failing step the app instances are the busiest (90% or more
   each), not the fixed-limit containers, so the stop rule does not fire
   and 8 instances run.
3. 8 instances: max passing **2,400 to 3,600/s**, well short of 8×. At the
   first failing step the stop rule fires: Postgres or the load generator
   is at 85% or more of its limit, or the total is 900% or more. **This
   limit is the laptop's (and the limits I chose), not the design's**: it
   says nothing about 8 real instances against a bigger database.
4. Round robin stays even: requests per instance within 2% of the mean.
5. 0 false accepts and 0 false rejects at every step.

**E2 actual.** `node scripts/scale/run.js --name e2-profile --instances 1
--rates 600 --runs 3 --duration 30 --warmup 5 --profile-dir <scratch>`,
started 2026-12-11T03:46Z at commit 24bb682 (uncommitted: only
`.gitignore`), the app under `node --cpu-prof` (1 ms sampling). Raw
profiles: `docs/scale/results/profiles/e2-run-{1,2,3}.cpuprofile.gz`;
summary: `node scripts/scale/profile-summary.js
docs/scale/results/profiles/e2-run-{1,2,3}.cpuprofile.gz`, saved as
`docs/scale/results/e2-profile-summary.json` (the summariser gained
inclusive group shares and write attribution after the run; it reads the
same raw files). Load results: `docs/scale/results/e2-profile.json`.

**All three runs collapsed at 600/s under the profiler**: p50 4.9 to 5.4 s,
10.4 to 27.2% errors, app CPU 94 to 98%. Without the profiler, 600/s passed
in 2 of 3 E1b runs, so the profiler's own cost tipped it over. These
profiles therefore show the instance in its overloaded state.

Shares of busy CPU (84.6 to 87.8% of samples were busy), runs 1 / 2 / 3.
Self time is time in the function itself. Inclusive means the group is
anywhere on the stack, so inclusive shares overlap and miss work after an
await (a lower bound).

| Where the CPU goes | Self | Inclusive |
|---|---|---|
| V8 garbage collector | 25.2 / 23.2 / 26.4 | same |
| express (routing, middleware chain) | 4.9 / 4.4 / 4.6 | 22.4 / 22.9 / 21.5 |
| express-session (session read, touch, save; includes connect-pg-simple) | 4.2 / 4.2 / 4.0 | 21.0 / 20.6 / 19.6 |
| pg, pg-pool, pg-protocol | 5.6 / 6.1 / 6.1 | 13.9 / 13.7 / 13.9 (pg) |
| @simplewebauthn/server (signature check and options) | 1.6 / 1.7 / 1.4 | 12.6 / 15.0 / 13.2 |
| node:crypto (WebCrypto jobs, key import, random bytes) | 10.6 / 12.8 / 11.2 | 11.1 / 13.4 / 11.9 |
| morgan and audit logging | | 6.6 / 7.4 / 6.1 (`logger` + `audit`) |

Native socket writes take 12.9 / 12.4 / 12.7% self time: to the Postgres
socket 6.4 / 6.1 / 6.3% (one `writev` per query), HTTP responses 4.8 / 4.5
/ 4.7%, logging to stdout 1.8 / 1.8 / 1.7%. In the crypto share, most of
the time is WebCrypto's async job wrapper (`jobPromise`) around SHA-256
digests and the verify, plus importing the public key on every sign-in
(`ecImportKey`, 2.1 to 2.3%), not the elliptic-curve math.

Prediction 5:

- *No single package over 35%:* **held.** The largest npm package is
  express at about 22% inclusive.
- *Signature check under 15%:* **held only just:** 12.6 / 15.0 / 13.2%
  inclusive for @simplewebauthn (run 2 is exactly at the line).
- *The bottleneck is per-request framework work spread over many small
  functions, not cryptography:* **held, with a gap.** I didn't predict the
  biggest single item: **garbage collection, a quarter of the CPU.**

**The bottleneck, named.** One instance's single CPU, spent on per-request
plumbing. Each sign-in is two HTTP requests and eight database queries,
and every one costs routing, session handling, protocol encoding,
syscalls and allocations. The garbage those allocations leave costs a
quarter of the CPU. No one function is worth optimising; making a sign-in
cheaper means fewer queries and fewer round trips per sign-in, which is
what E5 (sessions out of Postgres) tests.

**Open question:** is GC a quarter of the CPU only because the instance was
overloaded (a backlog keeps more objects alive), or always? E2b answers it.

## 7. E2b, a profile below the knee: prediction

Same as E2 at 450/s (`--rates 450`), below the knee even with the
profiler's cost.

1. All three runs pass the SLO.
2. GC's share of busy CPU is **12 to 20%**, lower than in the overloaded
   E2 profiles (23 to 26%), because no backlog keeps requests alive.
3. Apart from GC, the order of the groups is the same as in E2: express
   and express-session each about a fifth inclusive, then pg, then
   @simplewebauthn at 11 to 16%.

**E2b actual.** `node scripts/scale/run.js --name e2b-profile --instances 1
--rates 450 --runs 3 --duration 30 --warmup 5 --profile-dir <scratch>`,
started 2026-12-11T03:50Z at commit 8911154 (uncommitted: only
`.gitignore`). A first start a minute earlier was stopped before any load
ran (I had launched it so nothing would report when it finished); its
stack was torn down and nothing from it is used. Raw profiles:
`docs/scale/results/profiles/e2b-run-{1,2,3}.cpuprofile.gz`; summary
`docs/scale/results/e2b-profile-summary.json` (same command as E2); load
results `docs/scale/results/e2b-profile.json`.

| Run | SLO | p99 | App CPU | GC (share of busy CPU) | express incl. | express-session incl. | @simplewebauthn incl. | pg incl. | Logging incl. | Socket writes (Postgres / HTTP / stdout) |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | pass | 342.8 | 63% | 15.8 | 25.7 | 22.2 | 14.4 | 14.1 | 7.6 | 7.4 / 4.6 / 2.3 |
| 2 | pass | 63.8 | 63% | 15.9 | 24.7 | 22.3 | 15.0 | 14.2 | 7.1 | 6.8 / 4.8 / 2.0 |
| 3 | pass | 59.4 | 62% | 15.5 | 24.2 | 22.7 | 14.9 | 14.4 | 6.8 | 7.3 / 5.3 / 2.1 |

1. *All runs pass:* **held.**
2. *GC 12 to 20%:* **held**, 15.5 to 15.9%, against 23.2 to 26.4% in the
   overloaded E2 profiles.
3. *Same order apart from GC:* **mostly held.** express and
   express-session lead (22 to 26% each). I had pg ahead of
   @simplewebauthn; the two are level (14.1 to 15.0%), with
   @simplewebauthn 0.3 to 0.8 points ahead in every run.

**What it adds to the bottleneck story.** In steady state about one sixth
of the CPU goes to GC; under overload a quarter. That is consistent with
the metastable collapse seen in E1b: a backlog keeps more requests (and
their objects) alive, GC works harder, less CPU is left for requests, and
the backlog grows. Consistent, not proven: the profiles show the GC share
rising, not the cause and effect. A sign-in's cost breaks down to about
**a quarter routing, a fifth session handling (two Postgres queries per
request), a sixth GC, a seventh signature checking, a seventh the pg
driver, and 7% logging.**

## 8. E4 rate limits across instances: prediction

**Question.** The passkey sign-in limiter (20 requests per 5 minutes per
client address, separately for `/login/options` and `/login/verify`)
keeps its counts in each instance's memory. Behind a load balancer with 4
instances, how many sign-in attempts does one attacker address get, and
does `RATE_LIMIT_STORE=redis` bring it back to 20?

**Method.** 4 instances, `PASSKEY_LOGIN_RATE_LIMIT=20` (the production
value), one simulated attacker address sending 10 full ceremonies/s for
20 s, all attacks (tampered signature, phishing origin), no warm-up:

    node scripts/scale/run.js --name e4-<store> --instances 4 --rates 10 \
      --duration 20 --warmup 0 --runs 3 --env PASSKEY_LOGIN_RATE_LIMIT=20 \
      [--env RATE_LIMIT_STORE=redis] \
      --load-args "--single-ip 198.51.100.7 --attack-ratio 1"

"Evaluated" = the verify request got past both limiters (an answer other
than 429). Each run starts a fresh stack, so all counts start at zero.

**Prediction.**

1. Memory store: **between 40 and 80 evaluated attempts** of 200 in every
   run, 2× to 4× the limit. Each instance allows 20 options and 20
   verifies. With strict round robin and requests alternating options,
   verify, options, verify, the options would all land on two instances
   and the verifies on the other two (40). How nginx's two worker
   processes interleave decides where between 40 and 80 it ends up.
2. Redis store: **exactly 20 evaluated attempts** in every run; every
   later options call gets 429.
3. No attack is accepted (0 false accepts) with either store.

**The finding, whatever the numbers.** An in-memory limiter's budget is
per instance, so it grows with the instance count, and an autoscaler
raises it exactly when the service is busiest. For passkeys a bigger
budget doesn't make signatures guessable; what it gives away is resource
protection: every options call writes a challenge and a session row.
Severity: low for account takeover, medium for abuse of the database.

## 9. Production latency (E9), the connection budget (E6) and the latency side of Redis sessions (E5): prediction

**Question.** Production's app (Singapore) is 95 ms from its database
(Sydney), entry 1. Does the query count from E0 predict what users wait,
and what does that latency do to how many sign-ins one instance can carry?

**Setup.** The app reaches Postgres through toxiproxy (`--env
APP_PGHOST=toxiproxy`), which delays every message from the app to
Postgres by `--db-latency` ms, so each query round trip grows by that
amount. Redis, when used, is not delayed: it stands for a Redis in the
same region as the app, which is an assumption, not a measurement. One
instance, `PG_POOL_MAX` 10 unless stated, 3 runs per configuration.

From E0, per request (Postgres queries on the critical path):

| Request | Postgres sessions | Redis sessions |
|---|---|---|
| passkey `/login/options` | 2 (challenge insert, session save) | 1 |
| passkey `/login/verify` | 6 (session read, challenge delete, credential read, counter update, old-session delete, new-session save) | 3 |
| whole sign-in | **8** | **4** |
| signed-in cached `/rawg/games/:id` | **2** (session read, touch) | **0** |

**E9: sign-in at 5/s and cached reads at 20/s, latency 0 ms and 95 ms.**
Low enough that pool waits are negligible (about 4 of 10 connections busy).

    node scripts/scale/run.js --name e9-<load>-<store>-<ms>ms --instances 1 \
      --rates <5 | 20,20> --runs 3 --duration 30 --warmup 5 \
      --env APP_PGHOST=toxiproxy --db-latency <0|95> [--env SESSION_STORE=redis] \
      [--load read --load-args "--sessions 200 --ids 50"]

For reads the first step fills the cache; only the second (warm) step is
used.

1. Postgres sessions, sign-in: p50 at 95 ms minus p50 at 0 ms is
   **760 ms ± 25 ms** (8 round trips) in every run.
2. Postgres sessions, cached read: the difference is **190 ms ± 10 ms**
   (2 round trips), even though the data comes from memory.
3. Redis sessions, sign-in: **380 ms ± 20 ms** (4 round trips).
4. Redis sessions, cached read: **under 5 ms**: the request never reaches
   Postgres.
5. At 95 ms, p99 is within 100 ms of p50 in every one of these steps (no
   queueing at these rates).

**E6: the connection budget at 95 ms.** By Little's law, a pool of P
connections each held about 100 ms per query (95 ms latency plus about 5 ms
of local work, E0) completes at most P / (Q × 0.1 s) requests per second,
where Q is the queries per request. For sign-in:

| Configuration | Q | Predicted ceiling (sign-ins/s) |
|---|---|---|
| Postgres sessions, pool 10 | 8 | 12.5 |
| Postgres sessions, pool 40 | 8 | 50 |
| Redis sessions, pool 10 | 4 | 25 |

Rates: pool 10 Postgres `6,9,11,12,13,14,16,20`; pool 40 `30,40,45,48,50,52,56,60`;
Redis pool 10 `12,18,22,24,25,26,28,32`. The 500 ms p99 target is
impossible at this latency (a sign-in is at least 760 ms), so these runs
use `--slo-p99 1200` (1.5 times the unloaded sign-in).

6. Completed sign-ins/s stop growing at **12.0 to 13.2** (Postgres, pool
   10), **48 to 53** (Postgres, pool 40) and **24 to 26.5** (Redis, pool
   10), whatever the offered rate.
7. Max passing rate (p99 under 1,200 ms) is below the ceiling: **8 to 12**,
   **36 to 50** and **18 to 25** respectively. Queueing for a connection
   makes p99 climb before the ceiling is reached.
8. Past the ceiling, latency climbs to about 10 s (the pool's
   `connectionTimeoutMillis`) and then requests fail with 500s.
9. App CPU stays **under 20%** and Postgres CPU under 10% in every E6
   step: the limit is connections × latency, not CPU.

**Why it matters for capacity (B4).** At 95 ms, one instance with the
default pool carries about 12 sign-ins/s, against 500 to 600/s when the
database is next to it (E1b): a 40× gap set by distance, not code. The
connection budget, `instances × PG_POOL_MAX ≤ the database's connection
limit minus a reserve`, becomes the binding constraint well before CPU.

## 10. E3, first attempt at 2 instances: what went wrong, and E3b prediction

**First attempt not clean.** The 2-instance level ran from 03:53:10Z
(14:23:10 local) to about 14:29 at commit ad0c103. While it ran, I
committed three times (14:23:42, 14:24:37, 14:26:44). Each commit starts a
graphify rebuild of the code graph on the host, so these runs shared the
host's CPU with work I didn't account for. The results are kept, unedited,
in `docs/scale/results/e3-2-instances-attempt1.json` and reported with the
actuals, but the conclusion uses a re-run with nothing else running. The
4-instance level of that attempt never started: my toxiproxy change used a
variable before defining it (fixed in the next commit; `node --check` only
checks syntax). From now on nothing else runs on the host during a
measurement.

**A second confound the stop rule ignores.** The Docker VM has 10 CPUs, but
the M4 has **4 performance cores and 6 efficiency cores**
(`sysctl hw.perflevel0.physicalcpu` = 4, `hw.perflevel1.physicalcpu` = 6),
so "1 CPU" for a container is not a fixed amount of work. App CPU time per
sign-in has grown with total load: about 0.8 ms in E1 (350/s, 1 instance),
1.25 ms in E1b (600/s), and 1.55 to 1.72 ms in the first E3 attempt (2
instances at 800 and 1,000/s). That could be the laptop (work landing on
efficiency cores once the 4 performance cores are busy) or the app (more
GC under load).

**E3b: prediction.** One instance at 300/s, far below its knee, 3 runs
alone and 3 runs next to a separate container running 6 busy threads
(`--cpus 6`, `node:22-slim`), so total demand exceeds the 4 performance
cores while the VM still has spare CPUs. The app's own load is the same in
both, so any change comes from the host.

    node scripts/scale/run.js --name e3b-<alone|noise> --instances 1 --rates 300 \
      --runs 3 --duration 30 --warmup 5

CPU per sign-in = app mean CPU% × 10 / sign-ins per second (ms).

1. Alone: **0.7 to 0.9 ms** per sign-in, p50 under 5 ms.
2. With the busy container: CPU per sign-in **at least 25% higher** than
   alone in every run, and p50 higher.
3. The busy container gets at least 550% CPU (it isn't starved).

If 2 holds, one instance's capacity on this laptop depends on what else is
running, and E3's scale-out limit is at least partly the laptop's, not the
design's.

**E3 actual (clean re-run).** `/private/tmp/.../e3-chain.sh` ran, in order and
with nothing else on the host, the two E3 commands from section 6 and the
two E3b commands from section 10, from 04:01:32Z to 04:17:40Z at commit
db903d9 (uncommitted: only `.gitignore`). Results:
`docs/scale/results/e3-2-instances.json`, `e3-4-instances.json`,
`e3b-alone.json`, `e3b-noise.json`; the first attempt is
`e3-2-instances-attempt1.json`. Mean CPU is in % of one CPU (limits: each
app 100, Postgres 200, load generator 200, nginx 100).

| Level, run | Passing steps | First failing step | Apps | Postgres | Load gen (lag p99) | nginx | Max passing |
|---|---|---|---|---|---|---|---|
| 2, run 1 | 800 (p99 477.0), 1,000 (p99 445.5) | 1,100: p50 2,846.9, 26.3% errors | 88 / 76 | 89 | 95 (4.3 ms) | 30 | **1,000** |
| 2, run 2 | none | 800: p99 554.3, 0 errors | 72 / 74 | 69 | 56 (1.6 ms) | 23 | **none** |
| 2, run 3 | none | 800: p50 4,175.9, 23.2% errors | 94 / 69 | 85 | 103 (57.7 ms) | 28 | **none** |
| 4, run 1 | none | 1,600: 604 ok/s, 60.2% errors | 80 / 78 / 81 / 82 | 176 | 178 (1,283 ms) | 46 | **none** |
| 4, run 2 | none | 1,600: 775 ok/s, 49.0% errors | 75 / 83 / 68 / 84 | 175 | 162 (1,230 ms) | 42 | **none** |
| 4, run 3 | none | 1,600: 419 ok/s, 72.5% errors | 73 / 73 / 73 / 71 | 179 | 185 (827 ms) | 42 | **none** |

The first, contaminated attempt at 2 instances gave 1,000 / 800 / none,
the same picture.

1. *2 instances, 1,000 to 1,200/s in every run:* **wrong.** 1,000 in one
   run; the other two failed at 800/s (400 per instance, below what one
   instance carries alone).
2. *4 instances, 1,800 to 2,400/s, apps busiest, stop rule silent:*
   **wrong on every count.** Every run collapsed at 1,600/s, completing
   fewer sign-ins (419 to 775/s) than one instance alone.
3. *8 instances:* **not run.** The stop rule fired at 4: Postgres was at
   175 to 179% of its 200% (over 85%) in 3 of 3 runs, and the load
   generator at 162 to 185% with send-lag p99 of 0.8 to 1.3 s, so at 4
   instances the generator could no longer keep its schedule and the
   numbers partly measure it.
4. *Round robin within 2%:* **held at 4 instances** (within 0.5% in every
   run), **wrong at 2** (2.6%, 0.5% and 6.7%). Unverified guess: nginx's
   default passive health check (`max_fails=1`, `fail_timeout=10s`) takes
   an erroring instance out of rotation for 10 s.
5. *0 false accepts and 0 false rejects:* **held**, every step.

**E3b actual.** Same instance, same 300/s:

| Run | Alone: app CPU, ms per ceremony, p50 / p99 | Next to 6 busy CPUs: app CPU, ms per ceremony, p50 / p99, errors |
|---|---|---|
| 1 | 41%, 1.37 ms, 3.8 / 108.0 ms | 86%, 2.87 ms, 56.5 / 2,788.1 ms, 0 |
| 2 | 44%, 1.47 ms, 4.0 / 270.2 ms | 91%, 3.03 ms, 1,116.7 / 2,786.2 ms, 0 |
| 3 | 40%, 1.33 ms, 3.4 / 369.2 ms | 96%, 3.20 ms, 9,241.2 / 13,888.3 ms, 40.0% |

The busy container got 576 to 600% CPU (six `docker stats` samples).

1. *Alone, 0.7 to 0.9 ms per sign-in:* **wrong**, 1.33 to 1.47 ms per
   ceremony. **Correction to section 10:** its "0.8 ms in E1" was E1's
   marginal slope, while the other figures there are averages. E1's
   average at 300 to 350/s is 1.11 to 1.30 ms per ceremony, so on one
   instance the average is flat at about 1.2 to 1.5 ms from 300 to 600/s;
   it rises to 1.5 to 2.0 ms only once 2 or more instances run.
2. *At least 25% more CPU per sign-in next to the busy container:*
   **held, by far more:** 2.1 to 2.4 times as much. All three runs failed
   the SLO at 300/s, half of what the instance carries alone, and run 3
   collapsed.
3. *Busy container not starved:* **held** (576 to 600%).

The app and its load were identical; only the rest of the machine
changed. The mechanism is either the macOS scheduler moving the VM's CPU
threads onto the 6 efficiency cores, or the host time-slicing the VM's CPU
threads (time a guest can't see, so it shows as CPU use). These runs can't
tell which.

**Answer: design or laptop?** **The scale-out limit in E3 is the
laptop's.** Two instances already put about 4.5 to 5 CPUs of demand on a
machine with 4 performance cores, and E3b shows that busy neighbours alone
halve one instance's capacity. What E3 does not show is how the design
scales; that needs separate machines. What carries over to the design:

- **Per instance**: 500 to 600 sign-ins/s per CPU with a database next to
  it (E1b), measured while the rest of the machine was mostly idle.
- **Per sign-in on the shared database**: about 0.5 ms of Postgres CPU
  (0.50 to 0.57 ms per ceremony at E1b's passing steps, 8 queries), 0.71
  to 0.77 ms on the busier host of E3. A linear estimate, not a
  measurement: one Postgres core would carry roughly 1,300 to 2,000
  sign-ins/s.
- **The load generator** costs about as much CPU per sign-in as Postgres
  (0.55 to 0.87 ms), so on one machine the harness competes with what it
  measures; that is why the 4-instance level is unusable.

**What this changes for the rest of Stage B.** Anything over about 2
instances at high load on this laptop measures the laptop. E4 (10
requests/s) and E8's cache behaviour are unaffected; E5 compares the two
session stores at a fixed, light rate across 4 instances (cost per sign-in
and latency), not at maximum throughput.

**E4 actual.** The two commands from section 8 (`--name e4-memory`, then
`--name e4-redis --env RATE_LIMIT_STORE=redis`), started 04:19:39Z and
04:21:00Z at commit 7db147e (uncommitted: only `.gitignore`). Results:
`docs/scale/results/e4-memory.json`, `e4-redis.json`. Every ceremony came
from the one address 198.51.100.7 (the app's audit lines saw 1 distinct
client address in every run), 200 attack ceremonies per run.

| Store, run | Options refused (429) | Verify refused (429) | **Evaluated** (verify answered 401) | Accepted |
|---|---|---|---|---|
| memory, 1 | 120 | 4 | **76** | 0 |
| memory, 2 | 120 | 5 | **75** | 0 |
| memory, 3 | 120 | 0 | **80** | 0 |
| Redis, 1 | 180 | 0 | **20** | 0 |
| Redis, 2 | 180 | 0 | **20** | 0 |
| Redis, 3 | 180 | 0 | **20** | 0 |

1. *Memory store, 40 to 80 evaluated:* **held**, at the top: 75 to 80,
   3.75 to 4 times the limit. Exactly 80 options got through in every run
   (20 per instance), and the verifies spread over all four instances (17
   to 24 each), so nginx's two workers mix the traffic enough that the
   2-instance case I described doesn't happen.
2. *Redis store, exactly 20:* **held** in every run.
3. *No attack accepted:* **held.**

**Security finding: rate limit multiplies with the instance count.**

- *What:* the passkey sign-in limiter counts in each instance's memory. An
  attacker behind a load balancer gets the limit once per instance: 4
  instances gave one address 75 to 80 attempts in 5 minutes against a
  limit of 20.
- *Exposure today:* none. Production runs one instance. It becomes real
  as soon as a second instance runs, and with autoscaling the budget grows
  exactly when the service is under load.
- *Impact:* low for account takeover: a passkey signature can't be
  guessed, and no attack was accepted in any experiment. Medium for
  abuse: every options call writes a challenge row and a session row to
  the database, so the limiter is what protects the database.
- *Fix:* `RATE_LIMIT_STORE=redis` keeps one shared count (exactly 20 in
  3 of 3 runs here, and in `test/redis-stores.check.js`, which CI runs).
  Opt-in; the default stays as today. **Not tested:** what the limiter
  does if Redis fails after startup (at startup the app refuses to start).

## 11. E5 Postgres vs Redis sessions at 4 instances: prediction

**Question.** What does moving sessions out of Postgres change, at
4 instances? Section 9 covers latency at production's 95 ms; this covers
the CPU cost. E3 showed maximum throughput at 4 instances measures the
laptop, so this compares the two stores at a fixed light rate.

    node scripts/scale/run.js --name e5-<postgres|redis> --instances 4 \
      --rates 600 --runs 3 --duration 30 --warmup 5 [--env SESSION_STORE=redis]

Total demand at 600/s is about 2 CPUs, within the 4 performance cores.
Cost per ceremony = mean CPU% × 10 / 600 (ms), apps summed. A sign-in
makes 8 Postgres queries with Postgres sessions and 4 with Redis sessions
(section 9).

1. Postgres CPU per ceremony is **0.45 to 0.75 ms** with Postgres
   sessions, and **35 to 60% of that** with Redis sessions.
2. App CPU per ceremony (4 apps summed) is **5 to 25% lower** with Redis
   sessions.
3. Redis uses under **0.15 ms** of CPU per ceremony.
4. Both pass the SLO in every run with p50 under 10 ms.
5. 0 false accepts and 0 false rejects.

**E5 actual.** The two commands from section 11, started 04:23:23Z and
04:25:33Z (2026-12-11) at commit ea3e319 (uncommitted: only `.gitignore`).
Results: `docs/scale/results/e5-postgres.json`, `e5-redis.json`. Cost per
ceremony = mean CPU% × 10 / 600. docker stats reports whole percents, so
each Postgres figure carries about ±0.01 ms of rounding.

| Run | Postgres CPU per ceremony: Postgres sessions / Redis sessions (ratio) | App CPU per ceremony, 4 apps: Postgres / Redis sessions (change) | Redis | p50 / p99 ms: Postgres / Redis sessions |
|---|---|---|---|---|
| 1 | 0.583 / 0.383 ms (66%) | 1.750 / 1.867 ms (+6.7%) | 0.067 ms | 2.9 / 24.1, 2.8 / 18.0 |
| 2 | 0.583 / 0.417 ms (72%) | 1.817 / 1.900 ms (+4.6%) | 0.067 ms | 3.1 / 15.6, 2.8 / 35.6 |
| 3 | 0.567 / 0.383 ms (68%) | 1.733 / 1.883 ms (+8.7%) | 0.067 ms | 3.0 / 15.4, 2.8 / 14.2 |

(Runs paired in the order they ran.)

1. *Postgres CPU 35 to 60% of the Postgres-session figure:* **wrong**, 66
   to 72%. Halving the queries took a third off Postgres's CPU, not half.
2. *App CPU 5 to 25% lower with Redis sessions:* **wrong, wrong
   direction**: 4.6 to 8.7% higher in every run.
3. *Redis under 0.15 ms per ceremony:* **held** (0.067 ms).
4. *Both pass the SLO, p50 under 10 ms:* **held.**
5. *0 false accepts, 0 false rejects:* **held.**

**First evidence for miss 1, from data already on file.** A straight line
through E1's Postgres CPU against rate (10 steps, 50 to 350/s, one
instance) crosses zero load at 7.0 to 8.3% of a CPU in the three runs, with
a slope of 0.30 to 0.35 ms per ceremony. So Postgres has a fixed cost (its
background processes and idle connections) that doesn't shrink when
sessions leave. If the same 7 to 8 points apply here, the per-ceremony part
falls from about 27 to about 16 points: close to half. E5b tests this
directly, along with which statements cost what and what the Redis client
costs in the app.

## 12. E5b, explaining the E5 misses: prediction

**Method.** 4 instances, two steps (150/s, then 600/s), 3 runs per store,
with per-statement statistics in Postgres (`pg_stat_statements`) and the
apps under the CPU profiler (which slows the apps but not Postgres):

    node scripts/scale/run.js --name e5b-<postgres|redis> --instances 4 \
      --rates 150,600 --runs 3 --duration 30 --warmup 5 \
      --env PG_PRELOAD=pg_stat_statements --profile-dir <scratch> \
      [--env SESSION_STORE=redis]

Disclosure: before writing this I ran a 5-second smoke check of the
statement capture (1 instance, 20/s, Postgres sessions, not kept). It
showed the session statements at about 42% of execution time and the
challenge insert as the costliest statement per call.

1. **Fixed cost.** The line through each run's 150/s and 600/s Postgres
   CPU crosses zero load at **4 to 12% of a CPU** for both stores, within
   4 points of each other, and the per-ceremony slope with Redis sessions
   is **45 to 60%** of the slope with Postgres sessions.
2. **Statements.** With Postgres sessions, at 600/s, the session
   statements take **35 to 50%** of Postgres execution time, and the
   challenge insert (which also deletes expired challenges) costs the most
   per call.
3. **App side.** With Redis sessions the Redis client (`@redis/client`,
   inclusive) takes **8 to 20%** of the apps' busy CPU, while the pg
   driver's share falls by only **2 to 6 points**: the Redis client costs
   the apps more than the four queries it replaces.
4. App CPU per ceremony is again higher with Redis sessions, by **2 to
   10%** (profiler on, so only the direction and rough size compare).

**E5c, Postgres at rest: prediction.** (Asked for by the owner after E5b;
E5b's actuals are recorded below once the advisor has seen its misses.
Written after seeing E5b's raw numbers.) The E5 stack (4 instances) with
no load at all, 3 runs per store, CPU sampled over 30 s after 5 s:

    node scripts/scale/run.js --name e5c-idle-<postgres|redis> --instances 4 \
      --rates 0 --runs 3 --duration 30 --warmup 5 [--env SESSION_STORE=redis]

1. Postgres at rest uses **1 to 9% of a CPU** in every run, and the two
   stores are within 2 points of each other.
2. Subtracting each store's mean idle CPU from its E5 figure at 600/s, the
   Redis-session share of the remaining Postgres CPU is **50 to 65%** (the
   advisor's estimate of a fixed 7.5% gives about 59%).

**E5b actual.** The two commands from section 12, started 00:52:04Z and
00:56:09Z (2026-12-16) at commit 8791026 (uncommitted: only `.gitignore`).
Results: `docs/scale/results/e5b-postgres.json`, `e5b-redis.json` (each
run's statements and profile summaries are in the file); raw profiles
`docs/scale/results/profiles/e5b-<store>-run-<r>-app-<n>.cpuprofile.gz`.
Timing: no graphify rebuild ran during E5b (its log was last written at
00:51:58Z). I wrote `scripts/scale/rtt-check.js` and
`scripts/scale/latency-budget.js` during e5b-postgres (00:53:32Z and
00:54:28Z), so the e5b-redis image contained them; nothing ran them.

At 600/s (CPU in % of one CPU, apps summed):

| Store, run | Postgres | Apps | Load gen (lag p99) | p99 | SLO |
|---|---|---|---|---|---|
| Postgres sessions, 1 | 58 | 159 | 52 (28.6 ms) | 578.9 | fail |
| Postgres sessions, 2 | 55 | 145 | 49 (37.0 ms) | 830.2 | fail |
| Postgres sessions, 3 | 42 | 120 | 44 (2.3 ms) | 86.3 | pass |
| Redis sessions, 1 | 53 | 198 | 78 (35.0 ms) | 408.9 | pass |
| Redis sessions, 2 | 26 | 120 | 42 (8.0 ms) | 173.7 | pass |
| Redis sessions, 3 | 21 | 102 | 34 (1.3 ms) | 16.2 | pass |

e5b-postgres also failed at 150/s in run 2 (p99 796 ms, send-lag p99 37
ms). E5 passed every step at 600/s. In both stores every container got
cheaper from run 1 to run 3. I can't explain that drift (Docker Desktop had
been started minutes earlier, which may or may not matter), so **E5b's
absolute CPU figures are not used**; the E5 figures (2026-12-11, tight
across runs) stand. What survives the drift is the split between
statements within each run.

1. *Fixed cost from two points (4 to 12%, equal within 4; slope ratio 45
   to 60%):* **wrong.** Intercepts −3.3, 12.3 and 8.7 (Postgres sessions)
   and −4.3, 3.3 and 5.0 (Redis sessions); slope ratios 94, 53 and 48%. A
   negative intercept means the two-point line is noise here. E5c replaces
   it.
2. *Session statements 35 to 50% of execution time; challenge insert the
   costliest per call:* **held**, at the low edge: 35.4, 37.7 and 35.7%.
   Per call (µs, runs 1 / 2 / 3, Postgres sessions): challenge insert 73 /
   94 / 56, session save 22 / 31 / 16, counter update 16 / 21 / 12,
   credential read 12 / 16 / 10, challenge delete 11 / 16 / 9, session
   read 10 / 15 / 9, old-session delete 8 / 13 / 7.
3. *@redis/client 8 to 20% inclusive; pg's share falls only 2 to 6
   points:* **wrong on both parts.** @redis/client was 6.6 to 7.3%
   inclusive; pg's inclusive share fell 5.2, 6.7 and 6.5 points.
4. *App CPU per ceremony 2 to 10% higher with Redis sessions:* **wrong**:
   +24.5%, −17.4% and −15.0% (paired by run order), drift in both
   directions.

**E5c actual.** The two commands from the E5c prediction, started
01:04:23Z and 01:06:34Z at commit 7182073 (uncommitted: only
`.gitignore`). Results: `docs/scale/results/e5c-idle-postgres.json`,
`e5c-idle-redis.json`. Postgres at rest: 3, 3 and 4% (Postgres sessions);
3, 3 and 3% (Redis sessions).

1. *1 to 9%, stores within 2 points:* **held.**
2. *Idle-subtracted Redis share 50 to 65%:* **held in 2 of 3 runs**: 63%,
   69% and 65% (E5 runs 1 to 3; Postgres per ceremony 0.528, 0.528 and
   0.511 ms with Postgres sessions, against 0.333, 0.367 and 0.333 ms).
   Correction to the prediction's wording: the 7.5% estimate came from the
   owner's note, not the advisor. It is refuted: Postgres at rest costs 3
   to 4%, so E1's straight-line intercept (7 to 8%) overstated the fixed
   cost about twofold.

**Why E5 missed, with the evidence.**

- *Postgres CPU fell by a third, not half.* Not mainly a fixed cost (at
  rest Postgres uses 3 to 4%, which moves the ratio only from 66 to 72%
  to 63 to 69%). The session statements are the cheapest per call (7 to 31
  µs against 39 to 102 µs for the challenge insert, which also deletes
  expired challenges), so the four of them carry about 36% of execution
  time. Removing about 36% of the work fits a cut of about a third.
  Caveat: statement execution time is only about a fifth to a quarter of
  Postgres's CPU per ceremony (the rest is parsing, protocol, commit and
  WAL, and waking up for each query), so this supports the explanation
  rather than proving it.
- *App CPU went up 5 to 9%, not down.* Profile self time shows a swap of
  drivers, not a saving: the pg driver's self time falls by 2.3 to 3.5
  points of busy CPU, and node-redis plus the store add 3.3 to 3.6 (2.35 to
  2.53 + 0.95 to 1.07). The store's inclusive share (about 16%) is not
  usable: it calls express-session's callback inside its own promise
  handler, so the rest of the request is charged to it. E5's +5 to 9% is
  not explained within today's noise. It is small, and no decision
  depends on it.

**Conclusion.** On CPU, Redis sessions are a modest win: about a third off
Postgres's CPU per sign-in (E5), and no clear change in the app. Any real
case for them is latency, which E9 tests.

**Advisor (consulted because predictions missed by more than 25%):** E5b
is not re-run, because no decision depends on it. Conclusions come from
E5, E5c and E5b's statement split.

## 13. The target, and checking the instrument before E9: prediction

**The target (SLO), set before any further run** (now
`docs/scale/capacity-plan.md`, section 0): 99% of passkey verify requests
complete in under 500 ms of server time, options requests the same, error
rate under 0.1%. Server time is send to last byte. The whole ceremony is
reported separately. Every later run is judged against it.

**Model check against production's 392 ms.** The production audit line's
`duration_ms` (394 in entry 1) covers 4 of verify's 6 database round trips:
the challenge delete, the credential read, the counter update and the old
session's delete, plus the signature check. The model predicted 4 × 95 +
4.5 = 384.5 ms; production logged 394 ms (2.5% more; entry 2). So "about 4
× 95 per request" describes the handler, not the request: the verify
request also reads the session before the handler and saves the new one
after it, 6 round trips in all.

What the target implies at 95 ms, before measuring:

| Request | Round trips (Postgres sessions) | To the last byte | Against 500 ms |
|---|---|---|---|
| options | 2 | about 200 ms | passes |
| verify | 6 | about 575 ms | **fails at any load** |
| verify, as morgan logs it | 5 | about 480 ms | appears to pass |
| verify with Redis sessions | 3 | about 290 ms | passes |

**Two ceilings for every E9 configuration:**

- the **SLO ceiling**: the highest rate that meets the SLO (may be none);
- the **throughput ceiling**: the highest rate at which legitimate
  sign-ins *completed inside the measured window* reach 99% of those
  offered, with errors under 0.1%. Little's law predicts this one. It is
  counted by completion time because the load generator waits for every
  scheduled sign-in, so the scheduled rate stays at the offered rate until
  requests start timing out after 10 s.

E9 runs without attacks (`--load-args "--attack-ratio 0"`): with the
default 5% attack mix, completed sign-ins can never reach 99% of the
offered rate, and an attack makes fewer queries than a sign-in, which
muddies Little's law.

**Harness changes for this** (committed with this prediction):
`signin-load.js` times options and verify separately, send to last byte,
and counts completions by finish time; `run.js` judges each step against
the SLO above, records whether it keeps up, and stops after two steps in a
row that do neither; `meta.js` records the host's load average at start;
`test/helpers/db-proxy.js` can trace each query.

**The instrument question.** E9's first run (toxiproxy at 0 ms added
latency, 5 sign-ins/s, `docs/scale/results/e9-signin-postgres-0ms.json`,
2026-12-11T04:27:43Z, commit ea3e319) had p50 23.4, 24.9 and 25.4 ms,
against about 3 ms in E5 without toxiproxy. E5 ran at 600/s though, not
5/s. The rest of the E9 chain never ran (the session running it ended);
no other E9 results exist.

Candidates and what I expect:

- *Nagle's algorithm with delayed ACKs:* unlikely. pg sets `TCP_NODELAY`
  on its socket (`node_modules/pg/lib/connection.js` line 43), Go (which
  toxiproxy is written in) sets it by default, and so does Postgres.
- *Toxiproxy's own cost:* small, well under a millisecond per round trip.
- *The low rate itself:* at 5/s every container sits idle between
  requests, and an idle Docker VM on macOS takes time to wake its CPUs.
  Disclosure: a 5-second smoke check of the statement capture (section 12),
  direct to Postgres at 20/s, showed p50 about 20 to 24 ms, which points
  here. Two more smoke checks preceded this prediction and are not
  measurements: the new per-request timing (direct, 20/s) showed a
  ceremony p50 of 19.2 ms (options 7.1, verify 8.8), and the latency-budget
  script's own proxy check showed +97.3 ms per round trip at 95 ms.

**Method.** `node scripts/scale/rtt-check.js --runs 3 --latency 95`: one
connection inside the compose network sends `SELECT 1` and the
parameterised `SELECT $1::int` one at a time (300 back to back, then 60
with 200 ms gaps; 20 warm-up queries not kept), direct and through
toxiproxy, at 0 ms and 95 ms added. Plus the direct sign-in baseline at the
same rate as E9:

    node scripts/scale/run.js --name e9-direct-5 --instances 1 --rates 5 \
      --runs 3 --duration 30 --warmup 5 --load-args "--attack-ratio 0"
    node scripts/scale/run.js --name e9-toxi0-5 --instances 1 --rates 5 \
      --runs 3 --duration 30 --warmup 5 --load-args "--attack-ratio 0" \
      --env APP_PGHOST=toxiproxy --db-latency 0

(The toxiproxy 0 ms baseline is re-run so both sides have the same
settings and the per-request fields.)

**Pass criterion.** Toxiproxy passes if, in every run and for both query
types, its p50 round trip is within ±5 ms of direct + the configured
latency (so 0 ± 5 ms at 0 ms added, 95 ± 5 ms at 95 ms added).

**Prediction.**

1. Back to back, direct p50 is 0.1 to 0.5 ms, and toxiproxy at 0 ms adds
   **0.05 to 1 ms** at p50 for both query types.
2. At 95 ms, toxiproxy's p50 is direct + **95 to 97 ms**. **Pass.**
3. With 200 ms gaps, round trips are slower than back to back for both
   direct and proxied connections, by **0.2 to 3 ms**, and toxiproxy's
   extra cost stays under 1.5 ms.
4. At 5/s, the direct ceremony p50 is **18 to 30 ms**, and the toxiproxy
   0 ms runs are within **5 ms** of it at p50 (ceremony, options and
   verify): the gap against E5 comes from the low rate, not the proxy.
5. **The low-rate penalty is the platform, not the app.** E1 already shows
   it: p50 fell steadily with load, from 10.4 to 10.5 ms at 50/s to 2.7 to
   2.9 ms at 350/s (`e1-baseline.json`). Production shows no such penalty:
   a one-query request logs 95 ms against a 95 ms round trip (entry 1), so
   production's local overhead is about a millisecond. My explanation is
   that an idle Docker VM on macOS has to wake its CPUs for each hand-off
   between containers, and a sign-in has many: client to nginx's three
   hops to the app and back, twice, plus 8 app-to-Postgres round trips.
   Test: prediction 3's paced round trip. If one idle hand-off costs 0.5
   to 1.5 ms, about 20 of them account for most of the gap. A laptop
   artefact, then, not a production finding.
6. Consequence if 1 to 4 hold: nothing needs subtracting beyond
   toxiproxy's sub-millisecond cost, as long as each latency result is
   compared with a 0 ms baseline at the same rate.

**What the advisor changed (consulted before this design, and after E5b
missed):** the SLO is per request and its clock stops at the last byte
(not at the headers, where morgan stops); the throughput ceiling is
counted by completion time and E9 runs without attacks; the instrument
check compares direct and toxiproxy at the same rate; the low-rate penalty
is tested against production's own numbers rather than assumed to carry
over; the Node proxy used for the latency budget must meet the same ±5 ms
test; E5b is not re-run, and Postgres at rest was measured directly (E5c)
instead of inferred from a two-point line; the host's load average is
recorded with every result. Advisor consults still to come: before E9's
design, before the fix comparison, before the Redis failure test, on any
miss over 25%, and before the final report.

**Section 13 actual.** All runs at commit fc74e6f (uncommitted: only
`.gitignore`), 2026-12-16 01:16:57Z to 01:32:00Z, Node v24.14.0. Results:
`docs/scale/results/rtt-check.json`, `e9-direct-5.json`, `e9-toxi0-5.json`.
p50 round trips in ms, runs 1 / 2 / 3.

1. *Direct back to back 0.1 to 0.5 ms; toxiproxy adds 0.05 to 1 ms:*
   **partly wrong, on the low side.** Direct was faster than predicted:
   simple 0.05 / 0.03 / 0.03, extended 0.11 / 0.09 / 0.10. Toxiproxy added
   0.16 / 0.09 / 0.08 (simple) and 0.02 / 0.03 / 0.03 (extended), so the
   proxy itself costs even less than predicted.
2. *At 95 ms, toxiproxy adds 95 to 97 ms; pass:* **the range is wrong; the
   pass holds.** Added (toxiproxy minus direct, same query type and pacing):
   back to back 98.53 / 99.16 / 99.08 (simple), 98.74 / 98.60 / 99.17
   (extended); paced 99.22 / 97.76 / 98.22 (simple), 97.86 / 98.72 / 98.12
   (extended). All 12 are within the ±5 ms criterion. Each simulated round
   trip is therefore about 98 to 99 ms, 3 to 4% above production's 95 ms
   median, and E9's predictions use the measured value, not 95. Cause of
   the extra 3 to 4 ms not established; about 1 ms of it matches the idle
   penalty in 3 (every query waits 95 ms with nothing else to do).
3. *Paced slower by 0.2 to 3 ms; toxiproxy's extra under 1.5 ms:*
   **held.** Paced minus back to back at 0 ms: direct 0.98 to 1.07,
   proxied 1.00 to 1.34. Toxiproxy's extra when paced: 0.10 to 0.30.
4. *Direct ceremony p50 18 to 30 ms; toxiproxy at 0 ms within 5 ms:*
   **held.** Ceremony p50 direct 21.5 / 21.7 / 25.4, toxiproxy 23.9 /
   23.8 / 23.6 (+2.4, +2.1, −1.8 paired by run). Options 8.5 / 8.4 / 9.1
   against 9.2 / 8.8 / 9.4; verify 9.7 / 9.8 / 11.8 against 10.8 / 10.6 /
   10.5. All six runs met the SLO. Toxiproxy run 1 had a load-generator
   hiccup (send lag p99 36.3 ms, ceremony p99 91.3 ms).
5. *The low-rate penalty is per container hand-off, a laptop artefact:*
   **partly wrong.** The idle cost is real and is not toxiproxy's: about 1
   ms per idle round trip (0.5 ms per hand-off). But the per-request
   timings contradict counting hand-offs: verify makes 4 more queries than
   options yet is only 1.2 to 2.7 ms slower, which the signature check
   alone (about 2.3 ms in the latency-budget smoke check) covers. So the
   penalty is paid about once per request (roughly 7 ms), not once per
   query, and it is **not yet explained**. What bounds production: there
   a one-query request logs 95 ms against a 95 ms round trip, so inside
   the app production has no 7 ms per-request penalty; nothing here covers
   what happens before the request reaches the app. **Decision impact:
   none**, as long as every latency result is compared with a 0 ms baseline
   at the same rate. At 95 ms it is under 4% of verify's time, and the SLO
   verdict for verify depends on a 75 ms margin. A test that tells the
   options apart (the app's own morgan time at 5/s) needs its own
   prediction and an advisor check first.
6. *Nothing to subtract beyond toxiproxy's sub-millisecond cost:* **held,
   with the correction from 2**: at 95 ms configured, a round trip is 98
   to 99 ms.

The instrument passes: E9 results count.

**Open question: the low-rate penalty (owner's decision, 2026-12-16: not
investigated further now).** At 5/s each sign-in request costs about 7 ms
more than at high rates, paid about once per request rather than once per
query (section 13, actual 5). One hypothesis: the request's hand-offs
through the three-hop chain in front of the app (load generator to nginx,
nginx to app, and back), each waking an idle container. Untested. It
changes no decision while every latency result is compared with a 0 ms
baseline at the same rate.

## 15. Calibrating toxiproxy to production's 95 ms: prediction

At 95 ms configured, toxiproxy's round trip measured 98.58 to 100.04 ms at
p50 (12 readings: 2 query types × 2 pacings × 3 runs; median about 99.2),
so it adds 3.6 to 5.0 ms above its setting. The owner asked for a setting
that gives a measured 95 ms p50 round trip (±1 ms), used for every E9 run
so results compare directly with production's 95 ms median.

Toxiproxy only takes whole milliseconds. Taking the extra as fixed, 91 ms
should give 94.6 to 96.0 ms.

    node scripts/scale/rtt-check.js --runs 3 --latency 91 --out rtt-calibrate-91

**Pass:** all 12 toxiproxy p50 readings at 91 ms within 94 to 96 ms.

**Prediction:** p50 **94.5 to 96.1 ms**, median of the 12 about 95.2;
pass, with the paced readings the likeliest to reach 96. If it fails, the
next try is 90 ms with its own prediction.

**Section 15 actual.** 2026-12-16 05:01:14Z to 05:11:52Z, commit a085cd8
(uncommitted at start: only `.gitignore`). The script read `--out` as a
number and wrote `NaN.json`; I renamed it `rtt-calibrate-91.json` (contents
unchanged, the exact command is in its meta) and fixed the parsing.
Disclosure: about 2 minutes in, I wrote `utils/server-timing.js`,
`test/timing.check.js` and edits to `app.js` and `config.js`. The image had
already been built and nothing ran them.

Toxiproxy p50 round trip at 91 ms, runs 1 / 2 / 3:

| Query, pacing | p50 (ms) |
|---|---|
| simple, back to back | 94.65 / 94.48 / 94.40 |
| simple, every 200 ms | 95.09 / 95.25 / 94.83 |
| extended, back to back | 94.73 / 94.82 / 95.40 |
| extended, every 200 ms | 96.05 / 95.88 / 94.67 |

Median of the 12: **94.8 ms**.

- *Prediction (94.5 to 96.1, median about 95.2):* **partly wrong**: two
  readings fell 0.02 and 0.10 ms below the range, and the median came in
  0.4 ms lower than predicted.
- *Pass (all 12 within 94 to 96):* **failed by 0.05 ms on one reading**
  (extended, paced, run 1: 96.05). No whole-millisecond setting does
  better: the 12 readings spread over 1.65 ms, so 90 ms would put 7 of
  them below 94 and 92 ms would put 5 above 96.
- **Decision: 91 ms for every E9 run, as a judgment call**, because the
  test I set in advance failed. Two reasons: no whole-millisecond setting
  does better, and the three extended back-to-back readings, the closest
  match to how a sign-in's parameterised queries arrive, are all within
  94 to 96 (94.73, 94.82, 95.40). The median round trip is 94.8 ms.

## 16. E9: the latency model at production's round trip: prediction

(No section 14: that number went to a draft that was never committed.)

**Question.** Does "round trips × 95 ms" predict what each sign-in request
costs at production's database distance, and what rate does one instance
sustain? One instance, `PG_POOL_MAX` 10 (the default), no attacks
(`--attack-ratio 0`), the app reaching Postgres through toxiproxy at
**91 ms**, the setting that measured a 94.8 ms median round trip (section 15).
Redis, when used, is reached directly: in production it would be Render Key
Value in the app's own region.

**Completion counting and earlier results (owner's question).** The old
result files hold summaries only, so completions can't be recounted
exactly. The most the two counts can differ is the slowest sign-in divided
by the step length (sign-ins straddling the window's edges; at a steady
rate those at the start and end cancel). For every step that met the SLO
that bound is at most: E1 1.9% (run 2, 225/s, max 563 ms); E1b 1.9%
(run 3, 600/s); E3 2 instances 3.0% (run 1, 800/s, max 912 ms); E5 0.4%.
No conclusion rested on a throughput figure within those margins, so
counting completions changes none of them. Steps that collapsed (max 3 to
16 s) could differ by 10 to 53%, but they already failed on latency and no
capacity figure was taken from them. (Owner's expectation: no material
change where p99 was well under the step length. Agreed.)

**E9a, latency at 5/s** (3 runs each; the Postgres-session 0 ms baseline
is `e9-toxi0-5`, section 13, same command):

    node scripts/scale/run.js --name e9a-<store>-<0|95>ms --instances 1 \
      --rates 5 --runs 3 --duration 30 --warmup 5 --load-args "--attack-ratio 0" \
      --env APP_PGHOST=toxiproxy --db-latency <0|91> --env SESSION_STORE=<postgres|redis>

Runs: `e9a-postgres-95ms`, `e9a-redis-0ms`, `e9a-redis-95ms` ("95ms" names the measured round trip; the setting is 91).

Predicted p50 at 95 ms minus p50 at 0 ms, same store and rate:

| | Postgres sessions | Redis sessions |
|---|---|---|
| options | **+190 ± 10 ms** (2 round trips) | **+95 ± 8 ms** (1) |
| verify | **+570 ± 20 ms** (6) | **+285 ± 15 ms** (3) |
| ceremony | **+760 ± 25 ms** (8) | **+380 ± 20 ms** (4) |

1. Those differences hold in every run.
2. SLO at 5/s: Postgres sessions **fail** (verify p99 over 500 ms; options
   pass); Redis sessions **pass** (verify p99 under 500 ms).
3. p99 is within 60 ms of p50 for each request type at 95 ms (no queueing
   at 5/s).

**E9b, the ceiling with Postgres sessions:**

    node scripts/scale/run.js --name e9b-postgres-pool10 --instances 1 \
      --rates 4,8,10,11,12,13,14,16,20 --runs 3 --duration 30 --warmup 5 \
      --load-args "--attack-ratio 0" --env APP_PGHOST=toxiproxy --db-latency 91

Little's law: each query holds a pool connection for one round trip, and a
sign-in makes 8 queries, so it needs 8 × 0.0948 = 0.758 connection-seconds;
10 connections give at most 10 / 0.758 = **13.2 sign-ins/s**. The
load generator stops a step after two in a row that neither meet the SLO
nor keep up, so the run should end at 14 and 16/s.

4. Throughput ceiling (highest step that keeps up): **12 or 13/s** in
   every run.
5. At 14 and 16/s (where the run should stop), completed sign-ins per
   second stay **flat at 12.3 to 13.4**, with **no errors**. Each of a
   sign-in's 8 queries queues for the pool again, so the queue holds
   about one query per sign-in in flight. At 16/s the backlog grows by
   about 2.8 sign-ins a second, so by the end of a 35 s step it reaches
   about 100: a wait of about 1 s per query and 7 s per sign-in. That is
   below the 10 s pool and load-generator timeouts, so the pool stays
   busy and nothing gives up mid-ceremony. (If requests did time out,
   completions would fall below 13.2, because abandoned sign-ins have
   already used connection time. I predict they don't.)
6. SLO ceiling: **none**: verify fails at every rate.
7. App CPU stays **under 15%** and Postgres CPU **under 10%** at every
   step: the limit is connections × round trip, not CPU.

**E9c, the latency budget of one sign-in:**

    node scripts/scale/latency-budget.js --runs 3 --latency 93 --signins 21 --check 100

The app on the host against the local test Postgres through the Node test
proxy, one sign-in at a time, every query timed at the proxy. **This run
does not use toxiproxy at 91 ms**, unlike the rest of E9: per-query timing
needs the Node proxy (`test/helpers/db-proxy.js` traces each query), so it
is calibrated on its own: its own check gave 97.4 ms at 95 ms set (one
smoke reading), so **93 ms** is set, and the run counts only if each
run's check reads 94 to 96 ms at p50.

8. The check reads **94.5 to 96.3 ms**.
9. Each of the 8 queries takes **94 to 99 ms** at the median; the
   signature check (`verify_ms`) **1 to 6 ms** (production: 4.5);
   everything else **under 15 ms** per request; the handler's
   `duration_ms` **383 to 400 ms** (production: 394).

**What the advisor changed (consulted before E9's design):**
- the Server-Timing work was tested and committed before E9, so no E9
  image contains uncommitted code, and nothing in the repo changes while
  the E9 chain runs (I had written files during two earlier runs; neither
  was affected, since the images were already built);
- prediction 5 now names a specific behaviour above capacity, flat
  completions with no timeouts, which the result can prove wrong;
- E9c's departure from the 91 ms setting is stated, with its own
  calibration gate;
- the calibration decision is recorded as a judgment call, not a pass;
- the finish-time log line is never on in a measured run; the before and
  after lines come from `test/timing.check.js`.

**E9a actual.** The three commands from section 16, 2026-12-16 05:17:07Z to
05:23:43Z, commit 7079e7c (uncommitted: only `.gitignore`). Results:
`docs/scale/results/e9a-postgres-95ms.json`, `e9a-redis-0ms.json`,
`e9a-redis-95ms.json`; the Postgres-session 0 ms baseline is
`e9-toxi0-5.json`. Every step lasted 35 or 36 s (no sleep; see E9b).

p50 at the 94.8 ms round trip minus p50 at 0 ms, runs 1 / 2 / 3 (paired by
run):

| | Postgres sessions | predicted | Redis sessions | predicted |
|---|---|---|---|---|
| options | 185.0 / 185.2 / 185.4 | 190 ± 10 | 93.0 / 93.3 / 92.8 | 95 ± 8 |
| verify | 567.5 / 570.8 / 569.2 | 570 ± 20 | 286.9 / 283.9 / 287.1 | 285 ± 15 |
| ceremony | 751.2 / 753.9 / 753.4 | 760 ± 25 | 375.8 / 374.2 / 378.1 | 380 ± 20 |

1. *The differences hold in every run:* **held**, all 18. Per round trip
   that is 92.5 to 95.7 ms.
2. *SLO at 5/s: Postgres sessions fail on verify, Redis sessions pass:*
   **held.** Postgres sessions: verify p50 578.3 / 581.4 / 579.7, p99
   654.1 / 640.0 / 590.4 (fail); options p99 256.1 / 234.3 / 206.9 (pass).
   Redis sessions: verify p50 296.7 / 295.7 / 297.1, p99 307.2 / 321.4 /
   326.7; options p99 108.0 / 113.2 / 115.0 (pass).
3. *p99 within 60 ms of p50 for each request type:* **wrong in 2 of 12**:
   Postgres sessions run 1, options +61.9 and verify +75.8 ms. The other
   ten were +6.1 to +58.6. With 150 sign-ins per run, p99 is the
   second-slowest. Cause not identified. It changes no decision: verify
   fails the SLO at p50.

**E9b, first attempt: discarded (runs 2 and 3).** Same command, 05:23:43Z to
08:31:06Z. Run 1's 8 steps lasted 36 to 44 s. From 05:29Z the laptop went
into idle sleep, waking for 20 to 60 s every 2 to 17 minutes (macOS power
log: 18 sleeps between 15:59 and 18:49 local time). Runs 2 and 3 therefore
ran in fragments: 12 of their 14 steps lasted 459 to 1,095 s instead of
about 36 s. They also contained the only failed legitimate sign-ins in
E9: 4 to 22 per step, all `verify 400`, which fits a challenge that
expired while the machine slept between options and verify. Kept as
`e9b-postgres-pool10-attempt1.json`, not used. Run 1 is clean but not used
either, so all three runs come from the same attempt. E9b is re-run
unchanged under `caffeinate -ims` (on AC power). `run.js` now marks a step
SUSPECT if it lasts over a minute longer than warm-up plus duration.

**E9c, first attempt: no data.** The budget makes 21 sign-ins from one IP
in about a minute, so the 20-per-5-minutes sign-in limit returned 429. It
now sets `PASSKEY_LOGIN_RATE_LIMIT` (the benchmark knob) for its server.
Re-run unchanged otherwise.

**E9b actual (re-run).** Same command as section 16, under `caffeinate
-ims`, 2026-12-16 09:07:30Z to 09:22:42Z, commit 655cdb4 (uncommitted:
only `.gitignore`). Result: `docs/scale/results/e9b-postgres-pool10.json`.
Every step lasted 36 to 44 s; none flagged. No false accepts or false
rejects in any step.

Completed sign-ins per second, and verify p50 / p99 in ms, runs 1 / 2 / 3:

| Offered /s | Completed /s | Keeps up | Verify p50 | Verify p99 |
|---|---|---|---|---|
| 4 to 12 | equal to offered (to 0.1) | yes, all | 570.2 to 590.4 | 594.8 to 608.8 |
| 13 | 12.7 / 12.8 / 12.9 | no / yes / yes | 948.9 / 761.7 / 686.1 | 1,184.5 / 992.7 / 969.5 |
| 14 | 12.1 / 12.2 / 12.2 | no, all | 2,833.5 / 2,798.6 / 2,797.6 | 4,228.6 / 4,140.3 / 4,112.2 |
| 16 | not run / 10.8 / 10.8 | no | – / 7,025.2 / 7,189.6 | – / 9,995.3 / 9,972.8 |

Run 1 stopped after 14/s (13 and 14 both failed to keep up); runs 2 and 3
after 16/s. Errors: 0 everywhere except run 2 at 16/s, 2.917% (requests
that reached the 10 s timeout).

4. *Throughput ceiling 12 or 13/s in every run:* **held**: 12 / 13 / 13.
   Little's law gave 13.2.
5. *At 14 and 16/s completions stay flat at 12.3 to 13.4, with no
   errors:* **wrong.** Completions fell as the offered rate rose: 12.1 to
   12.2 at 14/s, 10.8 at 16/s, and run 2 at 16/s had 2.9% timeouts. The
   miss is up to 12% below the predicted range.
   **Why:** the pool queues each query on its own, not each sign-in.
   Every sign-in in flight waits again for each of its 8 queries, so all
   of them slow down together, like processor sharing. The pool's work
   is spread over a growing number of half-finished sign-ins, and fewer
   finish per second. A fluid model of that (each of N sign-ins in flight
   gets 1/N of the pool's 105.5 queries/s; the sign-ins in flight grow at
   the offered rate minus the completion rate) gives 12.4/s at 14/s and
   10.7/s at 16/s, against 12.1 to 12.2 and 10.8 measured. I worked this
   model out after seeing the first attempt's clean run 1, which showed
   the same pattern; it was not part of the prediction. **Consequence:**
   past the ceiling, one instance does less useful work, not the same.
   Queuing sign-ins rather than queries (admission control, E7, not done)
   would hold completions at 13.2/s.
6. *SLO ceiling none:* **held.** Verify's p99 was 594.8 ms or more at
   every rate.
7. *App CPU under 15%, Postgres under 10%:* **held**: at most 10% and 8%.
   The limit is connections × round trip, not CPU.

**E9c actual (re-run).** `node scripts/scale/latency-budget.js --runs 3
--latency 93 --signins 21 --check 100`, 09:22:42Z to 09:24:32Z, commit
655cdb4. Result: `docs/scale/results/e9-latency-budget.json`. 20 measured
sign-ins per run, medians, runs 1 / 2 / 3:

8. *Node proxy check 94.5 to 96.3 ms (gate 94 to 96):* **held, gate
   passed**: 95.9 / 95.7 / 95.7.
9. **Held on every part:**

   | Part | Predicted | Measured |
   |---|---|---|
   | each of the 8 queries | 94 to 99 | 95.5 to 96.6 |
   | signature check (`verify_ms`) | 1 to 6 | 1.73 / 1.75 / 1.77 |
   | everything else, options | under 15 | 5.5 / 5.5 / 5.6 |
   | everything else, verify | under 15 | 7.7 / 7.6 / 7.6 |
   | handler `duration_ms` | 383 to 400 | 387.5 / 388.3 / 386.9 (production: 394) |

   Whole sign-in: 782.8 / 782.4 / 782.6 ms, of which options 197.5 to
   198.2, the client's signing 0.4, and verify 583.9 to 584.4.

**What E9 decides.** At production's 95 ms round trip, the 8 database round
trips are 98% of a sign-in (about 768 of 782 ms). The signature check is
0.2% and the app's own code under 2%. Faster code or crypto can't move
the SLO, and fewer or shorter round trips are the only lever. Verify takes
about 580 ms to the last byte with Postgres sessions (SLO: 500), and one
instance with pool 10 tops out at 12 to 13 sign-ins/s, with CPU under 10%.

**Advisor consult (before the designs of sections 17 and 18).** This consult
also covered E9a's prediction 3, which missed by more than 25% (verify's
p99 was 75.8 ms above its p50 against a bound of 60). No follow-up: that
is the second-slowest of 150 sign-ins, and verify already fails at p50.
What the advisor changed:
- every remaining measurement runs under `caffeinate -ims`;
- section 17 predicts connection counts per step from Little's law
  instead of "the pool size". It quotes the measured offsets and the p99
  rises exactly, derives the ranking's multiples from the predictions,
  and records a 0 ms fallback by what was measured;
- section 18 adds a limiter-only configuration, so "open or closed" can
  be observed. The 503 comes from app-level error handling, not the
  routes. Runs after the change get their own names, steps stay at 30 s,
  and the cut runs on the load generator's clock. The pinning test uses a
  raw TCP proxy. The claims are scoped (closed connections only; data
  loss on a real restart not covered). The fail-closed trade-off for
  Postgres sessions with a Redis limiter is stated;
- I chose a fail-fast check in the two stores over node-redis's
  `disableOfflineQueue`, which would also have rejected start-up
  commands sent before the first connection and changed the RAWG cache.

## 17. Comparing fixes at production's round trip: prediction

**Question.** Which change lifts the sign-in SLO and ceiling most, and at
what cost? Baseline: E9b (Postgres sessions, pool 10, toxiproxy 91 ms,
measured round trip 94.8 ms). One instance, no attacks, 3 runs each.

**Harness change (committed with this prediction):** after each step,
`run.js` records the number of connections open to Postgres
(`pg_stat_activity`, client backends, excluding its own query). The pool
opens connections as concurrency needs them and keeps idle ones for 30 s,
so right after a step this is about the most the step (or the one before
it) needed at once, not the pool size. Smoke check (5 s at 20/s, no added
latency, not a measurement): 2.

**Calibrating "same region".** Toxiproxy's p50 round trip was above its
setting by a median of 3.8 ms at 91 and 4.2 ms at 95 (single readings 3.4
to 5.05 above; sections 13 and 15), and 0.02 to 0.16 ms at 0 ms.
Whether that extra is fixed or grows with the setting is unknown, so the
same-region setting is measured first:

    node scripts/scale/rtt-check.js --runs 3 --latency 2 --out rtt-calibrate-2

Rule set now: use 2 ms if the median of the extended back-to-back p50s is 1
to 3 ms; otherwise 0 ms (toxiproxy in the path, no added latency), recorded
as whatever section 13 measured for it (0.12 to 0.13 ms back to back, 1.37
to 1.46 ms paced), not as "about 2 ms". Prediction: **2.1 to 6 ms** (I
can't call it; that is why it's measured). The decision can't hinge on
the exact value: verify's 6 round trips at 2 ms add about 12 ms against a
500 ms target, and the ceiling lands in the hundreds per second either way,
against 12 to 13 today.

**Runs**, one chain under `caffeinate -ims` (all `--instances 1 --runs 3 --duration 30 --warmup 5
--load-args "--attack-ratio 0" --env APP_PGHOST=toxiproxy`):

| Name | Change | `--rates` | `--db-latency` |
|---|---|---|---|
| `e17-pool20` | `--env PG_POOL_MAX=20` | 13,20,24,26,28,32 | 91 |
| `e17-redis` | `--env SESSION_STORE=redis` | 13,20,24,26,28,32 | 91 |
| `e17-same-region` | none | 5,100,200,300,400,500,600 | 2 or 0 |

The baseline's latency at 5/s is E9a; pool size can't change a single
request's time, so `e17-pool20` has no 5/s step. Redis sessions at 5/s are
E9a's `e9a-redis-95ms`.

**Predictions.**

1. *Pool 20:* throughput ceiling **24 or 26/s** (Little's law: 20 /
   (8 × 0.0948) = 26.4); SLO ceiling **none** (verify still makes 6 round
   trips, about 580 ms). Connections to Postgres after each step (Little's
   law: busy connections = rate × 8 × 0.0948 s, plus bursts): **10 to 15**
   at 13/s, **15 to 20** at 20/s, **20** at 24/s and above. Against Neon's
   0.25 CU compute (about 105 for the app), 20 is about a fifth.
2. *Redis sessions, pool 10:* throughput ceiling **24 or 26/s** (4 queries
   per sign-in: 10 / (4 × 0.0948) = 26.4); SLO ceiling **20 or 24/s**.
   Verify's p99 was 307 to 327 ms at 5/s (E9a), leaving about 180 ms for
   queueing. In E9b, verify's p99 at 12/s (91% of capacity) was the same as
   at 4/s, and from 12 to 13/s (98%) it rose by 584, 396 and 372 ms (runs
   1 to 3); 24/s is 91% of 26.4. Connections after each step: **5 to 9**
   at 13/s, **8 to 10** at 20/s, **10** at 24/s and above.
3. *Same region:* verify p50 at 5/s under **40 ms**, p99 under 80 ms. The
   ceiling is wherever the pool or the CPU runs out first: with about 2.5
   ms per query including the app's own handling, pool 10 allows 10 / (8
   × 0.0025) = 500/s; E1b's CPU-bound ceiling without toxiproxy was 500 /
   600 / 600, and toxiproxy now relays every query. SLO ceiling **300 to
   500/s**. Connections after each step: **1 to 10**, reaching 10 only
   where the pool limits.
4. *Ranking* (from 1 to 3 and E9): same region first, with verify's p99
   at least 7 times lower than today's (under 80 ms against 590 to 654)
   and a ceiling 23 to 42 times higher (300 to 500/s against 12 to 13);
   Redis sessions second, the only 95 ms fix that meets the SLO (p99 about
   half of today's) with about twice the ceiling; pool 20 third, about
   twice the ceiling and no change to latency.

**Costs, from the providers' pages (fetched 2026-12-16):**

- *Pool 20:* $0, one environment variable. Neon's 0.25 CU compute allows
  max_connections 112, "about 105" for the app
  (neon.com/docs/connect/connection-pooling); one instance at 20 uses about
  a fifth of that. Compute hours: unchanged.
- *Redis sessions:* Render Key Value free instance: $0, 25 MB, 50
  connections, in memory only, so every session is lost (everyone signed
  out) whenever Render restarts it, which it may do at any time; one free
  instance per workspace. The cheapest persistent one is $10/month (256 MB,
  250 connections) (render.com/pricing, render.com/docs/key-value).
  Neither page confirms Key Value in Singapore. A second stateful service
  and a new failure mode (section 18). Compute hours: Neon still wakes for
  the other queries.
- *Same region:* move the Neon project from Sydney (aws-ap-southeast-2) to
  Singapore (aws-ap-southeast-1), $0 on the free plan. A project's region
  can't be changed, so this means a new project, a dump and restore, a new
  connection string and a short write freeze
  (neon.com/docs/introduction/regions). No new moving parts. Compute
  hours: unchanged.

## 18. Redis failure during sign-ins: prediction

**Question.** When Redis goes away mid-run, do sign-ins fail, hang or pass,
and does the limiter fail open or closed? (Render's free Key Value instance
can be restarted at any time, section 17.)

**Harness change (committed with this prediction):**
- `docker-compose.scale.yml`: `APP_REDIS_URL=redis://toxiproxy:6379`
  routes the app's Redis through toxiproxy; default unchanged.
- `run.js`: in that case, toxiproxy gets a `redis` proxy (6379 →
  redis:6379).
- `signin-load.js --cut <at_s>:<for_s>` disables that proxy `at_s`
  seconds after its workers start, for `for_s` seconds. Disabling closes
  open connections and refuses new ones, as a restarting instance would.
  `--timeline` adds, per second of scheduled time, each outcome's count
  and the median sign-in time. The cut and the timeline both run on the
  load generator's clock, and the result records when the cut started and
  ended on the timeline's scale.
- Smoke check (not a measurement): one 10 s run at 10/s with both stores
  on Redis and a 3 s cut. Every sign-in succeeded. Those scheduled in the
  cut's three seconds took 2.6 s, 1.6 s and 0.6 s at the median, so they
  waited and then finished.

**Two configurations,** because with Redis sessions no sign-in can succeed
without Redis whatever the limiter does:
- **A**, both stores on Redis: `--env SESSION_STORE=redis --env
  RATE_LIMIT_STORE=redis`;
- **B**, the limiter only: `--env RATE_LIMIT_STORE=redis` (sessions on
  Postgres). Here, sign-ins succeeding during the cut means the limiter
  fails open; failing means it fails closed.

Each runs 3 times, one 30 s step at 10/s, with Redis cut from 10 to 25 s of
scheduled time (5 s warm-up, then 5 s before the cut and 10 s after).
Postgres is reached directly:

    node scripts/scale/run.js --name e18-<a|b>-before --instances 1 --rates 10 --runs 3 \
      --duration 30 --warmup 5 --load-args "--attack-ratio 0 --timeline --cut 10:15" \
      --env APP_REDIS_URL=redis://toxiproxy:6379 <A or B's --env>

**What the code says happens today** (node-redis 6.4.0 queues commands
while it is disconnected, with no timeout, and `utils/redis.js` reconnects
with backoff capped at 2 s; express-rate-limit 8.7.6 has `passOnStoreError`
false):

1. **Sign-ins hang, in A and B alike. The limiter neither opens nor
   closes: it blocks.** Its counter increment, the first thing both routes
   do, waits in node-redis's queue, and so does everything behind it.
2. During the cut, **no sign-in completes**. Those sent in its first 5 to
   7 s hit the load generator's 10 s timeout: **40 to 75 per run**, as
   errors. The rest finish **within 3 s after Redis returns**, taking up to
   10 s. A few requests in flight at the moment of the cut get a 500 (**0
   to 5**).
3. **No false accepts.**
4. Sign-ins sent after Redis returns succeed at normal latency (median
   under 50 ms) **from the first second after it is back** (reconnect
   backoff at most 2 s).

**Which behaviour is right for a sign-in endpoint: fail fast and closed.**
- *Fast:* a hung sign-in holds the user, a socket and server memory, and
  invites retries. A clear 503 at once is better than any wait.
- *Closed, configuration A:* with Redis sessions a sign-in can't finish
  without Redis anyway, so failing closed costs nothing.
- *Closed, configuration B, with its cost stated:* failing closed makes
  Redis a hard dependency of sign-in, which Postgres sessions don't
  otherwise need. Failing open would let anyone who can disrupt Redis
  switch the limit off, and each options call writes a challenge row and a
  session row, so the limit is what stops a write flood. I choose closed.
  Considered and not chosen: falling back to each instance's own memory
  count while Redis is down (keeps sign-in open with N times the limit,
  E4). More code for a configuration nobody runs yet.

**Change, Redis stores only (default stores and production behaviour
unchanged):**
- `utils/redis.js`: once the client has connected, a session-store or
  limiter command sent while it is reconnecting fails at once instead of
  queueing. The error is tagged with the store that sent it. Before the
  first connection the queue is kept, so start-up (the limiter loading its
  script) behaves as today. The RAWG cache, which shares the client, is
  not changed.
- `app.js`: error-handling middleware answers a tagged store error with
  503 and `Retry-After: 5`, and logs one line naming the store and the
  route. It has to sit at app level, because express-session reads the
  session before any route runs.

Then the same runs under new names, `e18-a-after` and `e18-b-after`:

5. **A and B:** during the cut every sign-in gets **503 at `options`**,
   with that second's median under **100 ms**. **No timeouts, no false
   accepts**, and in B no sign-in succeeds (fails closed).
6. Recovery as in 4.

**Test that pins it** (in `test/redis-stores.check.js`, which runs where
`REDIS_URL` is set, as in CI's test-redis job): the app reaches Redis
through a raw TCP proxy (new `test/helpers/tcp-proxy.js`) that can close
its connections and listener and listen again on the same port. With it
closed, in both configurations, options answers 503 within 1 s and
nothing returns 200. In A, verify with an existing session cookie also
answers 503 within 1 s. With it reopened, a sign-in succeeds within 5 s.

**What this does not cover:**
- *A silent connection* (a network partition, where the socket stays
  open and nothing comes back): commands already sent still wait. Only
  closed and refused connections are tested.
- *Losing Redis's data:* a toxiproxy cut keeps Redis's data. A free Key
  Value restart loses it, so everyone is signed out and every limiter
  count starts again from zero.

## 17. Comparing fixes: actuals

Chain started 2026-12-16 11:03:31Z, ended 11:52:27Z, under `caffeinate
-ims`, commit `9668587` (only `.gitignore` modified, not used by the
runs), Apple M4, 10 cores, 16 GB RAM, Darwin 27.0.0, Node v24.14.0. CPU
limits: app 1, Postgres 2, load generator 2, nginx 1, toxiproxy 1. No step
was flagged SUSPECT (every step took 35 to 45 s). Commands as in the
prediction.

**Calibration at 2 ms** (`rtt-calibrate-2.json`). The 12 p50 readings were
3.06 to 4.82 ms (back to back 3.06 to 3.94, paced 4.63 to 4.82).
Prediction **2.1 to 6 ms: held**. The median of the extended back-to-back
p50s was 3.71 ms, outside 1 to 3, so the pre-set rule chose **0 ms**:
`e17-same-region` ran with toxiproxy in the path and no added latency.
Section 13 measured that path at 0.12 to 0.13 ms back to back and 1.37 to
1.46 ms paced. "Same region" below therefore means about 0.1 to 1.5 ms
per round trip, not 2.

**Pool 20** (`e17-pool20.json`), runs 1 / 2 / 3:

| Rate /s | Completed /s | Verify p50 / p99 ms | Postgres connections |
|---|---|---|---|
| 13 | 13 / 13 / 13 | 571 to 573 / 588 to 596 | 12 / 12 / 12 |
| 20 | 20 / 20 / 20 | 568 to 571 / 582 to 606 | 16 / 16 / 18 |
| 24 | 24 / 24 / 24 | 566 to 567 / 582 to 596 | 20 / 20 / 20 |
| 26 | 25.9 / 25.9 / 26 | 565 to 569 / 591 to 607 | 20 / 20 / 20 |
| 28 | 25.0 / 25.0 / 24.8 | 2,298 to 2,313 / 3,431 to 3,520 | 20 / 20 / 20 |
| 32 | 22.1 / 22.1 / 22.3 | 6,562 to 6,630 / 9,259 to 9,506 | 20 / 20 / 20 |

- Throughput ceiling **26/26/26/s**: prediction 1 (24 or 26) **held**.
- SLO ceiling **none** (verify p99 over 500 at every rate): **held**.
- Connections 12 at 13/s (predicted 10 to 15), 16 to 18 at 20/s (15 to
  20), 20 from 24/s (20): **held**.
- Past the ceiling, completions fall as in E9b: 25.0 at 28/s and 22.1 to
  22.3 at 32/s.
- App CPU 12 to 17%, Postgres 8 to 12% at every step.

**Redis sessions, pool 10** (`e17-redis.json`):

| Rate /s | Completed /s | Verify p50 / p99 ms | Postgres connections |
|---|---|---|---|
| 13 | 13 / 13 / 13 | 294 to 295 / 304 to 306 | 6 / 6 / 6 |
| 20 | 20 / 20.1 / 20 | 291 to 295 / 302 to 311 | 8 / 10 / 8 |
| 24 | 24 / 24 / 24 | 286 to 288 / 296 to 303 | 10 / 10 / 10 |
| 26 | 26 / 26 / 26 | 289 to 292 / 301 to 326 | 10 / 10 / 10 |
| 28 | 25.4 / 25.2 / 25.3 | 1,821 to 2,000 / 2,872 to 2,974 | 10 / 10 / 10 |
| 32 | 20.3 / 23.1 / 22.9 | 5,808 to 7,540 / 8,304 to 9,985 | 10 / 10 / 10 |

- Throughput ceiling **26/26/26/s**: prediction 2 (24 or 26) **held**.
- SLO ceiling **26/26/26/s**: predicted 20 or 24, **wrong** by one step.
  At 26/s (98.5% of the 4-query capacity) verify's p99 was 301, 304 and
  326 ms, no higher than at 13/s, and options' p99 was 129 to 169 ms. I
  expected queueing like E9b's from 12 to 13/s, which is the same share of
  capacity, where verify's p99 rose by 372 to 584 ms. Pool 20 at 26/s
  (also 98.5%) didn't rise either. I don't know why pool 10 at 13/s
  queued and these didn't. The load starts sign-ins on a fixed schedule,
  not at random times, which keeps queues short below capacity. The
  decision doesn't depend on it: the SLO ceiling is the throughput ceiling
  or one step below it.
- Connections 6 at 13/s (predicted 5 to 9), 8 to 10 at 20/s (8 to 10), 10
  from 24/s (10): **held**.
- Run 1 at 32/s: 16.0% errors, and the load generator fell behind (send
  lag p99 752 ms). This is past the ceiling and changes nothing.
- App CPU 10 to 16%, Postgres 6 to 8%.

**Same region, 0 ms added** (`e17-same-region.json`):

| Rate /s | SLO runs 1 / 2 / 3 | Completed /s | Verify p50 / p99 ms | App CPU % |
|---|---|---|---|---|
| 5 | pass / pass / pass | 4.9 | 9.4 to 10.5 / 14.1 to 16.5 | 4 |
| 100 | pass / pass / pass | 100 | 3.1 to 3.3 / 6.2 to 18.4 | 21 to 25 |
| 200 | pass / pass / pass | 200 | 2.2 / 6.1 to 221 | 27 to 32 |
| 300 | pass / pass / pass | 300 | 1.8 to 1.9 / 5.4 to 81 | 35 to 37 |
| 400 | pass / pass / pass | 400 | 1.7 to 1.8 / 5.5 to 137 | 44 to 50 |
| 500 | pass / **fail** / pass | 500 | 1.7 to 2.3 / 9.6 to 2,898 | 58 to 74 |
| 600 | pass / pass / **fail** | 612 / 600 / 439 | 1.7 to 3,138 / 15.5 to 5,072 | 68 to 98 |

- Verify at 5/s: p50 9.4 to 10.5 ms (predicted under 40), p99 14.1 to
  16.5 (under 80): **held**. That is about 10 ms at 5/s against 2 ms at
  100/s: the low-rate penalty again (open question, section 15).
- SLO ceiling: **at least 600** (not reached), **400** and **500/s**.
  Predicted 300 to 500: **held in runs 2 and 3, wrong in run 1** (above,
  by at least 20%). Throughput ceiling: at least 600, at least 600, 500.
- The limit is the app's one CPU, not the pool. At 500 and 600/s the app
  used 58 to 98% and the kernel throttled it in up to 296 of 382 periods.
  Prediction 3 assumed 2.5 ms per query, which made the pool the limit at
  500/s; at 0 ms added a query takes about 0.1 to 1.5 ms.
- Connections: 2 at 5/s; 4 to 10 at 100/s; 8 to 10 at 200/s; 10 from 300/s
  (predicted 1 to 10): **held**.

**Ranking** (prediction 4: **held** in order, partly wrong in size):

1. **Same region:** verify p99 at 5/s 14 to 17 ms, against 590 to 654 in
   E9a (36 to 46 times lower; predicted at least 7). Ceiling 500 to at
   least 600/s, against 12 to 13 (38 to at least 50 times; predicted 23 to
   42, wrong because this ran at about 0.1 ms, not 2, and the CPU, not the
   pool, ran out). The only fix to both latency and capacity. (Wrong;
   corrected 2026-12-16 in the second consult below: Redis sessions also
   meet the target and double the ceiling. Same region is the only fix that
   meets the target without adding a service.)
2. **Redis sessions:** the only fix at 95 ms that meets the SLO, with
   verify's p99 at 296 to 326 ms (about half of today's) up to 26/s, and
   twice the ceiling. Costs: a second stateful service, $0 (in memory
   only, sessions lost on restart) or $10/month, and a new failure mode
   (section 18).
3. **Pool 20:** twice the ceiling (26/s), no change to latency (verify
   p99 582 to 607, still over 500). $0, one variable, 20 of Neon's
   about 105 connections per instance.

**Recommendation: move the database to the app's region, and change
nothing else.** Production load is far below 12 to 13 sign-ins/s, so
capacity isn't today's problem. Latency is: verify takes about 575 ms of
server time at any load (E9a, E9c), over the 500 ms SLO, and 98% of that is
round trips to Sydney (E9c). Same region removes the round trips, costs $0
and adds no moving parts. Redis sessions also meet the SLO, but add a
service that can drop every session. Pool 20 doesn't meet it.

What the harness can't show: the round trip between Render Singapore and
Neon Singapore. This run used about 0.1 ms; a real one is likely 1 to 2 ms,
which adds about 6 to 12 ms to verify (6 round trips) and leaves the
decision unchanged. Measure it with one query after the move, not before:
the rules forbid touching production.

## 18. Redis failure: before the change, actuals

Same chain and setup as section 17's actuals. `e18-a-before.json` (both
stores on Redis) and `e18-b-before.json` (limiter only), 3 runs each, 10/s,
Redis cut from 9.9 to 24.9 s of scheduled time (as recorded by the
generator), so 15 s down.

**All six runs gave the same result**, to within 0.1 s:

| Sent at (s) | Outcome per second (10 sent) | Median time (ms) |
|---|---|---|
| 0 to 9 | 10 ok | 17 to 33 |
| 10 to 19 | 10 × `options 500` | 5,007 to 5,014 |
| 20 | 10 ok | 4,577 to 4,687 |
| 21 | 10 ok | 3,568 to 3,684 |
| 22 | 10 ok | 2,570 to 2,686 |
| 23 | 10 ok | 1,579 to 1,688 |
| 24 | 10 ok | 578 to 689 |
| 25 to 34 | 10 ok | 14 to 27 |

Per run: 100 of 300 sign-ins failed (33.3%), all at `options` with 500,
none timed out, and none was falsely accepted.

**Against the predictions:**

1. "Hang; the limiter blocks": **wrong**. The limiter **fails closed
   after 5 s**: every sign-in sent while Redis was down for more than 5 s
   got a 500 at `options` after 5,007 to 5,014 ms. A and B behaved the
   same, because the limiter's increment is the first Redis command either
   makes.
2. "40 to 75 timeouts per run; 0 to 5 errors of 500; the rest finish
   within 3 s after Redis returns": **wrong** on timeouts (0) and errors
   (100 per run); **held** for the rest. Those sent in the cut's last 5 s
   waited and finished once it ended: their medians fall by about 1 s per
   second sent, to 578 to 689 ms for the last second.
3. No false accepts: **held**.
4. Normal latency from the first second after Redis returned: **held**
   (median 14 to 27 ms from 25 s on).

**Why 1 and 2 missed:** node-redis does have a command timeout. Its
default, `DEFAULT_COMMAND_TIMEOUT = 5000` in
`node_modules/@redis/client/dist/lib/defaults.js`, is applied to every
command (`client/index.js` line 488), queued ones included. I had read the
queue and reconnect code and not the defaults, so "with no timeout" in
section 18 was wrong. The smoke check cut Redis for 3 s, under the
timeout, so it didn't show this. The 500 comes from express-rate-limit
passing the store error to the app's default error handler.

**What this changes:** not the decision (fail fast and closed) or the
change. Today it fails closed but slowly: each sign-in holds for 5 s and
then gets a 500 with no `Retry-After`, and the log line doesn't say Redis
was the cause. Predictions 5 and 6 stand unchanged.

This miss was over 25%, so the advisor was consulted (below, with E7's
design).

## Advisor consult on sections 17 and 18 and E7's design (2026-12-16)

Section 18's miss was over 25%, and the owner asked for E7's design to go
to the advisor, so one consult covered both. It changed the following.

**Corrections to section 17's actuals.**

1. *"Not CPU" is a laptop result.* The app had one full M4 core. Render's
   free web service is "0.1 CPU / 512 MB RAM" (render.com/docs/free,
   glossary; render.com/pricing gives no CPU for Free). The cheapest paid
   plans are 0.5 CPU at $7/month and 1 CPU at $25/month
   (render.com/pricing). A bound from my data:
   - Fitting the app's CPU against the rate, over passing steps of all three
     runs, gives 5.6 ms of one core per sign-in for E9b (4 to 12/s), 3.0
     for pool 20, 3.3 for Redis sessions and 1.0 for same region (5 to
     400/s). They disagree by more than 5 times, and the low-rate fits rest
     on whole-number readings of 4 to 17%.
   - Production's signature check takes 4.5 ms against 1.73 to 1.77 here,
     2.5 to 2.6 times slower. Scaled by that, a sign-in costs 2.54 (1.0 ×
     2.54) to 14.5 (5.58 × 2.60) ms of a core there, so 0.1 CPU (100 ms a
     second) would run out at about **6.9 to 39.4 sign-ins/s**.
   - That range includes 12 to 13, so **whether production's limit is round
     trips or CPU is open**. The README says "on one laptop core". The
     same-region 500 to 600/s is a laptop number, not what production would
     reach after the move; there CPU would limit it first, by this estimate.
   - The decision stands: moving the database is about latency.
2. *SLO ceiling, same region, run 2.* Section 13 defined it as "the
   highest rate that meets the SLO", which doesn't say what happens when a
   lower step failed. I apply it strictly, to every experiment: **the
   highest rate at which that step and every lower one met the SLO**. Only
   same region's run 2 is affected: 400/s strictly, 600 by the literal
   wording. Its failure at 500/s:
   - options p99 1,836 ms and verify p99 2,898 ms while their p50s stayed at
     1.2 and 2.3 ms;
   - the app was throttled in 161 of 362 periods;
   - the load generator's send lag p99 was 20.9 ms, against 1.4 to 10.2 at
     the run's other steps, and its CPU peaked at 129% of its 2 cores' 200.
   
   Run 1's 611.9 completed at 600/s offered counts by finish time, so it
   includes sign-ins started in the warm-up that finished in the window. I
   cite it only as "kept up".
3. *"A real same-region round trip is likely 1 to 2 ms" had no source.* It
   is replaced by a break-even from my data:
   - Verify's p99 ≈ 6 round trips + R. E9a's worst run, p99 654.1 ms at a
     median round trip of 94.8, gives R = 654.1 − 6 × 94.8 = 85.3 ms of app
     time and tail.
   - On production's slower CPU (× 2.6), E9c's 9.3 to 9.5 ms of app time per
     verify adds 15.2 ms at most (9.47 × 1.6), so R = 100.5 ms.
   - Verify meets the SLO for any round trip under (500 − 100.5) / 6 =
     **66.6 ms**. Today's, Singapore to Sydney, is 95. So the decision holds
     for any same-region round trip under 66.6 ms. (First written as "about
     65"; computed exactly in the second consult.)
   - The 36 to 46 and 38 to 50 times multipliers stay out of the README:
     they come from running at about 0.1 ms on a laptop core, and they change
     no decision.

**Correction to section 18's actuals.**

4. *Recovery "from the first second" was timing luck.* After a refused
   connection, `utils/redis.js` waits 100 × 2ⁿ ms, capped at 2 s, before
   the next attempt, and refusals are instant. After the cut at 9.9 s,
   attempts fall at about 10.0, 10.2, 10.6, 11.4, 13.0, 15.0 and every 2 s
   after that, to 25.0. Redis returned at 24.9 and was caught 0.1 s later.
   - The worst case is the 2 s cap.
   - After the change, that means up to about 2 s of 503s after Redis
     returns. Prediction 6 can miss for that reason, although the after-runs
     use the same timing.

**Step 6, as built** (it differs from section 18's description, which stays
as written):
- **E8's code went first** (below), so only the two stores use the Redis
  client.
- **One function, not a tag per store.** `utils/redis.js` exports
  `command(args)`, and both stores send every command through it. Once the
  client has connected, a command sent while it is reconnecting is refused
  at once with node-redis's `ClientOfflineError`; otherwise it goes to
  `client.sendCommand`. The session store now sends `GET`, `SET … EX`,
  `EXPIRE` and `DEL` through it.
- **Why not node-redis's own `disableOfflineQueue: true`** (the advisor's
  suggestion): it also refuses commands before the first connection. The
  limiter loads its script when it is built, while the client is still
  connecting (`rate-limit-redis` `init`), and express-rate-limit then logs
  "async error during store initialization" with a stack trace
  (`index.cjs` lines 909 to 924). That would happen on every start.
  rate-limit-redis would recover through its NOSCRIPT path. This is read from
  the code, not run.
- **The 503 handler** (`app.js`, only when a Redis store is configured)
  matches node-redis's error classes, directly or as `cause`:
  `ClientOfflineError`, `ClientClosedError`, `SocketClosedUnexpectedlyError`
  and `TimeoutError`.
  - It answers 503 with `Retry-After: 5`, unless the headers are already
    sent.
  - A silent partition still waits for node-redis's 5 s timeout, but then
    gets a 503, not a 500.
  - The log line names the error class and the route, not the store.
- **Pinning test:** case 5 of `test/redis-stores.check.js`, with the new
  `test/helpers/tcp-proxy.js`.
  - Passed against a local Redis: options 503 in 6 and 15 ms (A, B); in A, a
    verify with a session 503 in 3 ms; after restore, sign-ins on both
    succeeded after 537 ms.
  - With the fail-fast line disabled, it fails: "A: options took 5010 ms".

**E8 removed** (the owner's call, 2026-12-16). E8, a shared RAWG cache under
read load, was never measured, and nothing in Stage B's decision depends on
it. Removed:
- the `RAWG_CACHE_STORE` option (`config.js`, `utils/redis.js`, the
  compose file, CI's `test-redis` job);
- `routes/rawg.js`'s Redis branch, restored to its version before
  `f638fb6`;
- `scripts/load/read-load.js` and `run.js`'s `--load read`;
- the guard test's lines that only covered it (the REDIS_URL format check
  now uses `SESSION_STORE`).

**A test bug of mine, found by running CI's Redis job locally.**
`test/timing.check.js` (`b5be0b4`) expected verify's 5 queries and a
database save after the headers. With `SESSION_STORE=redis` there are 3,
and the save goes to Redis. CI's `test-redis` job would have failed on it.
It now expects 3 and skips the save check when sessions are on Redis.

**E7:** the advisor found a false claim in my draft ("an admitted verify
doesn't push the count past the cap"). A new options request can take the
slot an options request frees before its verify arrives. It is corrected
in section 19 to "rarely, by one".

## 19. E7, brought back: admission control past the ceiling: prediction

**History.** E7 (admission control) was cut from Stage B as not needed. E9b
then found that past the ceiling one instance does less work, not the same:
- at 14/s offered, completions were 12.1 to 12.2/s, and at 16/s, 10.8/s
  (13.2 was possible);
- verify's p99 reached 4.1 s and 10 s.

Admission control is the direct fix, so on 2026-12-16 the owner brought E7
back as one small experiment.

**Design: shed new sign-ins, finish the ones in progress.**
- Today's opt-in middleware (`ADMISSION_MAX_INFLIGHT`, default off) refused
  any request once the cap was reached. A refused verify is the worst
  outcome: the user has already touched the sensor, and their options
  request's two queries are wasted.
- Changed, still opt-in: passkey `verify` requests, for sign-in and
  registration, are always admitted, and still counted.
- Everything else, `options` included, gets 503 with `Retry-After: 1` once
  the count reaches the cap. This happens before the session middleware,
  so a refused request costs no database query.
- An admitted verify usually takes the slot its own options request has
  just freed. **Rarely, by one**, it goes over the cap: a new options
  request can take that slot in the moment before the verify arrives. The
  cost is one query waiting about 95 ms.
- The exemption is keyed on the path, so a bogus verify is admitted too.
  The per-IP sign-in limit still applies to it.
- I chose this over reserving slots for verify because it needs no second
  number and makes verify refusals zero by construction.

**The cap: 10, the pool size.** Each request runs its queries one after
another, so it holds at most one pool connection at a time. With at most
10 requests in progress, no query waits for a connection, so the
processor-sharing collapse can't start.
- A request spends about 97% of its time in queries (options: 190 of about
  195 ms), so 10 leaves the pool about 3% idle. A higher cap would use that
  3% and let the queue back in.
- Little's law at the ceiling gives the same number: 13.2 sign-ins/s ×
  (0.195 + 0.58 s) = 10.2 requests in progress.

**Harness change (committed with this prediction):** `signin-load.js`
reports refusals (503) separately for options and verify
(`refused_options`, `refused_verify`), and their p99 from send to response
(`refused_p99_ms`).

**Run** (3 runs, in one chain with section 18's after-runs, under
`caffeinate -ims`):

    node scripts/scale/run.js --name e7-admission --instances 1 --rates 14,16 \
      --runs 3 --duration 30 --warmup 5 --load-args "--attack-ratio 0" \
      --env APP_PGHOST=toxiproxy --db-latency 91 --env ADMISSION_MAX_INFLIGHT=10

**Model.**
- Once the cap is reached, admitted sign-ins can't exceed 10 / 0.775 s =
  12.9/s.
- Each time a verify finishes, its slot stays empty until the next options
  request arrives: up to 71 ms at 14/s and 62 ms at 16/s, against a 775 ms
  cycle. That puts admitted sign-ins at about 12.3/s at 14/s and 12.4/s at
  16/s.
- The rest are refused at options: about 12% of sign-ins at 14/s and 22% at
  16/s. The owner's estimate, from a 12.7/s capacity, was 9% and 20%.

**Prediction**, each run (E9b, without admission control, in brackets).
Refusals are counted per sign-in. Only options is refused, and every
sign-in starts with one, so that is the same as per options request.

1. Completed sign-ins: **12.0 to 13.0/s** at both 14/s [12.1 to 12.2] and
   16/s [10.8].
2. Refused at options: **7 to 15%** of sign-ins at 14/s and **18 to 26%**
   at 16/s, with p99 **under 50 ms**. Refused at verify: **0**.
3. Admitted sign-ins: verify p99 **under 700 ms** [4,112 to 4,229 ms at
   14/s, 9,973 to 9,995 at 16/s]; whole-ceremony p99 under 900 ms.
4. **No timeouts** [2.9% in one run at 16/s], no false accepts.
5. SLO: still **fails**, because verify makes 6 round trips and refusals
   count as errors. Admission control limits the damage of overload; it
   can't make a request shorter.

**Not tested, and what it would change:**
- *Retries:* the load generator never retries a 503, but real browsers or
  users might after `Retry-After: 1`. That would add the shed load back as
  new attempts.
- *Several instances:* the cap is per instance, and so is the pool. Neon's
  connection limit (about 105 for the app at 0.25 CU) is shared, so the
  real budget is the sum of the pools across instances, not one pool.

**Test that pins it** (`test/admission.check.js`, in `npm test`): with a
cap of 1 and 100 ms added to every query, while one options request is in
progress:
- another options request gets 503 with `Retry-After: 1` within 50 ms;
- a verify for a ceremony started earlier is still admitted and succeeds.

It passed (refused in 3 ms). With the exemption removed, it fails: "the
ceremony in progress still finishes".

## 18 and 19: actuals after the change

One chain under `caffeinate -ims`, 2026-12-16 12:14:38Z to 12:23:06Z,
commit `14cbaac` (only `.gitignore` modified, not used by the runs), same
machine and Node as section 17. Every step took 35 or 36 s; none flagged.

**Section 18, after the change** (`e18-a-after.json`, `e18-b-after.json`;
same commands as before, new names). Redis was cut for 15 s, starting at
9.7 to 9.9 s.

| Sent at (s) | Outcome per second (10 sent) | Median time (ms), A / B |
|---|---|---|
| 0 to 9 | 10 ok | 15.4 to 30.5 / 12.8 to 29.4 |
| during the cut | 10 × `options 503` | 6.1 to 14.9 / 4.5 to 13.0 |
| from the end of the cut | 10 ok | 17.1 to 26.0 / 9.7 to 35.2 |

All six runs refused 150 sign-ins (50%), every one at `options`, and the
p99 of a refusal was 7.7 to 8.8 ms (A) and 8.5 to 28.8 ms (B). None timed
out, none was falsely accepted, and in B none succeeded during the cut. In
B's run 3 the cut fell 0.2 s early, so second 9 had 2 refusals and 8
successes, and second 24 had 8 refusals and 2 successes (corrected
2026-12-16; first written as 2 and 8 for both).

5. *503 at options during the cut, that second's median under 100 ms; no
   timeouts or false accepts; B fails closed:* **held.**
6. *Recovery from the first second after Redis returns, median under 50
   ms:* **held** (9.7 to 25.0 ms in the first full second). As the advisor
   noted, this is the same timing luck as before: the reconnect attempt
   came about 0.1 s after Redis returned.

**What the change costs.** Before it, sign-ins sent in the cut's last 5 s
waited and then succeeded (50 per run). Now they get 503 at once, so 150
fail instead of 100. Every failure now takes milliseconds instead of 5 s,
and comes with `Retry-After: 5`, so a client that retries succeeds once
Redis is back. A sign-in held for up to 5 s for a chance of success isn't
worth the held sockets and the retries it invites, so the change stays.

**Section 19, E7** (`e7-admission.json`), runs 1 / 2 / 3 (E9b, without
admission control, in brackets):

| Offered /s | Completed /s | Refused at options | Refused at verify | Refusal p99 | Verify p99 (admitted) | Ceremony p99 |
|---|---|---|---|---|---|---|
| 14 | 11.7 / 11.7 / 11.7 [12.1 to 12.2] | 70 of 420 (16.7%), every run | 0 | 23.8 / 5.9 / 7.7 ms | 592.6 / 639.3 / 587.5 [4,112 to 4,229] | 792.5 / 834.4 / 784.6 |
| 16 | 11.4 / 11.4 / 11.4 [10.8] | 140 of 480 (29.2%), every run | 0 | 6.0 / 6.5 / 6.5 ms | 584.8 / 585.0 / 592.8 [9,973 to 9,995] | 785.6 / 793.6 / 792.3 |

No timeouts, false accepts or false rejects. App CPU 10 to 11%, Postgres 7
to 8%, 10 connections to Postgres after every step.

1. *Completed 12.0 to 13.0/s at both rates:* **wrong**, below the range
   by 2.5% at 14/s (11.7) and 5% at 16/s (11.4).
2. *Refused at options 7 to 15% at 14/s and 18 to 26% at 16/s, p99 under
   50 ms; 0 at verify:* **wrong** on the share (16.7% and 29.2%, above the
   range by about 2 and 3 points); **held** on the p99 (5.9 to 23.8 ms) and
   on verify (none refused, of 350 admitted verifies per run at 14/s and
   340 at 16/s).
3. *Admitted verify p99 under 700 ms, ceremony p99 under 900 ms:*
   **held** (584.8 to 639.3 and 784.6 to 834.4).
4. *No timeouts, no false accepts:* **held.**
5. *SLO still fails:* **held** (verify's p99 is over 500 ms and refusals
   are 16.7% and 29.2% errors).

**Why 1 and 2 missed (not checked).** The 6 runs give identical counts:
exactly 1 sign-in in 6 refused at 14/s and 7 in 24 at 16/s. So an
admitted sign-in holds its slot for about 10 / 11.7 = 0.855 s at 14/s
(10 / 11.4 = 0.877 at 16/s), against the 0.772 s it spends in options and
verify. A slot stands empty for 83 to 105 ms after each verify, where I
modelled at most 71 and 62. Two candidate explanations; I saved no
per-request arrival times, so I can't tell them apart:
- *Arrivals come in near pairs.* The load generator's 2 workers each keep
  their own fixed schedule, so a freed slot can wait up to one pair
  interval (143 ms at 14/s, 125 at 16/s), not one arrival interval.
- *Over-cap verifies.* A new options request sometimes takes the slot its
  predecessor's verify is about to need (section 19's "rarely, by one").
  Then 11 requests share 10 connections and a query waits. That is more
  likely at 16/s, which fits completions being lower there than at 14/s.

Neither miss is over 25%, and neither changes what E7 decides.

**What E7 decides.**
- Past the ceiling, admission control with a cap equal to the pool size
  holds completions near flat at 11.4 to 11.7/s. It keeps every admitted
  sign-in at its normal speed: verify p99 585 to 639 ms, against 4.1 s and
  10 s without it.
- It refuses the rest within milliseconds, with `Retry-After`, and refuses
  no ceremony already in progress.
- The cost is about 3 to 4% fewer completions at 14/s (11.7 against 12.1
  to 12.2); at 16/s it completes 6% more (11.4 against 10.8).
- Production doesn't need it at today's load. If load ever nears the
  ceiling, turn it on with the cap at the pool size (per instance). A cap
  of 11 might recover the idle-slot loss; that wasn't tested.

## Second advisor consult: before the final report (2026-12-16)

The rule requires a consult before the final report. No new runs. It
changed the following, all in one commit with this note:
- **README, decision.** It said same region was "the only fix for both
  latency and capacity". That is false by its own table: Redis sessions
  also meet the target and double the ceiling. It now says same region is
  the only fix that meets the target without adding a service. Section
  17's actuals carry the same correction.
- **README, scope.** Latency fails the target today, at any load. Only the
  capacity work is about knowing the limit.
- **README, answer.** "Not CPU" is stated for a laptop core only, and the
  capacity half of the decision is "no change at today's load; production's
  limit, pool or CPU, is unverified".
  - **This departs from the answer the step 9 outline expected** ("the limit
    is DB round trips × pool size, not CPU"). It holds on the laptop, but
    on Render's 0.1 CPU it is unverified.
  - The README now says how the owner's planned DevTools check settles it:
    `Server-Timing`'s `app` minus `db`, summed over options and verify,
    bounds the CPU time per sign-in.
- **README, Redis failure.** The before/after now states the trade-off per
  outage. Before: 100 slow failures and 50 late successes. After: 150 fast
  failures.
- **README, exact figures.** Every number is copied as it appears in its
  source, not rounded. Derived numbers show their formula.
- **Log corrections:**
  - the CPU range, 6.9 to 39.4 sign-ins/s (was "7 to 39" from rounded
    inputs);
  - the break-even, 66.6 ms (was "about 65");
  - B's run 3, second 24: 8 refusals and 2 successes (was 2 and 8).

## Step 10: full test runs (2026-12-16)

Commit `7f147f2`, Node v24.14.0, Apple M4. All passed (exit 0):

| Run | `.env` | Command |
|---|---|---|
| local | in place | `npm test` |
| local | in place | `PW_CHANNEL=chrome npm run test:e2e` |
| local, Redis stores | in place | `SESSION_STORE=redis RATE_LIMIT_STORE=redis REDIS_URL=redis://127.0.0.1:6390 npm test` |
| CI-style | moved aside | the same three |

- Redis was a temporary local container (`redis:7-alpine` on 127.0.0.1:6390),
  stopped afterwards.
- `.env`'s SHA-256 matched before and after.
- **One difference from CI:** the e2e test ran on the installed Chrome
  (`PW_CHANNEL=chrome`, the local option the test documents), not CI's
  Playwright Chromium, which isn't downloaded here.
- The e2e test rewrites `docs/passkeys/screenshots/`; those files were
  restored to their committed versions.

## Owner's review before push (2026-12-16)

- **The decision is reopened between two ways to put the app and the
  database in one region.** The owner decides after merge.
  - Move Neon to Singapore: what §17 recommended. It moves user data out of
    Australia, which is fine here, but a regulated service would weigh it.
  - Move the app to AWS Sydney, next to Neon. This also removes the long
    round trips, keeps the data in Australia and puts the app closer to
    Australian users. The owner estimates roughly $10 to $20/month after
    AWS's 6-month free plan; this was neither measured nor checked here.
  - The 66.6 ms break-even applies to either.
- `.gitignore` now ignores every `.env.*` file except `.env.example`. A
  moved-aside `.env` was briefly in the repo root during step 10.

## Owner's review before push, revised (2026-12-16)

This replaces the note above. **The decision stays: move Neon to
Singapore.** The README's section 4 now adds three things.
- **Data residency:** the move takes user data out of Australia. That's
  fine here; a regulated service would have to weigh it.
- **Options rejected, and why:**
  - *The app to GCP Cloud Run or AWS Sydney:* it fixes the same miss, but
    changes the host, the domain (which breaks passkeys), the proxy hop
    count and cold-start behaviour at once, for about 75 ms more per page
    (owner's estimate, not measured).
  - *Azure:* Neon no longer offers Azure regions for new projects. Its
    regions page, read 2026-12-16, says "You can no longer create new
    projects in Azure regions."
  - *Redis sessions:* they add a store that can drop every session.
- **What would change the decision:** real Australian users, a data
  residency requirement, or outgrowing Render's free tier.

## 20. PR 12: e2e failed in CI at step 6. Prediction (2026-12-16)

**What CI showed.** Step 6, "another user can't see or delete it", failed.
`page.waitForURL` for the dashboard timed out because the browser landed on
`auth_required.html`. The server log shows two requests out of order:
1. `GET /pages/dashboard.html 302` to `auth_required.html`;
2. `POST /auth 200 55.208 ms`, written after it.

The `test` and `test-redis` jobs passed.

**Predicted cause: the page goes to the dashboard before the new session
is saved.**
- **The server.** express-session 1.19.0's `res.end` proxy
  (`node_modules/express-session/index.js` lines 264 to 370) works in
  three stages:
  1. it writes the headers, including the new session cookie, and every
     byte of the body but the last;
  2. it runs `store.set`;
  3. it writes the last byte only once the save has finished.
- **The client.** `fetch()` resolves as soon as the headers arrive. Three
  places then go to the dashboard on `res.ok` without reading the body:
  - `public/pages/login.html`, password sign-in;
  - `public/pages/login.html`, passkey verify;
  - `public/pages/registration.html`, its sign-in after sign-up.
- **The race.** The dashboard request can therefore reach the session
  store before the new row exists. It finds no session and redirects to
  `auth_required.html`.
- **Why the log order fits.** morgan writes a line when the response
  finishes. So `POST /auth` is logged after the save, and after the
  dashboard request. Its 55.208 ms is `:response-time`, which stops at
  the headers.

**Ruled out by reading the code, with defaults:**
- **Logging:** morgan still uses `dev`, and the finish-time format is
  only used with `LOG_FINISH_TIME=on`.
- **Server-Timing and admission control:** both are mounted only when
  switched on.
- **Redis:** the fail-fast 503 handler is mounted only when
  `utils/redis.js` has a client. `client` stays `null` unless a store is
  `redis`.
- **Pool size:** `PG_POOL_MAX` defaults to 10, as before.
- **Unchanged files:** `git diff main..HEAD` is empty for
  `routes/login.js`, `login.html`, `registration.html`, the e2e test,
  `scripts/create-test-db.js` and `Schema.sql`.

**Predictions:**
1. **The bug is pre-existing and the same on main.** Main is at `cac2edf`,
   an ancestor of this branch.
2. **Natural runs fail rarely.** I'll run 10 times on each branch, on this
   M4 laptop with Playwright's bundled Chromium. I expect 0 to 2 failures
   per branch, and the same rate on both. A clean main would therefore
   not show the bug is branch-only. Nothing in CI's runner is reproduced
   here, including its disk, which sets how long a commit takes.
3. **A delayed save fails every time, at step 1.** I'll delay only the
   session write, with a 300 ms `pg_sleep` in a `BEFORE INSERT` trigger
   on the test database's `session` table. That changes no app code. I
   expect:
   - 3 of 3 runs to fail on each branch, at step "1. sign up two users"
     rather than step 6, because sign-up signs in through
     `registration.html` first;
   - each failure to be the same timeout on `waitForURL` for the
     dashboard.
4. **A server-side save would cost a second write.** I'd add
   `req.session.save(cb)` after `regenerate` and before `res.json`. I
   predict 2 session writes per sign-in instead of 1.
   - `Store.prototype.regenerate` builds the new session with
     `store.generate` (`index.js` line 158). That doesn't wrap `save`, so
     the explicit save isn't recorded.
   - The session ID has changed, so the `res.end` proxy saves the
     session again.
   - That is one more database round trip per sign-in: about 95 ms in
     production, above the 8 the Stage B figures assume.

**Fix, decided before measuring:**
- **If prediction 4 holds:** fix the client. Read the body before going
  to the dashboard, at all three places. The last byte arrives only after
  the save, so the session exists by then. The server's queries and
  every Stage B number stay as they are.
- **If prediction 4 is wrong (1 write):** either fix would do. I'll
  record the choice and why.

**The test that fails without the fix:**
- The e2e test adds the same 300 ms trigger on every session insert,
  permanently.
- Without the fix, it fails at step 1 every time.
- With the fix, all steps pass. Each sign-in waits about 300 ms longer
  for its save.

### 20: actuals for predictions 1 to 4

**Setup.**
- Apple M4 laptop, Node v24.14.0, Playwright 1.66.0 with its bundled
  Chromium (Chrome Headless Shell 160.0.8195.19, installed with the
  owner's approval).
- `main` at `cac2edf` and this branch at `85dd9f5`, each checked out as a
  worktree in the scratchpad. App and test code unchanged.
- Runner: `node run-e2e.js <checkout> <delayMs>`. It wraps
  `createTestDb()`, and when the delay is above 0 it adds the `BEFORE
  INSERT` trigger with `pg_sleep`.
- Chain: `c20.sh`, 2026-12-16 13:21:50Z to 13:25:50Z, under
  `caffeinate -ims`.

| Run | main | branch |
|---|---|---|
| natural, 10 each | 10 of 10 passed, 2 to 4 s each | 10 of 10 passed, 2 to 3 s each |
| session insert delayed 300 ms, 3 each | 3 of 3 failed at step 1 | 3 of 3 failed at step 1 |

1. **Held: the bug is pre-existing and the same on main.**
2. **Held: natural runs failed rarely,** 0 of 10 on each branch, within the
   predicted 0 to 2. The race needs a session save slower than the
   browser's next request. This laptop's local Postgres doesn't give one;
   CI's runner did once.
3. **Held: a delayed save failed every time, at step 1.**
   - All 6 delayed runs failed at "1. sign up two users". Playwright
     reported `navigated to ".../pages/auth_required.html"`.
   - In each, the server log has `GET /pages/dashboard.html 302` and then
     `GET /pages/auth_required.html 200` before `POST /auth 200`. That is
     the order CI logged.
4. **Held: an explicit save costs a second write.**
   - Setup: `count-writes.js` puts an `AFTER INSERT OR UPDATE` trigger on
     `session`, which logs each write. It then signs up, and signs in once
     with `POST /auth`.
   - Without the change: 1 write (an INSERT), in 3 of 3 runs.
   - With `req.session.save(cb)` before `res.json` (scratch worktree
     only): 2 writes, an INSERT then an UPDATE of the same session ID, in
     3 of 3 runs.
   - So the fix goes in the client, as decided before measuring. A
     server-side save would add a round trip to every sign-in.

**Other places checked.** The three predicted places are the only ones
that navigate after changing a session. Every client-side navigation under
`public/` is one of:
- the three sign-in places above;
- the redirect to the login page after a 401 (`ui/api.js`);
- the "already signed in" check in `login.html` (`GET /get-user`);
- after creating a group (`group_create.html`), which doesn't write the
  session;
- the redirect in `seeAll.html`.

### 20: prediction for the fix

**The fix.** At each of the three places, read the body before navigating.
Its last byte arrives only after the session is saved.

**The test.** The e2e test adds the 300 ms trigger permanently.

**Predictions:**
5. **The new test fails without the fix, every time.** With only the e2e
   change, 1 of 1 runs fails at step 1.
6. **With the fix, it passes every time.** 3 of 3 runs pass. Each run
   takes 5 to 10 s, up from 2 to 4 s: about 12 to 14 session inserts at
   300 ms each.
7. **The test catches each place separately.** I'll undo one place at a
   time and run once each:
   - `registration.html` undone: fails at step 1;
   - `login.html` password path undone: fails at step 2, the first
     password sign-in on the login page;
   - `login.html` passkey path undone: fails at step 4, the first passkey
     sign-in.

### 20: actuals for predictions 5 to 7, and the full suite

**Runs.** All are `npm run test:e2e` with Playwright's bundled Chromium.
`PW_CHANNEL` was unset.
- The fix is in `public/pages/login.html`, both paths, and
  `public/pages/registration.html`. The test is the trigger in
  `test/e2e/passkeys.e2e.js`.
- Chain `c20b.sh`, 2026-12-16 13:27:54Z to 13:30:06Z, under
  `caffeinate -ims`.

5. **Held.** Test change only, no fix: failed at step 1 and landed on
   `auth_required.html`, 1 of 1.
6. **The pass count held; the duration was wrong.**
   - With the fix: 3 of 3 passed.
   - They took 11, 11 and 10 s against the predicted 5 to 10 s.
   - **Why:** I predicted 12 to 14 delayed inserts. One more run with a
     `BEFORE INSERT` logging trigger counted 25: 9 new sessions and 16
     saves of existing sessions, which I hadn't counted. 25 × 300 ms =
     7.5 s, on top of the 2 to 4 s base, which accounts for the 10 to 11 s.
   - The same run logged 56 UPDATEs. 16 of them are those saves; the other
     40 are session touches. `rolling: true` makes connect-pg-simple's
     `touch` a plain `UPDATE`, which the trigger doesn't delay.
   - The miss is 10%, under the 25% that calls for the advisor.
7. **Held.** With one place undone and the other two fixed, 1 run each:
   - `registration.html`: failed at step 1;
   - `login.html`, password: failed at step 2;
   - `login.html`, passkey: failed at step 4.

   Each landed on `auth_required.html`. Each mutated file was restored
   from a saved copy, and `git diff` afterwards showed only the fix.

**Full suite at the fix commit.** All runs exited 0. I ran these three
twice: with `.env` in place, and with it moved aside as in CI.
- `npm test`;
- `npm test` with `SESSION_STORE=redis RATE_LIMIT_STORE=redis
  REDIS_URL=redis://127.0.0.1:6390`, against a temporary `redis:7-alpine`
  container, stopped afterwards;
- `npm run test:e2e` on the bundled Chromium. This closes the gap noted in
  step 10, which used the installed Chrome.

`.env`'s SHA-256 matched before and after. Each e2e run rewrites the
tracked screenshots; they were restored every time.

**What the fix costs.**
- The page now goes to the dashboard after the session is saved, not
  before. That is one session write later: one database round trip, about
  95 ms today.
- The server does no more work. A server-side `req.session.save` would
  have done more: 2 writes per sign-in (prediction 4).
- No Stage B figure changes. Server-Timing still stops at the headers, and
  the load generator's figures still run to the last byte. Neither path
  changed.

**Not tested.** How often real users hit this in production. Their
dashboard request has to cross the internet first, which usually gives the
save time to land. Nothing here measured that.

### 20: runs 2 and 3 for predictions 5 and 7

Predictions 5 and 7 had one run each, so I ran each configuration twice
more for the standing 3 runs. Chain `c20c.sh`, 2026-12-16 13:37:03Z to
13:41:25Z, at `1c9b75f`, under `caffeinate -ims`.
- "No fix" restored both pages from `593d312`.
- After each run the files were restored with `git checkout -- public/pages`.

| Configuration | Run 1 (c20b) | Run 2 | Run 3 |
|---|---|---|---|
| no fix (prediction 5) | step 1 | step 1 | step 1 |
| `registration.html` undone | step 1 | step 1 | step 1 |
| `login.html` password undone | step 2 | step 2 | step 2 |
| `login.html` passkey undone | step 4 | step 4 | step 4 |

- All 12 runs failed at the predicted step and landed on
  `auth_required.html`. Each took 31 to 36 s, most of it the 30 s
  `waitForURL` timeout.
- Predictions 5 and 7 held, 3 of 3 each.

### 20: server-side redirects after a session change

The search under "Other places checked" covered client-side navigation
only. A server redirect sent after a session change has the same race,
because the browser follows `Location` as soon as the headers arrive.
- `git grep res.redirect` in `app.js`, `auth.js` and `routes/` finds one
  such redirect: the Google OAuth callback.
- After passport's `authenticate`, it sets `username`, `userId` and
  `isAdmin`, then redirects to the dashboard. express-session saves those
  fields after the redirect's headers.
- **It is safe here; this was read in the code, not run.**
  - Passport is 0.7.0. Its `logIn` regenerates the session, stores
    `passport.user`, and calls `req.session.save` before the route
    handler runs (`node_modules/passport/lib/sessionmanager.js`).
  - Every auth check falls back to passport's `req.user`: `ensureAuth`,
    `ensureAdmin`, `isLoggedIn`, `isAdmin` and `getLoggedInUserId`.
  - So a dashboard request that arrives before the handler's save finds a
    signed-in user. The extra fields are there one save later.
- **Not covered by a test.** The e2e can't reach Google's sign-in.

### Advisor consult before section 20

The advisor changed the plan here:
- **How the race was reproduced.** The owner suggested CPU throttling or a
  delay before the save. I used the delay: a `BEFORE INSERT` trigger with
  `pg_sleep` on `session`, which needs no app code change.
  - Throttling the browser's CPU slows the next request, so the race
    happens less, not more.
  - `dbProxy` latency would also slow the dashboard's session `SELECT`,
    which runs after the save was sent.
  - A `NODE_OPTIONS` preload would not reach the app, because
    `serverEnv` passes it only `PATH`.
- **The failing step.** It was predicted at step 1 (sign-up), not step 6.
- **The write count came first.** I counted session writes per sign-in
  before choosing between a server-side and a client-side fix. Two writes
  decided it for the client.
- **Where main ran.** `main` ran in its own worktree, leaving the branch
  checkout untouched.
- **The final suite** ran on the bundled Chromium, not the installed
  Chrome.
- **After the work:** at the review before this report, the advisor asked
  for:
  - runs 2 and 3 of predictions 5 and 7;
  - this section's check of server-side redirects;
  - this note.

## 21. Keeping idle connections for 240 s: prediction (2026-12-27)

**Question.** Does raising the pool's `idleTimeoutMillis` in `db.js` from
30 s to 240 s remove the reconnect that a request pays after a short quiet
spell?

**Inputs measured in production by the owner (2026-12-23)**, `db_ms` from
`/healthz`:

| Reading | db_ms |
|---|---|
| new connection | 674 |
| open connection | 94 |
| 39 s after the previous query | 688 |

- Neon was awake for the third reading, so 688 ms is the cost of
  reconnecting, not of waking the database. The pool had closed its idle
  connection at 30 s.
- The lab agrees on the shape: at a 95 ms delay with TLS, 781 to 790 ms on a
  new connection and 97 ms on an open one.

**Prediction, for production after the change:**
1. A query 39 s after the previous one takes 90 to 105 ms instead of 688:
   about 590 ms less. The same holds for any gap under 240 s.
2. A gap over 240 s still pays for a new connection, 650 to 700 ms with Neon
   awake. So a health check every 5 minutes on an otherwise quiet site
   gains nothing.
3. New and open connections themselves cost the same as before.

**What would prove it wrong.** A reading over 200 ms after a 39 s gap, on an
instance that has not restarted in between. Something other than the pool
(Neon, or the network path) would then be closing idle connections.

**Costs and unknowns.**
- `PG_POOL_MAX` still caps connections at 10 per instance. After a burst they
  stay open for up to 240 s instead of 30 s.
- 240 s is below the 5 minutes of inactivity after which Neon's free plan
  suspends the database, so the pool should let go first. Neon's docs (read
  2026-12-27) don't say whether an open, idle connection delays the suspend.
  Compute hours after the deploy will show it.

**This changes figures in older entries**, which stay as written: section 1
("it closes idle connections after 30 s") and section 17 ("keeps idle ones
for 30 s") describe the pool before this change.

**Actuals: pending.** They need the change deployed and the owner's readings:
`/healthz` twice in a row, again after 39 s, and again after 250 s.
