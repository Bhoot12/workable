'use strict';
// MCP Streamable HTTP server with OAuth 2.0 for Claude.ai connector compatibility.
// Claude discovers OAuth via /.well-known/oauth-authorization-server
// Flow: Claude → /oauth/authorize → user clicks Approve → /oauth/callback → token issued
// Token is then used as Bearer on /mcp requests.

const http = require('http');
const { get } = require('../db/settings');
const { emit } = require('../events/bus');
const tasks = require('../tasks/manager');
const workers = require('../workers/registry');
const prompts = require('../workers/prompts');
const workspace = require('../project/workspace');
const graphify = require('../graphify/index');
const memory = require('../graphify/memory');
const bundles = require('../bundles');
const { row, rows, run } = require('../db/index');
const fs = require('fs');
// ── OAuth state ───────────────────────────────────────────────────────────────
// Auth codes are short-lived and in-memory. Clients and tokens are PERSISTED in
// SQLite so restarting the app never forces a Claude account to reconnect.
const crypto = require('crypto');
const authCodes = new Map(); // code → { clientId, redirectUri, challenge, approved, tries, expires }
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const rnd = () => crypto.randomBytes(32).toString('hex');
const ACCESS_TTL = 365 * 864e5; // refresh_token never expires, so this is renewed silently

function issueTokens(clientId, refresh) {
  const token = rnd(); refresh = refresh || rnd();
  run('INSERT INTO oauth_tokens(token,refresh,client_id,expires_at) VALUES(?,?,?,?)',
    sha(token), sha(refresh), clientId, Date.now() + ACCESS_TTL);
  return { access_token: token, token_type: 'Bearer', expires_in: ACCESS_TTL / 1000, refresh_token: refresh, scope: 'mcp' };
}
function validToken(t) {
  if (!t) return false;
  const master = get('mcp_token');
  if (master && safeEq(t, master)) return true; // master token: curl/testing
  const r = row('SELECT expires_at FROM oauth_tokens WHERE token=?', sha(t));
  return !!r && r.expires_at > Date.now();
}

function clientForToken(t) {
  if (!t || (get('mcp_token') && safeEq(t, get('mcp_token')))) return null;
  const r = row('SELECT client_id FROM oauth_tokens WHERE token=? AND expires_at>?', sha(t), Date.now());
  return r?.client_id || null;
}
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Public base URL as Claude sees it. Claude only talks HTTPS, so anything that is
// not localhost must arrive via TLS (direct, or a tunnel that sets X-Forwarded-Proto).
function baseUrl(req) {
  const tunnel = get('tunnel_url');
  if (tunnel) return tunnel.replace(/\/$/, '');
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  const rawHost = req.headers['x-forwarded-host'] || req.headers.host;
  const host = rawHost ? String(rawHost).split(',')[0].trim() : '';
  if (!host && process.env.RENDER_EXTERNAL_URL) return process.env.RENDER_EXTERNAL_URL.replace(/\/$/, '');
  if (!host) return `http://localhost:${get('mcp_port') || '3002'}`;
  return `${isHttps(req) ? 'https' : 'http'}://${host}`;
}
function isHttps(req) {
  if (req.socket?.encrypted) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}
function isLocal(req) { return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host || ''); }


