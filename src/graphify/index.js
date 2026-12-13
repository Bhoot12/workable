'use strict';
// Graphify adapter — Agent Hub's only code-graph engine is Graphify-8 installed from the pinned graphifyy distribution.
//
//   Agent Hub (Node)  --official MCP SDK client, stdio-->  graphify-mcp (one persistent Python sidecar)
//   indexing          --argument-array subprocess------->  graphify extract . --code-only   (local AST, no API key)
//
// There is NO JavaScript parser or fallback graph here. Graphify-8 is installed into a dedicated Python venv
// from the pinned graphifyy[mcp] distribution. If unavailable, GraphifyUnavailableError is returned and Agent Hub keeps running.
//
// Storage: <project>/.agent/graphify8/graph.json  (GRAPHIFY_OUT=.agent/graphify8, set in the environment of both
// the sidecar and the extraction subprocess before Python imports graphify). The legacy JS graph in
// <project>/.agent/graph/ is never read, written or deleted.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const ENGINE = 'graphify-8';
const OUT_DIR = '.agent/graphify8';
const ROOT_DIR = path.join(__dirname, '..', '..');
const IS_WIN = process.platform === 'win32';
const CONNECT_TIMEOUT_MS = Number(process.env.GRAPHIFY_CONNECT_TIMEOUT_MS) || 45000;
const CALL_TIMEOUT_MS = Number(process.env.GRAPHIFY_CALL_TIMEOUT_MS) || 60000;
const INDEX_TIMEOUT_MS = Number(process.env.GRAPHIFY_INDEX_TIMEOUT_MS) || 10 * 60 * 1000;
// A connector (Claude/Gemini) gives up on a tool call long before INDEX_TIMEOUT_MS. Foreground work is therefore
// capped: slow work keeps running in the background (single-flight) and the caller gets a fast, clear answer.
const INDEX_WAIT_MS = Number(process.env.GRAPHIFY_INDEX_WAIT_MS) || 30000;      // wait for a first index this long
const REFRESH_WAIT_MS = Number(process.env.GRAPHIFY_REFRESH_WAIT_MS) || 15000;  // wait for a stale-graph refresh this long
const REQUEST_BUDGET_MS = Number(process.env.GRAPHIFY_REQUEST_BUDGET_MS) || 45000; // hard cap for one graph tool call
const IMPORT_CHECK_TIMEOUT_MS = Number(process.env.GRAPHIFY_IMPORT_CHECK_TIMEOUT_MS) || 90000; // cold venv import is slow on small hosts
const MIN_PY = [3, 11, 5];
const MAX_PY_EXCL = [3, 15, 0];

class GraphifyUnavailableError extends Error {
  constructor(message, cause) { super(message); this.name = 'GraphifyUnavailableError'; this.code = 'GRAPHIFY_UNAVAILABLE'; if (cause) this.cause = cause; }
}
class GraphifyDisabledError extends Error {
  constructor() { super('Graphify is disabled (setting graphify_enabled=false).'); this.name = 'GraphifyDisabledError'; this.code = 'GRAPHIFY_DISABLED'; }
}
class GraphifyError extends Error {
  constructor(message) { super(message); this.name = 'GraphifyError'; this.code = 'GRAPHIFY_ERROR'; }
}

// Not a failure: the work is still running. The caller should simply retry shortly.
class GraphifyBusyError extends GraphifyError {
  constructor(message) { super(message); this.name = 'GraphifyBusyError'; this.code = 'GRAPHIFY_BUSY'; }
}

// Wait for a promise at most `ms`. Never rejects (so an abandoned promise cannot become an unhandled rejection).
function settleWithin(p, ms) {
  return new Promise(resolve => {
    const t = setTimeout(() => resolve({ done: false }), ms);
    Promise.resolve(p).then(value => { clearTimeout(t); resolve({ done: true, value }); }, error => { clearTimeout(t); resolve({ done: true, error }); });
  });
}

function log(level, ...a) { (level === 'error' ? console.error : console.log)('[Graphify-8]', ...a); }

