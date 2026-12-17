# Flake detector

`scripts/flake-detector.js` runs a test command many times in a row with the
code unchanged, then reports for each step how often it passed and how long it
took. By default the command is the browser end-to-end test
(`test/e2e/passkeys.e2e.js`), which prints one `[e2e-step]` JSON line per step.
A command that prints no such lines is treated as one test, `(whole run)`,
judged by its exit code.

## Usage

From the repo root, with a local Postgres running, as for `npm run test:e2e`:

```bash
node scripts/flake-detector.js --runs 30 --json docs/flake/main-30.json
```

| Flag | Default | Meaning |
|---|---|---|
| `--runs N` | 10 | How many times to run |
| `--cmd "..."` | `node test/e2e/passkeys.e2e.js` | The command to run, through a shell |
| `--json PATH` | `flake-report.json` | Where to write the report |
| `--env K=V` | none | Extra environment for every run; repeatable. Recorded in the report, so no secrets |
| `--timeout S` | 180 | Seconds before a run and everything it started is killed |
| `--fail-on MODE` | `flaky` | `flaky`: exit 1 if a step is flaky or failing. `any`: also if any run failed. `never`: exit 0 |
| `--stop-after-failures K` | never | Stop early after K failed runs |
| `--help`, `-h` | | Print the usage |

`npm run test:flaky` is `--runs 20`. `E2E_SESSION_DELAY_MS` belongs to the e2e
test, not the detector: it is the delay added to every session insert, as a
number (default `300`) or a random range such as `0-15`.

The e2e test drops and recreates `metaplay_test` on every run, so don't run it
or `npm test` at the same time.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Nothing that `--fail-on` counts (also `--help`) |
| 1 | `--fail-on` was met, or the tool itself crashed |
| 2 | Bad usage: unknown flag, missing or invalid value |
| 130, 143 | Stopped by Ctrl-C or SIGTERM; no report is written |

A failed run always marks a row, so `flaky` and `any` currently give the same
exit code.

## What "flaky" means here

Each step gets one verdict, from the runs in which it ran:

- **stable**: passed every time;
- **flaky**: passed at least once and failed at least once, on the same code;
- **failing**: never passed. That is a broken test or a real bug, not a flake;
- **not run**: never reached.

**Why steps after a failure count as "not run".** The test stops at its first
failing step. The later steps were never tried, so they are neither passes nor
failures. Counting them as passes would hide problems, and counting them as
failures would blame them for someone else's. They are left out of the pass rate
and the bound, and shown in their own column.

## The Wilson 95% upper bound, in plain words

No failures in 30 runs does not mean the step never fails. A step that fails 1
time in 20 would still pass 30 times in a row about 1 time in 5.

The bound answers: how high could the true failure rate be and still reasonably
give what we saw? It is the top of the 95% Wilson score interval. For 0
failures in 30 runs it is 11.35%, so read it as "under about 11%", not
"never". For 0 in 20 it is 16.11%. More runs lower it: with no failures it is
about 3.84 / (runs + 3.84).

It assumes the runs are independent, and it describes this machine only. A
slower CI runner can fail where a laptop never does
([decisions log §20](../scale/decisions-log.md)).

## Reading the report

The table printed at the end has one row per step: verdict, `passed` (of the
runs that reached it), `not run`, the upper bound on its failure rate, p50, p95
and max time in ms, `cv` (standard deviation divided by mean; higher means less
steady), and the step name. Times come only from runs where the step passed.
`startup` is everything before step 1: database, server and browser.
`(whole run)` appears only when a run broke with no step to blame (a crash or a
timeout).

The JSON report has the same numbers and more:

| Key | What it holds |
|---|---|
| `meta` | Command, `--env`, commit, `dirty` (files with uncommitted changes), Node, Playwright, machine, start and finish |
| `summary` | Runs, runs passed, the bound for a whole run, run times, the `flaky` and `failing` step names, one verdict |
| `tests` | One entry per step: counts, `pass_rate`, `failure_rate_upper_95`, `verdict`, `duration_ms`, and each failure's run number and message |
| `runs` | One entry per run: exit code, time, its step lines, and the last output lines if it failed |

## Validation: does it catch a known race?

Commit `3560ba6` fixed a race: the sign-in pages went to the dashboard before
the new session was saved ([decisions log §20](../scale/decisions-log.md)).
To check the detector, that fix is undone in a scratch copy and the fixed
300 ms delay is replaced by a random 0 to 15 ms one, so the race is sometimes
lost and sometimes won:

```bash
git show 3560ba6 -- public/pages | git apply -R
node scripts/flake-detector.js --runs 20 --env E2E_SESSION_DELAY_MS=0-15 \
  --json docs/flake/race-reintroduced-20.json --fail-on never
```

### Prediction (written before running)

One run signs in six times through the undone code: two sign-ups (step 1),
password sign-in (steps 2 and 6) and passkey sign-in (steps 4 and 7). With no
delay this laptop wins the race every time (§20: 10 of 10), and with 300 ms it
loses every time. I guess the browser needs about 5 to 10 ms to ask for the
dashboard, so each sign-in is lost roughly one time in three or more.

- **14 to 20 of the 20 runs fail.**
- **Failures only at steps 1, 2, 4, 6 and 7,** and more at step 1 than at any
  other: it has two sign-ins and comes first.
- **Step 1 is "flaky", not "failing":** it passes at least once.
- **Each failure is the 30 s `waitForURL` timeout** for the dashboard.
- **Later steps show as "not run".**

It would be wrong if every run passed (the browser is slower than 15 ms) or
every run failed at step 1 (the browser is much faster than I think).

### Actual

Run on 17 December 2026 at `e612707`, the commit that holds the prediction
above, with the two sign-in pages reverted
([report](race-reintroduced-20.json)). Apple M4, Node 24.14.0, Playwright
1.66.0 with its bundled Chromium.

| Step | Verdict | Passed | Not run | Failure bound (95%) |
|---|---|---|---|---|
| startup | stable | 20/20 | 0 | 16.1% |
| 1. sign up two users | **flaky** | 1/20 | 0 | 99.1% |
| 2. add a passkey on Edit profile | failing | 0/1 | 19 | 100% |

0 of 20 runs passed. All 20 failures were the 30 s `waitForURL` timeout, with
`auth_required.html` in the output.

| Prediction | Result |
|---|---|
| 14 to 20 runs fail | Held: 20 |
| Failures only at steps 1, 2, 4, 6, 7, most at step 1 | Held: 19 at step 1, 1 at step 2 |
| Step 1 is flaky, not failing | Held, barely: 1 pass |
| Each failure is the `waitForURL` timeout | Held |
| Later steps show as "not run" | **Wrong** for steps 3 to 9 |

- **The guess about speed was off.** Step 1 passing 1 time in 20 suggests each
  sign-in is lost about 3 times in 4, not 1 in 3. The browser asks for the
  dashboard sooner than I thought. One pass is a small sample.
- **A step no run reaches is not listed at all.** The detector only knows the
  step names it has seen, so steps 3 to 9 are missing from the table, not
  marked "not run".
- **Steps 4, 6 and 7 were never tested here.** Almost every run stopped at
  step 1. Step 2's "failing" rests on a single attempt; its bound of 100% says
  as much.

## Result on the unchanged code

30 runs with the fix in place and the default 300 ms delay, at `cf104e7`
([report](main-30.json)). The app code at that commit is the same as `main` at
`facbed5`; the commit adds only the detector, its check and the e2e step lines.

All 30 runs passed and every step is **stable** at 30/30, so each failure bound
is 11.3%. A run took 10.7 s at the median and 11.1 s at most.
