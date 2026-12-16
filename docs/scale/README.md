# Stage B: sign-in latency and capacity

Every number here comes from a file in [results/](results/) or a section of
the [decisions log](decisions-log.md) (cited as "§n"), and each one changed a
decision. Measured on one laptop (Apple M4) with a Docker copy of
production's path: three nginx proxies in place of Cloudflare and Render's
two, the app (`node bin/www`), and Postgres behind a proxy that makes each
round trip about 95 ms, as in production. Nothing was run against production; its
inputs (§1) were measured by the owner.

## 1. Question and target

What limits passkey sign-in latency and capacity in production, and what
should change?

Production today: one Render instance in Singapore and Neon Postgres in
Sydney, 95 ms per database round trip (§1). The target (§13), per request,
in server time to the last byte:
- 99% of passkey `verify` requests finish in under 500 ms;
- 99% of `options` requests do too;
- errors stay under 0.1%.

**Production load is far below the limits found here.** The value of this
work is knowing where the limit is and how sign-in fails past it, not
fixing a current outage.

## 2. Answer: database round trips limit both latency and capacity

- **Latency.** A sign-in makes 8 database round trips, 2 in `options` and
  6 in `verify`, run one after another. At 95 ms they are 98% of the
  time. Verify takes 584 ms (target 500); options takes 198 (E9c,
  `e9-latency-budget.json`). This fails at any load: at 5 sign-ins/s,
  verify's p99 was 590 to 654 ms (E9a, `e9a-postgres-95ms.json`).
- **Capacity.** One instance with the default 10 database connections
  completes 12 to 13 sign-ins/s (E9b, `e9b-postgres-pool10.json`). Little's
  law predicted 13.2: 10 / (8 × 0.0948 s). App CPU stayed at or under 10%
  on one laptop core.
- **Past the limit, it gets worse, not flat.** Each query waits in the
  pool's queue, so every sign-in in flight slows down together. At 14/s
  offered, 12.1 to 12.2 completed per second; at 16/s, 10.8, with some
  timeouts (E9b).
- **Caveat on "not CPU".** Render's free instance has 0.1 CPU. Scaled from
  the laptop, it could run out at 7 to 39 sign-ins/s, so in production the
  limit may be CPU (advisor consult after §18). Still far above today's
  load.

## 3. Where the time goes (E9c)

```
One sign-in, 782 ms to the last byte at a 95 ms round trip
(each [qN] is one database round trip, 95.5 to 96.6 ms)

options  198 ms  [q1][q2*]
verify   584 ms            [q1][q2][q3][q4][q5][q6*]
                 |--------|--------|--------|--------|
                 0       200      400      600      800 ms

* the session save, sent after the response headers
signature check 1.7 ms; the rest of the app's work 5.5 ms (options), 7.6 ms (verify)
```

Faster code or crypto can't meet the target; only fewer or shorter round
trips can. The app's own log line stops timing at the headers, so it shows
verify at about 480 ms, not 584 (§13).

Both of these are opt-in and off by default:
- `SERVER_TIMING=on` adds a `Server-Timing` header to successful options
  and verify responses: time to headers, database time and query count.
  It is sent with the headers, so it can't include the session save.
- `LOG_FINISH_TIME=on` adds the time to the last byte to each log line:
  `POST /auth/passkey/login/verify 200 225.151 ms - 62 (finish 269.650 ms)`
  (`test/timing.check.js`, 40 ms added per query).

Together they test this model on the live site. For verify, expect about
480 ms and 5 queries in the header, and about 575 ms at finish (§13).

## 4. Fixes compared, and the decision (§17)

All at a 95 ms round trip, one instance, 3 runs each:

| Fix | Verify p99 | Ceiling | Cost |
|---|---|---|---|
| Today (pool 10) | 590 to 654 ms, fails | 12 to 13/s | |
| Pool 20 | 582 to 607 ms, fails | 26/s | $0; 20 of Neon's about 105 connections |
| Redis sessions | 296 to 326 ms up to 26/s, passes | 26/s | Redis: $0 (loses every session on restart) or $10/month; a new failure mode (section 5) |
| Database in the app's region | 14 to 17 ms at 5/s, passes | set by CPU (section 6) | $0; new Neon project, dump and restore, short write freeze |

