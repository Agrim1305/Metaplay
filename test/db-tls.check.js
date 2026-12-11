// Database TLS: the app must refuse a database whose certificate it can't
// verify, as it would have to on Neon.
//
// Runs the real app (`node bin/www`) against a local stand-in for a database
// server: it answers Postgres's SSLRequest, does the TLS handshake with a
// certificate made by `openssl` for this run, and records whether the app
// sent its startup packet (which carries the user name; the password would
// follow). It speaks no further Postgres, so the app always exits 1; what
// matters is why, and whether anything crossed the connection first.
//   (a) a self-signed certificate nobody trusts        -> refused
//   (b) a trusted certificate for another host name    -> refused
//   (c) the certificate from (a), trusted, right name  -> handshake completes
// In every case the app must never listen on its own port, because its
// startup check never succeeds (test/startup.check.js).
// (c) is the control: it shows the test can see a successful handshake, so
// (a) and (b) can't pass just because nothing worked.
// Run: node test/db-tls.check.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const tls = require('tls');
const path = require('path');
const { execFileSync } = require('child_process');
const { spawnApp, firstAccept, hasExited } = require('./helpers/server');

const USER = 'tls_check_user';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'metaplay-tls-'));

// A self-signed certificate (EC P-256, valid for one day) for `altName`.
function makeCert(name, altName) {
  const file = path.join(dir, name);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '1', '-subj', `/CN=${altName}`, '-addext', `subjectAltName=DNS:${altName}`,
    '-keyout', `${file}.key`, '-out', `${file}.pem`], { stdio: 'pipe' });
  return { key: fs.readFileSync(`${file}.key`), cert: fs.readFileSync(`${file}.pem`), file: `${file}.pem` };
}

// Answers the SSLRequest (length 8, code 80877103) with 'S', then upgrades
// the socket to TLS with `cert` and keeps whatever the app sends.
async function fakeDatabase({ key, cert }) {
  const seen = { sslRequest: false, startup: '' };
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', (buf) => {
      if (buf.length !== 8 || buf.readInt32BE(4) !== 80877103) return socket.destroy();
      seen.sslRequest = true;
      socket.write('S');
      const secure = new tls.TLSSocket(socket, { isServer: true, key, cert });
      secure.on('error', () => {});
      secure.on('data', (d) => { seen.startup += d.toString('latin1'); secure.destroy(); });
      return undefined;
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { seen, port: server.address().port, close: () => server.close() };
}

// Starts the app against the fake database and resolves when it exits,
// trying to connect to the app's own port the whole time (it must never
// listen: test/startup.check.js).
async function runApp(port, extra = {}) {
  const app = await spawnApp({
    // No PGSSLMODE: TLS on, as in production. "localhost" is a DNS name, so
    // pg sends it as SNI and Node checks it against the certificate, as for
    // Neon's host name.
    dbEnv: { PGHOST: 'localhost', PGPORT: String(port), PGUSER: USER, PGPASSWORD: 'tls-check-password', PGDATABASE: 'metaplay_test' },
    env: extra
  });
  const timer = setTimeout(() => app.child.kill('SIGKILL'), 15000);
  const accepted = await firstAccept(app.port, () => hasExited(app.child), app.started);
  const code = await app.exited;
  clearTimeout(timer);
  return { code, output: app.output, accepted };
}

async function attempt(cert, extra) {
  const db = await fakeDatabase(cert);
  try {
    const app = await runApp(db.port, extra);
    return { ...app, ...db.seen };
  } finally {
    db.close();
  }
}

(async () => {
  let step = 'certificates';
  let last;
  try {
    const good = makeCert('localhost', 'localhost');
    const wrongName = makeCert('wrong-name', 'db.example.test');

    step = '(a) an untrusted self-signed certificate is refused before anything is sent';
    last = await attempt(good);
    assert.ok(last.sslRequest, 'the app must have asked the server for TLS');
    assert.strictEqual(last.code, 1);
    assert.match(last.output, /\[db\] Connection test failed: DEPTH_ZERO_SELF_SIGNED_CERT\n/);
    assert.strictEqual(last.startup, '', 'nothing may be sent to a server whose certificate is untrusted');
    assert.strictEqual(last.accepted, null, 'the app must never listen');

    step = '(b) a trusted certificate for another host name is refused';
    last = await attempt(wrongName, { NODE_EXTRA_CA_CERTS: wrongName.file });
    assert.ok(last.sslRequest);
    assert.strictEqual(last.code, 1);
    assert.match(last.output, /\[db\] Connection test failed: ERR_TLS_CERT_ALTNAME_INVALID\n/);
    assert.strictEqual(last.startup, '', 'nothing may be sent to a server with the wrong host name');
    assert.strictEqual(last.accepted, null, 'the app must never listen');

    step = '(c) control: the same certificate as (a), trusted, completes the handshake';
    last = await attempt(good, { NODE_EXTRA_CA_CERTS: good.file });
    assert.ok(last.startup.includes(USER), 'the startup packet must arrive over the verified connection');
    assert.doesNotMatch(last.output, /CERT/, 'the app must not have failed on the certificate');
    assert.strictEqual(last.accepted, null, 'the fake database never finishes the startup check, so the app must never listen');

    fs.rmSync(dir, { recursive: true });
    console.log('database TLS checks passed');
    process.exit(0);
  } catch (err) {
    console.log(`database TLS checks FAILED at "${step}": ${err.message}`);
    if (last) console.log(`startup packet received: ${last.startup ? 'yes' : 'no'}\n${last.output.split('\n').slice(-8).join('\n')}`);
    process.exit(1);
  }
})();
