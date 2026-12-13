'use strict';
// Persistent, hash-verified implementation memory on top of Graphify-8.
//
//  * Worker-supplied summaries only (save tool, checkpoints, handoffs). NO LLM is ever called here; a file without a
//    summary is reported as "missing", never invented.
//  * Every summary is bound to the full SHA-256 of the file bytes it describes. A summary is only returned as
//    "verified" if the file on disk still hashes to that value; otherwise it is "stale" (kept as history, labelled).
//  * Structural metadata (symbols / dependencies) comes from Graphify-8's own graph.json output (read-only).
//  * State lives in SQLite (additive migration v7) so it survives Agent Hub, sidecar and deployment restarts.
//    A versioned JSON export of each handoff is also written atomically to <project>/.agent/graphify8/agent-hub/.
//
// Hash note: Graphify-8's file_hash() is an extraction-cache key (SHA-256 of content PLUS the relative path, markdown
// frontmatter excluded) and cannot be recomputed from a path alone, so memory uses plain SHA-256 of the raw bytes.
// Graphify's own cache is untouched; the two do not conflict.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { row, rows, run, tx } = require('../db/index');
const graphify = require('./index');

const SCHEMA_VERSION = 1;
const uuid = () => crypto.randomUUID();
const estTokens = s => Math.ceil(String(s == null ? '' : s).length / 4); // ESTIMATE, not Claude billing
const j = v => JSON.stringify(v);
const parse = (s, d) => { try { return JSON.parse(s); } catch { return d; } };

// ── configuration ─────────────────────────────────────────────────────────────
function intSetting(key, env, def, lo, hi) {
  let v = Number(process.env[env]);
  if (!Number.isFinite(v) || v <= 0) { try { v = Number(require('../db/settings').get(key)); } catch { v = NaN; } }
  if (!Number.isFinite(v) || v <= 0) v = def;
  return Math.min(hi, Math.max(lo, Math.floor(v)));
}
const contextTokens = () => intSetting('graphify_context_tokens', 'GRAPHIFY_CONTEXT_TOKENS', 2500, 300, 20000);
const resumeMaxFiles = () => intSetting('graphify_resume_max_files', 'GRAPHIFY_RESUME_MAX_FILES', 25, 3, 200);

// ── validation helpers ────────────────────────────────────────────────────────
function str(v, name, max, { required = false } = {}) {
  if (v === undefined || v === null || v === '') { if (required) throw new Error(`Missing required argument: ${name}`); return ''; }
  if (typeof v !== 'string') throw new Error(`${name} must be a string`);
  if (required && !v.trim()) throw new Error(`Missing required argument: ${name}`);
  return v.trim().slice(0, max);
}
function list(v, name, maxItems, maxLen) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Error(`${name} must be an array`);
  return v.slice(0, maxItems).map(x => {
    if (typeof x !== 'string') throw new Error(`${name} must contain only strings`);
    return x.trim().slice(0, maxLen);
  }).filter(Boolean);
}
function symList(v) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Error('symbols must be an array');
  return v.slice(0, 40).map(x => {
    if (typeof x === 'string') return { name: x.trim().slice(0, 120), purpose: '' };
    if (!x || typeof x.name !== 'string') throw new Error('each symbol needs a string "name"');
    return { name: x.name.trim().slice(0, 120), purpose: String(x.purpose || '').trim().slice(0, 300) };
  }).filter(s => s.name);
}

// ── paths & hashing (project-relative only; never an arbitrary filesystem path) ──
function projectRoot(project) { return path.resolve(project.path); }
function safePath(project, filePath) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) throw new Error('file_path must be a non-empty project-relative path');
  if (path.isAbsolute(filePath) || /^[a-zA-Z]:[\\/]/.test(filePath)) throw new Error('file_path must be relative to the project root');
  const abs = require('../project/workspace').resolveSafe(project.path, filePath); // traversal + symlink guard
  const rel = path.relative(projectRoot(project), abs).split(path.sep).join('/');
  if (!rel || rel.startsWith('..')) throw new Error('file_path must point to a file inside the project');
  if (rel === '.agent' || rel.startsWith('.agent/')) throw new Error('Agent Hub internal storage (.agent/) cannot have implementation memory');
  return { rel, abs };
}
const MAX_HASH_CACHE = 5000;
const hashCache = new Map(); // abs -> {size, mtimeMs, hash}   (bulk status only; resume/save always re-hash)
function sha256(abs, { cached = false } = {}) {
  let st; try { st = fs.statSync(abs); } catch { return null; }
  if (!st.isFile()) return null;
  if (cached) { const c = hashCache.get(abs); if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) return c.hash; }
  const h = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
  if (cached) {
    if (!hashCache.has(abs) && hashCache.size >= MAX_HASH_CACHE) hashCache.delete(hashCache.keys().next().value);
    hashCache.set(abs, { size: st.size, mtimeMs: st.mtimeMs, hash: h });
  }
  return h;
}

