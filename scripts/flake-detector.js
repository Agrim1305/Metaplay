#!/usr/bin/env node
// Flake detector for the browser end-to-end suite.
//
// Runs a test command N times in a row with the code unchanged, reads the
// "[e2e-step]" JSON lines each run prints (test/e2e/passkeys.e2e.js), and
// reports, per step:
//   - passed / failed / not run (a step after a failure never ran: it is
//     neither a pass nor a failure, so it does not count in the pass rate)
//   - pass rate, and a 95% upper bound on the failure rate (Wilson interval),
//     because "0 failures in 20 runs" means "under about 16%", not "never"
//   - timing: p50, p95, max and spread (coefficient of variation) of the
//     runs where the step passed
//   - a verdict: stable (always passed), flaky (passed and failed on the same
//     code), failing (never passed) or not run
// It writes a JSON report for CI and exits non-zero when any step is flaky or
// failing (change with --fail-on).
//
// A command that prints no "[e2e-step]" lines is treated as one test named
// "(whole run)", judged by its exit code, so the tool works on any command.
//
// Usage (from the repo root, local Postgres running, as for npm run test:e2e):
//   node scripts/flake-detector.js --runs 20
//   node scripts/flake-detector.js --runs 20 --env E2E_SESSION_DELAY_MS=0-40 \
//     --json flake-report.json --fail-on any
//
// Options:
//   --runs N           runs (default 10)
//   --cmd "..."        command (default "node test/e2e/passkeys.e2e.js")
//   --json PATH        report path (default flake-report.json)
//   --env K=V          extra environment for every run (repeatable)
//   --timeout S        seconds before a run is killed (default 180)
//   --fail-on MODE     flaky | any | never (default flaky: exit 1 if any step
//                      is flaky or failing; any: also if any run failed)
//   --stop-after-failures K   stop early after K failed runs (default: never)

const { spawn, execSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.resolve(__dirname, '..');
const STEP_PREFIX = '[e2e-step] ';
const WHOLE_RUN = '(whole run)';

function parseArgs(argv) {
  const opts = {
    runs: 10,
    cmd: 'node test/e2e/passkeys.e2e.js',
    json: 'flake-report.json',
    env: {},
    timeoutS: 180,
    failOn: 'flaky',
    stopAfterFailures: Infinity
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) usage(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--runs') opts.runs = positiveInt(next(), a);
    else if (a === '--cmd') opts.cmd = next();
    else if (a === '--json') opts.json = next();
    else if (a === '--timeout') opts.timeoutS = positiveInt(next(), a);
    else if (a === '--stop-after-failures') opts.stopAfterFailures = positiveInt(next(), a);
    else if (a === '--fail-on') {
      opts.failOn = next();
      if (!['flaky', 'any', 'never'].includes(opts.failOn)) usage('--fail-on must be flaky, any or never');
    } else if (a === '--env') {
      const kv = next();
      const eq = kv.indexOf('=');
      if (eq < 1) usage(`--env needs KEY=VALUE, got "${kv}"`);
      opts.env[kv.slice(0, eq)] = kv.slice(eq + 1);
    } else if (a === '--help' || a === '-h') usage();
    else usage(`unknown option ${a}`);
  }
  return opts;
}

function positiveInt(v, name) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) usage(`${name} must be a positive integer, got "${v}"`);
  return n;
}

function usage(error) {
  const head = fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 34)
    .map((l) => l.replace(/^\/\/ ?/, '')).join('\n');
  if (error) console.error(`flake-detector: ${error}\n`);
  console.error(head);
  process.exit(error ? 2 : 0);
}

// Each run is its own process group, so killing it also takes what the command
// started (the app server, the browser), not just the shell.
let running = null;
function killRun(child) {
  try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
}