Sources: `e17-pool20.json`, `e17-redis.json`, `e17-same-region.json`;
costs from neon.com and render.com, read 2026-12-16 (§17).

**Decision: move the Neon database to Singapore, next to the app, and
change nothing else.** It is the only fix for both latency and capacity,
costs nothing, and adds no moving parts. Verify meets the target for any
round trip under about 65 ms (advisor consult after §18); today's is 95.
Measure the new round trip with one query after the move.

**Admission control** (E7, §19) keeps an instance doing useful work past
its limit:
- opt-in, `ADMISSION_MAX_INFLIGHT`: past that many requests in progress
  (set it to the pool size), new sign-ins get 503 at once; a `verify` is
  always admitted, so no ceremony in progress is refused;
- at 14 and 16 sign-ins/s offered, 11.7 and 11.4/s completed (without it:
  12.1 to 12.2, then 10.8), and admitted sign-ins kept verify's p99 at 585
  to 639 ms (without it: 4.1 s and 10 s);
- 17% and 29% of sign-ins were refused, in under 24 ms at the p99
  (`e7-admission.json`).

Not needed at today's load. If load nears the limit, turn it on.

## 5. Security finding and Redis failure

**The rate limit multiplies with the instance count** (E4, §8 and §10). The
sign-in limiter (20 per 5 minutes per address) counts in each instance's
memory. With 4 instances, one address got 75 to 80 attempts; with
`RATE_LIMIT_STORE=redis`, exactly 20 in every run (`e4-memory.json`,
`e4-redis.json`). No attack was ever accepted. Exposure today is none,
with one instance, but it becomes real as soon as a second instance runs.

**When Redis goes down** (§18), sign-in should fail fast and closed.
- *Fast:* a hung sign-in holds the user and a socket, and invites retries.
- *Closed:* failing open would let anyone who can disrupt Redis switch the
  limit off.

Before the change, every sign-in waited 5 s (node-redis's command timeout)
and got a 500 (`e18-a-before.json`, `e18-b-before.json`).
After the change, every sign-in during the outage got a 503 with
`Retry-After` in a median of 4.5 to 15 ms, and none got through with only
the limiter on Redis (`e18-a-after.json`, `e18-b-after.json`).
The change applies only to the opt-in Redis stores and is pinned by
`test/redis-stores.check.js`. After Redis returns, sign-in can take up to
2 s to recover (reconnect backoff).

## 6. What doesn't carry over to production

- **CPU.** The app had one full laptop core; Render's free instance has
  0.1. The ceilings above are laptop numbers, and so is the 500 to 600/s
  that same region reached before the laptop core ran out
  (`e17-same-region.json`).
- **More than 2 instances** measure the laptop, not the app (§10).
- **Synthetic sign-ins:** a software authenticator, not browsers or
  devices.
- **Simulated latency, one network path.** The delay is constant, and
  sign-ins start on a fixed schedule rather than at random times, so real
  tails near the limit would be worse.
- **Redis:** the test cut connections but kept Redis's data. A restart of
  the free tier loses every session and every limit count. A silent
  network partition still waits 5 s, then gets a 503.
- **Admission control:** clients that retry on 503 would add the shed load
  back (not tested). The cap is per instance, but Neon's connection limit
  is shared.
- **Open question:** at 5 sign-ins/s each request takes about 7 ms more
  than at high rates. One hypothesis is the hand-offs through the three
  local proxies (§13). It changes no decision.

**Not done:**
- E6, the connection budget: covered by the fix comparison's connection
  counts.
- E8, a shared RAWG cache under read load: no decision here depends on
  it, so its code was removed unmeasured.
- E7 was first cut, then brought back when E9 found throughput falling
  past the limit.

## 7. Links

- [Decisions log](decisions-log.md): every prediction, run, actual and miss
- [Capacity plan](capacity-plan.md): the SLO and the request model
- [Results](results/): raw output of every run, with machine, Node version,
  commit and command
- Scripts: `scripts/scale/run.js`, `scripts/load/signin-load.js`,
  `scripts/scale/latency-budget.js`, `scripts/scale/rtt-check.js`
