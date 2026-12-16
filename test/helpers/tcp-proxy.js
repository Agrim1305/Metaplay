// A raw TCP relay to `target` on 127.0.0.1 that can be cut and restored, for
// a dependency going away as a restarting Redis would: cut() closes every
// connection and stops listening, so new ones are refused; restore() listens
// again on the same port. (db-proxy.js reads Postgres messages; this doesn't.)
const net = require('net');

async function tcpProxy(target) {
  const sockets = new Set();
  let server;
  let port = 0;
  const listen = () => new Promise((resolve, reject) => {
    server = net.createServer((client) => {
      const upstream = net.connect(target.port, target.host);
      for (const s of [client, upstream]) {
        sockets.add(s);
        s.on('close', () => sockets.delete(s));
        s.on('error', () => {});
      }
      client.pipe(upstream).pipe(client);
    });
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => { port = server.address().port; resolve(); });
  });
  await listen();
  const cut = () => new Promise((resolve) => {
    server.close(() => resolve());
    for (const s of sockets) s.destroy();
  });
  return { get port() { return port; }, cut, restore: listen, close: cut };
}

module.exports = { tcpProxy };
