'use strict';
// Automatic, continuous persistence of a worker's progress. Nothing here depends on Claude calling a tool.
//
// After every file write (and for edits made directly in the project folder, via a watcher):
//   1. the Graphify code graph is refreshed incrementally in the background,
//   2. every changed file gets a hash-verified implementation summary in project memory,
//   3. the task's memory snapshot is updated with the files changed (the worker's steps/decisions are carried over).
// So the next Claude account resumes from verified memory instead of re-reading the project.
//
// Writes are batched: flush ~DEBOUNCE_MS after the last write, and at least every MAX_WAIT_MS during
// continuous work. Disable with setting/env auto_save=false.
const fs = require('fs');
const path = require('path');
const { v4: uuid } = require('uuid');
const { row, run } = require('../db/index');
const { emit } = require('../events/bus');
const { get } = require('../db/settings');
const graphify = require('../graphify/index');
const memory = require('../graphify/memory');

const DEBOUNCE_MS = Number(process.env.AUTOSAVE_DEBOUNCE_MS) || 3000;
const MAX_WAIT_MS = Number(process.env.AUTOSAVE_MAX_WAIT_MS) || 15000;
const AUTOSAVE_GRAPH_WAIT_MS = Number(process.env.AUTOSAVE_GRAPH_WAIT_MS) || 5000;
const CATCHUP_MAX_FILES = 400;
const IGNORE = /(^|[\\/])(\.git|\.agent|node_modules|__pycache__|\.venv|venv|dist|build|\.next|coverage)([\\/]|$)|\.bak$|~$/;
const SOURCE_EXT = /\.(js|mjs|cjs|jsx|ts|tsx|py|html|css|scss|json|md|txt|yml|yaml|toml|sql|sh|java|kt|go|rs|rb|php|c|h|cpp|cs|vue|svelte)$/i;

const log = (...a) => console.log('[autosave]', ...a);
const enabled = () => { const v = String(process.env.AUTO_SAVE ?? get('auto_save') ?? '').toLowerCase(); return v !== 'false' && v !== '0'; };
let watchEnabled = false; // folder watchers are started only by the real server (src/index.js); library/test use relies on tool writes + catch-up scans
const states = new Map();   // projectId -> { pending: Map(taskId -> Map(path -> action)), timer, firstAt, running, watcher }
const S = id => { let s = states.get(id); if (!s) states.set(id, s = { pending: new Map(), timer: null, firstAt: 0, running: null, watcher: null }); return s; };

function schedule(project, s) {
  if (!s.firstAt) s.firstAt = Date.now();
  clearTimeout(s.timer);
  const wait = Math.max(0, Math.min(DEBOUNCE_MS, MAX_WAIT_MS - (Date.now() - s.firstAt)));
  s.timer = setTimeout(() => { flushProject(project.id).catch(e => log('flush failed:', e.message)); }, wait);
  if (s.timer.unref) s.timer.unref();
}

/** Record that a file changed. Cheap and synchronous; the real work happens in the batched flush. */
function noteWrite(project, filePath, action, taskId) {
  if (!enabled() || !project) return;
  try {
    const rel = String(filePath).replace(/\\/g, '/').replace(/^\.\//, '');
    if (IGNORE.test(rel)) return;
    const s = S(project.id);
    const key = taskId || '';
    if (!s.pending.has(key)) s.pending.set(key, new Map());
    s.pending.get(key).set(rel, action);
    schedule(project, s);
    watch(project);
  } catch (e) { log('note failed:', e.message); }
}

// The task a direct (non-tool) edit belongs to: the project's task that is currently held by a worker.
function activeTaskId(projectId) {
  const t = row(`SELECT id FROM tasks WHERE project_id=? AND worker_id IS NOT NULL AND status IN ('assigned','in_progress','checkpointed') ORDER BY updated_at DESC, rowid DESC LIMIT 1`, projectId);
  return t ? t.id : null;
}

/** Watch the project folder so files Claude writes directly (not through the hub tools) are saved too. Best-effort. */
function watch(project) {
  if (!watchEnabled || !enabled() || !project || !project.path) return;
  const s = S(project.id);
  if (s.watcher || s.watchFailed) return;
  try {
    const root = path.resolve(project.path);
    s.watcher = fs.watch(root, { recursive: true }, (evt, name) => {
      if (!name) return;
      const rel = String(name).replace(/\\/g, '/');
      if (IGNORE.test(rel) || !SOURCE_EXT.test(rel)) return;
      let exists = true; try { fs.accessSync(path.join(root, rel)); } catch { exists = false; }
      noteWrite(project, rel, exists ? 'updated' : 'deleted', activeTaskId(project.id));
    });
    s.watcher.on('error', () => { try { s.watcher.close(); } catch {} s.watcher = null; s.watchFailed = true; });
    if (s.watcher.unref) s.watcher.unref();
  } catch (e) { s.watchFailed = true; log('folder watching unavailable here; relying on tool writes and catch-up scans:', e.message); }
}

// Files changed while nothing was watching (e.g. a server restart, or a platform without recursive watch): compare hashes.
function catchUp(project, taskId) {
  const root = path.resolve(project.path), found = [];
  const walk = dir => {
    if (found.length >= CATCHUP_MAX_FILES) return;
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const abs = path.join(dir, e.name), rel = path.relative(root, abs).split(path.sep).join('/');
      if (IGNORE.test(rel + (e.isDirectory() ? '/' : ''))) continue;
      if (e.isDirectory()) walk(abs);
      else if (e.isFile() && SOURCE_EXT.test(e.name) && found.length < CATCHUP_MAX_FILES) {
        const h = memory.sha256(abs); const cur = row(`SELECT file_hash FROM file_memory WHERE project_id=? AND file_path=? AND state IN ('current','stale') ORDER BY saved_at DESC, rowid DESC LIMIT 1`, project.id, rel);
        if (h !== null && (!cur || cur.file_hash !== h)) found.push(rel);
      }
    }
  };
  walk(root);
  const s = S(project.id); const key = taskId || '';
  if (!s.pending.has(key)) s.pending.set(key, new Map());
  for (const rel of found) if (!s.pending.get(key).has(rel)) s.pending.get(key).set(rel, 'updated');
  return found.length;
}