// ── Tool definitions ──────────────────────────────────────────────────────────
const TOOLS = [
  { name: 'get_task', description: 'Get full task details by ID', inputSchema: { type: 'object', required: ['task_id'], properties: { task_id: { type: 'string' } } } },
  { name: 'list_tasks', description: 'List tasks for a project', inputSchema: { type: 'object', required: ['project_id'], properties: { project_id: { type: 'string' }, statuses: { type: 'array', items: { type: 'string' } } } } },
  { name: 'claim_task', description: 'Claim a task to work on. Prevents other workers from taking it.', inputSchema: { type: 'object', required: ['task_id', 'worker_id'], properties: { task_id: { type: 'string' }, worker_id: { type: 'string' } } } },
  { name: 'update_task', description: 'Update task progress (0-100) or status', inputSchema: { type: 'object', required: ['task_id'], properties: { task_id: { type: 'string' }, progress: { type: 'number' }, status: { type: 'string' }, blocked_reason: { type: 'string' } } } },
  { name: 'complete_task', description: 'Mark task complete with a summary', inputSchema: { type: 'object', required: ['task_id', 'summary'], properties: { task_id: { type: 'string' }, summary: { type: 'string' }, files_created: { type: 'array', items: { type: 'string' } }, files_modified: { type: 'array', items: { type: 'string' } } } } },
  { name: 'release_task', description: 'Release task back to queue (use when you cannot continue)', inputSchema: { type: 'object', required: ['task_id', 'worker_id'], properties: { task_id: { type: 'string' }, worker_id: { type: 'string' } } } },
  { name: 'get_next_task', description: 'Get the next available task for this worker', inputSchema: { type: 'object', required: ['project_id', 'worker_id'], properties: { project_id: { type: 'string' }, worker_id: { type: 'string' } } } },
  { name: 'save_checkpoint', description: 'Save a checkpoint of your current progress. Call this after every meaningful step.', inputSchema: { type: 'object', required: ['task_id', 'worker_id', 'label', 'data'], properties: { task_id: { type: 'string' }, worker_id: { type: 'string' }, label: { type: 'string' }, data: { type: 'object' } } } },
  { name: 'get_latest_checkpoint', description: 'Get the latest checkpoint for a task', inputSchema: { type: 'object', required: ['task_id'], properties: { task_id: { type: 'string' } } } },
  { name: 'save_handoff', description: 'Save a handoff for the next worker. Include what you completed and what remains.', inputSchema: { type: 'object', required: ['task_id', 'worker_id', 'summary'], properties: { task_id: { type: 'string' }, worker_id: { type: 'string' }, summary: { type: 'string' }, file_summaries: { type: 'array', items: { type: 'object' }, description: 'Optional implementation summaries: [{file_path,purpose,details,symbols,dependencies,decisions,limitations}]' }, files_deleted: { type: 'array', items: { type: 'string' } }, changed_symbols: { type: 'array', items: { type: 'string' } }, completed_steps: { type: 'array', items: { type: 'string' } }, pending_steps: { type: 'array', items: { type: 'string' } }, files_created: { type: 'array', items: { type: 'string' } }, files_modified: { type: 'array', items: { type: 'string' } }, decisions: { type: 'array', items: { type: 'string' } }, errors: { type: 'array', items: { type: 'string' } }, next_actions: { type: 'array', items: { type: 'string' } }, git_ref: { type: 'string' } } } },
  { name: 'get_handoff', description: 'Get the handoff data for a task (from previous worker)', inputSchema: { type: 'object', required: ['task_id'], properties: { task_id: { type: 'string' } } } },
  { name: 'report_blocker', description: 'Report that you are blocked and cannot continue', inputSchema: { type: 'object', required: ['task_id', 'worker_id', 'reason'], properties: { task_id: { type: 'string' }, worker_id: { type: 'string' }, reason: { type: 'string' } } } },
  { name: 'list_files', description: 'List files in the project directory', inputSchema: { type: 'object', required: ['project_id'], properties: { project_id: { type: 'string' }, dir: { type: 'string' } } } },
  { name: 'read_file', description: 'Read a file from the shared project', inputSchema: { type: 'object', required: ['project_id', 'file_path'], properties: { project_id: { type: 'string' }, file_path: { type: 'string' } } } },
  { name: 'create_file', description: 'Create a new file in the project', inputSchema: { type: 'object', required: ['project_id', 'file_path', 'content'], properties: { project_id: { type: 'string' }, file_path: { type: 'string' }, content: { type: 'string' }, task_id: { type: 'string' } } } },
  { name: 'update_file', description: 'Update a file in the project. Pass expected_hash (SHA-1) to prevent concurrent edits.', inputSchema: { type: 'object', required: ['project_id', 'file_path', 'content'], properties: { project_id: { type: 'string' }, file_path: { type: 'string' }, content: { type: 'string' }, expected_hash: { type: 'string' }, task_id: { type: 'string' } } } },
  { name: 'delete_file', description: 'Soft-delete a file (moved to .agent/deleted, recoverable)', inputSchema: { type: 'object', required: ['project_id', 'file_path'], properties: { project_id: { type: 'string' }, file_path: { type: 'string' }, task_id: { type: 'string' } } } },
  { name: 'search_files', description: 'Search for files or symbols matching a query', inputSchema: { type: 'object', required: ['project_id', 'query'], properties: { project_id: { type: 'string' }, query: { type: 'string' }, ext: { type: 'string' } } } },
  { name: 'get_file_hash', description: 'Get the SHA-1 hash of a file (use as expected_hash when updating)', inputSchema: { type: 'object', required: ['project_id', 'file_path'], properties: { project_id: { type: 'string' }, file_path: { type: 'string' } } } },
  { name: 'git_status', description: 'Get git status of the project', inputSchema: { type: 'object', required: ['project_id'], properties: { project_id: { type: 'string' } } } },
  { name: 'git_checkpoint', description: 'Create a git commit checkpoint', inputSchema: { type: 'object', required: ['project_id', 'message'], properties: { project_id: { type: 'string' }, message: { type: 'string' } } } },
  { name: 'graphify_index', description: 'Build or refresh the Graphify-8 code graph (local code-only AST extraction, incremental)', inputSchema: { type: 'object', required: ['project_id'], properties: { project_id: { type: 'string' }, force: { type: 'boolean' } } } },
  { name: 'graphify_query', description: 'Search the code graph for files or symbols', inputSchema: { type: 'object', required: ['project_id', 'query'], properties: { project_id: { type: 'string' }, query: { type: 'string' }, limit: { type: 'number' } } } },
  { name: 'graphify_neighbors', description: 'Get files that import or are imported by a given file', inputSchema: { type: 'object', required: ['project_id', 'file'], properties: { project_id: { type: 'string' }, file: { type: 'string' }, depth: { type: 'number' } } } },
  { name: 'graphify_context', description: 'Get a compact graph summary for context handoff', inputSchema: { type: 'object', required: ['project_id'], properties: { project_id: { type: 'string' }, files: { type: 'array', items: { type: 'string' } } } } },
  { name: 'graphify_save_memory', description: 'Save YOUR implementation summary of a file, bound to the file\'s current SHA-256. Call after you create or change a file. file_path is project-relative.', inputSchema: { type: 'object', required: ['file_path', 'purpose'], properties: { project_id: { type: 'string' }, task_id: { type: 'string' }, file_path: { type: 'string' }, purpose: { type: 'string', description: 'What the file is for (max 500 chars)' }, details: { type: 'string', description: 'Important implementation details (max 2000)' }, symbols: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, purpose: { type: 'string' } }, required: ['name'] } }, dependencies: { type: 'array', items: { type: 'string' } }, related: { type: 'array', items: { type: 'string' } }, decisions: { type: 'array', items: { type: 'string' } }, limitations: { type: 'array', items: { type: 'string' } }, expected_sha256: { type: 'string', description: 'Optional: SHA-256 of the file you read; the save fails if the file has changed' } } } },
  { name: 'graphify_get_memory', description: 'Get a file\'s implementation summary. Returns state verified|stale|missing|deleted; only "verified" summaries match the current file hash.', inputSchema: { type: 'object', required: ['file_path'], properties: { project_id: { type: 'string' }, file_path: { type: 'string' } } } },
  { name: 'graphify_task_context', description: 'Bounded, task-specific Graphify-8 context (related nodes, affected components, optional shortest path / symbol details) plus memory state of the task\'s files. Use instead of reading the whole project.', inputSchema: { type: 'object', properties: { project_id: { type: 'string' }, task_id: { type: 'string' }, files: { type: 'array', items: { type: 'string' } }, symbols: { type: 'array', items: { type: 'string' } }, path_between: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 2 }, token_budget: { type: 'number' } } } },
  { name: 'graphify_memory_status', description: 'Count valid, stale, missing and deleted implementation summaries (project-wide, or for one task) with continuation context estimates.', inputSchema: { type: 'object', properties: { project_id: { type: 'string' }, task_id: { type: 'string' } } } },
  { name: 'graphify8_query', description: 'Graphify-8: search the code knowledge graph (BFS/DFS) for a question or keyword', inputSchema: { type: 'object', required: ['question'], properties: { project_id: { type: 'string' }, question: { type: 'string' }, mode: { type: 'string', enum: ['bfs', 'dfs'] }, depth: { type: 'number' }, token_budget: { type: 'number' }, seeds: { type: 'array', items: { type: 'string' } } } } },
  { name: 'graphify8_affected', description: 'Graphify-8: reverse dependency analysis - what is impacted by changing a node/file', inputSchema: { type: 'object', required: ['target'], properties: { project_id: { type: 'string' }, target: { type: 'string' }, depth: { type: 'number' }, relations: { type: 'array', items: { type: 'string' } } } } },
  { name: 'graphify8_node', description: 'Graphify-8: full details of a node by label, id or file path', inputSchema: { type: 'object', properties: { project_id: { type: 'string' }, label: { type: 'string' }, node_id: { type: 'string' } } } },
  { name: 'graphify8_section', description: 'Graphify-8: text of a Markdown section/page', inputSchema: { type: 'object', properties: { project_id: { type: 'string' }, label: { type: 'string' }, node_id: { type: 'string' }, max_chars: { type: 'number' } } } },
  { name: 'graphify8_neighbors', description: 'Graphify-8: direct neighbors of a node with edge details', inputSchema: { type: 'object', properties: { project_id: { type: 'string' }, label: { type: 'string' }, node_id: { type: 'string' }, relation_filter: { type: 'string' }, token_budget: { type: 'number' } } } },
  { name: 'graphify8_communities', description: 'Graphify-8: nodes in a community', inputSchema: { type: 'object', required: ['community_id'], properties: { project_id: { type: 'string' }, community_id: { type: 'number' }, token_budget: { type: 'number' } } } },
  { name: 'graphify8_hubs', description: 'Graphify-8: most connected nodes (core abstractions)', inputSchema: { type: 'object', properties: { project_id: { type: 'string' }, top_n: { type: 'number' } } } },
  { name: 'graphify8_stats', description: 'Graphify-8: graph statistics', inputSchema: { type: 'object', properties: { project_id: { type: 'string' } } } },
  { name: 'graphify8_path', description: 'Graphify-8: shortest dependency path between two nodes', inputSchema: { type: 'object', required: ['source', 'target'], properties: { project_id: { type: 'string' }, source: { type: 'string' }, target: { type: 'string' }, max_hops: { type: 'number' }, undirected: { type: 'boolean' } } } },
  { name: 'register_worker', description: 'Register this worker session', inputSchema: { type: 'object', required: ['worker_id', 'name'], properties: { worker_id: { type: 'string' }, name: { type: 'string' } } } },
  { name: 'update_worker_status', description: 'Update worker status', inputSchema: { type: 'object', required: ['worker_id', 'status'], properties: { worker_id: { type: 'string' }, status: { type: 'string' } } } },
  { name: 'bundle_status', description: 'Project bundle: progress, findings count, riskiest pending chunks and latest findings. Start here when you are given a bundle code (GH-XXXX-XXXX). Read it first so you continue where the previous Claude stopped.', inputSchema: { type: 'object', required: ['code'], properties: { code: { type: 'string', description: 'Bundle code, e.g. GH-7K2M-QX4P' } } } },
  { name: 'bundle_next', description: 'Project bundle: claim the highest-risk unaudited chunk(s) (up to 3) and return the source with line numbers plus which files it uses and which use it. Audit it, then call bundle_done.', inputSchema: { type: 'object', required: ['code'], properties: { code: { type: 'string' }, n: { type: 'number', description: '1-3, default 1' }, only: { type: 'string', description: 'Only files under this path prefix, e.g. "src/"' } } } },
  { name: 'bundle_show', description: 'Project bundle: lines from..to of one file (max 400 lines) for extra context around a chunk.', inputSchema: { type: 'object', required: ['code', 'file'], properties: { code: { type: 'string' }, file: { type: 'string', description: 'Exact path as shown by bundle_next' }, from: { type: 'number' }, to: { type: 'number' } } } },
  { name: 'bundle_add_finding', description: 'Project bundle: save ONE verified bug to the shared ledger immediately (another Claude will see it). Duplicates at the same place are rejected.', inputSchema: { type: 'object', required: ['code', 'file', 'line', 'severity', 'title', 'why'], properties: { code: { type: 'string' }, file: { type: 'string' }, line: { type: 'number' }, severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] }, confidence: { type: 'string', enum: ['confirmed', 'likely', 'suspect'] }, title: { type: 'string' }, why: { type: 'string', description: 'What breaks, with the input that triggers it' }, fix: { type: 'string' }, chunk: { type: 'string', description: 'Chunk id from bundle_next' } } } },
  { name: 'bundle_done', description: 'Project bundle: mark chunks as audited. Supply the claim_tokens returned by bundle_next; only the owning Claude connection may complete its lease.', inputSchema: { type: 'object', required: ['code', 'chunk_ids', 'claim_tokens'], properties: { code: { type: 'string' }, chunk_ids: { type: 'array', items: { type: 'string' } }, claim_tokens: { type: 'object', additionalProperties: { type: 'string' } } } } },
  { name: 'bundle_renew', description: 'Project bundle: renew your active chunk leases before they expire. Supply the claim_tokens returned by bundle_next.', inputSchema: { type: 'object', required: ['code', 'chunk_ids', 'claim_tokens'], properties: { code: { type: 'string' }, chunk_ids: { type: 'array', items: { type: 'string' } }, claim_tokens: { type: 'object', additionalProperties: { type: 'string' } } } } },
  { name: 'get_worker_status', description: 'Get status of a worker', inputSchema: { type: 'object', required: ['worker_id'], properties: { worker_id: { type: 'string' } } } },
  { name: 'list_workers', description: 'List all workers and their status', inputSchema: { type: 'object', properties: {} } },
  { name: 'create_task', description: 'Create a new task in a project (use for follow-up work you discover)', inputSchema: { type: 'object', required: ['project_id', 'title', 'description'], properties: { project_id: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' }, objective: { type: 'string' }, acceptance: { type: 'string' }, priority: { type: 'number' } } } },
  { name: 'cancel_task', description: 'Cancel a task that is no longer needed', inputSchema: { type: 'object', required: ['task_id'], properties: { task_id: { type: 'string' }, reason: { type: 'string' } } } },
  { name: 'resume_task', description: 'One-call resume: claims an unfinished task for this worker and returns, in ONE response, the task, latest checkpoint, handoff, git status and hash-verified Graphify memory (which files have verified summaries, which must be read, bounded dependency context).', inputSchema: { type: 'object', required: ['task_id', 'worker_id'], properties: { task_id: { type: 'string' }, worker_id: { type: 'string' } } } },
  { name: 'set_worker_cooldown', description: 'Mark a worker as cooling down (e.g. its Claude account hit its usage limit). Its task becomes waiting_resume so another worker can take it.', inputSchema: { type: 'object', required: ['worker_id'], properties: { worker_id: { type: 'string' }, minutes: { type: 'number' } } } },
  { name: 'mark_worker_available', description: 'Mark a worker as available for new work', inputSchema: { type: 'object', required: ['worker_id'], properties: { worker_id: { type: 'string' } } } },
  { name: 'get_active_project', description: 'Get the active project (id, name) and all projects. Every project tool uses the active project automatically, so you normally never need a project_id.', inputSchema: { type: 'object', properties: {} } },
  { name: 'report_worker_error', description: 'Report that this worker hit an error and cannot continue. Its task becomes waiting_resume.', inputSchema: { type: 'object', required: ['worker_id', 'error'], properties: { worker_id: { type: 'string' }, error: { type: 'string' } } } },
];

// project_id is optional everywhere (defaults to the active project); worker_id defaults to this connection's own worker.
const PROJECT_TOOLS = new Set(['list_tasks', 'get_next_task', 'create_task', 'list_files', 'read_file', 'create_file', 'update_file', 'delete_file', 'search_files', 'get_file_hash', 'git_status', 'git_checkpoint', 'graphify_index', 'graphify_query', 'graphify_neighbors', 'graphify_context', 'graphify8_query', 'graphify8_affected', 'graphify8_node', 'graphify8_section', 'graphify8_neighbors', 'graphify8_communities', 'graphify8_hubs', 'graphify8_stats', 'graphify8_path', 'graphify_save_memory', 'graphify_get_memory', 'graphify_task_context', 'graphify_memory_status']);
const WRITE_TOOLS = new Set(['create_file', 'update_file', 'delete_file', 'git_checkpoint']);
const WORKER_TOOLS = new Set(['claim_task', 'release_task', 'get_next_task', 'save_checkpoint', 'save_handoff', 'report_blocker', 'resume_task']);
for (const t of TOOLS) {
  const sc = t.inputSchema;
  if (sc.required) sc.required = sc.required.filter(k => k !== 'project_id' && !(k === 'worker_id' && WORKER_TOOLS.has(t.name)));
  if (sc.properties?.project_id) sc.properties.project_id = { type: 'string', description: 'Optional. Defaults to the active project (or the project of your current task).' };
  if (sc.properties?.worker_id && WORKER_TOOLS.has(t.name)) sc.properties.worker_id = { type: 'string', description: 'Optional. Defaults to the worker bound to this Claude connection.' };
}
TOOLS.find(t => t.name === 'save_handoff').description = 'Save a handoff and STOP working on this task: it is released so another Claude account can resume it. Include what you completed and what remains.';
TOOLS.find(t => t.name === 'register_worker').inputSchema.required = ['name'];

function need(args, keys) {
  for (const k of keys) {
    if (args[k] === undefined || args[k] === null || (typeof args[k] === 'string' && !args[k].trim())) throw new Error(`Missing required argument: ${k}`);
  }
}

// Every Graphify tool resolves the project from the registered projects table (never a client path),
// honours graphify_enabled, and turns a missing Python runtime into a clear error instead of a crash.
async function graphifyTool(args, workerId, fn) {
  if (!graphify.isEnabled()) return graphify.disabledResponse();
  const project = row('SELECT * FROM projects WHERE id=?', args.project_id);
  if (!project) throw new Error('Project not found');
  const out = await fn(project);
  const tid = args.task_id || (workerId && workers.getWorker(workerId)?.current_task);
  if (tid) memory.noteEvent(tid, workerId, 'context', null, memory.estTokens(JSON.stringify(out))); // estimate of context handed to Claude
  return out;
}
// Memory tools keep working when graph queries are disabled (they only use SQLite + file hashes).
function memoryProject(args) {
  const project = row('SELECT * FROM projects WHERE id=?', args.project_id);
  if (!project) throw new Error('Project not found');
  return project;
}

// ── Tool execution ────────────────────────────────────────────────────────────
async function executeTool(name, args, context = {}) {
  args = { ...(args || {}) };
  emit('mcp:tool_call', { tool: name, args: JSON.stringify(args).slice(0, 200) });

  // The OAuth client is the Claude account. Each client maps to exactly one worker (created on first use if the
  // account has none), so calls such as read_file that carry no worker_id still update the right worker.
  let mappedWorker = null;
  if (context.clientId) {
    mappedWorker = row('SELECT worker_id FROM oauth_clients WHERE client_id=?', context.clientId)?.worker_id || null;
    if (mappedWorker && !workers.getWorker(mappedWorker)) mappedWorker = null;
    if (!mappedWorker && name !== 'register_worker') mappedWorker = workers.ensureForClient(context.clientId);
  }
  if (WORKER_TOOLS.has(name)) {
    if (mappedWorker && args.worker_id && args.worker_id !== mappedWorker) {
      // A prompt from the Workers page names a worker that no Claude connection owns yet: this connection adopts it.
      // A worker owned by a different connection is never taken over.
      const target = workers.getWorker(args.worker_id);
      const owned = target && row('SELECT 1 FROM oauth_clients WHERE worker_id=? AND client_id<>?', target.id, context.clientId);
      if (!target || owned)
        throw new Error(`This Claude connection is worker "${workers.getWorker(mappedWorker).name}" (worker_id ${mappedWorker}). Do not use another worker's id; omit worker_id or use that one.`);
      workers.bindClient(context.clientId, target.id);
      mappedWorker = target.id;
    }
    args.worker_id = args.worker_id || mappedWorker;
    need(args, ['worker_id']);
  }
  const taskBefore = args.task_id ? tasks.getTask(args.task_id) : null;
  const workerId = mappedWorker || args.worker_id || taskBefore?.worker_id || null;
  if (workerId && name !== 'register_worker') {
    // Capture the task before recordActivity can clear an old worker's current_task
    // after another account has claimed it. This lets the ownership check below
    // reject even legacy writes that omitted task_id.
    const workerBeforeActivity = workers.getWorker(workerId);
    const inferredTaskId = taskBefore?.id || workerBeforeActivity?.current_task || null;
    workers.recordActivity(workerId, name);
    // Attribute legacy file-write calls to the worker's task even if an older
    // prompt did not include task_id. New prompts explicitly include it.
    if (!args.task_id && inferredTaskId && ['create_file', 'update_file', 'delete_file', 'graphify_save_memory'].includes(name)) {
      args.task_id = inferredTaskId;
    }
  }

  const assertTaskOwner = taskId => {
    if (!taskId || !workerId) return;
    const task = tasks.getTask(taskId);
    if (!task) throw new Error('Task not found');
    if (!task.worker_id) {
      throw new Error('This task is not claimed by your worker yet. Call resume_task or claim_task before editing files.');
    }
    if (task.worker_id !== workerId) {
      throw new Error(`This task is assigned to another worker. Do not edit it from ${workers.getWorker(workerId)?.name || workerId}.`);
    }
    if (['verification', 'completed', 'failed', 'cancelled', 'blocked'].includes(task.status)) {
      throw new Error(`This task is ${task.status}; do not modify its files until it has been reopened.`);
    }
  };
  if (['create_file', 'update_file', 'delete_file'].includes(name) && args.task_id) assertTaskOwner(args.task_id);

  // The other task-changing tools: reject a worker whose task has since been taken over by someone else
  // (e.g. a stalled account that wakes up after another account resumed). No status check here, because
  // these tools legitimately run on tasks that are blocked, in verification, and so on.
  const assertNotTakenOver = taskId => {
    if (!taskId || !workerId) return;
    const task = tasks.getTask(taskId);
    if (task?.worker_id && task.worker_id !== workerId) {
      throw new Error(`This task is now owned by ${workers.getWorker(task.worker_id)?.name || task.worker_id}. ${workers.getWorker(workerId)?.name || workerId} must not change it.`);
    }
  };
  if (['complete_task', 'save_checkpoint', 'save_handoff', 'update_task', 'release_task', 'report_blocker'].includes(name)) assertNotTakenOver(args.task_id);

  // Project resolution: explicit project_id > the task's project > the worker's current task's project > the active project.
  if (PROJECT_TOOLS.has(name)) {
    const taskProject = args.task_id ? tasks.getTask(args.task_id)?.project_id : null;
    if (args.project_id && taskProject && args.project_id !== taskProject) throw new Error('That task belongs to a different project than project_id.');
    const myTask = workerId && workers.getWorker(workerId)?.current_task;
    const myProject = myTask ? tasks.getTask(myTask)?.project_id : null;
    const proj = workspace.resolveProject(args.project_id || taskProject || myProject || null);
    if (WRITE_TOOLS.has(name) && myProject && proj.id !== myProject)
      throw new Error('Your current task is in another project; writing here is blocked. Finish or release that task first.');
    args.project_id = proj.id;
  }

  switch (name) {
    case 'get_active_project': {
      const p = workspace.resolveProject(null);
      return { active: { id: p.id, name: p.name }, projects: rows('SELECT id,name FROM projects WHERE active=1 ORDER BY created_at DESC') };
    }
    case 'get_task': return tasks.getTask(args.task_id) || { error: 'Task not found' };
    case 'list_tasks': return tasks.listTasks(args.project_id, args.statuses);
    case 'claim_task': {
      const claimed = tasks.claimTask(args.task_id, args.worker_id || workerId);
      const wid = args.worker_id || workerId;
      if (wid) { workers.updateStatus(wid, 'working', { currentTask: args.task_id, mcpStatus: 'connected' }); workers.clearStalledOwners(args.task_id, wid); }
      try { const t = tasks.getTask(args.task_id); const pr = t && row('SELECT * FROM projects WHERE id=?', t.project_id); if (pr) require('../project/autosave').watch(pr); } catch {} // start saving direct edits right away
      return claimed;
    }
    case 'update_task': {
      if (args.status === 'completed') throw new Error('Workers cannot mark tasks completed. Call complete_task; the supervisor verifies it.');
      const nextStatus = (!args.status && Number(args.progress) >= 100) ? 'verification' : (args.status || 'in_progress');
      const updated = tasks.updateStatus(args.task_id, nextStatus, { progress: args.progress, blocked_reason: args.blocked_reason });
      if (nextStatus === 'verification') {
        const held = rows('SELECT id FROM workers WHERE current_task=?', args.task_id);
        if (held.length) {
          run(`UPDATE workers SET status='available',current_task=NULL,stalled_at=NULL,notes=NULL WHERE current_task=?`, args.task_id);
          for (const w of held) emit('worker:updated', { id: w.id, status: 'available', currentTask: null });
        }
      }
      return updated;
    }
    case 'complete_task': {
      need(args, ['task_id', 'summary']);
      const tk0 = tasks.getTask(args.task_id);
      if (!tk0) throw new Error('Task not found');
      try { await require('../project/autosave').flushProject(tk0.project_id); } catch {} // persist pending file changes before the handoff snapshot
      tasks.saveHandoff(args.task_id, workerId || 'worker', { summary: args.summary, filesCreated: args.files_created || [], filesModified: args.files_modified || [], completedSteps: ['Task completed by worker'], pendingSteps: [], nextActions: [] });
      try { const tk = tasks.getTask(args.task_id); const project = row('SELECT * FROM projects WHERE id=?', tk.project_id); if (project) await memory.recordHandoff(project, tk, workerId || 'worker', { summary: args.summary, files_created: args.files_created, files_modified: args.files_modified, completed_steps: ['Task completed by worker'] }); } catch {}
      const t = tasks.updateStatus(args.task_id, 'verification', { progress: 100 });
      const held = rows('SELECT id FROM workers WHERE current_task=?', args.task_id);
      if (held.length) {
        run(`UPDATE workers SET status='available',current_task=NULL,stalled_at=NULL,notes=NULL WHERE current_task=?`, args.task_id);
        for (const w of held) emit('worker:updated', { id: w.id, status: 'available', currentTask: null });
      } else if (workerId) {
        const cur = workers.getWorker(workerId);
        if (cur && cur.notes !== null) {
          run(`UPDATE workers SET notes=NULL WHERE id=?`, workerId);
          emit('worker:updated', { id: workerId, status: cur.status });
        }
      }
      emit('task:completed_by_worker', { taskId: args.task_id, summary: args.summary });
      return t;
    }
    case 'release_task': {
      tasks.saveCheckpoint(args.task_id, args.worker_id, 'Released by worker', { reason: 'Worker released task' });
      return tasks.releaseTask(args.task_id, args.worker_id);
    }
    case 'get_next_task': {
      const next = tasks.getNextTask(args.project_id, args.worker_id || workerId);
      return next || { message: 'No tasks available' };
    }
    case 'report_blocker': {
      tasks.updateStatus(args.task_id, 'blocked', { blocked_reason: args.reason });
      workers.updateStatus(args.worker_id, 'available', { currentTask: null });
      emit('task:blocked', { taskId: args.task_id, reason: args.reason });
      return { blocked: true, reason: args.reason };
    }
    case 'save_checkpoint': {
      const cp = tasks.saveCheckpoint(args.task_id, args.worker_id, args.label, args.data);
      try { // link progress to graph memory; a memory failure must never lose the checkpoint itself
        const t = tasks.getTask(args.task_id); const project = row('SELECT * FROM projects WHERE id=?', t.project_id);
        if (project) cp.memory = memory.recordCheckpoint(project, t, args.worker_id, cp.id, args.data);
      } catch (e) { cp.memory = { recorded: false, error: e.message }; }
      return cp;
    }
    case 'get_latest_checkpoint': return tasks.getLatestCheckpoint(args.task_id) || { message: 'No checkpoints found' };
    case 'save_handoff': {
      need(args, ['task_id', 'summary']);
      const tk0 = tasks.getTask(args.task_id);
      if (!tk0) throw new Error('Task not found');
      try { await require('../project/autosave').flushProject(tk0.project_id); } catch {} // persist pending file changes before the handoff snapshot
      const h = tasks.saveHandoff(args.task_id, args.worker_id, { summary: args.summary, completedSteps: args.completed_steps, pendingSteps: args.pending_steps, filesCreated: args.files_created, filesModified: args.files_modified, decisions: args.decisions, errors: args.errors, nextActions: args.next_actions, gitRef: args.git_ref });
      let mem = null;
      try {
        const tk = tasks.getTask(args.task_id); const project = row('SELECT * FROM projects WHERE id=?', tk.project_id);
        if (project) mem = await memory.recordHandoff(project, tk, args.worker_id, args);
      } catch (e) { mem = { error: e.message }; }
      const t = tasks.handoffRelease(args.task_id, args.worker_id);
      return { handoff: h, memory: mem, task_status: t.status, note: 'Task released for the next Claude account. Stop working on it.' };
    }
    case 'get_handoff': return tasks.getHandoff(args.task_id) || { message: 'No handoff saved yet' };
    case 'list_files': return workspace.listFiles(args.project_id, args.dir);
    case 'read_file': {
      const content = await workspace.readFile(args.project_id, args.file_path);
      const tid = args.task_id || (workerId && workers.getWorker(workerId)?.current_task);
      if (tid) memory.noteEvent(tid, workerId, 'read', String(args.file_path).replace(/\\/g, '/'), memory.estTokens(content)); // for resume metrics
      return { content };
    }
    case 'create_file': return workspace.createFile(args.project_id, args.file_path, args.content, args.task_id);
    case 'update_file': return workspace.updateFile(args.project_id, args.file_path, args.content, args.expected_hash, args.task_id);
    case 'delete_file': return workspace.deleteFile(args.project_id, args.file_path, args.task_id);
    case 'search_files': return workspace.searchFiles(args.project_id, args.query, { ext: args.ext });
    case 'get_file_hash': return { hash: await workspace.getFileHash(args.project_id, args.file_path) };
    case 'git_status': return workspace.gitStatus(args.project_id);
    case 'git_checkpoint': return workspace.gitCheckpoint(args.project_id, args.message);
    case 'graphify_save_memory': {
      if (args.task_id) assertTaskOwner(args.task_id);
      const r = memory.saveMemory(memoryProject(args), args, { workerId });
      return { ...r, note: 'Summary saved and tied to this file hash. It becomes stale automatically if the file changes.' };
    }
    case 'graphify_get_memory': need(args, ['file_path']); return memory.getMemory(memoryProject(args), args.file_path);
    case 'graphify_task_context': {
      const project = memoryProject(args);
      const tid = args.task_id || (workerId && workers.getWorker(workerId)?.current_task) || null;
      const task = tid ? tasks.getTask(tid) : null;
      if (task && task.project_id !== project.id) throw new Error('That task belongs to a different project than project_id.');
      const ctx = await memory.taskContext(project, task, args);
      const mem = tid ? memory.memoryStatus(project, { taskId: tid }) : null;
      const out = { task_id: tid, ...ctx, memory: mem && { counts: mem.counts, stale_files: mem.stale_files, missing_files: mem.missing_files } };
      if (tid) memory.noteEvent(tid, workerId, 'context', null, memory.estTokens(JSON.stringify(out)));
      return out;
    }
    case 'graphify_memory_status': {
      const project = memoryProject(args);
      if (args.task_id && tasks.getTask(args.task_id)?.project_id !== project.id) throw new Error('Task not found in this project');
      return memory.memoryStatus(project, { taskId: args.task_id || null });
    }
    case 'graphify_index': return graphifyTool(args, workerId, project => graphify.legacyIndex(project, { force: !!args.force }));
    case 'graphify_query': need(args, ['query']); return graphifyTool(args, workerId, async project => ({ result: await graphify.legacyQuery(project, String(args.query), args.limit) }));
    case 'graphify_neighbors': need(args, ['file']); return graphifyTool(args, workerId, async project => ({ result: await graphify.legacyNeighbors(project, String(args.file), args.depth) }));
    case 'graphify_context': return graphifyTool(args, workerId, async project => ({ context: await graphify.legacyContext(project, args.files) }));
    case 'graphify8_query': need(args, ['question']); return graphifyTool(args, workerId, async project => ({ result: await graphify.ops.query(project, args) }));
    case 'graphify8_affected': need(args, ['target']); return graphifyTool(args, workerId, async project => ({ result: await graphify.ops.affected(project, args) }));
    case 'graphify8_node': return graphifyTool(args, workerId, async project => ({ result: await graphify.ops.node(project, args) }));
    case 'graphify8_section': return graphifyTool(args, workerId, async project => ({ result: await graphify.ops.section(project, args) }));
    case 'graphify8_neighbors': return graphifyTool(args, workerId, async project => ({ result: await graphify.ops.neighbors(project, args) }));
    case 'graphify8_communities': need(args, ['community_id']); return graphifyTool(args, workerId, async project => ({ result: await graphify.ops.community(project, args) }));
    case 'graphify8_hubs': return graphifyTool(args, workerId, async project => ({ result: await graphify.ops.hubs(project, args) }));
    case 'graphify8_stats': return graphifyTool(args, workerId, async project => ({ result: await graphify.ops.stats(project, args) }));
    case 'graphify8_path': need(args, ['source', 'target']); return graphifyTool(args, workerId, async project => ({ result: await graphify.ops.path(project, args) }));
    case 'register_worker': {
      need(args, ['name']);
      const wid = args.worker_id ? String(args.worker_id).slice(0, 64) : null;
      if (wid && !/^[\w.-]+$/.test(wid)) throw new Error('worker_id may only contain letters, numbers, dot, dash, underscore');
      // Reuse an existing worker (by id, by this connection's mapping, or by name) so an account is never registered twice.
      let w = (wid && workers.getWorker(wid)) || (!wid && mappedWorker && workers.getWorker(mappedWorker)) || workers.findByName(args.name);
      if (w && context.clientId) {
        const owned = row('SELECT 1 FROM oauth_clients WHERE worker_id=? AND client_id<>?', w.id, context.clientId);
        if (owned) throw new Error(`Worker "${w.name}" (${w.id}) is already bound to another Claude connection.`);
      }
      if (!w) w = workers.create(String(args.name).slice(0, 80), wid || undefined);
      // Re-registering must not wipe a worker that is mid-task or deliberately in cooldown/disabled.
      const keep = ['working', 'cooldown', 'disabled', 'possibly_stopped'].includes(w.status);
      const st = keep ? w.status : 'available';
      workers.updateStatus(w.id, st, { mcpStatus: 'connected' });
      if (context.clientId) workers.bindClient(context.clientId, w.id);
      workers.recordActivity(w.id, 'register_worker');
      return { worker_id: w.id, name: w.name, status: st, active_project: workspace.resolveProject(null, { create: false })?.id || null };
    }
    case 'update_worker_status': return workers.updateStatus(args.worker_id, args.status);
    case 'get_worker_status': return workers.getWorker(args.worker_id) || { error: 'Worker not found' };
    case 'list_workers': return workers.listWithConnections();
    case 'create_task': {
      need(args, ['title', 'description']);
      return tasks.create({ projectId: args.project_id, title: String(args.title).slice(0, 200), description: String(args.description), objective: String(args.objective || args.title), acceptance: String(args.acceptance || 'Task completed and verified'), priority: Math.min(10, Math.max(1, Number(args.priority) || 5)) });
    }
    case 'cancel_task': {
      need(args, ['task_id']);
      const t = tasks.getTask(args.task_id);
      if (!t) throw new Error('Task not found');
      if (['completed', 'cancelled'].includes(t.status)) return { message: `Task is already ${t.status}`, task: t };
      return tasks.updateStatus(args.task_id, 'cancelled', { blocked_reason: args.reason ? String(args.reason) : undefined });
    }
    case 'resume_task': {
      need(args, ['task_id']);
      const wid = args.worker_id || workerId;
      need({ worker_id: wid }, ['worker_id']);
      const claimed = tasks.claimTask(args.task_id, wid);
      workers.updateStatus(wid, 'working', { currentTask: args.task_id, mcpStatus: 'connected' });
      workers.clearStalledOwners(args.task_id, wid);
      let git = null;
      try { git = await workspace.gitStatus(claimed.project_id); } catch (e) { git = { error: e.message }; }
      const project = row('SELECT * FROM projects WHERE id=?', claimed.project_id);
      let mem;
      try { mem = project ? await memory.resumeBundle(project, claimed, wid) : { error: 'project not found' }; }
      catch (e) { mem = { error: `memory unavailable: ${e.message}`, needs_source_read: 'unknown - verify files from git_status' }; }
      const cp = tasks.getLatestCheckpoint(args.task_id);
      const resp = {
        task: claimed,
        latest_checkpoint: cp ? { label: cp.label, created_at: cp.created_at, data: String(typeof cp.data === 'string' ? cp.data : JSON.stringify(cp.data)).slice(0, 1200) } : null,
        handoff: tasks.getHandoff(args.task_id) || null,
        git_status: git,
        memory: mem,
        instructions: 'Everything you need to resume is in this response; do not call get_latest_checkpoint, get_handoff, git_status or graphify_context again. Do not trust a summary whose state is not "verified". Read source ONLY for files in memory.needs_source_read, files you are about to modify, and anything that needs original-source verification for correctness or security. Reuse verified summaries as they are and do not redo completed steps. Use graphify_task_context only if you need more graph context. After changing a file, save its summary (graphify_save_memory or file_summaries in save_checkpoint) and save a checkpoint after each meaningful step.',
      };
      memory.noteEvent(args.task_id, wid, 'resume', null, memory.estTokens(JSON.stringify(resp)), { source_files_flagged: Array.isArray(mem.needs_source_read) ? mem.needs_source_read.length : null, summaries_reused: mem.summaries_reused, graph_nodes: mem.metrics?.graph_nodes_retrieved, graph_edges: mem.metrics?.graph_edges_retrieved });
      return resp;
    }
    case 'set_worker_cooldown': {
      need(args, ['worker_id']);
      if (!workers.getWorker(args.worker_id)) throw new Error('Unknown worker_id');
      return workers.setCooldown(args.worker_id, Math.min(24 * 60, Math.max(1, Number(args.minutes) || 60)));
    }
    case 'mark_worker_available': {
      need(args, ['worker_id']);
      if (!workers.getWorker(args.worker_id)) throw new Error('Unknown worker_id');
      return workers.markAvailable(args.worker_id);
    }
    case 'report_worker_error': {
      need(args, ['worker_id', 'error']);
      if (!workers.getWorker(args.worker_id)) throw new Error('Unknown worker_id');
      return workers.updateStatus(args.worker_id, 'error', { notes: String(args.error).slice(0, 1000) });
    }
    case 'bundle_status': need(args, ['code']); return { ...bundles.summary(args.code), how_to_continue: 'Call bundle_next, audit, bundle_add_finding for real bugs, bundle_done for each chunk.' };
    case 'bundle_next': need(args, ['code']); if (!workerId) throw new Error('This Claude connection has no Agent Hub worker identity. Reconnect and register the worker before claiming bundle chunks.'); return bundles.next(args.code, { n: args.n, only: args.only, by: workerId });
    case 'bundle_show': need(args, ['code', 'file']); return bundles.show(args.code, args.file, args.from, args.to);
    case 'bundle_add_finding': need(args, ['code', 'file', 'line', 'severity', 'title', 'why']); return bundles.addFinding(args.code, args, workerId || context.clientId || 'unknown');
    case 'bundle_done': need(args, ['code', 'chunk_ids', 'claim_tokens']); if (!workerId) throw new Error('This Claude connection has no Agent Hub worker identity.'); return bundles.done(args.code, args.chunk_ids, { by: workerId, claim_tokens: args.claim_tokens });
    case 'bundle_renew': need(args, ['code', 'chunk_ids', 'claim_tokens']); if (!workerId) throw new Error('This Claude connection has no Agent Hub worker identity.'); return bundles.renew(args.code, args.chunk_ids, { by: workerId, claim_tokens: args.claim_tokens });
    default: throw new Error(`Unknown tool: ${name}`);
  }
}

// ── JSON-RPC helpers ──────────────────────────────────────────────────────────
function rpcOk(id, result) { return { jsonrpc: '2.0', id, result }; }
function rpcErr(id, code, message) { return { jsonrpc: '2.0', id, error: { code, message } }; }

async function handleRpc(msg, context = {}) {
  const { id, method, params } = msg;
  try {
    if (method === 'initialize') return rpcOk(id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'agent-hub-mcp', version: '1.0.0' } });
    if (method === 'notifications/initialized') return null;
    if (method === 'tools/list') return rpcOk(id, { tools: TOOLS });
    if (method === 'tools/call') {
      const { name, arguments: args } = params;
      const result = await executeTool(name, args || {}, context);
      return rpcOk(id, { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] });
    }
    if (method === 'ping') return rpcOk(id, {});
    return rpcErr(id, -32601, `Method not found: ${method}`);
  } catch (e) {
    emit('mcp:error', { method, error: e.message });
    return rpcErr(id, -32000, e.message);
  }
}