// ── enabled flag ──────────────────────────────────────────────────────────────
function isEnabled() {
  try { return String(require('../db/settings').get('graphify_enabled')).toLowerCase() !== 'false'; } catch { return true; }
}
function assertEnabled() { if (!isEnabled()) throw new GraphifyDisabledError(); }
function disabledResponse() { return { enabled: false, status: 'disabled', engine: ENGINE, message: 'Graphify is disabled (graphify_enabled=false). No indexing or graph queries are run; existing graph storage is untouched.' }; }

// ── project / paths ───────────────────────────────────────────────────────────
// The path ALWAYS comes from a registered project row — never from tool arguments.
function projectRoot(project) {
  if (!project || !project.path) throw new GraphifyError('Project not found');
  const root = path.resolve(project.path);
  let st; try { st = fs.statSync(root); } catch { throw new GraphifyError(`Project directory does not exist: ${root}`); }
  if (!st.isDirectory()) throw new GraphifyError(`Project path is not a directory: ${root}`);
  return root;
}
const outDir = root => path.join(root, '.agent', 'graphify8');
const graphFile = root => path.join(outDir(root), 'graph.json');
const graphDir = root => outDir(root); // kept for API familiarity
const dirtyMarker = root => path.join(outDir(root), 'index-dirty.marker');
function markerValue(root) { try { return fs.readFileSync(dirtyMarker(root), 'utf8'); } catch { return null; } }

// `.agent/.gitignore` and `.agent/.graphifyignore` = `*` keep generated data out of Git AND out of Graphify's
// file discovery (even when `--no-gitignore` is passed), so the legacy graph and backups under .agent/ are never indexed.
function ensureIgnore(root) {
  const dir = path.join(root, '.agent');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ['.gitignore', '.graphifyignore']) {
    const p = path.join(dir, name);
    let cur = null;
    try { cur = fs.readFileSync(p, 'utf8'); } catch {}
    if (cur === null) fs.writeFileSync(p, '*\n');
    else if (!cur.split(/\r?\n/).some(l => l.trim() === '*')) fs.appendFileSync(p, (cur.endsWith('\n') || !cur ? '' : '\n') + '*\n');
  }
}

// ── Python discovery ──────────────────────────────────────────────────────────
function run(cmd, args, opts = {}) {
  return new Promise(resolve => {
    execFile(cmd, args, { timeout: 20000, windowsHide: true, maxBuffer: 1 << 20, ...opts }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
  });
}
const cmpVer = (a, b) => { for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0); } return 0; };

function pythonCandidates() {
  const c = [];
  if (process.env.GRAPHIFY_PYTHON) c.push({ cmd: process.env.GRAPHIFY_PYTHON, pre: [] });
  const venv = process.env.GRAPHIFY_VENV ? path.resolve(ROOT_DIR, process.env.GRAPHIFY_VENV) : path.join(ROOT_DIR, '.venv-graphify');
  c.push({ cmd: path.join(venv, IS_WIN ? 'Scripts' : 'bin', IS_WIN ? 'python.exe' : 'python'), pre: [] });
  if (IS_WIN) c.push({ cmd: 'py', pre: ['-3.13'] }, { cmd: 'py', pre: ['-3.12'] }, { cmd: 'py', pre: ['-3.11'] }, { cmd: 'py', pre: ['-3.14'] }, { cmd: 'py', pre: ['-3'] });
  for (const v of ['3.14', '3.13', '3.12', '3.11']) c.push({ cmd: `python${v}`, pre: [] });
  c.push({ cmd: 'python3', pre: [] }, { cmd: 'python', pre: [] });
  return c;
}

