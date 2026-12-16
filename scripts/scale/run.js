// Runs one scale experiment on the local compose harness and saves every
// run to docs/scale/results/<name>.json.
//
// Per run: a fresh stack (down -v, up with --instances app replicas), seed,
// then each rate in --rates in turn: the load generator in its own container
// (fixed CPU limit), docker stats sampled about once a second the whole time,
// and the session table emptied between steps. A sign-in step passes the SLO
// (docs/scale/capacity-plan.md, section 0) when the verify and the options
// requests each have p99 < 500 ms (send to last byte) and errors < 0.1%; it
// keeps up when legitimate sign-ins completed inside the window reach 99% of
// those offered. The run stops after --stop-after steps in a row that do
// neither. Requests per app instance come from each instance's log.
//
// Run: node scripts/scale/run.js --name e1-baseline --instances 1 --rates 50,100,150 \
//        [--runs 3] [--duration 30] [--warmup 5] [--users 2000] [--workers 2] \
//        [--env SESSION_STORE=redis] [--stop-after 2] [--load signin|read]
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { runMeta, root } = require('./meta');

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return def;
  return typeof def === 'number' ? Number(argv[i + 1]) : argv[i + 1];
};
const NAME = arg('name', '');
const INSTANCES = arg('instances', 1);
const RATES = String(arg('rates', '50')).split(',').map(Number);
const RUNS = arg('runs', 3);
const DURATION = arg('duration', 30);
const WARMUP = arg('warmup', 5);
const USERS = arg('users', 2000);
const WORKERS = arg('workers', 2);
const STOP_AFTER = arg('stop-after', 2);
const LOAD = arg('load', 'signin');
const LOAD_ARGS = arg('load-args', '');
// E2: run the app under `node --cpu-prof`; after each run the app is stopped
// gracefully (so Node writes the profile) and the profile is copied here.
const PROFILE_DIR = arg('profile-dir', '');
// E6/E9: with --env APP_PGHOST=toxiproxy the app reaches Postgres through
// toxiproxy, which adds --db-latency ms to every message from the app.
const DB_LATENCY = arg('db-latency', 0);
const ENV = Object.fromEntries(argv.flatMap((a, i) => (a === '--env' ? [argv[i + 1].split(/=(.*)/s).slice(0, 2)] : [])));
// Section 18: with --env APP_REDIS_URL=redis://toxiproxy:6379 the app reaches
// Redis through toxiproxy too, so the load generator's --cut can take it away.
const REDIS_VIA_TOXIPROXY = (ENV.APP_REDIS_URL || '').includes('toxiproxy');
const VIA_TOXIPROXY = ENV.APP_PGHOST === 'toxiproxy' || REDIS_VIA_TOXIPROXY;
if (!NAME) throw new Error('--name is required');

