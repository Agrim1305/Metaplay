// Starts the real server (bin/www) with a stubbed database, sends a request
// that takes 1.5 s, then sends SIGTERM 300 ms in. The request must still get
// its 200, new connections must be refused, and the process must exit 0
// after closing the database pool.
// Run: node test/shutdown.check.js
const assert = require('assert');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 3000 + Math.floor(Math.random() * 1000) + 1000;
const root = path.resolve(__dirname, '..');
const child = spawn(
  process.execPath,
  ['-r', path.join(__dirname, 'stub-db.cjs'), path.join(root, 'bin', 'www')],
  { cwd: root, env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'] }
);

let output = '';
child.stdout.on('data', (d) => (output += d));
child.stderr.on('data', (d) => (output += d));

function get(p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path: p, agent: false }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

async function waitForServer() {
  for (let i = 0; i < 50; i++) {
    try { await get('/livez'); return; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error('server did not start');
}

(async () => {
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  try {
    await waitForServer();

    const inFlight = get('/healthz');
    await new Promise((r) => setTimeout(r, 300));
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 200));

    let refused = false;
    try { await get('/livez'); } catch { refused = true; }

    const res = await inFlight;
    const code = await exited;

    assert.strictEqual(res.status, 200, 'in-flight request must complete');
    assert.ok(refused, 'new connections must be refused during shutdown');
    assert.strictEqual(code, 0, 'process must exit 0');
    assert.ok(output.includes('pool.end called'), 'database pool must be closed');
    assert.ok(output.includes('[shutdown] clean exit'));

    console.log('shutdown checks passed');
    process.exit(0);
  } catch (err) {
    console.log('shutdown checks FAILED:', err.message);
    console.log(output);
    child.kill('SIGKILL');
    process.exit(1);
  }
})();