let _pyPromise = null;
function findPython() {
  if (_pyPromise) return _pyPromise;
  _pyPromise = (async () => {
    const problems = [];
    for (const cand of pythonCandidates()) {
      if (path.isAbsolute(cand.cmd) && !fs.existsSync(cand.cmd)) continue;
      const probe = 'import sys;print("%d.%d.%d"%sys.version_info[:3])';
      const r = await run(cand.cmd, [...cand.pre, '-c', probe]);
      if (r.err) continue;
      const v = r.stdout.trim().split('.').map(Number);
      if (cmpVer(v, MIN_PY) < 0 || cmpVer(v, MAX_PY_EXCL) >= 0) { problems.push(`${cand.cmd} is ${v.join('.')} (need >=3.11.5,<3.15)`); continue; }
      // Verify the real Graphify-8 + MCP + tree-sitter runtime imports (installed package in the selected interpreter).
      const chk = await run(cand.cmd, [...cand.pre, '-c', 'import graphify.serve, mcp, networkx, tree_sitter, rapidfuzz'], { env: pyEnv(), timeout: IMPORT_CHECK_TIMEOUT_MS });
      if (chk.err) {
        const why = chk.err.killed ? `dependency import check timed out after ${IMPORT_CHECK_TIMEOUT_MS / 1000}s (host too slow or out of memory)` : `lacks Graphify-8 dependencies: ${(chk.stderr.trim().split('\n').pop() || chk.err.message).slice(0, 200)}`;
        problems.push(`${cand.cmd} ${v.join('.')} ${why}`); continue;
      }
      return { ...cand, version: v.join('.') };
    }
    throw new GraphifyUnavailableError(
      'Graphify-8 runtime unavailable: no suitable Python found. ' +
      (problems.length ? problems.join('; ') + '. ' : 'Python 3.11.5–3.14 was not found. ') +
      'Run `npm run setup:graphify` (creates .venv-graphify and installs pinned graphifyy[mcp]), or set GRAPHIFY_PYTHON.');
  })();
  _pyPromise.catch(() => { _pyPromise = null; }); // allow re-detection after the user fixes the install
  return _pyPromise;
}

// Whitelisted environment: nothing from Agent Hub's own env (admin password, tokens, API keys) reaches Python.
const ENV_KEEP = ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'LOCALAPPDATA', 'APPDATA', 'COMSPEC', 'PATHEXT'];
function pyEnv() {
  const env = {};
  for (const k of ENV_KEEP) if (process.env[k] !== undefined) env[k] = process.env[k];
  env.GRAPHIFY_OUT = OUT_DIR;            // MUST be set before Python imports graphify
  env.PYTHONUNBUFFERED = '1';
  env.PYTHONIOENCODING = 'utf-8';
  env.PYTHONUTF8 = '1';
  // No vendor path is assumed: this repository ships no vendor/graphify8 directory. The selected
  // interpreter must have graphifyy[mcp] installed (scripts/setup-graphify.js does this).
  env.PYTHONDONTWRITEBYTECODE = '1';
  return env;
}

// Prefer the real console entry points on POSIX; on Windows invoke Python `-m` directly to skip `.exe` shim trees.
function entry(py, script, moduleArgs) {
  const dir = path.dirname(py.cmd);
  if (!IS_WIN && path.isAbsolute(py.cmd)) {
    const exe = path.join(dir, script);
    if (fs.existsSync(exe)) return { cmd: exe, args: [] };
  }
  return { cmd: py.cmd, args: [...py.pre, ...moduleArgs] };
}

// ── MCP client (one persistent sidecar) ───────────────────────────────────────
let _client = null;
let _transport = null;
let _starting = null;
let _closing = false;
const _startTimes = [];
let _failUntil = 0;
let _stderrTail = '';

function loadSdk() {
  try {
    return {
      Client: require('@modelcontextprotocol/sdk/client/index.js').Client,
      StdioClientTransport: require('@modelcontextprotocol/sdk/client/stdio.js').StdioClientTransport,
    };
  } catch (e) {
    throw new GraphifyUnavailableError('Graphify-8 unavailable: Node package @modelcontextprotocol/sdk is not installed (run `npm install`).', e);
  }
}

