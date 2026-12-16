// A stand-in for the RAWG API, so load tests never call the real one.
// GET /api/games/:id, /api/games/:id/screenshots and /api/games answer with
// fixed JSON (a game detail is about 4 KB, like RAWG's) after --latency ms.
// Every call is counted: GET /_calls returns the counts, POST /_reset clears them.
// Run: node scripts/scale/rawg-mock.js [--port 4000] [--latency 0]
const http = require('http');

const game = (id) => ({
  id,
  name: `Game ${id}`,
  background_image: `https://media.example.test/games/${id}.jpg`,
  released: '2025-01-01',
  rating: 4.2,
  genres: [{ id: 4, name: 'Action', slug: 'action' }],
  description_raw: 'A synthetic game used by the MetaPlay load tests. '.repeat(80)
});

function startRawgMock({ port = 0, host = '127.0.0.1', latencyMs = 0 } = {}) {
  let calls = { total: 0, byPath: {} };
  const send = (res, body) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://mock');
    if (pathname === '/_calls') return send(res, calls);
    if (pathname === '/_reset') { calls = { total: 0, byPath: {} }; return send(res, calls); }
    calls.total += 1;
    const key = pathname.replace(/\/\d+/g, '/:id');
    calls.byPath[key] = (calls.byPath[key] || 0) + 1;
    const m = pathname.match(/^\/api\/games\/(\d+)(\/screenshots)?$/);
    return setTimeout(() => {
      if (m && m[2]) return send(res, { count: 0, next: null, previous: null, results: [] });
      if (m) return send(res, game(Number(m[1])));
      if (pathname === '/api/games') {
        return send(res, { count: 20, next: null, previous: null, results: Array.from({ length: 20 }, (_, i) => game(i + 1)) });
      }
      res.writeHead(404).end();
      return undefined;
    }, latencyMs);
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve({
    url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${server.address().port}/api`,
    calls: () => calls,
    close: () => server.close()
  })));
}

if (require.main === module) {
  const arg = (name, def) => {
    const i = process.argv.indexOf(`--${name}`);
    return i === -1 ? def : Number(process.argv[i + 1]);
  };
  startRawgMock({ port: arg('port', 4000), host: '0.0.0.0', latencyMs: arg('latency', 0) })
    .then((m) => console.log(`[rawg-mock] listening, latency ${arg('latency', 0)} ms, ${m.url}`));
}

module.exports = { startRawgMock };
