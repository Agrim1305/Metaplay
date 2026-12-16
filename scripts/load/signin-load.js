// Open-loop passkey sign-in load (docs/scale/README.md).
//
// Each of --workers threads starts ceremonies on a fixed schedule (--rate /
// workers per second) whether or not earlier ones have finished, so a slow
// server can't slow the generator down and hide its own latency (coordinated
// omission). A ceremony is POST /auth/passkey/login/options, a real ES256
// signature from scripts/scale/users.js, then POST /login/verify, all from one
// simulated client address (X-Sim-Client-IP, see scripts/scale/nginx.conf).
// Latency runs from the scheduled start to the end of /login/verify.
//
// --attack-ratio of ceremonies are attacks, in turn: tampered signature,
// phishing origin, replayed assertion. A 200 for an attack is a false accept;
// a 400/401/403 for a legitimate sign-in is a false reject. Both must be 0.
// Send lag (actual start minus scheduled start) shows whether the generator
// itself kept up.
//
// Prints one line: RESULT {json}
// Run: node scripts/load/signin-load.js --target http://nginx:8080 --rate 100 --duration 30 --warmup 5
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const { setTimeout: sleep } = require('timers/promises');

const ATTACKS = ['tampered', 'phishing', 'replay'];

if (isMainThread) {
  const arg = (name, def) => {
    const i = process.argv.indexOf(`--${name}`);
    if (i === -1) return def;
    return typeof def === 'number' ? Number(process.argv[i + 1]) : process.argv[i + 1];
  };
  const cfg = {
    target: arg('target', 'http://nginx:8080'),
    rate: arg('rate', 50),
    durationS: arg('duration', 30),
    warmupS: arg('warmup', 5),
    users: arg('users', 2000),
    workers: arg('workers', 2),
    attackRatio: arg('attack-ratio', 0.05),
    timeoutMs: arg('timeout-ms', 10000),
    singleIp: arg('single-ip', ''),
    // Section 18: --cut <at_s>:<for_s> disables toxiproxy's "redis" proxy
    // at_s seconds after the workers start, for for_s seconds (open
    // connections closed, new ones refused); --timeline adds outcomes per
    // second. Both on this process's clock, so they line up.
    cut: arg('cut', ''),
    timeline: process.argv.includes('--timeline')
  };
  const parts = Array.from({ length: cfg.workers }, (_, w) => new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { ...cfg, w } });
    worker.once('message', resolve);
    worker.once('error', reject);
  }));
  const cut = cfg.cut ? cutRedis(cfg.cut) : null;
  cut?.catch(() => {}); // reported when awaited below
  Promise.all(parts).then(async (all) => {
    const everything = all.flat();
    const rows = everything.filter((r) => r.s >= cfg.warmupS * 1000);
    // Throughput by completion time: legitimate sign-ins that finished inside
    // the measured window. Above capacity this stays at what the server can
    // do, while the scheduled rate (signins_per_s) only drops once requests
    // start timing out.
    const from = cfg.warmupS * 1000;
    const to = from + cfg.durationS * 1000;
    const done = everything.filter((r) => r.kind === 'legit' && r.status === 200 && r.s + r.ms >= from && r.s + r.ms < to);
    const completed = { completed_per_s: Math.round((10 * done.length) / cfg.durationS) / 10 };
    const extra = {};
    const base = Math.min(...everything.map((r) => r.e));
    if (cut) extra.cut = await cut.then(({ start, end }) => ({ start_s: r1((start - base) / 1000), end_s: r1((end - base) / 1000) }));
    if (cfg.timeline) extra.timeline = timeline(everything, base);
    console.log(`RESULT ${JSON.stringify({ config: cfg, ...summarise(rows, cfg), ...completed, ...extra })}`);
  }).catch((err) => {
    console.error('signin-load failed:', err);
    process.exit(1);
  });
} else {
  runWorker(workerData).then((rows) => parentPort.postMessage(rows));
}