// ── Graphify-8 graph.json (read-only view of the engine's own output) ─────────
const NON_DEP_RELATIONS = new Set(['contains', 'defines', 'method', 'member_of', 'has_method', 'has_member']);
const MAX_GRAPH_CACHE = 20;
const graphCache = new Map(); // root -> {key, g}
function normSrc(root, p) {
  if (!p) return '';
  let s = String(p).replace(/\\/g, '/');
  const r = root.split(path.sep).join('/');
  if (s.startsWith(r + '/')) s = s.slice(r.length + 1);
  return s.replace(/^\.\//, '');
}
function loadGraph(root) {
  const gf = graphify.graphFile(root);
  let st; try { st = fs.statSync(gf); } catch { return null; }
  const key = `${st.mtimeMs}:${st.size}`;
  const hit = graphCache.get(root);
  if (hit && hit.key === key) return hit.g;
  let raw; try { raw = JSON.parse(fs.readFileSync(gf, 'utf8')); } catch { return null; }
  const nodes = raw.nodes || [], links = raw.links || raw.edges || [];
  const idFile = new Map(), files = new Map();
  const f = rel => { let e = files.get(rel); if (!e) { e = { symbols: [], out: new Set(), inn: new Set() }; files.set(rel, e); } return e; };
  for (const n of nodes) {
    const sf = normSrc(root, n.source_file); if (!sf) continue;
    idFile.set(n.id, sf);
    const e = f(sf);
    if (n.label && n.label !== path.posix.basename(sf)) e.symbols.push({ name: String(n.label), loc: n.source_location || '' });
  }
  for (const l of links) {
    if (NON_DEP_RELATIONS.has(String(l.relation || '').toLowerCase())) continue;
    const a = idFile.get(l.source), b = idFile.get(l.target);
    if (a && b && a !== b) { f(a).out.add(b); f(b).inn.add(a); }
  }
  const g = { files, nodes: nodes.length, edges: links.length, mtimeMs: st.mtimeMs,
    version: crypto.createHash('sha256').update(fs.readFileSync(gf)).digest('hex').slice(0, 16) };
  if (!graphCache.has(root) && graphCache.size >= MAX_GRAPH_CACHE) graphCache.delete(graphCache.keys().next().value);
  graphCache.set(root, { key, g });
  return g;
}
function structureFor(root, rel) {
  const g = loadGraph(root); const e = g && g.files.get(rel);
  if (!e) return null;
  return { symbols: e.symbols.slice(0, 40).map(s => s.name), depends_on: [...e.out].slice(0, 30), depended_by: [...e.inn].slice(0, 30) };
}
// 'none' | 'current' | 'stale' — a graph older than a file's mtime (or flagged dirty) is never shown as current.
function graphState(project, rels = []) {
  if (!graphify.isEnabled()) return 'disabled';
  const root = projectRoot(project); const g = loadGraph(root);
  if (!g) return 'none';
  if (graphify.isDirty(root)) return 'stale';
  for (const rel of rels) { try { if (fs.statSync(path.join(root, rel)).mtimeMs > g.mtimeMs + 1) return 'stale'; } catch {} }
  return 'current';
}
const graphVersion = project => { const g = loadGraph(projectRoot(project)); return g ? g.version : null; };

// ── per-file memory ───────────────────────────────────────────────────────────
const currentRow = (pid, rel) => row(`SELECT * FROM file_memory WHERE project_id=? AND file_path=? AND state IN ('current','stale','deleted') ORDER BY saved_at DESC, rowid DESC LIMIT 1`, pid, rel);
function shape(r) {
  return { purpose: r.purpose, details: r.details, symbols: parse(r.symbols, []), dependencies: parse(r.dependencies, []), related: parse(r.related, []),
    decisions: parse(r.decisions, []), limitations: parse(r.limitations, []), task_ids: parse(r.task_ids, []), structure: parse(r.structure, {}),
    file_hash: r.file_hash, saved_at: r.saved_at, verified_at: r.verified_at, worker_id: r.worker_id, graph_version: r.graph_version, renamed_from: r.renamed_from || undefined };
}
// Verify a summary row against the file on disk. Persists the transition (never silently serves stale as verified).
function verifyRow(project, rel, r, { fresh = true } = {}) {
  const actual = sha256(path.join(projectRoot(project), rel), { cached: !fresh });
  let state;
  if (actual === null) state = 'deleted'; else if (actual === r.file_hash) state = 'verified'; else state = 'stale';
  const want = state === 'verified' ? 'current' : state;
  if (r.state !== want) run(`UPDATE file_memory SET state=? WHERE id=?`, want, r.id);
  if (state === 'verified') run(`UPDATE file_memory SET verified_at=datetime('now') WHERE id=?`, r.id);
  return { state, actual };
}

function saveMemory(project, a, { workerId = null, source = 'tool' } = {}) {
  const { rel, abs } = safePath(project, a.file_path);
  const purpose = str(a.purpose, 'purpose', 500, { required: true });
  const hash = sha256(abs);
  if (hash === null) throw new Error(`File not found: ${rel}. Memory can only describe an existing file (deleted files are tracked automatically).`);
  if (a.expected_sha256 !== undefined && a.expected_sha256 !== hash)
    throw new Error(`${rel} changed since you summarized it (its SHA-256 no longer matches expected_sha256). Re-read it and save the summary again.`);
  const taskId = a.task_id ? String(a.task_id) : null;
  const rec = {
    details: str(a.details, 'details', 2000), symbols: symList(a.symbols), dependencies: list(a.dependencies, 'dependencies', 30, 200),
    related: list(a.related, 'related', 30, 200), decisions: list(a.decisions, 'decisions', 20, 400), limitations: list(a.limitations, 'limitations', 20, 400),
  };
  const root = projectRoot(project);
  const prev = currentRow(project.id, rel);
  const refreshedStale = !!prev && prev.file_hash !== hash;
  const taskIds = [...new Set([...(prev ? parse(prev.task_ids, []) : []), ...(taskId ? [taskId] : [])])].slice(-20);
  const id = uuid();
  tx(() => {
    run(`UPDATE file_memory SET state='history' WHERE project_id=? AND file_path=? AND state IN ('current','stale','deleted')`, project.id, rel);
    run(`INSERT INTO file_memory(id,project_id,file_path,file_hash,state,purpose,details,symbols,dependencies,related,decisions,limitations,task_ids,structure,graph_version,worker_id)
         VALUES(?,?,?,?,'current',?,?,?,?,?,?,?,?,?,?,?)`,
      id, project.id, rel, hash, purpose, rec.details, j(rec.symbols), j(rec.dependencies), j(rec.related), j(rec.decisions), j(rec.limitations), j(taskIds),
      j(structureFor(root, rel) || {}), graphVersion(project), workerId);
    // keep the 5 newest historical records per file, drop older ones
    run(`DELETE FROM file_memory WHERE project_id=? AND file_path=? AND state='history' AND id NOT IN
         (SELECT id FROM file_memory WHERE project_id=? AND file_path=? AND state='history' ORDER BY saved_at DESC, rowid DESC LIMIT 5)`, project.id, rel, project.id, rel);
  });
  if (refreshedStale && taskId) noteEvent(taskId, workerId, 'refresh_stale', rel, 0);
  return { file_path: rel, file_hash: hash, state: 'verified', refreshed_stale: refreshedStale };
}

function getMemory(project, filePath) {
  const { rel } = safePath(project, filePath);
  const root = projectRoot(project);
  const r = currentRow(project.id, rel);
  const history = row(`SELECT COUNT(*) n FROM file_memory WHERE project_id=? AND file_path=? AND state='history'`, project.id, rel).n;
  const live = structureFor(root, rel);
  const base = { file_path: rel, current_hash: sha256(path.join(root, rel)), graph_state: graphState(project, [rel]), live_structure: live, history_count: history };
  if (!r) return { ...base, state: 'missing', note: 'No worker-supplied implementation summary exists for this file. Read the source, then call graphify_save_memory.' };
  const v = verifyRow(project, rel, r);
  if (v.state === 'verified') return { ...base, state: 'verified', summary: shape(r) };
  if (v.state === 'deleted') return { ...base, state: 'deleted', last_summary: shape(r), note: 'File no longer exists.' };
  return { ...base, state: 'stale', stale_summary: shape(r), note: 'The file changed after this summary was written. The summary is NOT verified: read the source and save a new summary.' };
}

// Called by workspace writes: stale-mark immediately instead of waiting for the next verification.
function markChanged(project, filePath, action) {
  let rel; try { ({ rel } = safePath(project, filePath)); } catch { return; }
  const r = currentRow(project.id, rel); if (!r) return;
  if (action === 'deleted') { run(`UPDATE file_memory SET state='deleted' WHERE id=?`, r.id); return; }
  verifyRow(project, rel, r);
}

// ── manifest of what a task did ───────────────────────────────────────────────
function taskManifest(taskId, extra = {}) {
  const net = new Map();
  for (const c of rows(`SELECT file_path,action FROM file_changes WHERE task_id=? ORDER BY created_at, rowid`, taskId)) {
    const p = String(c.file_path).replace(/\\/g, '/'); const prev = net.get(p);
    if (!prev) net.set(p, c.action);
    else if (c.action === 'deleted') net.set(p, prev === 'created' ? 'ephemeral' : 'deleted');
    else if (prev === 'deleted' || prev === 'ephemeral') net.set(p, 'created');
    else if (prev === 'updated') net.set(p, 'modified');
  }
  for (const [p0, act] of [...(extra.created || []).map(p => [p, 'created']), ...(extra.modified || []).map(p => [p, 'modified']), ...(extra.deleted || []).map(p => [p, 'deleted'])]) {
    const p = String(p0).replace(/\\/g, '/'); if (!net.has(p)) net.set(p, act);
  }
  const out = [];
  for (const [p, a] of net) { if (a === 'ephemeral') continue; out.push({ path: p, action: a === 'updated' ? 'modified' : a }); }
  return out;
}

function fileEntry(project, m, prevSnap) {
  const root = projectRoot(project); let rel;
  try { ({ rel } = safePath(project, m.path)); } catch { return { path: m.path, action: m.action, hash: null, summary: 'invalid_path' }; }
  const hash = sha256(path.join(root, rel));
  const r = currentRow(project.id, rel);
  let summary = 'missing';
  if (r) summary = verifyRow(project, rel, r).state; // verified | stale | deleted
  const st = structureFor(root, rel);
  const e = { path: rel, action: hash === null && m.action !== 'deleted' ? 'deleted' : m.action, hash, summary, symbols: st ? st.symbols.slice(0, 25) : undefined };
  const old = prevSnap && prevSnap.files && prevSnap.files.find(f => f.path === rel);
  if (old && old.symbols && e.symbols) {
    const a = e.symbols.filter(s => !old.symbols.includes(s)), d = old.symbols.filter(s => !e.symbols.includes(s));
    if (a.length || d.length) e.symbol_changes = { added: a.slice(0, 15), removed: d.slice(0, 15) };
  }
  return e;
}

// ── snapshots (checkpoint / handoff) ──────────────────────────────────────────
function latestSnapshot(taskId, kind) {
  const r = kind
    ? row(`SELECT * FROM task_memory WHERE task_id=? AND kind=? ORDER BY created_at DESC, rowid DESC LIMIT 1`, taskId, kind)
    : row(`SELECT * FROM task_memory WHERE task_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1`, taskId);
  return r ? { ...r, snap: parse(r.data, {}) } : null;
}
const pick = (o, ...keys) => { for (const k of keys) if (o && o[k] !== undefined && o[k] !== null) return o[k]; return undefined; };
const strs = (v, n = 30, m = 300) => Array.isArray(v) ? v.filter(x => typeof x === 'string').slice(0, n).map(x => x.slice(0, m)) : (typeof v === 'string' && v ? [v.slice(0, m)] : []);

// Persist worker-supplied file summaries that arrive inside a checkpoint / handoff.
function ingestSummaries(project, summaries, taskId, workerId) {
  const saved = [], errors = [];
  for (const s of (Array.isArray(summaries) ? summaries.slice(0, 40) : [])) {
    try { saved.push(saveMemory(project, { ...s, task_id: taskId }, { workerId, source: 'bundle' }).file_path); }
    catch (e) { errors.push(`${s && s.file_path}: ${e.message}`); }
  }
  return { saved, errors };
}

function buildSnapshot(project, task, workerId, input, kind) {
  const prev = latestSnapshot(task.id);
  const manifest = taskManifest(task.id, { created: strs(input.files_created, 100, 300), modified: strs(input.files_modified, 100, 300), deleted: strs(input.files_deleted, 100, 300) });
  const files = manifest.slice(0, 200).map(m => fileEntry(project, m, prev && prev.snap));
  const snap = {
    schema_version: SCHEMA_VERSION, kind, task_id: task.id, worker_id: workerId, graph_version: graphVersion(project),
    completed_steps: strs(input.completed_steps), pending_steps: strs(input.pending_steps), decisions: strs(input.decisions, 20, 400),
    errors: strs(input.errors, 20, 400), dependencies: strs(input.dependencies, 30, 200),
    files, files_to_verify: files.filter(f => f.action !== 'deleted' && f.summary !== 'verified').map(f => f.path),
  };
  const sc = strs(input.changed_symbols, 40, 200); if (sc.length) snap.changed_symbols = sc;
  return snap;
}
const digestOf = snap => crypto.createHash('sha256').update(j([snap.files.map(f => [f.path, f.hash]), snap.completed_steps, snap.pending_steps, snap.decisions, snap.errors])).digest('hex').slice(0, 20);
function trimSnap(snap) { // keep it compact
  let s = j(snap);
  while (s.length > 24000 && snap.files.length > 10) { snap.files = snap.files.slice(0, Math.floor(snap.files.length * 0.75)); s = j(snap); }
  return s;
}

function recordCheckpoint(project, task, workerId, checkpointId, data) {
  const d = typeof data === 'string' ? parse(data, { note: data }) : (data || {});
  const input = {
    completed_steps: pick(d, 'completed_steps', 'completedSteps', 'completed'), pending_steps: pick(d, 'pending_steps', 'pendingSteps', 'pending', 'remaining'),
    decisions: d.decisions, errors: pick(d, 'errors', 'unresolved_errors', 'unresolvedErrors'), dependencies: d.dependencies, changed_symbols: pick(d, 'changed_symbols', 'changedSymbols'),
    files_created: pick(d, 'files_created', 'filesCreated', 'created'), files_modified: pick(d, 'files_modified', 'filesModified', 'modified'), files_deleted: pick(d, 'files_deleted', 'filesDeleted', 'deleted'),
  };
  const ing = ingestSummaries(project, pick(d, 'file_summaries', 'fileSummaries', 'implementation_summaries'), task.id, workerId);
  const snap = buildSnapshot(project, task, workerId, input, 'checkpoint');
  if (ing.errors.length) snap.summary_errors = ing.errors.slice(0, 5);
  const digest = digestOf(snap), last = latestSnapshot(task.id);
  if (last && last.digest === digest && !ing.saved.length) return { recorded: false, reason: 'unchanged since last memory snapshot', summaries_saved: 0 };
  const id = uuid();
  run(`INSERT INTO task_memory(id,task_id,project_id,worker_id,kind,checkpoint_id,graph_version,digest,data) VALUES(?,?,?,?,?,?,?,?,?)`,
    id, task.id, project.id, workerId, 'checkpoint', checkpointId || null, snap.graph_version, digest, trimSnap(snap));
  run(`DELETE FROM task_memory WHERE task_id=? AND kind='checkpoint' AND id NOT IN (SELECT id FROM task_memory WHERE task_id=? AND kind='checkpoint' ORDER BY created_at DESC, rowid DESC LIMIT 20)`, task.id, task.id);
  return { recorded: true, id, files: snap.files.length, summaries_saved: ing.saved.length, summary_errors: ing.errors.length ? ing.errors : undefined, files_to_verify: snap.files_to_verify.length };
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text); fs.renameSync(tmp, file);
}

