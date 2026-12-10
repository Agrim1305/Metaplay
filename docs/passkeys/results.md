# Passkey benchmark results

**Local machine, synthetic authenticator, not real users.** The real app
(`node bin/www`) and a local Postgres on one machine; the software
authenticator in `test/helpers/soft-authenticator.js` stands in for
devices. Requests are sequential (one at a time), so these are latency
numbers for an idle server, not throughput or production numbers. Production
adds the network, Render's proxy and Neon (a remote database that also
suspends when idle).

- Command: `node scripts/passkey-benchmark.js --runs 3 --legit 200 --attacks 400`
- Commit: `58307084002a674ae5196658bdbf70d32fc28688` (uncommitted changes in: .gitignore)
- Date: 2026-12-10T23:25:44.423Z
- Node v24.14.0, PostgreSQL 16.11 (Homebrew) (local)
- Machine: Apple M4, 10 cores, 16 GB RAM, Darwin 27.0.0 arm64
- N = 200 legitimate sign-ins, M = 400 attack attempts (40 per type), 20 users, per run

## Correctness

| | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| False accepts (attacks accepted) | 0 / 400 (0.00%) | 0 / 400 (0.00%) | 0 / 400 (0.00%) |
| False rejects (legitimate refused) | 0 / 200 (0.00%) | 0 / 200 (0.00%) | 0 / 200 (0.00%) |

Attack types (attempts per run, accepted in each run):

| Attack | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| replay | 0 / 40 | 0 / 40 | 0 / 40 |
| expired_challenge | 0 / 40 | 0 / 40 | 0 / 40 |
| reused_challenge | 0 / 40 | 0 / 40 | 0 / 40 |
| phishing_origin | 0 / 40 | 0 / 40 | 0 / 40 |
| wrong_rp_id | 0 / 40 | 0 / 40 | 0 / 40 |
| tampered | 0 / 40 | 0 / 40 | 0 / 40 |
| cloned_counter | 0 / 40 | 0 / 40 | 0 / 40 |
| cross_user_management | 0 / 40 | 0 / 40 | 0 / 40 |
| registration | 0 / 40 | 0 / 40 | 0 / 40 |
| missing_user_presence | 0 / 40 | 0 / 40 | 0 / 40 |

## Latency (ms): p50 / p95 / p99 / max

| | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| Server: whole verify handler (audit duration_ms) | 1.155 / 1.589 / 2.029 / 2.703 | 1.051 / 1.631 / 2.31 / 3.697 | 1.079 / 1.422 / 1.773 / 2.767 |
| Server: signature check only (audit verify_ms) | 0.166 / 0.242 / 0.317 / 1.411 | 0.165 / 0.282 / 0.564 / 1.42 | 0.159 / 0.231 / 0.489 / 1.402 |
| Client: verify request round trip | 1.909 / 2.572 / 2.947 / 3.735 | 1.673 / 2.541 / 3.774 / 10.908 | 1.731 / 2.225 / 3.474 / 5.667 |
| Client: full ceremony (options + verify) | 2.813 / 3.629 / 4.134 / 5.802 | 2.462 / 3.673 / 5.82 / 11.613 | 2.49 / 3.166 / 4.197 / 6.41 |

Percentiles are nearest-rank over the 200 legitimate sign-ins of each
run (no interpolation; each value was observed). Server numbers come from
the audit log lines matched to those requests.

## Rate limiter (default settings, tested separately)

| | Run 1 | Run 2 | Run 3 |
|---|---|---|---|
| First 429 at request # | 21 | 21 | 21 |
| Every request after the limit got 429 | true | true | true |
| Retry-After on first 429 (s) | 300 | 300 | 300 |
| Another IP at the same time | 200 | 200 | 200 |

The main runs set PASSKEY_LOGIN_RATE_LIMIT very high so the limiter doesn't
distort latency; the limiter itself is probed here from one IP with the
default limit of 20 per 5 minutes.