// Disables toxiproxy's "redis" proxy at+for seconds from now and returns the
// epoch times it went down and came back.
async function cutRedis(spec) {
  const [at, len] = spec.split(':').map(Number);
  const set = async (enabled) => {
    const res = await fetch('http://toxiproxy:8474/proxies/redis', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled })
    });
    if (!res.ok) throw new Error(`toxiproxy: ${res.status} ${await res.text()}`);
    return Date.now();
  };
  await sleep(at * 1000);
  const start = await set(false);
  await sleep(len * 1000);
  return { start, end: await set(true) };
}

// Per second of scheduled time (warm-up included): how many sign-ins were
// sent, the outcome of each ("<step> <status>"), and their median time.
function timeline(rows, base) {
  const secs = [];
  for (const r of rows) {
    const k = Math.floor((r.e - base) / 1000);
    const b = (secs[k] ||= { s: k, sent: 0, outcomes: {}, ms: [] });
    b.sent += 1;
    const key = r.kind === 'legit' && r.status === 200 ? 'ok' : `${r.step} ${r.status}`;
    b.outcomes[key] = (b.outcomes[key] || 0) + 1;
    b.ms.push(r.ms);
  }
  return secs.filter(Boolean).map(({ ms, ...b }) => ({ ...b, p50_ms: r1(pct(ms.sort((x, y) => x - y), 50)) }));
}

// Nearest-rank percentile, as in scripts/passkey-benchmark.js.
function pct(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}
const r1 = (x) => (x === null ? null : Math.round(x * 10) / 10);

function summarise(rows, cfg) {
  const legit = rows.filter((r) => r.kind === 'legit');
  const attacks = rows.filter((r) => r.kind !== 'legit');
  const ok = legit.filter((r) => r.status === 200);
  const falseRejects = new Set(legit.filter((r) => [400, 401, 403].includes(r.status)));
  const falseAccepts = attacks.filter((r) => r.status === 200);
  // Errors: anything that isn't the right answer for its kind, other than a
  // false reject (counted on its own): 429, 5xx, 503 shed, timeouts, resets.
  const isError = (r) => (r.kind === 'legit'
    ? r.status !== 200 && !falseRejects.has(r)
    : r.status !== 200 && !(r.status >= 400 && r.status < 500 && r.status !== 429));
  const errors = rows.filter(isError);
  const byStatus = {};
  for (const r of rows.filter((x) => x.status !== 200 || x.kind !== 'legit')) {
    const key = `${r.kind === 'legit' ? 'legit' : 'attack'} ${r.step || ''} ${r.status}`.replace(/\s+/g, ' ');
    byStatus[key] = (byStatus[key] || 0) + 1;
  }
  const lat = ok.map((r) => r.ms).sort((a, b) => a - b);
  // Per request, send to last byte (the SLO's server time); the ceremony
  // figures above also include send lag and the authenticator's signing.
  const optLat = ok.map((r) => r.opt).sort((a, b) => a - b);
  const verLat = ok.map((r) => r.ver).sort((a, b) => a - b);
  const lag = rows.map((r) => r.lag).sort((a, b) => a - b);
  // Refused with 503 (admission control, or Redis down), by the step that
  // was refused, and how long each refusal took from send to response.
  const refused = legit.filter((r) => r.status === 503);
  const refusedMs = refused.map((r) => (r.step === 'verify' ? r.ver : r.opt)).sort((a, b) => a - b);
  return {
    ceremonies: rows.length,
    legit: legit.length,
    attacks: attacks.length,
    signins_ok: ok.length,
    signins_per_s: r1(ok.length / cfg.durationS),
    offered_legit_per_s: r1(legit.length / cfg.durationS),
    options_p50_ms: r1(pct(optLat, 50)),
    options_p95_ms: r1(pct(optLat, 95)),
    options_p99_ms: r1(pct(optLat, 99)),
    verify_p50_ms: r1(pct(verLat, 50)),
    verify_p95_ms: r1(pct(verLat, 95)),
    verify_p99_ms: r1(pct(verLat, 99)),
    p50_ms: r1(pct(lat, 50)),
    p95_ms: r1(pct(lat, 95)),
    p99_ms: r1(pct(lat, 99)),
    max_ms: r1(lat[lat.length - 1] ?? null),
    errors: errors.length,
    error_rate: rows.length ? errors.length / rows.length : 0,
    false_accepts: falseAccepts.length,
    false_rejects: falseRejects.size,
    outcomes: byStatus,
    refused_options: refused.filter((r) => r.step === 'options').length,
    refused_verify: refused.filter((r) => r.step === 'verify').length,
    refused_p99_ms: r1(pct(refusedMs, 99)),
    send_lag_p50_ms: r1(pct(lag, 50)),
    send_lag_p99_ms: r1(pct(lag, 99)),
    send_lag_max_ms: r1(lag[lag.length - 1] ?? null)
  };
}