async function recordHandoff(project, task, workerId, input) {
  const ing = ingestSummaries(project, pick(input, 'file_summaries', 'fileSummaries'), task.id, workerId);
  const snap = buildSnapshot(project, task, workerId, input, 'handoff');
  snap.summary = strs(input.summary, 1, 1500)[0] || '';
  snap.next_actions = strs(input.next_actions, 20, 300);
  // dependency context for the changed files, from Graphify-8's reverse traversal (bounded; skipped if the graph is unavailable)
  const changed = snap.files.filter(f => f.action !== 'deleted').map(f => f.path).slice(0, 6);
  const parts = [];
  if (changed.length && graphState(project, changed) !== 'none' && graphify.isEnabled()) {
    for (const f of changed) {
      try { const t = await graphify.ops.affected(project, { target: f, depth: 2 }); if (t && t.trim()) parts.push(`# ${f}\n${t.trim().slice(0, 500)}`); } catch { break; }
    }
  }
  if (parts.length) snap.dependency_context = parts.join('\n').slice(0, 2500);
  const id = uuid(), digest = digestOf(snap);
  run(`INSERT INTO task_memory(id,task_id,project_id,worker_id,kind,graph_version,digest,data) VALUES(?,?,?,?,?,?,?,?)`, id, task.id, project.id, workerId, 'handoff', snap.graph_version, digest, trimSnap(snap));
  run(`DELETE FROM task_memory WHERE task_id=? AND kind='handoff' AND id NOT IN (SELECT id FROM task_memory WHERE task_id=? AND kind='handoff' ORDER BY created_at DESC, rowid DESC LIMIT 3)`, task.id, task.id);
  try { // portable, versioned, atomically written copy next to the Graphify-8 graph (DB stays authoritative)
    atomicWrite(path.join(projectRoot(project), '.agent', 'graphify8', 'agent-hub', 'tasks', `${task.id}.json`), JSON.stringify({ schema_version: SCHEMA_VERSION, exported_at: new Date().toISOString(), snapshot: snap }, null, 1));
  } catch {}
  return { id, graph_version: snap.graph_version, files: snap.files.length, files_to_verify: snap.files_to_verify, summaries_saved: ing.saved.length, summary_errors: ing.errors.length ? ing.errors : undefined };
}

