# Stage B: sign-in latency and capacity

Every number here is copied from a file in [results/](results/) or from the
[decisions log](decisions-log.md) (cited as "§n"). All measurements ran on
one laptop (Apple M4) with a Docker copy of production's path: three nginx
proxies in place of Cloudflare and Render's two, the app (`node bin/www`),
and Postgres behind a proxy that makes each round trip about 95 ms. Apart
from one owner-approved `SELECT 1` against Neon, nothing ran against
production; its inputs (§1) were measured by the owner.

## 1. Question and target

What limits passkey sign-in latency and capacity in production, and what
should change? Production: one Render instance in Singapore, Neon Postgres
in Sydney, a 95 ms database round trip (§1). Target (§13), per request, in
server time to the last byte: 99% of `verify` and 99% of `options` requests
under 500 ms, and errors under 0.1%.

**Latency fails the target today, at any load. Capacity doesn't matter
yet**: production load is far below the 12 to 13 sign-ins/s found here, so
the capacity work is about knowing the limit and how sign-in fails past it.

## 2. Answer: on a laptop core, database round trips limit both

- **Latency.** A sign-in makes 8 database round trips one after another, 2
  in `options` and 6 in `verify`; together they are 98% of it. Verify took
  583.9 to 584.4 ms (E9c, `e9-latency-budget.json`). At 5 sign-ins/s its
  p99 was 590.4 to 654.1 ms (E9a, `e9a-postgres-95ms.json`).
- **Capacity.** One instance with 10 database connections completed 12 / 13
  / 13 sign-ins/s (E9b, `e9b-postgres-pool10.json`). Little's law gave
  10 / (8 × 0.0948 s) = 13.2. App CPU was at most 10% of one laptop core.
- **Past the limit it gets worse, not flat.** Every query queues for a
  connection, so all sign-ins in flight slow down together. At 14/s
  offered, 12.1 to 12.2 completed per second; at 16/s, 10.8, with 2.917%
  timeouts in one run (E9b).
- **Production's capacity limit is unverified.** Render's free instance has
  0.1 CPU. Scaling the laptop's CPU per sign-in by production's slower
  signature check gives a CPU limit of 6.9 to 39.4 sign-ins/s (advisor
  consult after §18). So in production either the pool or the CPU may run
  out first. Section 3 says how to measure it.

## 3. Where the time goes (E9c)

```
One sign-in at a 95 ms round trip: 782.4 to 782.8 ms to the last byte
[q] = one database round trip, 95.5 to 96.6 ms; * = after the headers

options  [q][q*]
verify          [q][q][q][q][q][q*]
         |--------|--------|--------|--------|
         0       200      400      600      800 ms

options 197.5 to 198.2 ms; verify 583.9 to 584.4 ms
signature check 1.73 to 1.77 ms; other app work 5.5 to 5.6 ms (options), 7.6 to 7.7 ms (verify)
```

Faster code can't meet the target; only fewer or shorter round trips can.
The app's log line stops timing at the headers, before the session save,
so it under-reports verify (§13).

Two opt-in flags check this on the live site:
- `SERVER_TIMING=on` adds a header to successful options and verify
  responses: time to headers, database time and query count.
- `LOG_FINISH_TIME=on` adds the time to the last byte to each log line.

The model expects, for verify, about 480 ms and 5 queries in the header and
about 575 ms at finish (§13). The header's `app` minus `db` is each
request's time outside the database, an upper bound on its CPU time. 100 ms
divided by the sum of that time for options and verify is a lower bound on
the sign-in limit at 0.1 CPU.

## 4. Fixes compared, and the decision (§17)

One instance, 3 runs each, at a 95 ms round trip. The last row has no added
latency: 0.12 to 1.46 ms per round trip (§13).

| Fix | Verify p99 | Ceiling (runs) | Cost |
|---|---|---|---|
| Today, pool 10 | 590.4 to 654.1 ms (5/s) | 12 / 13 / 13 | |
| Pool 20 | 581.8 to 607.1 ms (13 to 26/s) | 26 / 26 / 26 | $0; 20 of Neon's about 105 connections |
| Redis sessions | 295.5 to 325.9 ms (13 to 26/s) | 26 / 26 / 26 | $0 but loses every session on restart, or $10/month; a new failure mode (section 5) |
| Database in the app's region | 14.1 to 16.5 ms (5/s) | set by CPU (section 2) | $0; new Neon project, dump and restore, short write freeze |

Sources: `e17-pool20.json`, `e17-redis.json`, `e17-same-region.json`;
prices from neon.com and render.com, read 2026-12-16 (§17).

**Decision: move the Neon database to Singapore, next to the app.**
- It meets the latency target without adding a service, for $0: a new Neon
  project, a dump and restore, and a short write freeze (§17).
