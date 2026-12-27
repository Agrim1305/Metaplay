// Starts the app exactly the way production does (`node bin/www`) against the
// local test database, collects its output (so tests can read the audit log),
// and provides a small HTTP client with a cookie jar.
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { refuseProduction, localDbEnv } = require('./guard');

const root = path.resolve(__dirname, '..', '..');

// Ask the OS for a free port (a random guess can hit one in use, e.g. macOS
// AirPlay on 5000/7000).
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    }).on('error', reject);
  });
}

// The complete environment for a test server. Nothing is inherited from the
// shell except PATH, and NODE_ENV=test stops config.js loading .env (which
// points at production), so a test sees exactly these values locally and in
// CI. The guard still checks the shell first (localDbEnv refuses a Neon
// PGHOST or NODE_ENV=production before anything here overrides it).
function serverEnv({ port, dbEnv, extra = {} } = {}) {
  const env = {
    PATH: process.env.PATH,
    NODE_ENV: 'test',
    ...(dbEnv || localDbEnv()),
    PORT: String(port),
    SESSION_SECRET: 'test-session-secret',
    GOOGLE_CLIENT_ID: 'test',
    GOOGLE_CLIENT_SECRET: 'test',
    GOOGLE_CALLBACK_URL: `http://localhost:${port}/auth/google/callback`,
    RAWG_API_KEY: 'unused-in-tests',
    ...scaleEnv(),
    ...extra
  };
  refuseProduction(env);
  return env;
}

// The opt-in scale settings (docs/scale/README.md) are the one exception to
// "nothing inherited": CI runs the whole suite a second time with Redis
// sessions and rate limits, so they pass through when set. Only a
// local Redis is allowed.
function scaleEnv() {
  const out = {};
  for (const k of ['SESSION_STORE', 'RATE_LIMIT_STORE', 'REDIS_URL']) {
    if (process.env[k]) out[k] = process.env[k];
  }
  if (out.REDIS_URL && !/^redis:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(out.REDIS_URL)) {
    throw new Error(`[guard] Refusing to run: REDIS_URL must be a local Redis, got "${out.REDIS_URL}".`);
  }
  return out;
}

// Starts `node bin/www` on a free port without waiting for it to be ready.
async function spawnApp({ env: extra = {}, dbEnv } = {}) {
  await require('./sessions').flushRedisOnce();
  const port = await freePort();
  const env = serverEnv({ port, dbEnv, extra });

  const started = performance.now();
  const child = spawn('node', ['bin/www'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const server = {
    child,
    port,
    started,
    base: `http://127.0.0.1:${port}`,
    output: '',
    exited: new Promise((resolve) => child.on('exit', (code) => resolve(code))),

    // Audit lines are single-line JSON objects with "log":"passkey_audit".
    audit() {
      return server.output.split('\n')
        .filter((l) => l.startsWith('{') && l.includes('"passkey_audit"'))
        .map((l) => JSON.parse(l));
    },

    // Waits for an audit event matching `match` (stdout to a pipe is
    // asynchronous on macOS, so the line can arrive after the response).
    async waitForAudit(match, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = server.audit().filter(match);
        if (found.length) return found[found.length - 1];
        if (Date.now() > deadline) throw new Error('audit event not found');
        await new Promise((r) => setTimeout(r, 20));
      }
    },

    async stop() {
      child.kill('SIGTERM');
      return server.exited;
    }
  };
  child.stdout.on('data', (d) => { server.output += d; });
  child.stderr.on('data', (d) => { server.output += d; });
  return server;
}

const hasExited = (child) => child.exitCode !== null || child.signalCode !== null;

// Tries a TCP connection to `port` every 1 ms until one is accepted or
// `stop()` returns true. Returns the time of the first accepted connection in
// ms since `since`, or null if none was. A listening window shorter than the
// probe interval can be missed.
async function firstAccept(port, stop, since) {
  while (!stop()) {
    const accepted = await new Promise((resolve) => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => { s.destroy(); resolve(true); });
      s.once('error', () => resolve(false));
    });
    if (accepted) return Math.round(performance.now() - since);
    await new Promise((r) => setTimeout(r, 1));
  }
  return null;
}

async function startServer({ env, readyPath = '/healthz', dbEnv } = {}) {
  const server = await spawnApp({ env, dbEnv });
  const { child } = server;
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(server.base + readyPath);
      if (res.ok) return server;
    } catch { /* not listening yet */ }
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill('SIGKILL');
  throw new Error(`server did not start:\n${server.output}`);
}

// One browser: keeps the session cookie, and pretends to come from its own
// client IP via X-Forwarded-For (as Render's proxy would add), so the per-IP
// limits count each one separately. Pass `ip` to choose it.
let clients = 0;
const nextIp = () => { clients += 1; return `10.1.${(clients >> 8) & 255}.${clients & 255}`; };
class Client {
  constructor(base, { ip = nextIp() } = {}) {
    this.base = base;
    this.ip = ip;
    this.cookie = null;
    // Every challenge received and assertion sent, so tests can check none
    // of them ever shows up in the server's logs.
    this.history = [];
  }

  async request(method, p, body) {
    const started = performance.now();
    const res = await fetch(this.base + p, {
      method,
      redirect: 'manual',
      headers: {
        ...(this.cookie ? { Cookie: this.cookie } : {}),
        'X-Forwarded-For': this.ip,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    const ms = performance.now() - started;
    const setCookie = res.headers.getSetCookie().find((c) => c.startsWith('sid='));
    if (setCookie) this.cookie = setCookie.split(';')[0];
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    if (body && body.response && body.response.response) this.history.push({ sent: body.response });
    if (json && json.challenge) this.history.push({ options: json });
    return { status: res.status, json, headers: res.headers, ms };
  }

  post(p, body) { return this.request('POST', p, body || {}); }
  get(p) { return this.request('GET', p); }
  del(p) { return this.request('DELETE', p); }

  async signUpAndSignIn(username, password = 'correct horse battery staple') {
    const signup = await this.post('/signup', { username, email: `${username}@example.test`, password });
    if (signup.status !== 201) throw new Error(`signup failed: ${signup.status} ${JSON.stringify(signup.json)}`);
    const login = await this.post('/auth', { username, password });
    if (login.status !== 200) throw new Error(`login failed: ${login.status}`);
    return login;
  }

  // Register a passkey for the signed-in user with a SoftAuthenticator.
  async registerPasskey(authenticator, overrides) {
    const options = await this.post('/auth/passkey/register/options');
    if (options.status !== 200) throw new Error(`register/options failed: ${options.status}`);
    return this.post('/auth/passkey/register/verify', { response: authenticator.register(options.json, overrides) });
  }

  // Full passkey sign-in: options, then verify with the authenticator.
  async passkeySignIn(authenticator, overrides) {
    const options = await this.post('/auth/passkey/login/options');
    if (options.status !== 200) return options;
    const response = authenticator.signIn(options.json, overrides);
    const verify = await this.post('/auth/passkey/login/verify', { response });
    verify.options = options.json;
    verify.sent = response;
    return verify;
  }
}

module.exports = { startServer, spawnApp, firstAccept, hasExited, freePort, serverEnv, Client, root };