async function doFlush(project) {
  const s = S(project.id);
  const batch = s.pending; s.pending = new Map(); s.firstAt = 0;
  let files = 0, summaries = 0;
  // 1. graph first, so symbols/dependencies in the summaries are current (bounded wait so slow Graphify never blocks SQLite persistence)
  if (graphify.isEnabled()) {
    const graphWork = Promise.resolve()
      .then(() => graphify.indexProject(project))
      .catch(e => { log('graph refresh skipped:', String(e.message).slice(0, 160)); });
    let t;
    await Promise.race([graphWork, new Promise(r => { t = setTimeout(r, AUTOSAVE_GRAPH_WAIT_MS); })]);
    clearTimeout(t);
  }
  for (const [taskId, changes] of batch) {
    const task = taskId ? row('SELECT * FROM tasks WHERE id=?', taskId) : null;
    const workerId = task ? task.worker_id : null;
    const by = { created: [], modified: [], deleted: [] };
    for (const [rel, action] of changes) {
      files++;
      // Edits made directly in the folder never went through create/update_file, so they have no change-log row yet;
      // without one the task manifest (and therefore the next account's resume bundle) would not list the file.
      if (task && !row('SELECT 1 FROM file_changes WHERE task_id=? AND file_path=? LIMIT 1', taskId, rel))
        run('INSERT INTO file_changes(id,project_id,task_id,worker_id,file_path,action) VALUES(?,?,?,?,?,?)', uuid(), project.id, taskId, workerId, rel, action === 'deleted' ? 'deleted' : (action === 'created' ? 'created' : 'updated'));
      if (action === 'deleted') { by.deleted.push(rel); continue; }
      (action === 'created' ? by.created : by.modified).push(rel);
      try { const r = memory.autoRemember(project, rel, { taskId, workerId }); if (r && r.state) summaries++; } catch (e) { log(`summary skipped for ${rel}:`, e.message); }
    }
    if (!task) continue;
    // 2. memory snapshot for the task. It is stored in task memory only, NOT in the worker's own checkpoints list:
    //    get_latest_checkpoint must keep returning what the worker saved, and the task status must not change.
    try { memory.recordAutoCheckpoint(project, task, workerId, null, by); } catch (e) { log('memory snapshot skipped:', e.message); }
  }
  if (files) { emit('project:autosaved', { projectId: project.id, files, summaries }); log(`saved ${files} change(s), ${summaries} summar${summaries === 1 ? 'y' : 'ies'} (${project.name || project.id})`); }
}

/** Save everything pending for a project now. Safe to call any time; calls are serialised. */
async function flushProject(projectId, { catchUp: doCatchUp = false } = {}) {
  if (!enabled()) return;
  const project = row('SELECT * FROM projects WHERE id=?', projectId);
  if (!project) return;
  const s = S(projectId);
  clearTimeout(s.timer);
  if (s.running) { try { await s.running; } catch {} }
  if (doCatchUp) { try { catchUp(project, activeTaskId(projectId)); } catch (e) { log('catch-up failed:', e.message); } watch(project); }
  if (!s.pending.size) return;
  s.running = doFlush(project).finally(() => { s.running = null; });
  return s.running;
}

function enableWatching() { watchEnabled = true; }
async function flushAll() { for (const id of [...states.keys()]) { try { await flushProject(id); } catch {} } }

function stopProject(projectId) {
  const s = states.get(projectId);
  if (!s) return;
  clearTimeout(s.timer);
  try { s.watcher && s.watcher.close(); } catch {}
  states.delete(projectId);
}

function stop() { for (const s of states.values()) { clearTimeout(s.timer); try { s.watcher && s.watcher.close(); } catch {} } states.clear(); }

module.exports = { noteWrite, flushProject, flushAll, watch, enableWatching, stopProject, stop, enabled };