async function startClient() {
  const now = Date.now();
  if (now < _failUntil) throw new GraphifyUnavailableError('Graphify-8 sidecar is crash-looping; retrying shortly. Last stderr: ' + _stderrTail.slice(-300));
  while (_startTimes.length && now - _startTimes[0] > 60000) _startTimes.shift();
  if (_startTimes.length >= 4) { _failUntil = now + 30000; throw new GraphifyUnavailableError('Graphify-8 sidecar failed to stay up (4 starts in 60s). Last stderr: ' + _stderrTail.slice(-300)); }
  _startTimes.push(now);

  const { Client, StdioClientTransport } = loadSdk();
  const py = await findPython();
  const e = entry(py, 'graphify-mcp', ['-m', 'graphify.serve']);
  // The sidecar runs in a neutral directory with no default graph: pure multi-project mode, every call carries project_path.
  const cwd = process.env.AGENT_DATA_DIR || require('os').tmpdir();
  const transport = new StdioClientTransport({ command: e.cmd, args: e.args, env: pyEnv(), cwd, stderr: 'pipe' });
  if (transport.stderr) {
    transport.stderr.on('data', d => { const s = String(d); _stderrTail = (_stderrTail + s).slice(-4000); for (const l of s.split(/\r?\n/)) if (l.trim()) log('info', 'py:', l); });
  }
  const client = new Client({ name: 'agent-hub', version: '1.0.0' }, { capabilities: {} });
  transport.onclose = () => {
    if (_transport === transport) { _client = null; _transport = null; if (!_closing) log('error', 'sidecar exited; it will be restarted on the next request'); }
  };
  transport.onerror = err => log('error', 'transport error:', err && err.message);
  try {
    await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
  } catch (err) {
    try { await transport.close(); } catch {}
    throw new GraphifyUnavailableError(`Graphify-8 sidecar failed to start: ${err.message}. ${_stderrTail.slice(-300)}`, err);
  }
  _client = client; _transport = transport;
  log('info', `sidecar connected (python ${py.version}, ${path.basename(e.cmd)})`);
  return client;
}

// Drop the current sidecar (and kill its Python process) only if it is still `expectedClient` (race-safe).
async function recycleSidecar(reason, expectedClient) {
  if (expectedClient !== undefined && _client !== expectedClient) return;
  const t = _transport; _client = null; _transport = null;
  log('error', 'recycling sidecar:', reason);
  try { if (t) await t.close(); } catch {}
}

function getClient() {
  if (_client) return Promise.resolve(_client);
  if (!_starting) _starting = startClient().finally(() => { _starting = null; });
  return _starting;
}