// One run: spawn the command, collect output, parse step lines.
function runOnce(opts, index) {
  return new Promise((resolve) => {
    const started = performance.now();
    const child = spawn(opts.cmd, {
      cwd: root,
      shell: true,
      detached: true,
      env: { ...process.env, ...opts.env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    running = child;
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killRun(child); }, opts.timeoutS * 1000);
    // 'close', not 'exit': at 'exit' the last lines may not have been read yet.
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      running = null;
      const steps = [];
      for (const line of out.split('\n')) {
        const at = line.indexOf(STEP_PREFIX);
        if (at === -1) continue;
        try {
          const s = JSON.parse(line.slice(at + STEP_PREFIX.length));
          if (typeof s.name === 'string' && (s.status === 'passed' || s.status === 'failed')) steps.push(s);
        } catch { /* a line that only looks like a step line: ignore it */ }
      }
      const exitCode = timedOut ? null : code;
      // A run that exits non-zero without reporting a failed step (crash,
      // timeout, kill) still failed: blame the whole run, not a step.
      const reportedFailure = steps.some((s) => s.status === 'failed');
      const ok = exitCode === 0 && !reportedFailure;
      resolve({
        run: index,
        ok,
        exit_code: exitCode,
        signal: timedOut ? 'timeout' : signal,
        duration_ms: round(performance.now() - started),
        steps,
        unattributed_failure: !ok && !reportedFailure,
        tail: ok ? undefined : out.split('\n').slice(-15).join('\n')
      });
    });
  });
}

// Wilson score interval upper bound for a proportion (95%).
function wilsonUpper(failures, n, z = 1.96) {
  if (n === 0) return null;
  const p = failures / n;
  const denom = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const margin = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return round(Math.min(1, (centre + margin) / denom), 4);
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return round(sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo));
}

