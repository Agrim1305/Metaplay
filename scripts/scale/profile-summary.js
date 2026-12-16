// Summarises a V8 CPU profile (node --cpu-prof) for E2: the share of busy
// CPU samples by self time, per group (npm package, Node core module, app
// file, V8 builtins, GC, unattributed native code), the top functions, and
// the inclusive share of a few named functions (every sample with that
// function anywhere on the stack). Idle samples are left out, so shares are
// of busy CPU time. Inclusive shares miss work after an await whose stack no
// longer contains the function, so they are a lower bound. The same holds
// for inclusive shares per group (samples with that group anywhere on the
// stack). Native socket writes (writev, writeUtf8String, writeBuffer) are
// attributed to HTTP responses, logging to stdout, or the Postgres socket by
// the first matching frame above them.
// Reads plain or gzipped profiles.
// Run: node scripts/scale/profile-summary.js a.cpuprofile[.gz] [b ...]
const fs = require('fs');
const zlib = require('zlib');

const INCLUSIVE = ['verifyAuthenticationResponse', 'generateAuthenticationOptions', 'session', 'logger', 'audit', 'jsonParser'];

function groupOf(url, fn) {
  if (fn === '(garbage collector)') return 'V8 garbage collector';
  if (fn === '(program)') return 'native, unattributed';
  if (!url) return 'V8 builtins';
  const pkg = url.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/);
  if (pkg) return pkg[1];
  const core = url.match(/^node:(?:internal\/)?([^/]+)/);
  if (core) return `node:${core[1].replace(/\.js$/, '')}`;
  return `app: ${url.replace(/^file:\/\/\/app\//, '')}`;
}

function summarise(file) {
  const raw = fs.readFileSync(file);
  const p = JSON.parse((file.endsWith('.gz') ? zlib.gunzipSync(raw) : raw).toString('utf8'));
  const byId = new Map(p.nodes.map((n) => [n.id, n]));
  const parent = new Map();
  for (const n of p.nodes) for (const c of n.children || []) parent.set(c, n.id);
  const counts = new Map();
  for (const s of p.samples) counts.set(s, (counts.get(s) || 0) + 1);
  let busy = 0;
  let idle = 0;
  const groups = {};
  const fns = {};
  const incl = Object.fromEntries(INCLUSIVE.map((n) => [n, 0]));
  const inclGroups = {};
  const writes = {};
  for (const [id, c] of counts) {
    const { functionName, url, lineNumber } = byId.get(id).callFrame;
    if (functionName === '(idle)') { idle += c; continue; }
    busy += c;
    const g = groupOf(url, functionName);
    groups[g] = (groups[g] || 0) + c;
    const where = url ? `${url.replace(/^.*node_modules\//, '').replace(/^file:\/\/\/app\//, '')}:${lineNumber + 1}` : '';
    const key = `${functionName || '(anonymous)'} ${where}`.trim();
    fns[key] = (fns[key] || 0) + c;
    const seen = new Set();
    const groupsOnStack = new Set([g]);
    let writeTo = ['writev', 'writeUtf8String', 'writeBuffer'].includes(functionName) ? 'other' : null;
    for (let cur = id; cur !== undefined; cur = parent.get(cur)) {
      const frame = byId.get(cur).callFrame;
      const f = frame.functionName;
      if (Object.hasOwn(incl, f) && !seen.has(f)) { incl[f] += c; seen.add(f); }
      if (frame.url) groupsOnStack.add(groupOf(frame.url, f));
      if (writeTo === 'other') {
        if (/_http_outgoing|_http_server/.test(frame.url)) writeTo = 'HTTP responses';
        else if (/internal\/console|node_modules\/morgan/.test(frame.url)) writeTo = 'logging to stdout';
        else if (/node_modules\/pg(-protocol|-pool)?\//.test(frame.url)) writeTo = 'Postgres socket';
      }
    }
    for (const x of groupsOnStack) inclGroups[x] = (inclGroups[x] || 0) + c;
    if (writeTo) writes[writeTo] = (writes[writeTo] || 0) + c;
  }
  const pct = (x) => Math.round((1000 * x) / busy) / 10;
  const sorted = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => [k, pct(v)]);
  return {
    file,
    duration_s: Math.round((p.endTime - p.startTime) / 1e5) / 10,
    samples: p.samples.length,
    busy_share_of_samples: Math.round((1000 * busy) / (busy + idle)) / 10,
    groups: Object.fromEntries(sorted(groups, 40)),
    top_functions: Object.fromEntries(sorted(fns, 20)),
    inclusive: Object.fromEntries(Object.entries(incl).map(([k, v]) => [k, pct(v)])),
    inclusive_groups: Object.fromEntries(sorted(inclGroups, 25)),
    native_writes: Object.fromEntries(sorted(writes, 5))
  };
}

if (require.main === module) {
  const out = process.argv.slice(2).map((f) => ({ ...summarise(f), file: require('path').basename(f) }));
  console.log(JSON.stringify(out, null, 2));
}
module.exports = { summarise };