function toolText(res) {
  const t = (res.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
  if (res.isError) throw new GraphifyError(t || 'Graphify-8 tool error');
  return t;
}

// Raw call into the Graphify-8 MCP server. projectPath is trusted (comes from a registered project).
async function callRaw(root, tool, args = {}, { timeout = CALL_TIMEOUT_MS } = {}) {
  const clean = { ...args }; delete clean.project_path;           // a client can never choose the filesystem path
  for (let attempt = 0; ; attempt++) {
    const client = await getClient();
    try {
      return toolText(await client.callTool({ name: tool, arguments: { ...clean, project_path: root } }, undefined, { timeout }));
    } catch (err) {
      const timedOut = err && (err.code === -32001 || /request timed out|timed out/i.test(err.message || ''));
      if (timedOut) {
        // A hung sidecar would otherwise stay wedged and time out every later call too.
        await recycleSidecar(`${tool} timed out after ${Math.round(timeout / 1000)}s`, client);
        throw new GraphifyBusyError(`Graphify-8 ${tool} timed out after ${Math.round(timeout / 1000)}s; the sidecar was restarted. Retry in a moment.`);
      }
      const closed = err && (err.code === -32000 || /closed|EPIPE|not connected/i.test(err.message || ''));
      if (closed && attempt === 0) { await recycleSidecar('connection lost', client); continue; } // all graph tools are read-only → safe retry
      if (err instanceof GraphifyError || err instanceof GraphifyUnavailableError) throw err;
      throw new GraphifyError(`Graphify-8 ${tool} failed: ${err.message}`);
    }
  }
}

// ── indexing (graphify extract . --code-only) ─────────────────────────────────
const _state = new Map(); // root -> { dirty, indexing, lastIndexedAt, lastDurationMs, lastError }
const st = root => { let s = _state.get(root); if (!s) { s = { dirty: fs.existsSync(dirtyMarker(root)), indexing: null, lastIndexedAt: null, lastDurationMs: null, lastError: null }; _state.set(root, s); } return s; };

const _children = new Set(); // running extraction processes (killed on exit so none is orphaned)
function killTree(child) {
  if (!child) return;
  try {
    if (IS_WIN) {
      if (child.pid) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
      try { child.kill(); } catch {}
    } else if (child.pid) {
      process.kill(-child.pid, 'SIGKILL');
    } else {
      child.kill('SIGKILL');
    }
  } catch {
    try { child.kill('SIGKILL'); } catch {}
  }
}

function extractOnce(py, root, { force }) {
  return new Promise((resolve, reject) => {
    const e = entry(py, 'graphify', ['-m', 'graphify']);
    const args = [...e.args, 'extract', '.', '--code-only', '--no-gitignore', '--exclude', '.agent', ...(force ? ['--force'] : [])];
    // argument array, shell:false — nothing from the user is interpolated into a command line
    const child = spawn(e.cmd, args, { cwd: root, env: pyEnv(), shell: false, windowsHide: true, detached: !IS_WIN, stdio: ['ignore', 'pipe', 'pipe'] }); // own process group → whole tree can be killed
    _children.add(child);
    let timedOut = false;
    let out = '', err = '';
    const cap = (s, d) => (s + d).slice(-8000);
    child.stdout.on('data', d => { out = cap(out, d); });
    child.stderr.on('data', d => { err = cap(err, d); });
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, INDEX_TIMEOUT_MS);
    child.on('error', ex => { clearTimeout(timer); _children.delete(child); reject(new GraphifyUnavailableError('Could not launch Graphify-8 extractor: ' + ex.message, ex)); });
    child.on('close', (code, sig) => {
      clearTimeout(timer); _children.delete(child);
      if (timedOut) reject(new GraphifyError(`graphify extract timed out after ${Math.round(INDEX_TIMEOUT_MS / 1000)}s and was killed (project too large for this host, or the host is out of memory)`));
      else if (code === 0) resolve({ stdout: out, stderr: err });
      else reject(new GraphifyError(`graphify extract failed (${sig ? 'signal ' + sig : 'exit ' + code}): ${(err || out).trim().slice(-800)}`));
    });
  });
}

function hasGraph(root) { try { return fs.statSync(graphFile(root)).isFile(); } catch { return false; } }

// Single-flight per project. Incremental by default (Graphify-8's own cache / manifest); force=true re-scans everything.
function indexProject(project, { force = false } = {}) {
  assertEnabled();
  const root = projectRoot(project);
  const s = st(root);
  if (s.indexing) return s.indexing;
  s.indexing = (async () => {
    const t0 = Date.now(); s.startedAt = t0;
    try {
      const py = await findPython();
      ensureIgnore(root);
      fs.mkdirSync(outDir(root), { recursive: true });
      const markerAtStart = markerValue(root);
      const r = await extractOnce(py, root, { force });
      // Persist invalidation across process restarts. Remove only the exact marker generation
      // observed before indexing; a concurrent import/write creates a new token and stays dirty.
      const markerAfter = markerValue(root);
      if (markerAfter === markerAtStart && markerAfter !== null) { try { fs.unlinkSync(dirtyMarker(root)); } catch {} }
      s.dirty = markerAfter !== null && markerAfter !== markerAtStart;
      s.lastIndexedAt = Date.now(); s.lastDurationMs = Date.now() - t0; s.lastError = null;
      return { status: 'indexed', engine: ENGINE, durationMs: s.lastDurationMs, force, stale: s.dirty, output: r.stdout.trim().split('\n').slice(-8).join('\n') };
    } catch (err) {
      s.dirty = true; s.lastError = err.message;
      throw err;
    } finally { s.indexing = null; s.startedAt = null; }
  })();
  return s.indexing;
}