// ── events / metrics (estimates only) ─────────────────────────────────────────
function noteEvent(taskId, workerId, kind, filePath, tokens, data) {
  if (!taskId) return;
  try { run(`INSERT INTO memory_events(id,task_id,worker_id,kind,file_path,tokens_est,data) VALUES(?,?,?,?,?,?,?)`, uuid(), taskId, workerId || null, kind, filePath || null, Math.max(0, Math.floor(tokens || 0)), data ? j(data) : null); } catch {}
}
function metricsFor(taskId) {
  const last = row(`SELECT rowid rid, created_at, tokens_est, data FROM memory_events WHERE task_id=? AND kind='resume' ORDER BY rowid DESC LIMIT 1`, taskId);
  if (!last) return null;
  const ev = rows(`SELECT kind,file_path,tokens_est FROM memory_events WHERE task_id=? AND rowid>?`, taskId, last.rid);
  const reads = ev.filter(e => e.kind === 'read'), ctx = ev.filter(e => e.kind === 'context');
  const d = parse(last.data, {});
  const readTok = reads.reduce((s, e) => s + e.tokens_est, 0), ctxTok = ctx.reduce((s, e) => s + e.tokens_est, 0);
  return {
    note: 'All token figures are ESTIMATES (characters/4) of context returned to Claude, not Claude billing or API usage.',
    resume_response_tokens_est: last.tokens_est, source_files_flagged_for_reading: d.source_files_flagged, summaries_reused: d.summaries_reused,
    graph_nodes_retrieved: d.graph_nodes, graph_edges_retrieved: d.graph_edges,
    source_files_read_since_resume: new Set(reads.map(e => e.file_path)).size, source_read_tokens_est: readTok,
    stale_summaries_refreshed_since_resume: ev.filter(e => e.kind === 'refresh_stale').length,
    extra_graph_context_tokens_est: ctxTok, total_continuation_context_tokens_est: last.tokens_est + readTok + ctxTok,
  };
}