async function runWorker(c) {
  const { scaleUser } = require('../scale/users');
  const mine = [];
  for (let i = c.w; i < c.users; i += c.workers) mine.push(scaleUser(i));
  const interval = (1000 * c.workers) / c.rate;
  const total = Math.floor(((c.warmupS + c.durationS) * c.rate) / c.workers);
  const attackEvery = c.attackRatio > 0 ? Math.round(1 / c.attackRatio) : 0;
  const rows = [];
  const inflight = new Set();
  let lastLegit = null;

  async function post(path, body, cookie, ip) {
    const res = await fetch(c.target + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Sim-Client-IP': ip, ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(c.timeoutMs)
    });
    const json = await res.json().catch(() => null);
    const set = res.headers.get('set-cookie');
    return { status: res.status, json, cookie: set ? set.split(';')[0] : cookie };
  }

  async function ceremony(j, scheduled, t0) {
    const lag = performance.now() - scheduled;
    let kind = attackEvery && j % attackEvery === attackEvery - 1 ? ATTACKS[Math.floor(j / attackEvery) % ATTACKS.length] : 'legit';
    if (kind === 'replay' && !lastLegit) kind = 'tampered';
    const ip = c.singleIp || `10.${c.w}.${(j >> 8) & 255}.${j & 255}`;
    const user = mine[j % mine.length];
    let status;
    let step = 'options';
    let opt = null;
    let ver = null;
    try {
      const tOpt = performance.now();
      const o = await post('/auth/passkey/login/options', {}, null, ip);
      opt = performance.now() - tOpt;
      status = o.status;
      if (o.status === 200) {
        step = 'verify';
        let response;
        if (kind === 'replay') response = lastLegit;
        else if (kind === 'tampered') response = user.signIn(o.json, { tamperSignature: true });
        else if (kind === 'phishing') response = user.signIn(o.json, { origin: 'https://metap1ay.test' });
        else response = user.signIn(o.json);
        const tVer = performance.now();
        const v = await post('/auth/passkey/login/verify', { response }, o.cookie, ip);
        ver = performance.now() - tVer;
        status = v.status;
        if (kind === 'legit' && v.status === 200) lastLegit = response;
      }
    } catch (err) {
      status = err.name === 'TimeoutError' ? 'timeout' : `network:${err.cause?.code || err.name}`;
    }
    rows.push({ s: scheduled - t0, e: performance.timeOrigin + scheduled, lag, ms: performance.now() - scheduled, opt, ver, kind, status, step });
  }

  const t0 = performance.now() + 100;
  for (let j = 0; j < total; j++) {
    const due = t0 + j * interval;
    const wait = due - performance.now();
    if (wait > 0) await sleep(wait);
    const p = ceremony(j, due, t0);
    inflight.add(p);
    p.finally(() => inflight.delete(p));
  }
  await Promise.all(inflight);
  return rows;
}
