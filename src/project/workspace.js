'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');
const os = require('os');
const { v4: uuid } = require('uuid');
const { promisify } = require('util');
const { row, rows, run } = require('../db/index');
const { emit } = require('../events/bus');
const graphify = require('../graphify/index');
const { get, set } = require('../db/settings');
const autosave = (project, fp, action, taskId) => { try { require('./autosave').noteWrite(project, fp, action, taskId); } catch {} }; // continuous background save (summaries, checkpoint, graph)
const memoryNote = (project, fp, action) => { try { require('../graphify/memory').markChanged(project, fp, action); } catch {} }; // stale-mark summaries on write
const syncRemoteProjects = () => { try { require('../db/pgSync').scheduleBackup({ includeProjects: true }); } catch {} };

const execFileAsync = promisify(execFile);
const git = (cwd, args) => execFileAsync('git', args, { cwd, timeout: 15000 });
const MAX_READ = 1024 * 1024; // 1 MB

function getProject(projectId) {
  return row('SELECT * FROM projects WHERE id=?', projectId);
}

function logFileChange(projectId, taskId, filePath, action) {
  if (!taskId) return;
  const task = row('SELECT worker_id FROM tasks WHERE id=?', taskId);
  if (!task) return; // Do not break a successful filesystem write if an old caller sent a stale task id.
  run('INSERT INTO file_changes(id,project_id,task_id,worker_id,file_path,action) VALUES(?,?,?,?,?,?)',
    uuid(), projectId, taskId, task.worker_id || null, String(filePath), action);
  emit('project:file_change', { projectId, taskId, workerId: task.worker_id || null, filePath, action });
}

function listTaskFileChanges(taskId, limit = 30) {
  return rows('SELECT file_path,action,worker_id,created_at FROM file_changes WHERE task_id=? ORDER BY created_at DESC LIMIT ?',
    taskId, Math.max(1, Math.min(100, Number(limit) || 30)));
}

function resolveSafe(projectPath, filePath) {
  // Prevent path traversal — works on Windows (backslash) and POSIX
  const root = path.resolve(projectPath);
  const abs  = path.resolve(root, filePath);
  // Ensure abs is inside root (add sep so /foo doesn't pass for /foobar)
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new Error(`Path traversal blocked: ${filePath}`);
  }
  // Symlinks inside the project must not lead outside it: check the real location of the
  // nearest existing ancestor.
  let probe = abs;
  while (!fs.existsSync(probe) && probe !== root) probe = path.dirname(probe);
  const real = fs.realpathSync(probe), realRoot = fs.realpathSync(root);
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw new Error(`Path traversal blocked (symlink): ${filePath}`);
  return abs;
}

async function listFiles(projectId, dir = '') {
  const project = getProject(projectId);
  if (!project) throw new Error('Project not found');
  const target = dir ? resolveSafe(project.path, dir) : project.path;
  const entries = fs.readdirSync(target, { withFileTypes: true });
  const skip = new Set(['.git', 'node_modules', '__pycache__', '.agent', 'dist', 'build']);
  return entries
    .filter(e => !skip.has(e.name))
    .map(e => ({ name: e.name, type: e.isDirectory() ? 'dir' : 'file', path: path.join(dir, e.name) }));
}

async function readFile(projectId, filePath) {
  const project = getProject(projectId);
  if (!project) throw new Error('Project not found');
  const abs = resolveSafe(project.path, filePath);
  if (!fs.existsSync(abs)) throw new Error(`File not found: ${filePath}`);
  const stat = fs.statSync(abs);
  if (stat.size > MAX_READ) throw new Error(`File too large (${stat.size} bytes). Read a specific range instead.`);
  return fs.readFileSync(abs, 'utf8');
}

async function createFile(projectId, filePath, content, taskId) {
  const project = getProject(projectId);
  if (!project) throw new Error('Project not found');
  if (typeof content !== 'string') throw new Error('content must be a string');
  const abs = resolveSafe(project.path, filePath);
  if (fs.existsSync(abs)) throw new Error(`File already exists: ${filePath}. Use update_file instead.`);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  graphify.invalidateIndex(project.path);
  memoryNote(project, filePath, 'created');
  logFileChange(projectId, taskId, filePath, 'created');
  autosave(project, filePath, 'created', taskId);
  syncRemoteProjects();
  emit('project:file_created', { projectId, filePath, taskId });
  return { filePath, bytes: content.length };
}

async function updateFile(projectId, filePath, content, expectedHash, taskId) {
  const project = getProject(projectId);
  if (!project) throw new Error('Project not found');
  if (typeof content !== 'string') throw new Error('content must be a string');
  const abs = resolveSafe(project.path, filePath);
  if (!fs.existsSync(abs)) {
    // Auto-create if doesn't exist
    return createFile(projectId, filePath, content, taskId);
  }
  if (expectedHash) {
    const actual = crypto.createHash('sha1').update(fs.readFileSync(abs)).digest('hex');
    if (actual !== expectedHash) throw new Error(`File hash mismatch. File may have been modified by another worker. Re-read and merge changes.`);
  }
  // Backup
  const backup = abs + '.bak';
  fs.copyFileSync(abs, backup);
  try {
    fs.writeFileSync(abs, content, 'utf8');
    fs.unlinkSync(backup);
  } catch (e) {
    fs.copyFileSync(backup, abs);
    fs.unlinkSync(backup);
    throw e;
  }
  graphify.invalidateIndex(project.path);
  memoryNote(project, filePath, 'updated');
  logFileChange(projectId, taskId, filePath, 'updated');
  autosave(project, filePath, 'updated', taskId);
  syncRemoteProjects();
  emit('project:file_updated', { projectId, filePath, taskId });
  return { filePath, bytes: content.length };
}

