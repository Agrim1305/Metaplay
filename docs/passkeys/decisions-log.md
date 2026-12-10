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