// ── URL helpers ───────────────────────────────────────────────────────────────
function parseQS(str) {
  const out = {};
  for (const part of (str || '').split('&')) {
    const [k, v] = part.split('=');
    if (k) out[decodeURIComponent(k)] = decodeURIComponent((v || '').replace(/\+/g, ' '));
  }
  return out;
}

function readBody(req, max = 64 * 1024) {
  return new Promise((resolve, reject) => {
    // Express may already have parsed JSON request bodies.
    // IMPORTANT: express.json() sets req.body = {} even for form posts it does NOT
    // parse (the PIN form and /oauth/token are form-encoded). So only trust req.body
    // if Express actually consumed the request; otherwise read the raw stream below.
    const alreadyParsed = req.body !== undefined && (req._body === true || req.readableEnded);
    if (alreadyParsed) {
      const body = typeof req.body === 'string'
        ? req.body
        : JSON.stringify(req.body);

      if (Buffer.byteLength(body, 'utf8') > max) {
        return reject(new Error('Body too large'));
      }

      return resolve(body);
    }

    const chunks = [];
    let bytes = 0;
    let rejected = false;

    req.on('data', c => {
      if (rejected) return;
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      bytes += buf.length;
      if (bytes > max) {
        rejected = true;
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (!rejected) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', err => {
      if (!rejected) { rejected = true; reject(err); }
    });
  });
}

// ── OAuth approval page HTML ──────────────────────────────────────────────────
function approvalPage({ client_id, code, state, error }) {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent Hub – Authorize</title>
<style>
body{font-family:system-ui,sans-serif;background:#0f1117;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{background:#1a1d27;border:1px solid #2d3148;border-radius:12px;padding:40px 48px;max-width:420px;width:100%;text-align:center}
h1{font-size:22px;margin:0 0 8px}p{color:#94a3b8;font-size:14px;line-height:1.6;margin:0 0 20px}
.client{background:#22263a;border-radius:6px;padding:8px 16px;font-size:13px;color:#818cf8;margin-bottom:20px;word-break:break-all}
input{width:100%;box-sizing:border-box;padding:12px;margin-bottom:12px;border-radius:8px;border:1px solid #2d3148;background:#0f1117;color:#e2e8f0;font-size:14px}
.btn{display:block;width:100%;padding:12px;border:none;border-radius:8px;font-size:15px;font-weight:600;cursor:pointer;margin-bottom:10px}
.ok{background:#6366f1;color:#fff}.no{background:#22263a;color:#94a3b8;border:1px solid #2d3148}.err{color:#ef4444;font-size:13px;margin-bottom:12px}
</style></head><body><div class="card">
<h1>Authorize Agent Hub</h1>
<p>A Claude account wants access to your tasks, project files, checkpoints and code graph.</p>
<div class="client">${escHtml(client_id || 'Claude connector')}</div>
${error ? `<div class="err">${escHtml(error)}</div>` : ''}
<form method="POST" action="/oauth/approve">
<input type="hidden" name="code" value="${escHtml(code)}"><input type="hidden" name="state" value="${escHtml(state || '')}">
<input type="text" name="account" maxlength="80" placeholder="Account name, e.g. Claude A (optional)" autocomplete="off">
<input type="password" name="pin" placeholder="Approval PIN (Agent Hub → Settings → token)" autocomplete="off" required>
<button class="btn ok" type="submit">Approve Access</button></form>
<form method="POST" action="/oauth/deny"><input type="hidden" name="code" value="${escHtml(code)}"><input type="hidden" name="state" value="${escHtml(state || '')}">
<button class="btn no" type="submit">Deny</button></form>
</div></body></html>`;
}

function escHtml(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function json(res, status, obj, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
}

// Redirect URIs must be https (or localhost for dev) — never arbitrary schemes.
function okRedirect(u) {
  try { const x = new URL(u); return x.protocol === 'https:' || (x.protocol === 'http:' && /^(localhost|127\.0\.0\.1)$/.test(x.hostname)); }
  catch { return false; }
}

function createServer() {
  return async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    const urlObj = new URL(req.url, 'http://localhost');
    const pathname = urlObj.pathname;

    if (!isLocal(req) && !isHttps(req)) return json(res, 400, { error: 'https_required', error_description: 'Claude connectors use HTTPS only. Use an HTTPS tunnel/URL.' });

    try {
      if (pathname === '/health') return json(res, 200, { status: 'ok', tools: TOOLS.length, https: isHttps(req), base: baseUrl(req) });

      // ── Discovery (RFC 9728 + RFC 8414) ───────────────────────────────────
      if (pathname.startsWith('/.well-known/oauth-protected-resource')) {
        const base = baseUrl(req);
        return json(res, 200, { resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ['header'] });
      }
      if (pathname.startsWith('/.well-known/oauth-authorization-server')) {
        const base = baseUrl(req);
        return json(res, 200, {
          issuer: base, authorization_endpoint: `${base}/oauth/authorize`, token_endpoint: `${base}/oauth/token`,
          registration_endpoint: `${base}/oauth/register`, response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'], scopes_supported: ['mcp'],
        });
      }

      // ── Dynamic client registration (RFC 7591) — Claude registers itself once ──
      if (pathname === '/oauth/register' && req.method === 'POST') {
        let b; try { b = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'invalid_client_metadata' }); }
        const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris : [];
        if (!uris.length || !uris.every(okRedirect)) return json(res, 400, { error: 'invalid_redirect_uri' });
        const client_id = rnd().slice(0, 32);
        run('INSERT INTO oauth_clients(client_id,redirect_uris,name) VALUES(?,?,?)', client_id, JSON.stringify(uris), String(b.client_name || '').slice(0, 100));
        return json(res, 201, { client_id, client_name: b.client_name, redirect_uris: uris, token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] });
      }

      // ── Authorize: show PIN-protected approval page ───────────────────────
      if (pathname === '/oauth/authorize' && req.method === 'GET') {
        const q = Object.fromEntries(urlObj.searchParams);
        const client = row('SELECT * FROM oauth_clients WHERE client_id=?', q.client_id || '');
        if (!client || !JSON.parse(client.redirect_uris).includes(q.redirect_uri)) return json(res, 400, { error: 'invalid_client' });
        if (!q.code_challenge || q.code_challenge_method !== 'S256') return json(res, 400, { error: 'invalid_request', error_description: 'PKCE S256 required' });
        const now = Date.now();
        for (const [k, v] of authCodes) if (!v || now > v.expires) authCodes.delete(k);
        while (authCodes.size >= 500) {
          const oldest = authCodes.keys().next().value;
          if (oldest === undefined) break;
          authCodes.delete(oldest);
        }
        const code = rnd();
        authCodes.set(code, { clientId: q.client_id, redirectUri: q.redirect_uri, challenge: q.code_challenge, approved: false, tries: 0, expires: now + 10 * 60e3 });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(approvalPage({ client_id: client.name || q.client_id, code, state: q.state }));
      }

      if ((pathname === '/oauth/approve' || pathname === '/oauth/deny') && req.method === 'POST') {
        const now = Date.now();
        for (const [k, v] of authCodes) if (!v || now > v.expires) authCodes.delete(k);
        const p = parseQS(await readBody(req));
        const entry = authCodes.get(p.code);
        if (!entry || now > entry.expires) return json(res, 400, { error: 'expired', error_description: 'Close this window and connect again.' });
        const redir = new URL(entry.redirectUri);
        if (p.state) redir.searchParams.set('state', p.state);
        if (pathname === '/oauth/deny') { authCodes.delete(p.code); redir.searchParams.set('error', 'access_denied'); }
        else {
          const pin = get('mcp_token');
          if (!pin || !safeEq(p.pin || '', pin)) {
            if (++entry.tries >= 5) authCodes.delete(p.code);
            res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(approvalPage({ client_id: entry.clientId, code: p.code, state: p.state, error: 'Wrong PIN.' }));
          }
          entry.approved = true;
          entry.account = String(p.account || '').trim().slice(0, 80);
          redir.searchParams.set('code', p.code);
        }
        res.writeHead(302, { Location: redir.toString() }); return res.end();
      }

      // ── Token: authorization_code (PKCE) and refresh_token ────────────────
      if (pathname === '/oauth/token' && req.method === 'POST') {
        const p = parseQS(await readBody(req));
        if (p.grant_type === 'refresh_token') {
          const r = row('SELECT client_id FROM oauth_tokens WHERE refresh=? LIMIT 1', sha(p.refresh_token || ''));
          if (!r) return json(res, 400, { error: 'invalid_grant' });
          run('DELETE FROM oauth_tokens WHERE refresh=? AND expires_at<?', sha(p.refresh_token), Date.now());
          return json(res, 200, issueTokens(r.client_id, p.refresh_token));
        }
        if (p.grant_type !== 'authorization_code') return json(res, 400, { error: 'unsupported_grant_type' });
        const entry = authCodes.get(p.code);
        const verifier = crypto.createHash('sha256').update(p.code_verifier || '').digest('base64url');
        if (!entry || !entry.approved || Date.now() > entry.expires || entry.redirectUri !== p.redirect_uri
            || entry.clientId !== p.client_id || !safeEq(verifier, entry.challenge))
          return json(res, 400, { error: 'invalid_grant' });
        authCodes.delete(p.code);
        workers.ensureForClient(entry.clientId, entry.account); // the account shows up in Workers right away
        emit('mcp:token_issued', { client: entry.clientId.slice(0, 8) + '…' });
        return json(res, 200, issueTokens(entry.clientId));
      }

      // ── MCP endpoint ──────────────────────────────────────────────────────
      if (pathname === '/mcp') {
        const auth = req.headers.authorization || '';
        const accessToken = auth.startsWith('Bearer ') ? auth.slice(7) : null;
        if (!validToken(accessToken)) {
          const base = baseUrl(req);
          return json(res, 401, { error: 'unauthorized' },
            { 'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"` });
        }
        if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
        let msg;
        try { msg = JSON.parse(await readBody(req, 4 * 1024 * 1024)); }
        catch { return json(res, 400, rpcErr(null, -32700, 'Parse error')); }
        const response = await handleRpc(msg, { clientId: clientForToken(accessToken) });
        if (msg.id === undefined || response === null) { res.writeHead(202); return res.end(); }
        return json(res, 200, response);
      }

      res.writeHead(404); res.end('Not found');
    } catch (e) {
      emit('mcp:error', { path: pathname, error: e.message });
      if (!res.headersSent) json(res, 500, { error: 'server_error' }); else res.end();
    }
  };
}

function startMcpServer(port = 3002) {
  const handler = createServer();
  // Optional direct TLS: set TLS_CERT and TLS_KEY (PEM paths). Otherwise use an HTTPS tunnel.
  const server = process.env.TLS_CERT && process.env.TLS_KEY
    ? require('https').createServer({ cert: fs.readFileSync(process.env.TLS_CERT), key: fs.readFileSync(process.env.TLS_KEY) }, handler)
    : http.createServer(handler);
  // Local only unless direct TLS is configured; the HTTPS tunnel connects via localhost.
  server.listen(port, (process.env.TLS_CERT || process.env.NODE_ENV === 'production' || process.env.KOYEB) ? '0.0.0.0' : '127.0.0.1', () => {
    emit('mcp:started', { port });
    console.log(`[MCP] Listening on ${port} (${process.env.TLS_CERT ? 'TLS' : 'plain HTTP — put an HTTPS tunnel in front'})`);
  });
  return server;
}

module.exports = { startMcpServer, createServer, TOOLS, executeTool };
