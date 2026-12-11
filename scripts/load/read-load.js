// Open-loop read load on the cached RAWG path (E8, docs/scale/README.md).
//
// Setup, not measured: --sessions load-test users sign in with their passkeys
// (scripts/scale/users.js) and load /get-user once, like a page load. Then
// each of --workers threads sends GET /rawg/games/:id on a fixed schedule
// (--rate / workers per second, open loop as in signin-load.js), each from a
// random signed-in user, the id uniform over 1..--ids. The RAWG mock's call
// count before and after the measured window gives the upstream volume.
// The app's RAWG cache lives as long as the stack, so on a fresh stack the
// first step is cold and a repeat of it is warm.
//
// Prints one line: RESULT {json}
// Run: node scripts/load/read-load.js --target http://nginx:8080 --rate 200 --duration 30 --warmup 5 --ids 500
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const { setTimeout: sleep } = require('timers/promises');

const MOCK = 'http://rawg-mock:4000/_calls';
const calls = async () => (await (await fetch(MOCK)).json()).total;

if (isMainThread) {
  const arg = (name, def) => {
    const i = process.argv.indexOf(`--${name}`);
    if (i === -1) return def;
    return typeof def === 'number' ? Number(process.argv[i + 1]) : process.argv[i + 1];
  };
  const cfg = {
    target: arg('target', 'http://nginx:8080'),
    rate: arg('rate', 100),
    durationS: arg('duration', 30),
    warmupS: arg('warmup', 5),
    users: arg('users', 2000),
    sessions: arg('sessions', 200),
    ids: arg('ids', 500),
    workers: arg('workers', 2),
    timeoutMs: arg('timeout-ms', 10000)
  };
  (async () => {
    const workers = Array.from({ length: cfg.workers }, (_, w) => new Worker(__filename, { workerData: { ...cfg, w } }));
    const next = (worker) => new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
    await Promise.all(workers.map(next)); // every worker has signed in its users
    const before = await calls();
    workers.forEach((worker) => worker.postMessage('go'));
    // Upstream calls are counted over the whole schedule, warm-up included.
    const all = await Promise.all(workers.map(next));
    const upstream = (await calls()) - before;
    const rows = all.flat().filter((r) => r.s >= cfg.warmupS * 1000);
    console.log(`RESULT ${JSON.stringify({ config: cfg, ...summarise(rows, cfg), upstream_calls: upstream })}`);
  })().catch((err) => {
    console.error('read-load failed:', err);
    process.exit(1);
  });
} else {
  runWorker(workerData); // a failure is an uncaught rejection: the worker emits "error"
}

function pct(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}
const r1 = (x) => (x === null ? null : Math.round(x * 10) / 10);

function summarise(rows, cfg) {
  const ok = rows.filter((r) => r.status === 200);
  const outcomes = {};
  for (const r of rows.filter((x) => x.status !== 200)) outcomes[r.status] = (outcomes[r.status] || 0) + 1;
  const lat = ok.map((r) => r.ms).sort((a, b) => a - b);
  const lag = rows.map((r) => r.lag).sort((a, b) => a - b);
  return {
    requests: rows.length,
    requests_ok: ok.length,
    requests_per_s: r1(ok.length / cfg.durationS),
    p50_ms: r1(pct(lat, 50)),
    p95_ms: r1(pct(lat, 95)),
    p99_ms: r1(pct(lat, 99)),
    max_ms: r1(lat[lat.length - 1] ?? null),
    errors: rows.length - ok.length,
    error_rate: rows.length ? (rows.length - ok.length) / rows.length : 0,
    outcomes,
    send_lag_p50_ms: r1(pct(lag, 50)),
    send_lag_p99_ms: r1(pct(lag, 99)),
    send_lag_max_ms: r1(lag[lag.length - 1] ?? null)
  };
}

async function runWorker(c) {
  const { scaleUser } = require('../scale/users');
  const ip = (n) => `10.${100 + c.w}.${(n >> 8) & 255}.${n & 255}`;
  const post = async (path, body, cookie, from) => {
    const res = await fetch(c.target + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sim-Client-IP': from, ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body)
    });
    const json = await res.json();
    const set = res.headers.get('set-cookie');
    return { status: res.status, json, cookie: set ? set.split(';')[0] : cookie };
  };

  // Sign in this worker's share of --sessions users, 10 at a time.
  const cookies = [];
  const mine = [];
  for (let i = c.w; i < Math.min(c.sessions, c.users); i += c.workers) mine.push(i);
  for (let k = 0; k < mine.length; k += 10) {
    await Promise.all(mine.slice(k, k + 10).map(async (i) => {
      const user = scaleUser(i);
      const o = await post('/auth/passkey/login/options', {}, null, ip(i));
      const v = await post('/auth/passkey/login/verify', { response: user.signIn(o.json) }, o.cookie, ip(i));
      if (v.status !== 200) throw new Error(`setup sign-in failed: ${v.status}`);
      await fetch(`${c.target}/get-user`, { headers: { Cookie: v.cookie, 'X-Sim-Client-IP': ip(i) } }).then((r) => r.arrayBuffer());
      cookies.push({ cookie: v.cookie, ip: ip(i) });
    }));
  }
  parentPort.postMessage('ready');
  await new Promise((resolve) => parentPort.once('message', resolve));

  const interval = (1000 * c.workers) / c.rate;
  const total = Math.floor(((c.warmupS + c.durationS) * c.rate) / c.workers);
  const rows = [];
  const inflight = new Set();
  let seed = 12345 + c.w; // deterministic ids per worker, so runs are comparable
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };

  async function read(j, scheduled, t0) {
    const lag = performance.now() - scheduled;
    const id = 1 + Math.floor(rand() * c.ids);
    const who = cookies[j % cookies.length];
    let status;
    try {
      const res = await fetch(`${c.target}/rawg/games/${id}`, {
        headers: { Cookie: who.cookie, 'X-Sim-Client-IP': who.ip },
        signal: AbortSignal.timeout(c.timeoutMs)
      });
      await res.arrayBuffer();
      status = res.status;
    } catch (err) {
      status = err.name === 'TimeoutError' ? 'timeout' : `network:${err.cause?.code || err.name}`;
    }
    rows.push({ s: scheduled - t0, lag, ms: performance.now() - scheduled, status });
  }

  const t0 = performance.now() + 100;
  for (let j = 0; j < total; j++) {
    const due = t0 + j * interval;
    const wait = due - performance.now();
    if (wait > 0) await sleep(wait);
    const p = read(j, due, t0);
    inflight.add(p);
    p.finally(() => inflight.delete(p));
  }
  await Promise.all(inflight);
  parentPort.postMessage(rows);
}