function round(x, digits = 1) {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

function summarise(runs) {
  // Step order: as first seen across runs.
  const order = [];
  for (const r of runs) for (const s of r.steps) if (!order.includes(s.name)) order.push(s.name);
  const anySteps = order.length > 0;
  if (!anySteps || runs.some((r) => r.unattributed_failure)) order.push(WHOLE_RUN);

  return order.map((name) => {
    const t = { name, passed: 0, failed: 0, not_run: 0, failures: [] };
    const times = [];
    for (const r of runs) {
      if (name === WHOLE_RUN) {
        // Every passing run counts as a pass here. A run that failed at a
        // step is "not run": that step already carries the failure.
        if (r.ok) { t.passed++; times.push(r.duration_ms); } else if (!anySteps || r.unattributed_failure) {
          t.failed++;
          t.failures.push({ run: r.run, message: r.signal === 'timeout' ? 'timed out' : `exit code ${r.exit_code}` });
        } else t.not_run++;
        continue;
      }
      // A failed line wins: a step can report passed and then fail in teardown.
      const mine = r.steps.filter((x) => x.name === name);
      const s = mine.find((x) => x.status === 'failed') || mine[0];
      if (!s) { t.not_run++; continue; }
      if (s.status === 'passed') { t.passed++; times.push(s.ms); } else {
        t.failed++;
        t.failures.push({ run: r.run, ms: s.ms, message: s.message || '' });
      }
    }
    const ran = t.passed + t.failed;
    t.pass_rate = ran ? round(t.passed / ran, 4) : null;
    t.failure_rate_upper_95 = wilsonUpper(t.failed, ran);
    t.verdict = ran === 0 ? 'not_run' : t.failed === 0 ? 'stable' : t.passed === 0 ? 'failing' : 'flaky';
    times.sort((a, b) => a - b);
    const mean = times.length ? times.reduce((a, b) => a + b, 0) / times.length : null;
    const sd = times.length > 1 ? Math.sqrt(times.reduce((a, b) => a + (b - mean) ** 2, 0) / (times.length - 1)) : null;
    t.duration_ms = {
      n: times.length,
      p50: quantile(times, 0.5),
      p95: quantile(times, 0.95),
      max: times.length ? times[times.length - 1] : null,
      mean: mean === null ? null : round(mean),
      cv: mean && sd !== null ? round(sd / mean, 3) : null
    };
    return t;
  });
}

function meta(opts) {
  const sh = (c) => { try { return execSync(c, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString(); } catch { return null; } };
  let playwright = null;
  try { playwright = require(require.resolve('playwright/package.json', { paths: [path.join(root, 'test', 'e2e'), root] })).version; } catch { /* not installed */ }
  const cpus = os.cpus();
  return {
    tool: 'scripts/flake-detector.js',
    command: opts.cmd,
    env: opts.env,
    runs_requested: opts.runs,
    commit: (sh('git rev-parse HEAD') || '').trim() || null,
    // Porcelain lines are "XY path"; the leading space of X matters, so no trim.
    dirty: (sh('git status --porcelain') || '').split('\n').filter(Boolean).map((l) => l.slice(3)),
    node: process.version,
    playwright,
    machine: `${cpus[0] ? cpus[0].model.trim() : 'unknown CPU'}, ${cpus.length} cores, ${Math.round(os.totalmem() / 2 ** 30)} GB RAM, ${os.platform()} ${os.arch()}`,
    started: new Date().toISOString()
  };
}

function printTable(tests, runs) {
  const okRuns = runs.filter((r) => r.ok).length;
  console.log(`\n${okRuns} of ${runs.length} runs passed.\n`);
  const rows = tests.map((t) => [
    t.verdict.toUpperCase(),
    `${t.passed}/${t.passed + t.failed}`,
    t.not_run ? String(t.not_run) : '',
    t.failure_rate_upper_95 === null ? '' : `${(t.failure_rate_upper_95 * 100).toFixed(1)}%`,
    t.duration_ms.p50 ?? '', t.duration_ms.p95 ?? '', t.duration_ms.max ?? '',
    t.duration_ms.cv ?? '',
    t.name
  ]);
  const head = ['verdict', 'passed', 'not run', 'fail<=(95%)', 'p50 ms', 'p95 ms', 'max ms', 'cv', 'step'];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const fmt = (r) => r.map((c, i) => (i === r.length - 1 ? String(c) : String(c).padEnd(widths[i]))).join('  ');
  console.log(fmt(head));
  for (const r of rows) console.log(fmt(r));
  for (const t of tests.filter((x) => x.failures.length)) {
    const byMsg = {};
    for (const f of t.failures) byMsg[f.message] = (byMsg[f.message] || 0) + 1;
    console.log(`\n${t.verdict.toUpperCase()}: ${t.name}`);
    for (const [m, n] of Object.entries(byMsg)) console.log(`  ${n}x ${m}`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const info = meta(opts);
  // Runs are in their own process group, so Ctrl-C no longer reaches them.
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.on(sig, () => { if (running) killRun(running); process.exit(code); });
  }
  const runs = [];
  let failedRuns = 0;
  for (let i = 1; i <= opts.runs; i++) {
    const r = await runOnce(opts, i);
    runs.push(r);
    if (!r.ok) failedRuns++;
    const failed = r.steps.find((s) => s.status === 'failed');
    process.stderr.write(`run ${String(i).padStart(String(opts.runs).length)}/${opts.runs}: ${r.ok ? 'pass' : 'FAIL'} ` +
      `${(r.duration_ms / 1000).toFixed(1)} s${failed ? `  (${failed.name}: ${failed.message || ''})` : ''}` +
      `${r.unattributed_failure ? `  (${r.signal || `exit ${r.exit_code}`}, no step reported)` : ''}\n`);
    if (failedRuns >= opts.stopAfterFailures) {
      process.stderr.write(`stopping: ${failedRuns} failed runs (--stop-after-failures)\n`);
      break;
    }
  }
  const tests = summarise(runs);
  const flaky = tests.filter((t) => t.verdict === 'flaky').map((t) => t.name);
  const failing = tests.filter((t) => t.verdict === 'failing').map((t) => t.name);
  const runTimes = runs.map((r) => r.duration_ms).sort((a, b) => a - b);
  const report = {
    schema: 'metaplay.flake-report/1',
    meta: { ...info, finished: new Date().toISOString(), runs_completed: runs.length },
    summary: {
      runs: runs.length,
      runs_passed: runs.filter((r) => r.ok).length,
      run_failure_rate_upper_95: wilsonUpper(failedRuns, runs.length),
      run_duration_ms: { p50: quantile(runTimes, 0.5), p95: quantile(runTimes, 0.95), max: runTimes[runTimes.length - 1] },
      flaky,
      failing,
      verdict: flaky.length ? 'flaky' : failing.length ? 'failing' : 'stable'
    },
    tests,
    runs: runs.map(({ tail, ...r }) => (tail ? { ...r, tail } : r))
  };
  const reportPath = path.resolve(root, opts.json);
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  printTable(tests, runs);
  const ub = report.summary.run_failure_rate_upper_95;
  console.log(`\nWhole run: ${report.summary.runs_passed} of ${runs.length} passed; ` +
    `95% upper bound on the per-run failure rate: ${(ub * 100).toFixed(1)}%.`);
  console.log(`Report: ${opts.json}`);
  const bad = opts.failOn === 'never' ? false
    : opts.failOn === 'any' ? failedRuns > 0
      : flaky.length > 0 || failing.length > 0;
  process.exit(bad ? 1 : 0);
}

if (require.main === module) main();

module.exports = { summarise, wilsonUpper, quantile };