- It holds for any same-region round trip under 66.6 ms:
  (500 − 100.5) / 6. Here 100.5 ms is E9a's worst p99 minus 6 round trips
  (654.1 − 6 × 94.8 = 85.3), plus 15.2 ms for production's slower CPU.
  Measure the new round trip with one query after the move.
- **Data residency:** this moves user data out of Australia. That's fine
  here; a regulated service would have to weigh it.
- **No capacity change at today's load.**

**Options rejected, and why:**
- *The app to GCP Cloud Run or AWS Sydney, next to Neon:* it fixes the
  same miss but changes the host, the domain (which breaks every registered
  passkey), the proxy hop count and cold-start behaviour at once, for about
  75 ms more per page (owner's estimate, not measured here).
- *Azure:* Neon no longer offers Azure regions for new projects
  (neon.com/docs/introduction/regions, read 2026-12-16).
- *Redis sessions:* they meet the target and double the ceiling, but add a
  store that can drop every session.
- *Pool 20:* doesn't meet the target.

**What would change the decision:** real Australian users, a data residency
requirement, or outgrowing Render's free tier.

**Admission control** (E7, §19, opt-in `ADMISSION_MAX_INFLIGHT`). Cut as not
needed, then brought back when E9 found throughput falling past the limit.
- Past the cap (set it to the pool size), new sign-ins get 503 at once. A
  `verify` is always admitted, so no ceremony in progress is refused.
- At 14 and 16/s offered, admitted sign-ins kept verify's p99 at 584.8 to
  639.3 ms, against 4,112.2 to 4,228.6 and 9,972.8 to 9,995.3 ms without
  it. 16.7% and 29.2% were refused, with a refusal p99 of 5.9 to 23.8 ms.
- Completions were 11.7 and 11.4/s, against 12.1 to 12.2 and 10.8 without
  it: fewer at 14/s, more at 16/s (`e7-admission.json`).

## 5. Security finding and Redis failure

**The rate limit multiplies with the instance count** (E4, §8, §10). The
sign-in limiter (20 per 5 minutes per address) counts in each instance's
memory. With 4 instances, one address got 75 to 80 attempts; with
`RATE_LIMIT_STORE=redis`, 20 in every run (`e4-memory.json`,
`e4-redis.json`). No attack was accepted. With one instance there is no
exposure today; it becomes real when a second instance runs.

**Redis down: sign-in should fail fast and closed** (§18). Fast, because a
held sign-in ties up a socket and invites retries. Closed, because failing
open lets anyone who can disrupt Redis switch the limit off.

Per 15 s outage at 10 sign-ins/s:

| | Failed | Succeeded late | Time to fail (per-second medians) | Source |
|---|---|---|---|---|
| Before | 100, with 500 | 50 | 5,007 to 5,014 ms | `e18-a-before.json`, `e18-b-before.json` |
| After | 150, with 503 and `Retry-After` | 0 | 4.5 to 14.9 ms | `e18-a-after.json`, `e18-b-after.json` |

- Before, node-redis waited out its command timeout and the app answered
  500. The sign-ins sent in the last 5 s of the outage waited and then
  succeeded.
- During the outage no sign-in succeeded with only the limiter on Redis,
  before or after the change.
- The change touches only the opt-in Redis stores. `test/redis-stores.check.js`
  pins it.
- After Redis returns, recovery can take up to 2 s (the reconnect backoff
  cap in `utils/redis.js`).

## 6. What doesn't carry over to production

- **CPU:** one laptop core here, 0.1 CPU on Render's free plan (section 2).
  The ceilings above are laptop numbers, including same region's.
- **More than 2 instances** measured the laptop, not the app (§10).
- **Synthetic load:** a software authenticator, a constant simulated
  delay, one network path, and sign-ins on a fixed schedule rather than at
  random times. Real tails near the limit would be worse.
- **Redis:** the tests cut connections but kept Redis's data; a free-tier
  restart loses every session and limit count. A silent partition still
  waits 5 s before its 503.
- **Admission control:** clients that retry on 503 would add load back
  (not tested). The cap is per instance, but Neon's connection limit is
  shared.

**Open questions:**
- *Production's capacity limit:* pool or CPU; the header check in section 3
  settles it.
- *The low-rate penalty:* each request takes about 7 ms more at 5/s than
  at high rates (§13). One hypothesis is the hand-offs through the three
  proxies. It changes no decision.

**Not done:**
- E6, the connection budget: the fix comparison's connection counts
  (§17) cover it.
- E8, a shared RAWG cache under read load: no decision depends on it, so
  its code was removed unmeasured.

## 7. Links

- [Decisions log](decisions-log.md): every prediction, run, actual and miss.
- [Capacity plan](capacity-plan.md): the target and the request model.
- [Results](results/): every run, with machine, Node version, commit and
  command.
- Scripts: `scripts/scale/run.js`, `scripts/load/signin-load.js`,
  `scripts/scale/latency-budget.js`, `scripts/scale/rtt-check.js`.
