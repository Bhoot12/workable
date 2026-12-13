#!/usr/bin/env node
'use strict';
// Creates .venv-graphify with Python 3.11.5-3.14 and installs pinned Graphify-8 (graphifyy + MCP extra).
// Usage: npm run setup:graphify     (override interpreter with GRAPHIFY_PYTHON=/path/to/python)
const { spawnSync } = require('child_process');
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');
const venv = process.env.GRAPHIFY_VENV ? path.resolve(root, process.env.GRAPHIFY_VENV) : path.join(root, '.venv-graphify');
const win = process.platform === 'win32';
const run = (cmd, args, o = {}) => spawnSync(cmd, args, { stdio: 'inherit', cwd: root, ...o });

const cands = [process.env.GRAPHIFY_PYTHON && [process.env.GRAPHIFY_PYTHON, []], ...(win ? [['py', ['-3.13']], ['py', ['-3.12']], ['py', ['-3.11']], ['py', ['-3.14']], ['py', ['-3']]] : []), ...['3.14', '3.13', '3.12', '3.11'].map(v => [`python${v}`, []]), ['python3', []], ['python', []]].filter(Boolean);
let base = null;
for (const [cmd, pre] of cands) {
  const r = spawnSync(cmd, [...pre, '-c', 'import sys;v=sys.version_info[:3];print(int((3,11,5)<=v<(3,15,0)))'], { encoding: 'utf8' });
  if (r.status === 0 && r.stdout.trim() === '1') { base = [cmd, pre]; break; }
}
if (!base) { console.error('No Python >=3.11.5,<3.15 found. Install one (or set GRAPHIFY_PYTHON) and re-run.'); process.exit(1); }
if (!fs.existsSync(venv)) { if (run(base[0], [...base[1], '-m', 'venv', venv]).status !== 0) process.exit(1); }
const py = path.join(venv, win ? 'Scripts' : 'bin', win ? 'python.exe' : 'python');
const steps = [
  ['-m', 'pip', 'install', '--disable-pip-version-check', '-r', 'requirements-graphify.txt'],
  ['-c', 'import graphify, graphify.serve, mcp, networkx, tree_sitter; print("Graphify-8 OK:", getattr(graphify, "__version__", "installed"))'],
];
for (const a of steps) if (run(py, a).status !== 0) process.exit(1);
console.log('\nGraphify-8 runtime ready:', py);
