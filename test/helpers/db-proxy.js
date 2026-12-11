// A TCP proxy in front of the local test database, for tests and scale
// scripts that need it slow, hung or counted:
//   delayMs    holds each new connection this long before forwarding it
//   latencyMs  delays every message from the app to Postgres by this much,
//              so each query costs at least one such round trip
//   silence()  from then on forwards nothing either way, on open connections
//              too, like a database that has stopped responding
//   queries()  queries completed so far. Postgres ends every query, simple or
//              parameterised, with one ReadyForQuery ('Z') message; the first
//              one on each connection only ends sign-in and isn't counted.
// Assumes no TLS between the app and the proxy (PGSSLMODE=disable).
const net = require('net');

// Calls onType(type) for each complete message in a server-to-client stream
// (every message there is a type byte plus a 4-byte length).
function messageTypes(onType) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 5) {
      const end = 1 + buf.readInt32BE(1);
      if (buf.length < end) break;
      onType(String.fromCharCode(buf[0]));
      buf = buf.subarray(end);
    }
  };
}

async function dbProxy({ host, port, delayMs = 0, latencyMs = 0 }) {
  let silent = false;
  let completed = 0;
  const sockets = new Set();
  const track = (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
    s.on('error', () => {});
    return s;
  };
  const server = net.createServer((client) => {
    track(client).pause();
    setTimeout(() => {
      const upstream = track(net.connect(port, host));
      let ready = 0;
      const count = messageTypes((type) => { if (type === 'Z' && ready++ > 0) completed += 1; });
      client.on('data', (d) => {
        if (silent) return;
        if (latencyMs) setTimeout(() => upstream.write(d), latencyMs);
        else upstream.write(d);
      });
      upstream.on('data', (d) => {
        count(d);
        if (!silent) client.write(d);
      });
      client.on('close', () => upstream.destroy());
      upstream.on('close', () => client.destroy());
      client.resume();
    }, delayMs);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    queries: () => completed,
    silence() { silent = true; },
    close() {
      sockets.forEach((s) => s.destroy());
      server.close();
    }
  };
}

module.exports = { dbProxy };
