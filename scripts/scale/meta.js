// Metadata saved with every scale result: the exact command, the commit and
// any uncommitted tracked files, the date, Node, the machine, and the host's
// load average when it started (how busy the laptop already was).
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');

const root = path.resolve(__dirname, '..', '..');
const sh = (cmd) => execSync(cmd, { cwd: root, encoding: 'utf8' }).trim();

function runMeta(extra = {}) {
  const cpu = os.cpus();
  return {
    command: `node ${path.relative(root, process.argv[1])} ${process.argv.slice(2).join(' ')}`.trim(),
    commit: sh('git rev-parse HEAD'),
    dirty: sh('git status --porcelain --untracked-files=no').split('\n').filter(Boolean).map((l) => l.slice(3)),
    date: new Date().toISOString(),
    node: process.version,
    machine: `${cpu[0].model}, ${cpu.length} cores, ${Math.round(os.totalmem() / 2 ** 30)} GB RAM, ${os.type()} ${os.release()} ${os.arch()}`,
    host_loadavg_1_5_15: os.loadavg().map((x) => Math.round(x * 100) / 100),
    ...extra
  };
}

module.exports = { runMeta, root };