// ── status ────────────────────────────────────────────────────────────────────
function memoryStatus(project, { taskId } = {}) {
  const root = projectRoot(project);
  let rels;
  if (taskId) rels = taskManifest(taskId).map(m => m.path);
  else {
    const g = loadGraph(root);
    rels = g ? [...g.files.keys()] : rows(`SELECT DISTINCT file_path p FROM file_memory WHERE project_id=? AND state IN ('current','stale','deleted')`, project.id).map(r => r.p);
  }
  const c = { valid: 0, stale: 0, missing: 0, deleted: 0 }, stale = [], missing = [];
  for (const rel of rels.slice(0, 5000)) {
    if (rel === '.agent' || rel.startsWith('.agent/')) continue;
    const r = currentRow(project.id, rel);
    if (!r) { if (fs.existsSync(path.join(root, rel))) { c.missing++; if (missing.length < 15) missing.push(rel); } continue; }
    const v = verifyRow(project, rel, r, { fresh: !!taskId }).state;
    if (v === 'verified') c.valid++; else if (v === 'stale') { c.stale++; if (stale.length < 15) stale.push(rel); } else c.deleted++;
  }
  const out = { scope: taskId ? 'task' : 'project', counts: c, total_considered: c.valid + c.stale + c.missing + c.deleted, stale_files: stale, missing_files: missing,
    historical_summaries: row(`SELECT COUNT(*) n FROM file_memory WHERE project_id=? AND state='history'`, project.id).n, graph_state: graphState(project, rels.slice(0, 200)), graph_version: graphVersion(project) };
  if (taskId) out.metrics = metricsFor(taskId);
  return out;
}

