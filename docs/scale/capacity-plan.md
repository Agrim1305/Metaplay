# Capacity plan: passkey sign-in and the cached read path

This is the demand side: how many requests and database queries a given
number of users would produce. The supply side, meaning how much one
instance can serve, comes from the load experiments (E1 to E8), and section
5 combines the two. Every number is either an **assumption** (labelled, with
the reason it was picked, to be replaced by real traffic data once there is
some) or **measured** (with its source file).

## 0. The target (SLO)

**99% of passkey verify requests complete in under 500 ms of server time;
options requests the same; error rate under 0.1% across both.** The whole
ceremony (options, the user's authenticator, verify) is reported
separately and is not judged.

- *Server time* runs from the request reaching the app's load balancer to
  the last byte of the response. In the harness it is the load generator's
  send to last byte through nginx, which adds well under a millisecond. It
  is not morgan's `:response-time`, which stops at the headers: for
  verify that is one database round trip short, because the new session
  is saved inside `res.end` (E0).
- *Why 500 ms:* a sign-in follows the user's own fingerprint or face check,
  and the whole thing should feel like one step, which in the usual
  response-time guidance means about a second. The server's two requests
  should take at most half of that, leaving room for the user's own
  network round trips to Singapore. Today the production handler alone
  logs about 392 ms (`duration_ms` in the audit line, entry 1 of the
  decisions log).
- *What the E0 model says before any run:* the handler's 392 ms covers 4
  of verify's 6 database round trips (the session read runs before it and
  the new-session save after it). At 95 ms per round trip, verify takes
  about 6 × 95 = 570 ms plus local work to the last byte (E0 measured
  591.7 to 597.4 ms through the local proxy), while morgan would log about
  5 × 95 = 475 ms. **So today's production setup should miss this target on
  every verify request at any load, while its logs show it passing.** Options
  (2 round trips, about 200 ms) should pass.

## 1. Assumptions

| # | Assumption | Value | Why this value |
|---|---|---|---|
| A1 | Daily active users / registered users | 20% | A typical figure for a consumer app with an engaged core. It is a guess, and the users column scales linearly with it. |
| A2 | Passkey sign-ins per daily active user per day | 1 | Sessions last 24 h from last use (`rolling`, `maxAge` 24 h), so a daily user signs in about once a day. Users on several devices would push it higher. |
| A3 | Signed-in API requests per daily active user per day | 30 | About 3 visits of about 10 requests (`/get-user`, game lists, reviews, cached RAWG pages). |
| A4 | Peak second / average second | 5× | Traffic is concentrated in evenings in one or two time zones. It is a guess; a launch or a campaign can be far higher, which is what E7 (overload) is for. |
| A5 | Mix of signed-in API requests | half cached RAWG or `/get-user` (2 queries), half `/user-games` or `/user-review` (3 queries) | Average: 2.5 queries per request (E0). |

## 2. What each request costs (measured, E0)

From `docs/scale/results/e0-query-counts.json` (decisions log entry 2):

| Request | Database queries | Of which writes |
|---|---|---|
| passkey `POST /login/options` | 2 | 2: challenge insert, session save |
| passkey `POST /login/verify` | 6 | 4: challenge delete, counter update, old-session delete, new-session save |
| **one sign-in (options + verify)** | **8** | **6** |
| signed in, cached `/get-user` or RAWG | 2 | 1: session touch |
| signed in, `/user-games` or `/user-review` | 3 | 1: session touch |

Note that the touch makes every signed-in read a database write as well.

## 3. Demand

Sign-ins per second at peak = users × A1 × A2 / 86,400 × A4.
API requests per second at peak = users × A1 × A3 / 86,400 × A4.

| Registered users | Daily active | Sign-ins/s average | **Sign-ins/s peak** | Sign-in queries/s peak (× 8) | API requests/s average | **API requests/s peak** | API queries/s peak (× 2.5) |
|---|---|---|---|---|---|---|---|
| 1M | 200,000 | 2.3 | **11.6** | 93 | 69 | **347** | 868 |
| 10M | 2,000,000 | 23.1 | **116** | 926 | 694 | **3,472** | 8,681 |
| 100M | 20,000,000 | 231 | **1,157** | 9,259 | 6,944 | **34,722** | 86,806 |

Arithmetic for the 1M row: 200,000 / 86,400 = 2.31 sign-ins/s; × 5 = 11.6;
× 8 = 93 queries/s. 200,000 × 30 / 86,400 = 69.4 requests/s; × 5 = 347;
× 2.5 = 868 queries/s. The other rows are × 10 and × 100.

Two things stand out before any experiment:

- **Reads dominate.** At every scale the read path makes about 9× as many
  queries as sign-in (868 against 93). With database sessions, each of
  those reads includes a write (the touch): at 100M that is 34,722 writes/s
  just to extend session expiry.
- **Latency, not throughput, is today's problem.** Each query costs a
  95 ms Singapore-to-Sydney round trip, so a sign-in spends 760 ms waiting
  on the database even with no other traffic (E0). Scaling out doesn't
  change that; moving the database next to the app does (E9).

## 4. Why sign-in can't be cached

The read path can be cached because a game page is the same for every user
and a few minutes of staleness is harmless. Every database step in a passkey
sign-in exists to stop a specific attack, and a cache in front of any of
them would bring that attack back:

| Step | Why it must hit the source of truth | What a cache would reopen |
|---|---|---|
| Challenge insert, then atomic delete on use | A challenge is random, single-use and expires in minutes; a second use must fail even when the two attempts reach different instances at the same moment. | Replay: a captured assertion used twice, or once on each of two instances. |
| Credential lookup | Removing a passkey must take effect immediately. | A deleted (possibly stolen) passkey keeps working until the cache expires. |
| Signature counter compare and update | A counter that goes backwards indicates a cloned authenticator. | Clone detection, if two instances compare against stale counters. |
| Session regenerate | The old session ID is destroyed so a planted ID can't be promoted. | Session fixation. |

The cryptography is not the cost: the signature check takes 4 to 9 ms in
production. The cost is 8 database round trips, 6 of them writes, and those
scale with the database, not the app. What can be done instead: make each
round trip short (database near the app, E9), keep session state somewhere
cheaper than the primary database (E5), and rate-limit with a store that all
instances share (E4).

## 5. Supply and conclusion

Filled in at B4 from E1 (one instance), E3 (scale-out), E5 (session store),
E6 (connection budget) and E9 (database distance).