// Mark a project's graph stale (called after any workspace file write). Lazy: the refresh happens on the next graph use.
function invalidateIndex(projectPath) {
  if (!projectPath) return;
  try {
    const root = path.resolve(projectPath), s = st(root); s.dirty = true;
    const dir = outDir(root); fs.mkdirSync(dir, { recursive: true });
    const marker = dirtyMarker(root), temp = marker + '.' + process.pid + '.' + crypto.randomBytes(5).toString('hex') + '.tmp';
    fs.writeFileSync(temp, crypto.randomBytes(16).toString('hex'), { flag: 'wx', mode: 0o600 });
    try { fs.renameSync(temp, marker); } finally { try { fs.rmSync(temp, { force: true }); } catch {} }
  } catch (err) { try { st(path.resolve(projectPath)).lastError = `Could not persist Graphify invalidation: ${err.message}`; } catch {} }
}

// Make sure a usable, reasonably fresh graph exists before a query. Lazy indexing, never at startup.
async function ensureReady(project) {
  assertEnabled();
  const root = projectRoot(project);
  const s = st(root);
  if (!hasGraph(root)) {
    const r = await settleWithin(indexProject(project), INDEX_WAIT_MS);
    if (!r.done) throw new GraphifyBusyError(`Graphify is building the first index for this project in the background (running ${Math.round((Date.now() - (s.startedAt || Date.now())) / 1000)}s so far). This is not an error: retry in about 30-60 seconds.`);
    if (r.error) throw r.error;
    return { root, warning: null };
  }
  if (s.dirty) {
    const r = await settleWithin(indexProject(project), REFRESH_WAIT_MS);
    if (!r.done) return { root, warning: 'graph is refreshing in the background; results may be slightly stale' };
    if (r.error) {
      if (r.error instanceof GraphifyUnavailableError) throw r.error;
      log('error', 'refresh failed, serving previous graph:', r.error.message);
      return { root, warning: `graph may be stale (refresh failed: ${r.error.message.slice(0, 160)})` };
    }
  }
  return { root, warning: null };
}

async function call(project, tool, args, opts) {
  const work = (async () => {
    const { root, warning } = await ensureReady(project);
    const text = await callRaw(root, tool, args, opts);
    return warning ? `${text}\n\n[note: ${warning}]` : text;
  })();
  // Whatever is slow (sidecar start, indexing, a big query) keeps going in the background; the caller is never left hanging.
  const r = await settleWithin(work, REQUEST_BUDGET_MS);
  if (!r.done) throw new GraphifyBusyError(`Graphify is still working on '${tool}' (over ${Math.round(REQUEST_BUDGET_MS / 1000)}s). Retry in about 30 seconds.`);
  if (r.error) throw r.error;
  return r.value;
}

// ── statistics / status ───────────────────────────────────────────────────────
function parseStats(text) {
  const num = k => { const m = new RegExp(`^${k}:\\s*(\\d+)`, 'm').exec(text); return m ? Number(m[1]) : null; };
  return { nodes: num('Nodes'), edges: num('Edges'), communities: num('Communities'), extractedPct: num('EXTRACTED'), inferredPct: num('INFERRED'), ambiguousPct: num('AMBIGUOUS') };
}