// ── bounded, task-specific graph context (real Graphify-8 tools only) ─────────
const trunc = (s, tokens) => { s = String(s || '').trim(); const m = tokens * 4; return s.length > m ? s.slice(0, m) + '\n…[truncated to budget]' : s; };
const countLines = (t, re) => (String(t).match(re) || []).length;

async function taskContext(project, task, opts = {}) {
  const budget = Math.min(20000, Math.max(300, Number(opts.token_budget) || contextTokens()));
  const root = projectRoot(project);
  const out = { graph_state: graphState(project), budget_tokens: budget, graph_nodes: 0, graph_edges: 0 };
  if (out.graph_state === 'disabled' || out.graph_state === 'none') { out.note = out.graph_state === 'none' ? 'No Graphify-8 graph yet (call graphify_index, or it is built on the first graph query).' : 'Graphify is disabled.'; return out; }
  const snap = task ? (latestSnapshot(task.id) || {}).snap : null;
  const manifest = task ? taskManifest(task.id).filter(m => m.action !== 'deleted').map(m => m.path) : [];
  let seeds = [...new Set([...(Array.isArray(opts.files) ? opts.files : []), ...manifest])].filter(f => typeof f === 'string');
  const g = loadGraph(root);
  const text = [task && task.objective, task && task.description, ...(snap ? snap.pending_steps : []), ...(Array.isArray(opts.symbols) ? opts.symbols : [])].filter(Boolean).join(' ');
  if (g) for (const m of text.matchAll(/[\w./-]+\.\w{1,5}/g)) { const p = m[0].replace(/^\.\//, ''); if (g.files.has(p)) seeds.push(p); }
  seeds = [...new Set(seeds)].filter(f => { try { safePath(project, f); return true; } catch { return false; } }).slice(0, 8);
  if (seeds.some(f => { try { return fs.statSync(path.join(root, f)).mtimeMs > (g ? g.mtimeMs : 0) + 1; } catch { return false; } })) graphify.invalidateIndex(root); // refresh before use: no stale graph presented as current
  try {
    if (seeds.length) {
      out.seeds = seeds;
      const q = await graphify.ops.query(project, { question: (task && task.title) || seeds.join(' '), seeds, depth: 2, mode: 'bfs', token_budget: Math.floor(budget * 0.5) });
      out.related = trunc(q, Math.floor(budget * 0.5));
      out.graph_nodes += countLines(q, /^NODE /gm); out.graph_edges += countLines(q, /^EDGE /gm);
      const aff = [];
      for (const f of seeds.slice(0, 3)) { const a = await graphify.ops.affected(project, { target: f, depth: 2 }).catch(() => ''); if (a) aff.push(`# ${f}\n${a.trim()}`); }
      if (aff.length) out.affected = trunc(aff.join('\n'), Math.floor(budget * 0.3));
    } else if (task) {
      out.overview = trunc(await graphify.ops.hubs(project, { top_n: 8 }), Math.floor(budget * 0.3));
    }
    if (Array.isArray(opts.path_between) && opts.path_between.length === 2) out.path = trunc(await graphify.ops.path(project, { source: String(opts.path_between[0]), target: String(opts.path_between[1]) }), Math.floor(budget * 0.15));
    if (Array.isArray(opts.symbols)) {
      const nodes = [];
      for (const s of opts.symbols.slice(0, 3)) nodes.push(await graphify.ops.node(project, { label: String(s) }).catch(() => ''));
      if (nodes.some(Boolean)) out.symbol_details = trunc(nodes.filter(Boolean).join('\n'), Math.floor(budget * 0.2));
    }
    out.graph_state = graphState(project, seeds);
  } catch (e) {
    out.graph_error = e.message.slice(0, 200); // e.g. Graphify-8 runtime unavailable: memory still works
  }
  return out;
}

// ── resume bundle ─────────────────────────────────────────────────────────────
function reconcileRenames(project, files) {
  // A summarized file that vanished while an identical-content file (no verified summary) appeared = rename: carry the summary over.
  const root = projectRoot(project);
  for (const gone of files.filter(f => f.hash === null)) {
    const old = currentRow(project.id, gone.path); if (!old) continue;
    const to = files.find(f => f.hash && f.hash === old.file_hash && f.summary !== 'verified');
    if (!to) continue;
    const id = uuid();
    tx(() => {
      run(`UPDATE file_memory SET state='deleted' WHERE id=?`, old.id);
      run(`INSERT INTO file_memory(id,project_id,file_path,file_hash,state,purpose,details,symbols,dependencies,related,decisions,limitations,task_ids,structure,graph_version,worker_id,renamed_from)
           VALUES(?,?,?,?,'current',?,?,?,?,?,?,?,?,?,?,?,?)`, id, project.id, to.path, old.file_hash, old.purpose, old.details, old.symbols, old.dependencies, old.related, old.decisions, old.limitations, old.task_ids, j(structureFor(root, to.path) || {}), graphVersion(project), old.worker_id, gone.path);
    });
    to.summary = 'verified'; to.renamed_from = gone.path; gone.renamed_to = to.path;
  }
}

const brief = r => { const s = shape(r); return { purpose: s.purpose.slice(0, 200), details: s.details ? s.details.slice(0, 300) : undefined, symbols: s.symbols.slice(0, 8).map(x => x.purpose ? `${x.name}: ${x.purpose.slice(0, 80)}` : x.name), dependencies: s.dependencies.slice(0, 6), decisions: s.decisions.slice(0, 3), limitations: s.limitations.slice(0, 3) }; };

async function resumeBundle(project, task, workerId) {
  // Make sure everything the previous worker wrote is already saved, indexed and summarised (bounded wait).
  { let t; try { await Promise.race([require('../project/autosave').flushProject(project.id, { catchUp: true }), new Promise(r => { t = setTimeout(r, 30000); })]); } catch {} finally { clearTimeout(t); } }
  const hand = latestSnapshot(task.id, 'handoff'), cp = latestSnapshot(task.id, 'checkpoint');
  const snap = (hand || cp || {}).snap || null;
  const manifest = taskManifest(task.id);
  const seen = new Set(manifest.map(m => m.path));
  for (const f of (snap ? snap.files : [])) if (!seen.has(f.path)) { manifest.push({ path: f.path, action: f.action }); seen.add(f.path); }
  const cap = resumeMaxFiles();
  const all = manifest.map(m => fileEntry(project, m, snap));
  reconcileRenames(project, all);
  const files = [], needsRead = [], reusable = [];
  for (const e of all.slice(0, cap)) {
    const old = snap && snap.files.find(f => f.path === e.path);
    const o = { path: e.path, action: e.action, state: e.summary };
    if (e.hash === null) { o.state = 'deleted'; if (e.renamed_to) o.renamed_to = e.renamed_to; else if (old && old.hash) o.note = 'deleted since last snapshot'; files.push(o); continue; }
    const changed = !!(old && old.hash && old.hash !== e.hash);
    if (e.summary === 'verified' && !changed) {
      const r = currentRow(project.id, e.path); Object.assign(o, brief(r), { must_read: false, renamed_from: e.renamed_from }); reusable.push(e.path);
    } else {
      o.must_read = true;
      o.reason = changed ? 'file hash changed since the last memory snapshot' : e.summary === 'stale' ? 'summary is stale (file changed after it was written)' : 'no verified implementation summary';
      if (e.symbols) o.graph_symbols = e.symbols.slice(0, 12);
      needsRead.push(e.path);
    }
    files.push(o);
  }
  const omitted = Math.max(0, all.length - cap);
  const omittedNeedRead = all.slice(cap).filter(e => e.hash !== null && e.summary !== 'verified').map(e => e.path);
  needsRead.push(...omittedNeedRead);
  const ctx = await taskContext(project, task, {});
  const g = loadGraph(projectRoot(project));
  const bundle = {
    snapshot_source: hand ? 'handoff' : cp ? 'checkpoint' : 'none (no memory snapshot yet: only the file-change log is available)',
    graph: { version: g ? g.version : null, state: ctx.graph_state, snapshot_graph_version: snap ? snap.graph_version : null, nodes: g ? g.nodes : null, edges: g ? g.edges : null },
    files, files_omitted: omitted || undefined,
    needs_source_read: needsRead,
    summaries_reused: reusable.length,
    pending_steps: snap ? snap.pending_steps : [], completed_steps: snap ? snap.completed_steps : [],
    decisions: snap ? snap.decisions.slice(0, 10) : [], unresolved_errors: snap ? snap.errors.slice(0, 10) : [],
    symbol_changes: snap ? snap.files.filter(f => f.symbol_changes).slice(0, 10).map(f => ({ path: f.path, ...f.symbol_changes })) : [],
    dependency_context: ctx.related || ctx.affected ? { related: ctx.related, affected: ctx.affected } : (hand && hand.snap.dependency_context ? { saved_at_handoff: hand.snap.dependency_context } : undefined),
    graph_note: ctx.note || ctx.graph_error,
  };
  bundle.metrics = { source_files_flagged_for_reading: needsRead.length, summaries_reused: reusable.length, graph_nodes_retrieved: ctx.graph_nodes, graph_edges_retrieved: ctx.graph_edges,
    note: 'ESTIMATES only (chars/4); not Claude billing or API usage.' };
  return bundle;
}


// ── automatic memory (written by the server after every file write; no worker action needed) ──
const AUTO_SKIP = /(^|\/)(\.git|\.agent|node_modules|__pycache__|\.venv|venv|dist|build|\.next|coverage)\//;
function quickSymbols(rel, text) { // fallback when no code graph exists yet (regexes, not a parser)
  const out = []; const ext = path.extname(rel).toLowerCase();
  const pats = ext === '.py' ? [/^\s*(?:async\s+)?def\s+(\w+)/, /^\s*class\s+(\w+)/]
    : ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx'].includes(ext) ? [/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*(\w+)/, /^\s*(?:export\s+)?(?:abstract\s+)?class\s+(\w+)/, /^\s*(?:export\s+)?const\s+(\w+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>/]
    : ext === '.md' ? [/^#{1,3}\s+(.{2,80})$/] : [];
  for (const line of text.split('\n')) { for (const re of pats) { const m = re.exec(line); if (m) { out.push(m[1].trim()); break; } } if (out.length >= 40) break; }
  return out;
}
function headline(rel, text) {
  for (const line of text.split('\n').slice(0, 25)) {
    const t = line.trim(); if (!t || /^(#!|'use strict'|"use strict"|import |from |require)/.test(t)) continue;
    const m = /^(?:\/\/+|\/\*+|\*|#{1,3}|"""|''')\s*(\S.{6,160})/.exec(t); if (m) return m[1].replace(/\*\/\s*$/, '').trim();
  }
  return `${path.basename(rel)}: ${text.split('\n').length} lines`;
}

/** Record a hash-verified summary for a file straight after it was written. Keeps a worker's earlier
 *  knowledge (purpose, decisions, notes) and re-derives symbols/dependencies from the current code. */
function autoRemember(project, filePath, { taskId = null, workerId = null } = {}) {
  const { rel, abs } = safePath(project, filePath);
  if (AUTO_SKIP.test(rel + '/') || /\.bak$/.test(rel)) return { skipped: 'ignored path' };
  const hash = sha256(abs); if (hash === null) return { skipped: 'missing' };
  const prev = currentRow(project.id, rel);
  if (prev && prev.state !== 'deleted' && prev.file_hash === hash) return { skipped: 'already up to date' };
  let text;
  try { const st = fs.statSync(abs); if (!st.isFile() || st.size > 512 * 1024) return { skipped: 'too large' }; const buf = fs.readFileSync(abs); if (buf.includes(0)) return { skipped: 'binary' }; text = buf.toString('utf8'); }
  catch { return { skipped: 'unreadable' }; }
  const g = structureFor(projectRoot(project), rel);
  const names = g && g.symbols.length ? g.symbols : quickSymbols(rel, text);
  const old = prev ? Object.fromEntries(parse(prev.symbols, []).map(x => [x.name, x.purpose || ''])) : {};
  const strip = v => String(v || '').replace(/^\[auto(?:-refreshed)?\]\s*/, '');
  const a = {
    file_path: rel, task_id: taskId,
    purpose: prev ? `[auto-refreshed] ${strip(prev.purpose)}` : `[auto] ${headline(rel, text)}`,
    details: prev ? `${prev.details || ''}\n(Auto: the file changed after this summary was written; symbols and dependencies were re-derived from the code. Details above may be partly outdated.)`.trim()
      : `Auto-recorded when the file was written (${text.split('\n').length} lines). Purpose and symbols are derived from the code, not written by a worker: read the source if you need details.`,
    symbols: names.map(n => ({ name: n, purpose: old[n] || '' })),
    dependencies: g ? g.depends_on : (prev ? parse(prev.dependencies, []) : []),
    related: prev ? parse(prev.related, []) : [], decisions: prev ? parse(prev.decisions, []) : [], limitations: prev ? parse(prev.limitations, []) : [],
  };
  return saveMemory(project, a, { workerId, source: 'auto' });
}

/** Task-memory snapshot for an automatic checkpoint. Steps/decisions are carried over from the last snapshot so an auto save never erases a worker's plan. */
function recordAutoCheckpoint(project, task, workerId, checkpointId, changes) {
  const last = latestSnapshot(task.id); const c = (last && last.snap) || {};
  return recordCheckpoint(project, task, workerId, checkpointId, {
    completed_steps: c.completed_steps, pending_steps: c.pending_steps, decisions: c.decisions, errors: c.errors, dependencies: c.dependencies,
    files_created: changes.created, files_modified: changes.modified, files_deleted: changes.deleted,
  });
}

module.exports = { saveMemory, getMemory, memoryStatus, markChanged, recordCheckpoint, recordHandoff, resumeBundle, taskContext, noteEvent, metricsFor, estTokens,
  taskManifest, latestSnapshot, autoRemember, recordAutoCheckpoint, sha256, loadGraph, graphState, contextTokens, _internal: { safePath, verifyRow, currentRow } };
