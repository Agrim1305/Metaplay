# Passkeys: decisions log

Predictions are written and committed before each measurement and are not
edited afterwards. The actual result and the reason for any difference are
added underneath. All measurements are on a local machine against a local
Postgres with a software authenticator, not real users.

## 1. Concurrent verify race (2026-12-11)

**Question.** If two `/auth/passkey/login/verify` requests carrying the same
valid assertion arrive at the same time on the same session, can both succeed?

**Why I suspect it.** The challenge lives in the session. express-session
loads the session at the start of each request and saves it at the end, so
`delete req.session.passkeyAuth` in one request is not visible to another
request that loaded the session first. Both would see the challenge, both
would pass verification, and one assertion would create two signed-in
sessions.

**Prediction (written before running).** The race is real. With a synced
passkey (signature counter always 0, so the counter check can't help), I
expect both requests to return 200 in at least 15 of 20 trials. With a
device-bound passkey I also expect double successes, because both requests
read the stored counter before either writes the new one.

**Test.** `test/passkeys.attacks.check.js`, case "concurrent verify": 20
trials, each firing two verifies with `Promise.all` over separate
connections, then counting session rows for that user.

**Actual (before the fix, code as committed in 2efef3a, run three times).**
Identical all three runs:

| Passkey | Trials where both verifies returned 200 | Sessions created per trial |
|---|---|---|
| synced (counter 0) | 19 / 20 | first trial 1, the other 19 trials 2 |
| device-bound (counter > 0) | 20 / 20 | 2 in every trial |

The prediction was right, and the race is worse than I guessed: it won
almost every time, including for device-bound passkeys. The counter check
doesn't help, because both requests read the stored counter before either
writes the new one. The one synced trial that didn't double was always the
first; see the correction below for why.

**Impact.** One captured assertion, replayed in parallel within milliseconds
of the original, gives a second signed-in session. An attacker would need
the assertion and the victim's pre-sign-in session cookie, so this is hard to
exploit on its own. It still breaks the guarantee the code claims ("a
challenge is single use").

**Fix decided.** Move challenges into their own table (`Passkey_Challenges`)
and consume them with one `DELETE ... RETURNING`. Postgres row locking then
guarantees at most one request gets the row, however the requests interleave.
The session keeps only the challenge value it was issued, to bind it to the
browser. Expiry stays at 5 minutes and is checked against the database clock
in the same statement.

**Actual (after the fix, same test, run three times).** 0 / 20 double
successes for both passkey types in every run; every trial created exactly
one session, and the losing request got 400 with reason
`challenge_not_found`. The test now asserts all three.

**Correction: why the first trial was different.** My first guess (a new
TCP connection from the test client) was wrong: warming up client
connections changed nothing. Timing the first trial showed the losing
request took 8 ms against about 1 ms in later trials. The cause was on the
server. Until the race test, requests had come one at a time, so the app's
Postgres pool held a single connection, and the second request waited for a
new database connection while the first finished. The test now warms the
pool with four concurrent `/healthz` calls before the trials.

With the warm pool I re-ran the pre-fix code (routes/passkeys.js from
2efef3a) three times: **20 / 20 double successes for both passkey types in
every run**. So the honest baseline is "always", not "19 of 20".

The fixed code also needs every losing request to fail with
`challenge_not_found`. That reason means the request loaded the session
while the challenge was still in it, and then lost the `DELETE` in
Postgres, which proves the two requests overlapped on the server. A late
request would get `no_challenge` instead. Before the pool warm-up, the first
trial did exactly that.

## 2. New dependency: express-rate-limit

Needed for per-IP limits on the two public sign-in routes. It is the standard
Express middleware for this, has no runtime dependencies beyond a small IP
helper, and its in-memory store needs no new service. Writing a limiter by
hand would mean re-solving IPv6 keying and Retry-After headers.

## 3. Rate-limit numbers

**Chosen:** 20 requests per 5 minutes per client IP, counted separately for
`/login/options` and `/login/verify`.

- A real sign-in is one options call plus one verify call. A user who cancels
  the browser prompt and retries five times uses 6 of 20. Several people
  behind one home or office IP still fit.
- Passkey signatures can't be guessed, so the limit is not about brute force.
  It caps the cost of abuse: each options call writes a session row and a
  challenge row to Neon, whose free tier limits storage and compute hours.
  20 per 5 minutes caps one IP at 5,760 session rows a day instead of
  unlimited.
- 5 minutes matches the challenge lifetime, so one window covers a ceremony.
- Known weakness: an attacker with many IPs (a botnet, IPv6 ranges) is
  limited per address only. express-rate-limit v8 groups IPv6 addresses by
  /56 by default, which helps with the cheapest version of that.
- Limits apply per instance (in-memory store). Render runs one instance today.

## 4. Benchmark predictions (written before the first benchmark run)

Command: `npm run bench` (3 runs, N = 200 legitimate sign-ins, M = 400
attacks, 20 users). Local machine, local Postgres 16, software
authenticator, sequential requests.

What I had already seen: audit lines printed during the race tests (before
the challenge table existed) showed `duration_ms` around 0.8 to 1.3 ms and
`verify_ms` around 0.2 ms. The challenge table adds one more database round
trip to each verify.

Predictions:

1. **False accepts: 0 / 400** in every run. Each attack type has a passing
   test, and the benchmark runs the same attacks many more times.
2. **False rejects: 0 / 200** in every run.
3. **Server, whole verify handler (`duration_ms`):** p50 about 1.5 ms, p95
   under 3 ms, p99 under 6 ms, max under 30 ms. The max is a guess for a
   garbage-collection pause or a cold first request.
4. **Server, signature check only (`verify_ms`):** p50 about 0.25 ms, p95
   under 0.5 ms. ECDSA P-256 verification is fast and doesn't touch the
   database.
5. **Client, verify request round trip:** p50 about 3 ms, p95 under 6 ms.
   **Client, full ceremony (options + verify):** p50 about 5 ms, p95 under
   10 ms. The client adds HTTP and session save/regenerate on top of the
   handler.
6. **Rate limiter:** request 21 from one IP is the first 429, every later one
   is 429, Retry-After is close to 300 s, and another IP still gets 200.
7. **Run to run:** p50 values within 20% of each other; max values vary a
   lot more.

### Benchmark actuals

From `docs/passkeys/results.md` / `results.json` (commit 5830708, 3 runs).
The figures below are run 1 / run 2 / run 3.

| # | Prediction | Actual | Verdict |
|---|---|---|---|
| 1 | 0 / 400 false accepts | 0 / 0 / 0 of 400 | as predicted |
| 2 | 0 / 200 false rejects | 0 / 0 / 0 of 200 | as predicted |
| 3 | handler p50 ~1.5, p95 < 3, p99 < 6, max < 30 ms | p50 1.155 / 1.051 / 1.079; p95 1.589 / 1.631 / 1.422; p99 2.029 / 2.31 / 1.773; max 2.703 / 3.697 / 2.767 | faster than predicted; max far below my guess |
| 4 | verify p50 ~0.25, p95 < 0.5 ms | p50 0.166 / 0.165 / 0.159; p95 0.242 / 0.282 / 0.231 | faster than predicted |
| 5 | client verify p50 ~3, p95 < 6; ceremony p50 ~5, p95 < 10 ms | verify p50 1.909 / 1.673 / 1.731, p95 2.572 / 2.541 / 2.225; ceremony p50 2.813 / 2.462 / 2.49, p95 3.629 / 3.673 / 3.166 | faster than predicted |
| 6 | 21st request is the first 429, Retry-After ~300 s, other IP 200 | 21, 300 s, 200 in all three runs | as predicted |
| 7 | p50 within 20% across runs; max varies more | handler p50 spread 1.051 to 1.155 (10%); client verify max 3.735 / 10.908 / 5.667 | as predicted |

**Why the latency was lower than predicted.** I priced each local Postgres
round trip at about 0.3 to 0.5 ms; on this machine (Apple M4, Postgres on the
same host) it is closer to 0.1 to 0.2 ms. I also expected a garbage
collection pause or a cold request to show up as a max of tens of
milliseconds. In 200 samples per run the server-side max never passed
3.7 ms.

**Things I noticed but have not confirmed:**

- The signature-check max is almost the same in every run (1.411 / 1.42 /
  1.402 ms) and is about 5× that run's p99. That pattern fits a one-off cost
  on the first verification in each new server process (JIT warm-up or
  WebCrypto key import), but the benchmark doesn't record which sample was
  the max.
- Run 2's client-side verify max (10.908 ms) is not matched on the server
  (max 3.697 ms), so that time was spent outside the handler: HTTP, the
  session save, or the client itself.

**These numbers say nothing about production.** On Render the handler's two
or three database queries go to Neon over the network, and the first query
after Neon has been idle for 5 minutes waits for it to wake. Expect
production sign-in to be dominated by those, not by the signature check.

**A run that is not in results.md.** The first full `npm run bench`
invocation (at commit 26b5216) had a bug in the metadata line that lists
uncommitted files (".gitignore" was printed as "gitignore"). I fixed it and
re-ran all three runs; the committed results are from the re-run. For
completeness, the first invocation's headline numbers were: false accepts
0 / 0 / 0 of 400, false rejects 0 / 0 / 0 of 200, handler p50 1.228 / 1.183 /
1.206 ms, signature p50 0.167 / 0.161 / 0.165 ms, client verify p50
1.984 / 1.842 / 1.878 ms.

**Checking the benchmark can fail.** A false-accept rate of 0 only means
something if the benchmark can detect an accept. I ran a small version
(`--runs 1 --legit 10 --attacks 40 --users 4`) against the pre-fix
`routes/passkeys.js` from 2efef3a. It reported 5 / 40 false accepts:

- `reused_challenge` 1 / 4: the real race. Only 2 of the 4 attempts are
  concurrent, and 1 of those 2 won the race.
- `expired_challenge` 4 / 4: an artifact, not a flaw in the old code. The old
  code kept expiry in the session, and the benchmark expires challenges by
  editing the new table, which the old code doesn't read.

So the detector works, but it catches the race only some of the time; the
deterministic proof is the attack test, not the benchmark.

## 5. CI failure: a test that only passed because of my .env (2026-12-11)

**Failure.** On `fix-client-ip` (commit 3a72ade), CI failed at the
`client-ip.check.js` step "TRUST_PROXY_HOPS is validated before the app
starts". The test started the app with a bad hop count and expected the
hop-count error. In CI the app crashed first, in `auth.js`, with
"OAuth2Strategy requires a clientID option".

**Why local and CI differed.** That spawn passed `...process.env` plus a few
variables, not the Google ones. `app.js`, `auth.js` and `db.js` each called
`dotenv.config()`, so locally the missing `GOOGLE_CLIENT_ID` was filled in from
my `.env`, which points at production. CI has no `.env`, so the app crashed on
the first missing setting it happened to reach. The test also only matched a
substring of stderr, so it could not tell "refused for the right reason" from
"crashed for another one" unless the message was absent.

**Fix.**
- `config.js`, required first in `app.js` (and by `db.js`), loads `.env` only
  when `NODE_ENV !== 'test'` and validates every startup setting in one place:
  the required PG*, `SESSION_SECRET` and Google variables, URL and port
  formats, `TRUST_PROXY_HOPS`, `PASSKEY_LOGIN_RATE_LIMIT`, and the database
  guard. It prints one `[config] Refusing to start: ...` line per problem, then
  exits 1. The guard is unchanged (`PGSSLMODE=disable` refused for Neon or
  `NODE_ENV=production`), and test mode is now also refused against Neon.
- `test/helpers/server.js` `serverEnv()` builds the whole environment for a
  test server: only `PATH` is inherited, `NODE_ENV=test`, every variable set
  explicitly. CI sets `NODE_ENV: test` too.
- Startup-refusal tests now assert the exact, complete stderr, so a crash for
  another reason fails them. `test/guards.check.js` covers each missing or
  invalid setting, and proves with a decoy `.env` that it is ignored in test
  mode and loaded otherwise.
- Reproduced CI locally: with `.env` moved aside, the old commit fails with
  the same `passport-oauth2` crash; the new code passes `npm test` (exit 0) and
  the e2e test (exit 0).

## 6. Client IP: trust proxy hop count measured in production (2026-12-11)

**Problem.** With `trust proxy 1`, production audit lines recorded Render proxy
addresses (`10.24.162.131` at 10:05, `10.27.69.11` at 10:24 ACDT) instead of
the user. The rate limit was keyed on a proxy, so it was shared between users
and changed between requests.

**Measurement, not a guess.** A temporary admin-only `/debug/client-ip` route
behind `DEBUG_CLIENT_IP=1` (commit 3a72ade) showed the chain. From a home
network, public IP `210.5.32.x`:

- with 1 hop: `X-Forwarded-For` was `210.5.32.x, 104.22.66.73, 10.27.69.11`,
  the connection came from `::1`, and `req.ip` was `10.27.69.11`;
- `TRUST_PROXY_HOPS=3` set on Render; at 10:29 the chain was
  `210.5.32.x, 104.22.66.4, 10.24.162.131` (different Cloudflare and Render
  nodes, client still 3 hops back) and `req.ip` was `210.5.32.x`;
- a `signin_success` audit line at 10:29:39 recorded `210.5.32.x`;
- `DEBUG_CLIENT_IP` removed from Render; the route returned 404 at 10:31.

**Decision.** Keep `TRUST_PROXY_HOPS` as configuration, set to 3 on Render,
default 1 in code. Remove the diagnostic route and its flag. Use the hop count
rather than `True-Client-IP`, although that header was present and correct: a
client can send the header itself, and whether every path replaces it wasn't
tested. With the hop count, a client's own entries sit to the left of what
the proxies add and are skipped, which the local test proves. The reasoning is
in the design doc, "Client IP behind Render's proxies".

**Still to do.** Repeat the check from a second network (phone hotspot).

## 7. Database TLS verification and credential IDs in the request log (2026-12-11)

**Problem 1.** `db.js` connects to Neon with `ssl: { rejectUnauthorized:
false }`. The connection is encrypted, but the app accepts any certificate, so
anyone who can intercept the connection (a compromised network path, a
hijacked DNS answer) can present their own certificate, read the database
password and every query, and answer as if they were Neon.

**Fix decided.** `ssl: true`: Node's default CA store plus a hostname check.
Neon's certificate is publicly trusted, so no CA file is needed, and pg already
sends the host name as SNI. `PGSSLMODE=disable` stays for local and CI only,
behind the existing guard. A private CA, if ever needed, goes in Node's own
`NODE_EXTRA_CA_CERTS`, not a new setting.

**Problem 2.** morgan's request log prints the URL of
`DELETE /auth/passkey/:id`, which contains the raw credential ID. The audit log
already hashes it.

**Fix decided.** Redefine morgan's `:url` token so any path under
`/auth/passkey/` other than `register/` and `login/` is logged as
`/auth/passkey/[redacted]`. Redacting at the token rather than in one log
format means a later format change can't bring the ID back.

**Test design.** `test/db-tls.check.js` starts the real app (`node bin/www`)
against a local TLS server that answers Postgres's SSLRequest with a
certificate made by `openssl` when the test runs, and records whether the app
completed the handshake and sent its startup packet (which carries the user
name). Cases: (a) a self-signed certificate nobody trusts; (b) a certificate
the app trusts (via `NODE_EXTRA_CA_CERTS`) but for another host name; (c) the
same certificate as (a), trusted and for the right name, as a control that the
test can see a successful handshake. For the logs, the attack suite's
whole-output secrets check also looks for every raw credential ID, a new case
deletes a passkey (200, 404, trailing slash, upper-case path), and the e2e
test checks the ID it deletes through the browser.

**Predictions (written before running).**

1. Today's `db.js` fails (a) and (b): with `rejectUnauthorized: false` Node
   skips both the chain check and the host name check, so the handshake
   completes and the startup packet reaches the impostor. (c) passes.
2. With `ssl: true`: (a) is refused with `DEPTH_ZERO_SELF_SIGNED_CERT`, (b)
   with `ERR_TLS_CERT_ALTNAME_INVALID`. In both the app logs
   `[db] Connection test failed: <code>`, exits 1, and the TLS server receives
   no startup packet. (c) completes the handshake and the server receives a
   startup packet containing the test user name.
3. One-off, not in CI: a real local Postgres 16 with `ssl=on` and a
   self-signed certificate. Today's `db.js` connects and `/healthz` returns
   `db: ok`; the new `db.js` exits 1 with `DEPTH_ZERO_SELF_SIGNED_CERT`; the
   new `db.js` with that certificate in `NODE_EXTRA_CA_CERTS` connects and
   `/healthz` returns `db: ok`.
4. Today's code fails the extended secrets check, because attack test 8's 404
   `DELETE` puts alice's credential ID in a morgan line; the new delete case
   and the e2e check also fail.
5. With the token: all of them pass, the morgan lines read
   `DELETE /auth/passkey/[redacted] 200` (or 404), and every other request
   line is unchanged (`POST /auth/passkey/login/verify` still logged in full).
6. Neon, one read-only `SELECT 1` through the real `db.js` pool from my
   machine (approved by the owner for this check only): the certificate
   verifies (`authorized: true`) over TLS 1.3, and the query returns 1.

### Actuals (predictions 1 to 5)

Machine: Apple M4, macOS, Node v24.14.0, Postgres 16.11 (Homebrew). "Old"
means `db.js`/`app.js` as at aaa760e (the predictions commit); "new" means
09b5870 (TLS) and the commit after it (log redaction).

| # | Prediction | Actual | Verdict |
|---|---|---|---|
| 1 | old `db.js` fails (a) and (b), passes (c) | 2 runs, identical: in (a) and (b) the startup packet with the user name reached the fake server, then the app logged `[db] Connection test failed: Connection terminated unexpectedly` (the fake server hangs up) and exited 1; (c) passed | as predicted |
| 2 | new `db.js`: (a) `DEPTH_ZERO_SELF_SIGNED_CERT`, (b) `ERR_TLS_CERT_ALTNAME_INVALID`, no startup packet; (c) handshake completes | exactly that; `node test/db-tls.check.js` exit 0 in 3 of 3 runs | as predicted |
| 3 | real Postgres with a self-signed cert: old connects, new refuses, new + `NODE_EXTRA_CA_CERTS` connects | 3 runs each. Old: started, `/healthz` 200 `db: ok`, server side `pg_stat_ssl` showed the app's connections on TLSv1.3. New: did not start, `DEPTH_ZERO_SELF_SIGNED_CERT`. New + CA: started, `/healthz` 200 `db: ok`, TLSv1.3 | as predicted |
| 4 | today's code fails the extended secrets check, the new delete case and e2e | new case failed (morgan printed `DELETE /auth/passkey/<raw ID> 200`); e2e failed at step 9; the secrets check, isolated by running a copy of the suite without the new case, failed with "a raw credential ID appears in the server output" | as predicted |
| 5 | with the token everything passes; lines read `[redacted]`; other lines unchanged | attack suite 25 / 25 in 3 of 3 runs; e2e exit 0 in 3 of 3 runs; the new case asserts the exact lines `DELETE /auth/passkey/[redacted] 200`, `DELETE /AUTH/Passkey/[redacted] 200`, `DELETE /auth/passkey/[redacted]?again=1 404` and that all four register/login paths are still logged in full | as predicted |

Commands: `node test/db-tls.check.js`; `node test/passkeys.attacks.check.js`;
`PW_CHANNEL=chrome npm run test:e2e` (Playwright's own Chromium isn't
installed on this machine; CI uses it). For 1 and 4 the runs used throwaway
copies of the tests that report every assertion, or skip the new case,
instead of stopping at the first failure. For 3: a temporary cluster
(`initdb -A trust`, `pg_ctl ... -c ssl=on -c ssl_cert_file=... -c
ssl_key_file=...` on port 55432, started with `LC_ALL=C` because macOS
refused the default locale) and the app started through
`test/helpers/server.js` with `PGHOST=localhost PGPORT=55432` and no
`PGSSLMODE`.

**Things I noticed but have not confirmed.**

- In 3, the app held 1 or 2 connections when `/healthz` answered (old: 1, 2,
  1; new + CA: 1, 1, 2). A guess: the session store's create-table check at
  startup sometimes opens a second pool connection. It doesn't change the
  result.
- My own mistake on the way: the secrets check first required more than 10
  credential IDs; the suite makes 6 (8 with the new case), so it failed on
  the count, not on a leak. I changed it to at least 6 before the isolated
  run that counts for prediction 4.

### Actual (prediction 6, Neon)

One run, by design: the owner approved a single read-only check, run on
2026-12-11 at 10:51:22 ACDT from my machine (Apple M4, Node v24.14.0) at
commit 7d0cfe8. The script required the real `db.js` (so the pool config is
production's, with `ssl: true`) outside test mode, so `config.js` loaded
`.env` the way production loads Render's settings. All app logging was
silenced, because `db.js` logs the database and user names on connect.
Requiring `db.js` also runs its own read-only startup check
(`SELECT current_database(), current_user`), so Neon received that as well as
`SELECT 1`; the owner was told before the run.

Output, in full: `{"ok":true,"result":1,"tls_protocol":"TLSv1.3","certificate_verified":true}`.
As predicted. Neon's certificate chains to Node's default CA store and matches
the host name, so the new `db.js` can reach production without a CA file.
What this doesn't prove: that Render's Node build has the same CA store. Node
ships its own copy of Mozilla's CA list, so it should, but the deploy is the
real test.

## 8. Startup ordering: listen only after the database check (2026-12-11)

**Problem.** `bin/www` calls `server.listen` as soon as `app.js` has loaded,
while `db.js`'s startup check (connect and run one query) is still in flight.
An instance that can't reach the database (certificate refused, Neon down,
wrong password) therefore accepts connections until the check fails and the
process exits. Render's docs say that without an HTTP health check a new
deploy counts as live once its port accepts a TCP connection, so a broken
instance could go live and then crash, instead of failing the deploy and
leaving the previous one serving.

**Fix decided.** `db.js` exposes the startup check as a promise
(`pool.ready`) and `bin/www` listens only after it resolves. On failure
`db.js` logs the reason and exits 1 as before, so the process exits without
ever listening. Render's Health Check Path becomes `/livez`.

**Why `/livez` and not `/healthz` for Render.** Render probes every few
seconds for the life of the service.

- `/healthz` runs `SELECT 1`, so Neon would never reach its 5 idle minutes and
  would run 24 hours a day: the free plan's 100 compute-hours would last about
  4 days (100 / 24 = 4.2).
- In a database outage, Render would see every instance fail. Its docs say a
  failing instance stops getting traffic after 15 s and is restarted after
  60 s. Restarting the web process doesn't fix a database, and with this fix a
  restarted instance wouldn't listen again until the database is back, so a
  database outage would become a restart loop.
- With this fix, `/livez` answering means the process is up and the database
  was reachable when it started, which is what a deploy needs to know.
  `/healthz` stays for the less frequent external monitor.

**Test design.** `test/startup.check.js` and `test/db-tls.check.js` start
`node bin/www` on a known port and try to connect to it every 1 ms, from spawn
until the process exits (failure cases) or until the first connection is
accepted (slow case). New cases:

- (d) nothing is listening on the database port;
- (e) a database that accepts the TCP connection and never answers (pg gives
  up after the pool's 10 s connection timeout);
- (f) a healthy database behind a proxy that holds each new connection for
  1.5 s;
- `db-tls` (a), (b) and (c): untrusted certificate, wrong host name, and the
  trusted control, which also fails (after its startup packet), must never
  listen.

`test/healthz.check.js` case 2 has to change. It started the app against a
database that never answered and expected `/livez` to work, which relied on
this race. It becomes a database that goes silent after startup, via a
proxy. A probe can miss a listening window shorter than its interval, so the
cases whose old window is long, (e) and (f), are the real evidence.

**Predictions (written before running).**

1. Old code, (e): listens within about 300 ms of spawn and accepts
   connections until it exits about 10 s later. Fails 3 of 3 runs.
2. Old code, (f): first accepted connection 150 to 400 ms after spawn, well
   before 1,500 ms. Fails 3 of 3 runs.
3. Old code, (d) and the TLS cases: the window between listening and exiting
   is only a few ms (the refusal or failed handshake arrives just after
   `listen`). The probe catches it in at least 1 of 3 runs of (d), but not
   necessarily every run.
4. New code: no connection accepted in (a) to (e), 3 of 3 runs, exit 1; (d)
   logs `[db] Connection test failed: ECONNREFUSED` at once and (e) logs
   `timeout exceeded when trying to connect` after about 10 s. (f): first
   accepted connection 1,500 to 2,500 ms after spawn, then `/healthz` 200
   with `db: ok`.
5. The new `healthz` test passes on old and new code; the old `healthz` test
   fails on the new code, because the app never starts against a silent
   database.

### Actuals

Machine: Apple M4, macOS, Node v24.14.0, local Postgres 16.11. "Old" is
`bin/www` and `db.js` as in a06ace0; "new" is ca12ccd. Old-code runs used
throwaway copies of the tests that report every assertion instead of stopping
at the first failure. Times are ms after spawn.

| # | Prediction | Actual | Verdict |
|---|---|---|---|
| 1 | old (e): listens within about 300 ms, accepts until it exits about 10 s later | first connection accepted at 122 / 109 / 107 ms; exited at 10,054 / 10,052 / 10,047 ms | as predicted |
| 2 | old (f): first connection 150 to 400 ms after spawn, fails 3 of 3 | 134 / 250 / 138 ms; fails 3 of 3 | fails as predicted; two runs were faster than my 150 ms floor (the app loads faster than I guessed) |
| 3 | old (d) and TLS cases: window of a few ms, caught in at least 1 of 3 runs of (d) | (d): accepted at 304 / 134 / 126 ms, exited at 307 / 137 / 129 ms, so a window of about 3 ms, caught 3 of 3. TLS (a), (b), (c): accepted at 137, 121, 132 / 127, 116, 113 / 116, 113, 113 ms, caught 9 of 9 | window as predicted; caught every time, more reliably than I expected |
| 4 | new: nothing accepted in (a) to (e), exit 1; (d) `ECONNREFUSED`; (e) `timeout exceeded when trying to connect` after about 10 s; (f) 1,500 to 2,500 ms, then `/healthz` `db: ok` | nothing accepted in any failure case in 6 of 6 runs (3 test runs, 3 instrumented), exit 1. (d) `ECONNREFUSED`, exited at 243 / 130 / 132 ms. (e) exited at 10,048 / 10,050 / 10,050 ms, logging `Connection terminated due to connection timeout`. (f) 1,650 / 1,774 / 1,648 ms (test runs) and 1,650 / 1,662 / 1,731 ms (instrumented), then `/healthz` 200 `db: ok` | as predicted except (e)'s message: I had read pg-pool's message for waiting on a busy pool, not the one for a new connection that times out. The test checks the real message |
| 5 | new `healthz` test passes on old and new code; old `healthz` test fails on new code | new test: 3 of 3 on old code, 3 of 3 on new; old test on new code: "server did not start" 3 of 3 | as predicted |

CI reproduced locally with `.env` moved aside: `npm test` (8 checks) and the
e2e test (local Chrome) exit 0; `.env` sha256 identical afterwards.

**Not covered.** The probe can miss a listening window shorter than about
1 ms, though every old-code window here was caught. A SIGTERM that arrives
before the database check finishes goes through the normal shutdown path and
isn't tested. Setting Render's Health Check Path to `/livez` is a dashboard
change the owner makes; this commit doesn't change Render.

## 9. Sign-in, sign-up and account changes (2026-12-27)

### Limits on passwords, sign-ups and Google sign-in

| Route | Limit | Counted per |
|---|---|---|
| `POST /auth` | 20 per 5 minutes | client IP |
| `POST /auth` | 10 wrong passwords per 15 minutes | username |
| `POST /signup` | 10 per hour | client IP |
| `GET /auth/google` | 20 per 5 minutes | client IP |
| `PUT /profile` with a new password | 10 wrong current passwords per 15 minutes | user |

They use the passkey limiter's store option, now in `utils/rate-limit.js`: in
memory by default, so the counts are per instance and a restart clears them;
`RATE_LIMIT_STORE=redis` shares them.

- **Why per username as well.** A per-IP limit does nothing against one
  account being guessed from many addresses.
- **The trade-off: lockout.** Anyone who knows a username can send 10 wrong
  passwords and block password sign-in to that account for up to 15 minutes,
  and can keep doing it. While it lasts the right password is refused too;
  otherwise the limit would not stop a guess. I accept that here because
  passkey and Google sign-in are not affected, sessions that are already open
  keep working, and the block ends by itself. The usual alternatives (a
  CAPTCHA, or an unlock email) need a third party or mail the app doesn't send.
- **Names that don't exist** are counted the same way and answered the same
  way, so a 429 doesn't say whether an account exists. The password is also
  compared with a fixed bcrypt hash when the name is unknown or the account has
  no password, so the time taken doesn't say so either. Sign-up still answers
  "Username is already taken", so names can be found there, 10 an hour per IP.
- **Shared addresses.** 10 sign-ups an hour also applies to a classroom or an
  office behind one IP, failed attempts included.

### Which sessions end, and when

| Change | Sessions deleted |
|---|---|
| Google sign-in links an account that had none | all of the user's, plus the password and passkeys |
| New password on Edit profile | the user's others; the one that made the change stays |
| Role changed by an admin | all of the user's; if it is the admin's own, the current one stays |
| User deleted by an admin | all of the user's |

The deletion runs in the same transaction as the change, so neither happens
without the other. The admin role is read from the database on every check, so
a role changed directly in SQL also applies at once.

- **Postgres store only.** With `SESSION_STORE=redis` none of these sessions
  are deleted: Redis stores a session under its own id and can't find the ones
  that belong to a user. Someone holding an old session then stays signed in
  after a Google link, a new password or a deletion, for 24 hours after their
  last request, so for as long as they keep using it. Admin rights still end at
  once. Postgres is the default. Before moving sessions to Redis, keep a set
  of session ids per user.
- **Known gap: a request already in progress.** Deleting a session does not
  stop a request that has already loaded it. If that request changes the
  session, connect-pg-simple saves it with an upsert and the deleted row is
  back, signed in. In the same way, a password or passkey sign-in, or a passkey
  registration, that passed its checks just before a link can finish just
  after it. The window is one request long, usually well under a second. By
  accident that is unlikely, but someone who already has a session and keeps
  sending requests on purpose has a real chance of hitting it. Left as it is;
  closing it needs a version number on the user, checked on every request.

### Changing or setting a password

Changing a password needs the current one. Accounts made or linked by Google
have none, so there a session has to stand in, and a stolen session must not
become a permanent password. Those accounts can set one only if the session
began with a Google sign-in in the last 10 minutes. The thief of an older
cookie would need the victim's Google account too. A cookie stolen within those
10 minutes still works. The simpler choice, never allowing it, would leave
people whose password was removed by a link without one for good.

### Adding a passkey needs a recent sign-in

A passkey outlives the session that added it, so `register/options` and
`register/verify` both need a sign-in, of any kind, in the last 10 minutes.
Each sign-in stores its time in the new session. Sessions from before this
change have no time and count as old. Both routes check, so a setup that
starts just inside the 10 minutes and ends after them is refused, and the user
signs in again. Removing a passkey doesn't need it: that takes a way in away.