// Cheap status for the dashboard. Never triggers indexing.
async function status(project) {
  if (!isEnabled()) return disabledResponse();
  const root = projectRoot(project);
  const s = st(root);
  const base = { enabled: true, engine: ENGINE, storage: path.join(root, OUT_DIR), indexing: !!s.indexing, indexingForMs: s.indexing && s.startedAt ? Date.now() - s.startedAt : null, dirty: s.dirty, lastIndexedAt: s.lastIndexedAt, lastDurationMs: s.lastDurationMs, lastError: s.lastError, legacyGraphPreserved: fs.existsSync(path.join(root, '.agent', 'graph')) };
  if (!hasGraph(root)) return { ...base, indexed: false, available: true };
  try {
    const stats = await callRaw(root, 'graph_stats', {});
    return { ...base, indexed: true, available: true, graphUpdatedAt: fs.statSync(graphFile(root)).mtimeMs, stats: parseStats(stats), statsText: stats.trim() };
  } catch (err) {
    if (err instanceof GraphifyBusyError) return { ...base, indexed: true, available: true, busy: true, message: err.message };
    return { ...base, indexed: true, available: false, error: err.message };
  }
}

// Short text report for prompts / supervisor (no indexing; null if disabled, unindexed or unavailable).
async function report(project, maxChars = 1500) {
  if (!isEnabled()) return null;
  try {
    const root = projectRoot(project);
    if (!hasGraph(root)) return null;
    const stats = await callRaw(root, 'graph_stats', {});
    const hubs = await callRaw(root, 'god_nodes', { top_n: 10 });
    return `Graph (Graphify-8):\n${stats.trim()}\n${hubs.trim()}`.slice(0, maxChars);
  } catch (err) {
    log('error', 'report unavailable:', err.message);
    return null;
  }
}

// ── Agent Hub operations (each ends in a real Graphify-8 MCP tool) ────────────
const clamp = (n, lo, hi, d) => { n = Number(n); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.floor(n))) : d; };

const ops = {
  query: (p, a) => call(p, 'query_graph', { question: String(a.question), mode: a.mode, depth: a.depth, token_budget: a.token_budget, context_filter: a.context_filter, demote_docs: a.demote_docs, seeds: a.seeds }),
  affected: (p, a) => call(p, 'affected', { target: String(a.target), depth: a.depth, relations: a.relations }),
  node: (p, a) => call(p, 'get_node', { label: a.label, node_id: a.node_id }),
  section: (p, a) => call(p, 'get_section', { label: a.label, node_id: a.node_id, max_chars: a.max_chars }),
  neighbors: (p, a) => call(p, 'get_neighbors', { label: a.label, node_id: a.node_id, relation_filter: a.relation_filter, token_budget: a.token_budget }),
  community: (p, a) => call(p, 'get_community', { community_id: a.community_id, token_budget: a.token_budget }),
  hubs: (p, a) => call(p, 'god_nodes', { top_n: a.top_n, exclude_hubs_percentile: a.exclude_hubs_percentile }),
  stats: (p) => call(p, 'graph_stats', {}),
  path: (p, a) => call(p, 'shortest_path', { source: String(a.source), target: String(a.target), max_hops: a.max_hops, undirected: a.undirected }),
};
for (const [k, f] of Object.entries(ops)) ops[k] = (p, a = {}) => { assertEnabled(); return f(p, stripUndef(a)); };
function stripUndef(o) { const r = {}; for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null) r[k] = v; return r; }