const SLO = { verify_p99_ms: 500, options_p99_ms: 500, error_rate: 0.001, read_p99_ms: 500 };
const FILE = path.join(root, 'docker-compose.scale.yml');
// Only what docker needs, plus the experiment's settings: nothing from the
// user's shell or the repo .env reaches the containers.
const env = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
  ...ENV,
  ...(PROFILE_DIR ? { APP_NODE_OPTIONS: '--cpu-prof --cpu-prof-dir=/tmp/prof' } : {})
};
const compose = (args, opts = {}) => {
  const r = spawnSync('docker', ['compose', '-f', FILE, '--env-file', path.join(root, 'scripts/scale/compose.env'), ...args],
    { cwd: root, env, encoding: 'utf8', maxBuffer: 1 << 28, ...opts });
  if (r.status !== 0 && !opts.allowFail) throw new Error(`docker compose ${args.join(' ')} failed:\n${r.stderr}`);
  return r.stdout;
};
// Async version for the load step, so the stats sampler keeps running.
const composeAsync = (args) => new Promise((resolve, reject) => {
  const p = spawn('docker', ['compose', '-f', FILE, '--env-file', path.join(root, 'scripts/scale/compose.env'), ...args], { cwd: root, env });
  let out = '';
  let err = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { err += d; });
  p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`docker compose ${args.join(' ')} failed:\n${err.slice(-2000)}`))));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function toxiproxySetup() {
  const api = 'http://127.0.0.1:8474';
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${api}/version`)).ok) break; } catch { /* starting */ }
    await sleep(500);
  }
  const post = async (url, body) => {
    const res = await fetch(api + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`toxiproxy ${url}: ${res.status} ${await res.text()}`);
  };
  await post('/proxies', { name: 'postgres', listen: '0.0.0.0:5432', upstream: 'postgres:5432', enabled: true });
  if (REDIS_VIA_TOXIPROXY) await post('/proxies', { name: 'redis', listen: '0.0.0.0:6379', upstream: 'redis:6379', enabled: true });
  if (DB_LATENCY > 0) {
    await post('/proxies/postgres/toxics', { name: 'latency', type: 'latency', stream: 'upstream', toxicity: 1, attributes: { latency: DB_LATENCY, jitter: 0 } });
  }
}

async function waitHealthy() {
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch('http://127.0.0.1:8080/healthz');
      if (res.status === 200) return;
    } catch { /* not up yet */ }
    await sleep(500);
  }
  throw new Error('stack never became healthy');
}

// docker stats, sampled until stop(); each sample is one --no-stream call.
function statsSampler() {
  const samples = [];
  let running = true;
  const loop = (async () => {
    while (running) {
      const t = Date.now();
      const r = await new Promise((resolve) => {
        const p = spawn('docker', ['stats', '--no-stream', '--format', '{{json .}}'], { env });
        let out = '';
        p.stdout.on('data', (d) => { out += d; });
        p.on('close', () => resolve(out));
      });
      for (const line of r.split('\n').filter(Boolean)) {
        const s = JSON.parse(line);
        if (!s.Name.startsWith('metaplay-scale')) continue;
        samples.push({ t, name: s.Name.replace(/^metaplay-scale-/, ''), cpu: parseFloat(s.CPUPerc), mem: s.MemUsage.split(' / ')[0] });
      }
    }
  })();
  return { stop: async () => { running = false; await loop; return samples; } };
}

function cpuSummary(samples, from, to) {
  const by = {};
  for (const s of samples.filter((x) => x.t >= from && x.t <= to)) {
    let key = s.name.replace(/-1$/, '');
    if (s.name.startsWith('loadgen-run')) key = 'loadgen';
    if (s.name.startsWith('app-')) key = s.name;
    (by[key] ||= []).push(s.cpu);
  }
  const out = {};
  for (const [k, v] of Object.entries(by)) {
    out[k] = { mean: Math.round(v.reduce((a, b) => a + b, 0) / v.length), max: Math.round(Math.max(...v)), n: v.length };
  }
  return out;
}

// From each instance's log: requests it served (sign-in verifies and read
// requests) and the client addresses its passkey audit lines recorded. The
// load generator only uses 10.x.y.z addresses, so any other address means
// the proxy chain or TRUST_PROXY_HOPS picked a proxy instead of the client.
function perInstance() {
  const names = compose(['ps', '--format', '{{.Name}}', 'app']).split('\n').filter(Boolean).sort();
  const requests = {};
  const ips = new Set();
  for (const n of names) {
    const r = spawnSync('docker', ['logs', n], { env, encoding: 'utf8', maxBuffer: 1 << 30 });
    const log = r.stdout + r.stderr;
    requests[n.replace(/^metaplay-scale-/, '')] = (log.match(/POST \/auth\/passkey\/login\/verify/g) || []).length
      + (log.match(/GET \/(get-user|rawg\/games)/g) || []).length;
    for (const m of log.matchAll(/"log":"passkey_audit".*?"ip":"([^"]*)"/g)) ips.add(m[1]);
  }
  const other = [...ips].filter((ip) => !/^10\.\d+\.\d+\.\d+$/.test(ip));
  return { requests, client_ips: { distinct: ips.size, not_simulated: other.slice(0, 10), sample: [...ips].slice(0, 3) } };
}

// CPU throttling per container from its cgroup (cpu.stat): how many 100 ms
// periods the container hit its CPU limit in, and for how long it was paused.
function cgroupStats() {
  const names = compose(['ps', '--format', '{{.Name}}']).split('\n').filter(Boolean);
  return Object.fromEntries(names.map((n) => {
    const r = spawnSync('docker', ['exec', n, 'cat', '/sys/fs/cgroup/cpu.stat'], { env, encoding: 'utf8' });
    const stat = Object.fromEntries(r.stdout.trim().split('\n').map((l) => l.split(' ')).map(([k, v]) => [k, Number(v)]));
    return [n.replace(/^metaplay-scale-/, ''), stat];
  }));
}
const throttleDelta = (a, b) => Object.fromEntries(Object.keys(b).filter((k) => a[k]).map((k) => [k, {
  periods: b[k].nr_periods - a[k].nr_periods,
  throttled: b[k].nr_throttled - a[k].nr_throttled,
  throttled_ms: Math.round((b[k].throttled_usec - a[k].throttled_usec) / 1000)
}]));

const psql = (sql) => compose(['exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', 'metaplay_scale', '-qAt', '-F', '\t', '-c', sql]);
// E5b: with --env PG_PRELOAD=pg_stat_statements, each step records calls and
// execution time per statement (warm-up included; use the shares and the
// per-call times, not the totals).
const STATEMENTS = ENV.PG_PRELOAD === 'pg_stat_statements';

async function step(rate) {
  psql('TRUNCATE session, passkey_challenges');
  if (STATEMENTS) {
    psql('CREATE EXTENSION IF NOT EXISTS pg_stat_statements');
    psql('SELECT pg_stat_statements_reset()');
  }
  if (rate === 0) { // no load: what the stack costs at rest
    const cg0 = cgroupStats();
    const stats = statsSampler();
    const started = Date.now();
    await sleep((WARMUP + DURATION) * 1000);
    const ended = Date.now();
    const samples = await stats.stop();
    return { rate, pass: null, cpu: cpuSummary(samples, ended - DURATION * 1000, ended), throttling: throttleDelta(cg0, cgroupStats()), wall_s: Math.round((ended - started) / 1000) };
  }
  const script = LOAD === 'read' ? 'scripts/load/read-load.js' : 'scripts/load/signin-load.js';
  const cg0 = cgroupStats();
  const stats = statsSampler();
  const started = Date.now();
  const out = await composeAsync(['run', '--rm', '-T', 'loadgen', 'node', script, '--target', 'http://nginx:8080',
    '--rate', String(rate), '--duration', String(DURATION), '--warmup', String(WARMUP),
    '--users', String(USERS), '--workers', String(WORKERS), ...LOAD_ARGS.split(' ').filter(Boolean)]);
  const ended = Date.now();
  const samples = await stats.stop();
  const throttling = throttleDelta(cg0, cgroupStats());
  const line = out.split('\n').find((l) => l.startsWith('RESULT '));
  if (!line) throw new Error(`no RESULT from load generator:\n${out.slice(-2000)}`);
  const result = JSON.parse(line.slice(7));
  // Container start takes about a second; measure CPU over the last DURATION s.
  const cpu = cpuSummary(samples, ended - DURATION * 1000, ended);
  const pass = result.error_rate < SLO.error_rate && (LOAD === 'read'
    ? result.p99_ms !== null && result.p99_ms < SLO.read_p99_ms
    : result.verify_p99_ms !== null && result.verify_p99_ms < SLO.verify_p99_ms && result.options_p99_ms < SLO.options_p99_ms);
  const keepsUp = LOAD === 'read' ? undefined : result.completed_per_s >= 0.99 * result.offered_legit_per_s && result.error_rate < SLO.error_rate;
  const statements = STATEMENTS
    ? psql(`SELECT calls, round(total_exec_time::numeric, 1), regexp_replace(query, '\\s+', ' ', 'g')
            FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = 'metaplay_scale')
            ORDER BY total_exec_time DESC LIMIT 20`).trim().split('\n').filter(Boolean)
      .map((l) => { const [calls, ms, query] = l.split('\t'); return { calls: Number(calls), total_exec_ms: Number(ms), query }; })
    : undefined;
  // Section 17: connections open to Postgres just after the step (the pool
  // keeps idle ones for 30 s), not counting this query's own.
  const pgConnections = Number(psql("SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()").trim());
  const wallS = Math.round((ended - started) / 1000);
  // A step lasts warm-up + duration + a few seconds of start-up and drain.
  // Far longer means the host slept or stalled mid-step (E9b's first
  // attempt), and the step's numbers can't be trusted.
  const suspect = wallS > WARMUP + DURATION + 60;
  return { rate, pass, keeps_up: keepsUp, ...result, cpu, throttling, statements, pg_connections: pgConnections, wall_s: wallS, suspect };
}

function printStep(s) {
  const apps = Object.entries(s.cpu).filter(([k]) => k.startsWith('app-')).map(([, v]) => v.mean);
  const c = (k) => (s.cpu[k] ? `${s.cpu[k].mean}%` : '-');
  const thr = Object.entries(s.throttling).filter(([k]) => k.startsWith('app-')).map(([, v]) => `${v.throttled}/${v.throttled_ms}ms`);
  console.log(`  rate ${String(s.rate).padStart(5)}  ok/s ${String(s.signins_per_s ?? s.requests_per_s).padStart(7)}  done/s ${s.completed_per_s ?? '-'}  p50 ${s.p50_ms}  p95 ${s.p95_ms}  p99 ${s.p99_ms}`
    + `  options p50/p99 ${s.options_p50_ms ?? '-'}/${s.options_p99_ms ?? '-'}  verify p50/p99 ${s.verify_p50_ms ?? '-'}/${s.verify_p99_ms ?? '-'}  err ${(s.error_rate * 100).toFixed(3)}%`
    + `  FA ${s.false_accepts ?? '-'} FR ${s.false_rejects ?? '-'}  lag99 ${s.send_lag_p99_ms}  cpu app ${apps.join('/')}% pg ${c('postgres')} lg ${c('loadgen')} nginx ${c('nginx')} redis ${c('redis')}  throttled app ${thr.join(' ')} pg ${s.throttling.postgres ? s.throttling.postgres.throttled : '-'}  pg conns ${s.pg_connections ?? '-'}  SLO ${s.pass ? 'PASS' : 'FAIL'}  keeps up ${s.keeps_up === undefined ? '-' : s.keeps_up ? 'yes' : 'no'}${s.suspect ? `  SUSPECT: step took ${s.wall_s} s` : ''}`);
}

(async () => {
  const docker = spawnSync('docker', ['info', '--format', '{{.ServerVersion}} {{.NCPU}} {{.MemTotal}}'], { env, encoding: 'utf8' }).stdout.trim().split(' ');
  const meta = runMeta({
    docker: `Docker ${docker[0]}, VM ${docker[1]} CPUs, ${Math.round(Number(docker[2]) / 2 ** 30)} GB`,
    cpu_limits: { postgres: 2, loadgen: 2, app_each: 1, nginx: 1, redis: 1, 'rawg-mock': 1, toxiproxy: 1 },
    instances: INSTANCES, rates: RATES, duration_s: DURATION, warmup_s: WARMUP, users: USERS, workers: WORKERS,
    load: LOAD, load_args: LOAD_ARGS, env: ENV, slo: SLO, db_latency_ms: VIA_TOXIPROXY ? DB_LATENCY : null
  });
  const runs = [];
  compose(['--profile', 'load', 'build', '-q']);
  for (let r = 1; r <= RUNS; r++) {
    console.log(`\n${NAME} run ${r}/${RUNS}: ${INSTANCES} instance(s) ${JSON.stringify(ENV)}`);
    compose(['--profile', 'e9', '--profile', 'load', 'down', '-v', '--remove-orphans'], { allowFail: true });
    if (VIA_TOXIPROXY) {
      compose(['up', '-d', '--wait', 'postgres', 'toxiproxy']);
      await toxiproxySetup();
    }
    compose(['up', '-d', '--scale', `app=${INSTANCES}`, 'postgres', 'redis', 'rawg-mock', 'app', 'nginx']);
    compose(['run', '--rm', '-T', 'loadgen', 'node', 'scripts/scale/seed.js', '--users', String(USERS)]);
    await waitHealthy();
    const steps = [];
    let fails = 0;
    for (const rate of RATES) {
      const s = await step(rate);
      steps.push(s);
      printStep(s);
      fails = s.pass || s.keeps_up ? 0 : fails + 1;
      if (fails >= STOP_AFTER) break;
    }
    const passed = steps.filter((s) => s.pass);
    const instances = perInstance();
    let profiles;
    if (PROFILE_DIR) {
      const names = compose(['ps', '--format', '{{.Name}}', 'app']).split('\n').filter(Boolean);
      compose(['stop', '-t', '20', 'app']);
      const { summarise } = require('./profile-summary');
      profiles = names.map((n) => {
        const dir = path.join(PROFILE_DIR, `run-${r}`, n);
        fs.mkdirSync(dir, { recursive: true });
        spawnSync('docker', ['cp', `${n}:/tmp/prof/.`, dir], { env });
        const files = fs.readdirSync(dir).filter((f) => f.endsWith('.cpuprofile'));
        if (files.length !== 1) throw new Error(`expected one profile from ${n}, found ${files.length}`);
        return summarise(path.join(dir, files[0]));
      });
    }
    runs.push({
      run: r,
      max_passing_rate: passed.length ? Math.max(...passed.map((s) => s.rate)) : null,
      ...instances,
      ...(profiles ? { profiles } : {}),
      steps
    });
    const last = runs[runs.length - 1];
    console.log(`  max passing rate: ${last.max_passing_rate}; requests per instance ${JSON.stringify(last.requests)}; client IPs ${JSON.stringify(last.client_ips)}`);
  }
  compose(['--profile', 'e9', '--profile', 'load', 'down', '-v', '--remove-orphans'], { allowFail: true });
  const out = path.join(root, 'docs', 'scale', 'results', `${NAME}.json`);
  fs.writeFileSync(out, `${JSON.stringify({ meta, runs }, null, 2)}\n`);
  console.log(`\nwrote ${path.relative(root, out)}`);
})().catch((err) => {
  console.error('run failed:', err.message);
  process.exit(1);
});
