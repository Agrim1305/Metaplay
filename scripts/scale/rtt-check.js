// Instrument check for the latency experiments (docs/scale/decisions-log.md,
// section 13): one database round trip, direct to Postgres and through
// toxiproxy, with no added latency and with --latency ms added.
//
// For each latency setting, target (direct, toxiproxy), query type (simple
// `SELECT 1`, and the parameterised `SELECT $1::int` the app's queries use)
// and pacing (back to back, and one query every --gap ms, like a quiet
// server), one connection sends queries one at a time and records each round
// trip. The first 20 queries of each series are a warm-up and not kept.
//
// From the host (builds the image, starts Postgres and toxiproxy, runs the
// measurement inside the compose network --runs times, writes the results):
//   node scripts/scale/rtt-check.js [--runs 3] [--latency 95] [--n 300] [--paced 60] [--gap 200] [--out rtt-check]
// Inside the network (what the host side runs):
//   node scripts/scale/rtt-check.js --inside ...
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return def;
  return typeof def === 'number' ? Number(process.argv[i + 1]) : process.argv[i + 1];
};
const RUNS = arg('runs', 3);
const LATENCY = arg('latency', 95);
const N = arg('n', 300);
const PACED = arg('paced', 60);
const GAP = arg('gap', 200);
const OUT = arg('out', 'rtt-check');
const WARMUP = 20;

const pct = (xs, p) => xs[Math.min(xs.length - 1, Math.ceil((p / 100) * xs.length) - 1)];
const r2 = (x) => Math.round(x * 100) / 100;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function inside() {
  const { Client } = require('pg');
  const api = 'http://toxiproxy:8474';
  const call = async (method, url, body) => {
    const res = await fetch(api + url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    if (!res.ok && res.status !== 404 && res.status !== 409) throw new Error(`toxiproxy ${method} ${url}: ${res.status}`);
  };
  await call('POST', '/proxies', { name: 'postgres', listen: '0.0.0.0:5432', upstream: 'postgres:5432', enabled: true });
  const setLatency = async (ms) => {
    await call('DELETE', '/proxies/postgres/toxics/latency');
    if (ms > 0) await call('POST', '/proxies/postgres/toxics', { name: 'latency', type: 'latency', stream: 'upstream', toxicity: 1, attributes: { latency: ms, jitter: 0 } });
  };
  const series = async (host, type, count, gap) => {
    const c = new Client({ host, port: 5432 });
    await c.connect();
    const ms = [];
    for (let i = 0; i < WARMUP + count; i++) {
      const t0 = performance.now();
      if (type === 'simple') await c.query('SELECT 1');
      else await c.query('SELECT $1::int', [i]);
      if (i >= WARMUP) ms.push(performance.now() - t0);
      if (gap) await sleep(gap);
    }
    await c.end();
    ms.sort((a, b) => a - b);
    return { n: ms.length, p50: r2(pct(ms, 50)), p95: r2(pct(ms, 95)), p99: r2(pct(ms, 99)), max: r2(ms[ms.length - 1]) };
  };
  const rows = [];
  for (const latency of [0, LATENCY]) {
    await setLatency(latency);
    for (const [target, host] of [['direct', 'postgres'], ['toxiproxy', 'toxiproxy']]) {
      for (const type of ['simple', 'extended']) {
        rows.push({ latency, target, type, pacing: 'back to back', ...(await series(host, type, N, 0)) });
        rows.push({ latency, target, type, pacing: `every ${GAP} ms`, ...(await series(host, type, PACED, GAP)) });
      }
    }
  }
  await setLatency(0);
  console.log(`RESULT ${JSON.stringify(rows)}`);
}

function host() {
  const { runMeta, root } = require('./meta');
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}) };
  const compose = (args) => {
    const r = spawnSync('docker', ['compose', '-f', path.join(root, 'docker-compose.scale.yml'), '--env-file', path.join(root, 'scripts/scale/compose.env'), ...args],
      { cwd: root, env, encoding: 'utf8', maxBuffer: 1 << 26 });
    if (r.status !== 0) throw new Error(`docker compose ${args.join(' ')} failed:\n${r.stderr}`);
    return r.stdout;
  };
  const meta = runMeta({ latency_ms: LATENCY, n: N, paced: PACED, gap_ms: GAP, warmup: WARMUP });
  compose(['--profile', 'load', 'build', '-q']);
  const runs = [];
  for (let r = 1; r <= RUNS; r++) {
    compose(['--profile', 'load', '--profile', 'e9', 'down', '-v', '--remove-orphans']);
    compose(['up', '-d', '--wait', 'postgres', 'toxiproxy']);
    const out = compose(['run', '--rm', '-T', 'loadgen', 'node', 'scripts/scale/rtt-check.js', '--inside',
      '--latency', String(LATENCY), '--n', String(N), '--paced', String(PACED), '--gap', String(GAP)]);
    const rows = JSON.parse(out.split('\n').find((l) => l.startsWith('RESULT ')).slice(7));
    console.log(`run ${r}/${RUNS}`);
    for (const x of rows) console.log(`  +${String(x.latency).padStart(3)} ms  ${x.target.padEnd(9)} ${x.type.padEnd(8)} ${x.pacing.padEnd(16)} p50 ${x.p50}  p95 ${x.p95}  p99 ${x.p99}  max ${x.max}`);
    runs.push({ run: r, rows });
  }
  compose(['--profile', 'load', '--profile', 'e9', 'down', '-v', '--remove-orphans']);
  const file = path.join(root, `docs/scale/results/${OUT}.json`);
  fs.writeFileSync(file, `${JSON.stringify({ meta, runs }, null, 2)}\n`);
  console.log(`wrote ${path.relative(root, file)}`);
}

if (process.argv.includes('--inside')) inside().catch((e) => { console.error(e); process.exit(1); });
else host();