// Legacy Agent Hub tools, mapped onto Graphify-8.
async function legacyIndex(project, { force = false } = {}) {
  const w = await settleWithin(indexProject(project, { force }), INDEX_WAIT_MS);
  if (!w.done) {
    return { status: 'indexing', engine: ENGINE, force, indexed: false, message: 'Indexing is still running in the background (one run per project). This is not an error: call graphify_index again, or check graphify_memory_status, in about 30-60 seconds.' };
  }
  if (w.error) throw w.error;
  let stats = null, statsText = null, statsError = null;
  try { statsText = (await callRaw(projectRoot(project), 'graph_stats', {})).trim(); stats = parseStats(statsText); }
  catch (err) { statsError = err.message; }
  return { ...w.value, indexed: true, stats, statsText, ...(statsError ? { statsError } : {}) };
}
async function legacyQuery(project, query, limit) {
  assertEnabled();
  return ops.query(project, { question: query, token_budget: clamp((Number(limit) || 8) * 250, 500, 8000, 2000) });
}
async function legacyNeighbors(project, file, depth) {
  assertEnabled();
  const d = clamp(depth, 1, 6, 1);
  if (d <= 1) return ops.neighbors(project, { label: file });
  return ops.query(project, { question: String(file), seeds: [String(file)], depth: d, mode: 'bfs', token_budget: 3000 });
}
// graphify_context: bounded query seeded on the requested files, plus reverse-dependency impact; without files → graph overview.
async function legacyContext(project, files) {
  assertEnabled();
  const list = (Array.isArray(files) ? files : []).filter(f => typeof f === 'string' && f.trim()).slice(0, 8);
  if (!list.length) {
    const [stats, hubs] = await Promise.all([ops.stats(project), ops.hubs(project, { top_n: 15 })]);
    return `${stats.trim()}\n${hubs.trim()}`.slice(0, 2200);
  }
  const per = Math.max(400, Math.floor(1800 / list.length));
  const parts = [];
  for (const f of list) {
    parts.push(`## ${f}\n` + (await ops.query(project, { question: f, seeds: [f], depth: 2, token_budget: per }).catch(e => `(unavailable: ${e.message})`)));
    parts.push((await ops.affected(project, { target: f, depth: 2 }).catch(() => '')).slice(0, 600));
  }
  return parts.filter(Boolean).join('\n\n').slice(0, 4500);
}

// File/symbol lookup for search_files, answered by Graphify-8's query_graph (NODE lines carry src= and loc=).
async function searchSymbols(project, query, { ext, maxResults = 30 } = {}) {
  assertEnabled();
  const text = await ops.query(project, { question: String(query), token_budget: 4000, depth: 1 });
  const out = [], seen = new Set();
  for (const m of text.matchAll(/^NODE (.+?) \[src=(\S*) loc=(\S*)/gm)) {
    const [, label, src, loc] = m;
    if (!src) continue;
    if (ext && !src.endsWith(ext)) continue;
    const key = src + '|' + label; if (seen.has(key)) continue; seen.add(key);
    const line = Number((/(\d+)/.exec(loc) || [])[1]) || undefined;
    out.push(label === path.basename(src) ? { path: src, type: 'filename' } : { path: src, type: 'symbol', symbol: label, line });
    if (out.length >= maxResults) break;
  }
  return out;
}

// ── lifecycle ─────────────────────────────────────────────────────────────────
async function shutdown() {
  _closing = true;
  const c = _client, t = _transport; _client = null; _transport = null;
  try { if (c) await c.close(); else if (t) await t.close(); } catch {}
  _closing = false;
}
// Best effort: never leave an orphaned Python process behind.
process.once('exit', () => {
  try { _transport && _transport._process && _transport._process.kill(); } catch {}
  for (const c of _children) killTree(c);
});

// Start the Python sidecar shortly after boot so the first real request does not pay for interpreter probing,
// the dependency import check and the sidecar handshake (can be tens of seconds on a small host). This only
// starts the query server; it never indexes. Disable with GRAPHIFY_PREWARM=false.
// Note: NOT scheduled at module import time; called from src/index.js on server startup.
async function warmup() {
  if (!isEnabled()) return;
  try { await getClient(); log('info', 'warm-up complete'); }
  catch (err) { log('error', 'warm-up skipped:', err.message); }
}

module.exports = {
  ENGINE, OUT_DIR, GraphifyUnavailableError, GraphifyDisabledError, GraphifyError, GraphifyBusyError, warmup,
  isEnabled, disabledResponse, isDirty: p => { try { return !!st(path.resolve(p)).dirty; } catch { return false; } }, status, report, indexProject, invalidateIndex, ensureReady, graphFile, graphDir, hasGraph,
  ops, legacyIndex, legacyQuery, legacyNeighbors, legacyContext, searchSymbols, shutdown,
  _internal: { findPython, callRaw, pyEnv, getClient, state: _state, settleWithin, recycleSidecar, killTree },
};