async function deleteFile(projectId, filePath, taskId) {
  const project = getProject(projectId);
  if (!project) throw new Error('Project not found');
  const abs = resolveSafe(project.path, filePath);
  if (!fs.existsSync(abs)) throw new Error(`File not found: ${filePath}`);
  // Move to .agent/deleted/ instead of hard delete
  const backup = path.join(project.path, '.agent', 'deleted', Date.now() + '_' + path.basename(filePath));
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  fs.renameSync(abs, backup);
  graphify.invalidateIndex(project.path);
  memoryNote(project, filePath, 'deleted');
  logFileChange(projectId, taskId, filePath, 'deleted');
  autosave(project, filePath, 'deleted', taskId);
  syncRemoteProjects();
  emit('project:file_deleted', { projectId, filePath, taskId });
  return { deleted: filePath, backup };
}

async function searchFiles(projectId, query, { ext, maxResults = 30 } = {}) {
  const project = getProject(projectId);
  if (!project) throw new Error('Project not found');
  // Symbol/file lookup is answered by Graphify-8. When Graphify is disabled or its runtime is missing, fall back to a
  // plain filename match (not a code graph) so search_files keeps working.
  if (graphify.isEnabled()) {
    try { return await graphify.searchSymbols(project, query, { ext, maxResults }); }
    catch (e) { if (!(e instanceof graphify.GraphifyUnavailableError)) throw e; }
  }
  const q = String(query).toLowerCase(), skip = new Set(['.git', 'node_modules', '__pycache__', '.agent', 'dist', 'build']);
  const results = [];
  (function walk(dir) {
    let es; try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      if (results.length >= maxResults) return;
      if (skip.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else { const rel = path.relative(project.path, full); if ((!ext || rel.endsWith(ext)) && rel.toLowerCase().includes(q)) results.push({ path: rel, type: 'filename' }); }
    }
  })(project.path);
  return results;
}

async function getFileHash(projectId, filePath) {
  const project = getProject(projectId);
  if (!project) throw new Error('Project not found');
  const abs = resolveSafe(project.path, filePath);
  if (!fs.existsSync(abs)) throw new Error(`File not found: ${filePath}`);
  return crypto.createHash('sha1').update(fs.readFileSync(abs)).digest('hex'); // raw bytes, same as update_file's check
}

async function gitStatus(projectId) {
  const project = getProject(projectId);
  if (!project) throw new Error('Project not found');
  if (!project.git_enabled) return { enabled: false };
  try {
    const { stdout } = await git(project.path, ['status', '--short']);
    return { enabled: true, changes: stdout.trim() };
  } catch (e) {
    return { enabled: true, error: e.message };
  }
}

async function gitCheckpoint(projectId, message) {
  const project = getProject(projectId);
  if (!project) throw new Error('Project not found');
  if (typeof message !== 'string' || !message.trim()) throw new Error('message required');
  try {
    await git(project.path, ['add', '-A']);
    const { stdout: dirty } = await git(project.path, ['status', '--porcelain']);
    // execFile with an argument array: the message is never interpreted by a shell.
    if (dirty.trim()) await git(project.path, ['-c', 'user.name=agent-hub', '-c', 'user.email=agent-hub@localhost',
      'commit', '-m', `agent-hub: ${message.slice(0, 200)}`]);
    const { stdout } = await git(project.path, ['rev-parse', '--short', 'HEAD']);
    const ref = stdout.trim();
    emit('project:git_checkpoint', { projectId, message, ref });
    return { ref, message, committed: !!dirty.trim() };
  } catch (e) {
    return { error: e.message };
  }
}

function dataRoot() {
  return process.env.AGENT_DATA_DIR || path.join(process.env.USERPROFILE || process.env.HOME || os.homedir(), '.agent-hub');
}

/**
 * Create a project folder that Agent Hub manages itself (inside the data directory).
 * This is what lets Gemini start work without the user typing a server folder path.
 */
function createManagedProject(name) {
  const clean = String(name || 'My Project').trim().slice(0, 80) || 'My Project';
  const slug = clean.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'project';
  const id = uuid();
  const dir = path.join(dataRoot(), 'projects', `${slug}-${id.slice(0, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  try { execFileSync('git', ['init'], { cwd: dir, timeout: 10000, stdio: 'ignore' }); } catch { /* git missing: tasks still work, git tools report an error */ }
  run('INSERT INTO projects(id,name,path) VALUES(?,?,?)', id, clean, fs.realpathSync(dir));
  syncRemoteProjects();
  emit('project:added', { id, name: clean, managed: true });
  return row('SELECT * FROM projects WHERE id=?', id);
}

/**
 * The one place that decides which project an operation uses. Order: an explicit id (must exist) ->
 * the saved active project -> the newest project -> (if create) a fresh managed workspace.
 * Whatever is chosen is saved as the active project, so Gemini, the UI and every Claude worker agree.
 */
function resolveProject(projectId, { create = true, name } = {}) {
  if (projectId) {
    const p = row('SELECT * FROM projects WHERE id=? AND active=1', projectId);
    if (!p) throw new Error(`Project not found: ${projectId}`);
    return p;
  }
  let p = get('active_project') && row('SELECT * FROM projects WHERE id=? AND active=1', get('active_project'));
  if (!p) p = row('SELECT * FROM projects WHERE active=1 ORDER BY created_at DESC, rowid DESC LIMIT 1');
  if (!p && create) p = createManagedProject(name || 'My Project');
  if (p && get('active_project') !== p.id) set('active_project', p.id);
  return p || null;
}

module.exports = { resolveProject, createManagedProject, listFiles, readFile, createFile, updateFile, deleteFile, searchFiles, getFileHash, gitStatus, gitCheckpoint, resolveSafe, listTaskFileChanges };
