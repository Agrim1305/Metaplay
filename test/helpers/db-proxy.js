// A TCP proxy in front of the local test database, for tests that need it
// slow to answer or hung:
//   delayMs   holds each new connection this long before forwarding it
//   silence() from then on forwards nothing either way, on open connections
//             too, like a database that has stopped responding
const net = require('net');

async function dbProxy({ host, port, delayMs = 0 }) {
  let silent = false;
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
      for (const [from, to] of [[client, upstream], [upstream, client]]) {
        from.on('data', (d) => { if (!silent) to.write(d); });
        from.on('close', () => to.destroy());
      }
      client.resume();
    }, delayMs);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: server.address().port,
    silence() { silent = true; },
    close() {
      sockets.forEach((s) => s.destroy());
      server.close();
    }
  };
}

module.exports = { dbProxy };
