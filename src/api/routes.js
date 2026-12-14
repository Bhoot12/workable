'use strict';
const { v4: uuid } = require('uuid');
const { addSseClient, emit } = require('../events/bus');
const tasks = require('../tasks/manager');
const workers = require('../workers/registry');
const prompts = require('../workers/prompts');
const supervisor = require('../gemini/supervisor');
const { listModels, availableModels, testKey, invalidatePool, poolStatus, lastModel } = require('../gemini/client');
const { publicUrlFromRequest } = require('../util/url');
const crypto = require('crypto');
const { get, set, getAll, getJson, setJson } = require('../db/settings');
const { row, rows, run, tx } = require('../db/index');
const workspace = require('../project/workspace');
const graphify = require('../graphify/index');
const path = require('path');
const fs = require('fs');
const os = require('os');

const { processAttachments } = require('../gemini/attachments');

function wrap(fn) {
  return async (req, res) => {
    try { res.json(await fn(req, res)); }
    catch (e) { res.status(400).json({ error: e.message }); }
  };
}

function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
const maskKey = k => (k.length <= 10 ? '••••' : k.slice(0, 6) + '…' + k.slice(-4));

function setup(app) {

  // ── Admin password (set ADMIN_PASSWORD on Render) ─────────────────────────
  // Without it, anyone who knows your URL could read your approval PIN and change settings.
  app.get('/api/auth/status', (req, res) => res.json({ required: !!process.env.ADMIN_PASSWORD }));
  app.use('/api', (req, res, next) => {
    const pw = process.env.ADMIN_PASSWORD;
    if (!pw) return next();
    const given = req.headers['x-admin-key'] || req.query.key || '';
    if (safeEq(given, pw)) return next();
    res.status(401).json({ error: 'unauthorized' });
  });

  // ── Project bundles (save a big zip once, give Gemini a short code) ───────
  require('../bundles/routes').mount(app, require('express'));

  // ── SSE ───────────────────────────────────────────────────────────────────
  app.get('/api/events', (req, res) => addSseClient(res));

  // ── Chat / Supervisor ─────────────────────────────────────────────────────
  app.post('/api/chat', wrap(async req => {
    const { message, projectId, attachments } = req.body;
    // Validate first: a bad attachment is rejected before anything is saved or sent to Gemini.
    const att = processAttachments(attachments);
    let text = String(message || '').trim();
    if (!text && att) text = 'Please analyze the attached file(s).';
    if (!text) throw new Error('message required');
    // A project is optional now: Gemini can chat freely and creates a workspace when real work starts.
    return supervisor.handleUserMessage(text, projectId || null, att); // no id: the active project is resolved server-side
  }));
  app.get('/api/chat/history', wrap(async () => supervisor.loadHistory(80)));
  app.delete('/api/chat/history', wrap(async () => { supervisor.clearHistory(); return { ok: true }; }));

  // ── Settings ──────────────────────────────────────────────────────────────
  app.get('/api/settings', wrap(async () => {
    const all = getAll();
    // Mask keys
    const keys = getJson('gemini_keys') || [];
    return { ...all, gemini_keys: keys.map(maskKey), gemini_key_count: keys.length };
  }));

  app.post('/api/settings', wrap(async req => {
    const body = req.body;
    if (body.gemini_model !== undefined && body.gemini_model !== '' && body.gemini_model !== 'auto' && body.gemini_model !== get('gemini_model')) {
      // Only save a model Google really lists for these keys; otherwise tell the user instead of saving something that fails later.
      const models = await availableModels();
      if (!models.includes(body.gemini_model)) throw new Error(`"${body.gemini_model}" is not available for your API key.`);
    }
    if (body.gemini_model === 'auto') body.gemini_model = ''; // automatic mode no longer exists
    if (body.active_project && body.active_project !== get('active_project')) workspace.resolveProject(body.active_project); // rejects unknown ids
    if (!body.mcp_token) delete body.mcp_token; // an empty value must not wipe the approval PIN
    const allowed = ['mcp_port', 'api_port', 'gemini_model', 'tunnel_url', 'max_workers',
      'checkpoint_interval_ms', 'worker_stall_timeout_ms', 'worker_monitor_interval_ms', 'graphify_enabled', 'graphify_context_tokens', 'graphify_resume_max_files', 'log_level', 'mcp_token', 'active_project'];
    for (const k of allowed) { if (body[k] !== undefined) set(k, body[k]); }
    // The GET above returns masked keys; a list containing any of them is that echo coming back, so it must not replace the real keys.
    if (Array.isArray(body.gemini_keys) && !body.gemini_keys.some(k => /[…•]/.test(String(k)))) {
      setJson('gemini_keys', body.gemini_keys.map(k => String(k).trim()).filter(Boolean));
      invalidatePool();
    }
    if (body.add_gemini_key) {
      const existing = getJson('gemini_keys') || [];
      existing.push(body.add_gemini_key.trim());
      setJson('gemini_keys', existing);
      invalidatePool();
    }
    if (body.remove_gemini_key_index !== undefined) {
      const existing = getJson('gemini_keys') || [];
      existing.splice(body.remove_gemini_key_index, 1);
      setJson('gemini_keys', existing);
      invalidatePool();
    }
    if (!get('mcp_token')) { set('mcp_token', uuid().replace(/-/g, '')); }
    return { ok: true, gemini_model: get('gemini_model'), active_project: get('active_project') };
  }));

  app.get('/api/settings/token', wrap(async () => {
    let token = get('mcp_token');
    if (!token) { token = uuid().replace(/-/g, ''); set('mcp_token', token); }
    return { token };
  }));

  // Models this account can use right now (looked up live from Google, not a hard-coded list)
  app.get('/api/gemini/models', wrap(async () => {
    const raw = get('gemini_model');
    const saved = raw && raw !== 'auto' ? raw : ''; // '' = nothing selected yet
    try {
      const models = await availableModels();
      const ok = !saved || models.includes(saved);
      return { models, saved, effective: saved || null, saved_available: ok, error: !saved ? 'No model selected yet. Pick one from the list.' : (ok ? null : `The saved model "${saved}" is not available for your keys.`) };
    } catch (e) { // discovery failed: report it, never invent a list
      return { models: [], saved, effective: saved || null, saved_available: null, error: e.message };
    }
  }));

  // Test a stored key (by position) or a key the user is about to add. Keys are never sent back.
  app.post('/api/gemini/test', wrap(async req => {
    const { index, key } = req.body || {};
    const stored = getJson('gemini_keys') || [];
    const k = key ? String(key).trim() : stored[Number(index)];
    if (!k) throw new Error('No key to test');
    const r = await testKey(k);
    return { ok: true, count: r.models.length };
  }));

  app.post('/api/gemini/check-models', wrap(async req => {
    const { key } = req.body;
    if (!key) throw new Error('key required');
    const models = await listModels(key);
    return { models };
  }));

  // ── Projects ──────────────────────────────────────────────────────────────
  app.get('/api/projects', wrap(async () => {
    const active = workspace.resolveProject(null, { create: false });
    return rows('SELECT * FROM projects WHERE active=1 ORDER BY created_at DESC, rowid DESC').map(p => ({ ...p, is_active: p.id === active?.id }));
  }));
  app.get('/api/projects/active', wrap(async () => workspace.resolveProject(null, { create: false })));

  app.post('/api/projects', wrap(async req => {
    const { name, path: projectPath } = req.body;
    if (!name) throw new Error('name required');
    // No folder given: Agent Hub creates and manages one itself (best choice when it runs on Render).
    if (!projectPath) { const p = workspace.createManagedProject(name); workspace.resolveProject(null, { create: false }); return p; }
    if (!path.isAbsolute(projectPath) || !fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory())
      throw new Error(`Must be an absolute path to an existing folder: ${projectPath}`);
    // Claude gets read/write access to this folder, so refuse a drive/filesystem root or your whole home folder.
    const resolved = fs.realpathSync(projectPath);
    if (resolved === path.parse(resolved).root || resolved === os.homedir())
      throw new Error('Pick a specific project folder, not a drive root or your entire home folder.');
    const id = uuid();
    run('INSERT INTO projects(id,name,path) VALUES(?,?,?)', id, name, resolved);
    emit('project:added', { id, name });
    workspace.resolveProject(null, { create: false }); // becomes active if none was
    return row('SELECT * FROM projects WHERE id=?', id);
  }));

  app.delete('/api/projects/:id', wrap(async req => {
    const pid = req.params.id;
    let released = [];
    tx(() => {
      run('UPDATE projects SET active=0 WHERE id=?', pid);
      if (get('active_project') === pid) set('active_project', '');
      released = rows(`SELECT id FROM workers WHERE current_task IN (SELECT id FROM tasks WHERE project_id=?)`, pid);
      if (released.length) {
        run(`UPDATE workers SET status=CASE WHEN status IN ('working','possibly_stopped') THEN 'available' ELSE status END,
             current_task=NULL, stalled_at=NULL, notes=NULL
             WHERE current_task IN (SELECT id FROM tasks WHERE project_id=?)`, pid);
      }
      run(`UPDATE tasks SET status='cancelled', worker_id=NULL, updated_at=datetime('now')
           WHERE project_id=? AND status NOT IN ('completed','cancelled','failed')`, pid);
    });
    try { require('../project/autosave').stopProject(pid); } catch {}
    for (const w of released) emit('worker:updated', { id: w.id, currentTask: null, reason: 'project removed' });
    emit('project:removed', { id: pid });
    return { ok: true };
  }));

  app.post('/api/projects/:id/activate', wrap(async req => {
    workspace.resolveProject(req.params.id); // 404-style error for unknown/removed projects
    set('active_project', req.params.id);
    return { ok: true, active_project: req.params.id };
  }));

  // ── Move files between your device and a project folder on the server ──
  const transfer = require('../project/transfer');
  const projectOr404 = id => { const p = row('SELECT * FROM projects WHERE id=? AND active=1', id); if (!p) throw new Error('Project not found'); return p; };
  app.get('/api/projects/:id/files', wrap(async req => ({ files: transfer.listFiles(projectOr404(req.params.id)) })));
  app.post('/api/projects/:id/upload', wrap(async req => transfer.upload(projectOr404(req.params.id), (req.body || {}).files, { overwrite: !!(req.body || {}).overwrite })));
  app.post('/api/projects/:id/import-zip', require('express').raw({ type: ['application/zip', 'application/x-zip-compressed'], limit: '26mb' }), wrap(async req => transfer.importProjectZip(projectOr404(req.params.id), req.body, { overwrite: req.query.overwrite === 'true', name: String(req.query.name || 'project.zip') })));
  app.get('/api/projects/:id/download', (req, res) => {
    try {
      const p = projectOr404(req.params.id);
      if (req.query.path) { const f = transfer.readOne(p, String(req.query.path)); return res.download(f.abs, f.name); }
      const zip = transfer.zipProject(p);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${p.name.replace(/[^\w.-]+/g, '_')}.zip"`);
      res.send(zip);
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  app.post('/api/projects/:id/graphify', wrap(async req => {
    const project = projectOr404(req.params.id);
    if (!graphify.isEnabled()) return graphify.disabledResponse();
    emit('graphify:indexing', { projectId: project.id });
    const result = await graphify.legacyIndex(project, { force: !!(req.body && req.body.force) });
    if (result && result.indexed === true) emit('graphify:indexed', { projectId: project.id });
    return result;
  }));

  app.get('/api/projects/:id/graphify', wrap(async req => {
    const project = projectOr404(req.params.id);
    return graphify.status(project);
  }));

  // ── Workers ───────────────────────────────────────────────────────────────
  app.get('/api/workers', wrap(async () => workers.listWithConnections()));

  app.post('/api/workers', wrap(async req => {
    const { name } = req.body;
    if (!name) throw new Error('name required');
    return workers.create(name);
  }));

  app.delete('/api/workers/:id', wrap(async req => {
    workers.remove(req.params.id);
    return { ok: true };
  }));

  app.post('/api/workers/:id/status', wrap(async req => {
    const { status, cooldownMinutes } = req.body;
    if (status === 'cooldown') return workers.setCooldown(req.params.id, cooldownMinutes || 60);
    if (status === 'available') return workers.markAvailable(req.params.id);
    return workers.updateStatus(req.params.id, status);
  }));

  app.get('/api/workers/:id/prompts', wrap(async req => {
    const { taskId } = req.query;
    if (!taskId) throw new Error('taskId required');
    return {
      initial: await prompts.initialPrompt(taskId, req.params.id),
      resume: prompts.resumePrompt(taskId, req.params.id),
    };
  }));

  // Extension heartbeat: keeps a busy Claude worker from being falsely marked possibly_stopped
  // while Claude is actively generating/thinking in the browser.
  app.post('/api/workers/:id/heartbeat', wrap(async req => {
    const w = workers.getWorker(req.params.id);
    if (!w) throw new Error('Worker not found');
    const state = String(req.body?.state || 'idle');
    if (state === 'generating') {
      const updated = workers.recordActivity(req.params.id, 'browser:generating');
      return { ok: true, worker: updated };
    }
    if (['available', 'connected'].includes(w.status)) {
      run(`UPDATE workers SET last_seen=datetime('now') WHERE id=?`, req.params.id);
    }
    return { ok: true, worker: workers.getWorker(req.params.id) };
  }));

  // Extension-confirmed exhaustion handoff: puts this worker in cooldown, strands its task to
  // waiting_resume, and notifies other open Chrome profiles via SSE.
  app.post('/api/workers/:id/handoff', wrap(async req => {
    const w = workers.getWorker(req.params.id);
    if (!w) throw new Error('Worker not found');
    const cooldownMinutes = Math.min(1440, Math.max(5, Number(req.body?.cooldownMinutes) || 300));
    const reason = String(req.body?.reason || 'Claude usage limit confirmed by extension').slice(0, 200);
    const prevTaskId = w.current_task || null;
    const updated = workers.setCooldown(req.params.id, cooldownMinutes);
    run(`UPDATE workers SET notes=? WHERE id=?`, reason, req.params.id);
    emit('worker:handoff', { fromWorkerId: req.params.id, fromWorkerName: w.name, taskId: prevTaskId, reason, cooldownMinutes });
    return { ok: true, worker: workers.getWorker(req.params.id) || updated, strandedTaskId: prevTaskId };
  }));

  // Atomic handoff claim for an open, available Chrome profile extension.
  app.post('/api/workers/:id/claim-handoff', wrap(async req => {
    const workerId = req.params.id;
    const includeNew = !!req.body?.includeNew;
    workers.listAvailable(); // expires any finished cooldowns first
    const activeProj = workspace.resolveProject(null, { create: false });
    const statuses = includeNew ? ['waiting_resume', 'waiting_worker', 'ready', 'created'] : ['waiting_resume'];
    const ph = statuses.map(() => '?').join(',');

    const claimed = tx(() => {
      const w = workers.getWorker(workerId);
      if (!w) throw new Error('Worker not found');
      if (!['available', 'connected'].includes(w.status) || w.current_task) return null;
      if (w.cooldown_until && Date.parse(w.cooldown_until.replace(' ', 'T') + 'Z') > Date.now()) return null;

      // Only claim from active (non-deleted) projects; if an active project is selected, scope to it.
      const order = `ORDER BY CASE WHEN t.status='waiting_resume' THEN 0 ELSE 1 END,
                              t.priority ASC, t.created_at ASC LIMIT 1`;
      const projectClause = activeProj ? 'AND t.project_id=?' : '';
      const params = [...(activeProj ? [activeProj.id] : []), ...statuses];
      const cand = row(
        `SELECT t.* FROM tasks t
         JOIN projects p ON p.id=t.project_id
         WHERE p.active=1 ${projectClause} AND COALESCE(t.progress,0) < 100 AND t.status IN (${ph}) AND t.worker_id IS NULL ${order}`,
        ...params
      );
      if (!cand) return null;
      const prevStatus = cand.status;
      const r = run(`UPDATE tasks SET status='assigned', worker_id=?, updated_at=datetime('now')
                     WHERE id=? AND worker_id IS NULL AND status IN (${ph})`, workerId, cand.id, ...statuses);
      if (!r.changes) return null;
      run(`UPDATE workers SET status='working', current_task=?, last_seen=datetime('now'), stalled_at=NULL, notes=NULL WHERE id=?`,
        cand.id, workerId);
      return { task: tasks.getTask(cand.id), isResume: prevStatus === 'waiting_resume' };
    });

    if (!claimed) return { claimed: false };
    workers.clearStalledOwners(claimed.task.id, workerId);
    emit('task:assigned', { id: claimed.task.id, workerId });
    emit('worker:updated', { id: workerId, status: 'working', currentTask: claimed.task.id, reason: 'claimed handoff' });
    const prompt = claimed.isResume
      ? prompts.resumePrompt(claimed.task.id, workerId)
      : await prompts.initialPrompt(claimed.task.id, workerId);
    return { claimed: true, task: claimed.task, prompt, isResume: claimed.isResume };
  }));

  // ── Tasks ─────────────────────────────────────────────────────────────────
  app.get('/api/tasks', wrap(async req => {
    const p = workspace.resolveProject(req.query.projectId || null, { create: false });
    return p ? tasks.listTasks(p.id) : [];
  }));

  app.post('/api/tasks', wrap(async req => {
    const { projectId, title, description, objective, acceptance, priority } = req.body;
    if (!title || !description) throw new Error('title and description required');
    const pid = workspace.resolveProject(projectId || null).id;
    return tasks.create({ projectId: pid, title, description, objective: objective || title, acceptance: acceptance || 'Task completed', priority });
  }));

  app.get('/api/tasks/:id', wrap(async req => tasks.getTask(req.params.id) || (() => { throw new Error('Not found'); })()));

  app.post('/api/tasks/:id/assign', wrap(async req => {
    const { workerId } = req.body;
    if (!workerId) throw new Error('workerId required');
    return tasks.assign(req.params.id, workerId);
  }));

  app.post('/api/tasks/:id/status', wrap(async req => {
    return tasks.updateStatus(req.params.id, req.body.status, req.body);
  }));

  app.delete('/api/tasks/:id', wrap(async req => {
    const tid = req.params.id;
    const t = tasks.getTask(tid);
    if (!t) throw new Error('Task not found');
    let released = [];
    tx(() => {
      released = rows('SELECT id FROM workers WHERE current_task=?', tid);
      if (released.length) {
        run(`UPDATE workers SET status=CASE WHEN status IN ('working','possibly_stopped') THEN 'available' ELSE status END,
             current_task=NULL, stalled_at=NULL, notes=NULL WHERE current_task=?`, tid);
      }
      run('DELETE FROM checkpoints WHERE task_id=?', tid);
      run('DELETE FROM handoffs WHERE task_id=?', tid);
      run('DELETE FROM file_changes WHERE task_id=?', tid);
      run('DELETE FROM tasks WHERE id=?', tid);
    });
    for (const w of released) emit('worker:updated', { id: w.id, currentTask: null, reason: 'task deleted' });
    emit('task:deleted', { id: tid });
    return { ok: true };
  }));

  app.post('/api/tasks/:id/verify', wrap(async req => {
    const result = await supervisor.verifyTask(req.params.id);
    if (result.passed) tasks.updateStatus(req.params.id, 'completed');
    return result;
  }));

  app.get('/api/tasks/:id/checkpoints', wrap(async req => tasks.getCheckpoints(req.params.id)));
  app.get('/api/tasks/:id/handoff', wrap(async req => tasks.getHandoff(req.params.id) || {}));

  // Pick the next available Claude account and prepare a complete continuation prompt.
  // The user still opens that Claude chat and pastes the prompt manually.
  app.get('/api/tasks/:id/continuation', wrap(async req => {
    const task = tasks.getTask(req.params.id);
    if (!task) throw new Error('Task not found');
    if (['completed', 'failed', 'cancelled'].includes(task.status)) {
      return { available: false, reason: `Task is ${task.status}.`, task };
    }
    const nextWorker = workers.listAvailable().find(w => w.id !== task.worker_id) || null;
    if (!nextWorker) {
      return { available: false, reason: 'No other Claude worker is currently available. Mark another account Available or add a worker.', task };
    }
    return {
      available: true,
      task: { id: task.id, title: task.title, status: task.status, progress: task.progress },
      worker: { id: nextWorker.id, name: nextWorker.name },
      timeoutMs: Math.max(60000, Number(get('worker_stall_timeout_ms')) || 180000),
      prompt: prompts.resumePrompt(task.id, nextWorker.id),
    };
  }));

  app.get('/api/tasks/:id/prompts', wrap(async req => {
    const { workerId } = req.query;
    if (!workerId) throw new Error('workerId required');
    return {
      initial: await prompts.initialPrompt(req.params.id, workerId),
      resume: prompts.resumePrompt(req.params.id, workerId),
    };
  }));

  // ── MCP status ────────────────────────────────────────────────────────────
  app.get('/api/mcp/status', wrap(async req => {
    const port = get('mcp_port') || '3002';
    const token = get('mcp_token') || '';
    const url = publicUrlFromRequest(req);
    const clients = rows('SELECT COUNT(*) n FROM oauth_clients')[0]?.n || 0;
    const tokens = rows('SELECT COUNT(*) n FROM oauth_tokens WHERE expires_at>?', Date.now())[0]?.n || 0;
    return { port, url, tunnel_url: url, token_set: !!token, token, tools: require('../mcp/server').TOOLS.length, oauth: true, registered_clients: clients, active_tokens: tokens };
  }));

  // ── Dashboard stats ───────────────────────────────────────────────────────
  app.get('/api/dashboard', wrap(async () => {
    const project = workspace.resolveProject(null, { create: false });
    const projectId = project?.id || null;
    const allWorkers = workers.listWithConnections();
    const tc = projectId ? row(`SELECT
      SUM(CASE WHEN status IN ('in_progress','assigned','checkpointed','waiting_resume') THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN status IN ('created','ready','waiting_worker') THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN status='blocked' THEN 1 ELSE 0 END) AS blocked
      FROM tasks WHERE project_id=?`, projectId) : null;
    const taskStats = {
      ...(projectId ? {
        active: tc?.active || 0,
        pending: tc?.pending || 0,
        completed: tc?.completed || 0,
        blocked: tc?.blocked || 0,
      } : {}),
      stalled: allWorkers.filter(w => w.status === 'possibly_stopped').length,
    };
    const recentEvents = rows('SELECT * FROM events ORDER BY id DESC LIMIT 30');
    return {
      project,
      workers: { total: allWorkers.length, available: allWorkers.filter(w => ['available','connected'].includes(w.display_status)).length, connected: allWorkers.filter(w => w.connected).length, working: allWorkers.filter(w => w.status === 'working').length, cooldown: allWorkers.filter(w => w.status === 'cooldown').length },
      tasks: taskStats,
      setup: {
        gemini_keys: (getJson('gemini_keys') || []).length,
        workers: allWorkers.length,
        claude_connected: rows('SELECT COUNT(*) n FROM oauth_tokens WHERE expires_at>?', Date.now())[0]?.n || 0,
      },
      recentEvents,
    };
  }));

  // ── Live status: one small summary for the info popup (no network calls, cheap to poll) ──
  app.get('/api/status', wrap(async () => {
    const rawModel = get('gemini_model');
    const model = rawModel && rawModel !== 'auto' ? rawModel : '';
    const keys = getJson('gemini_keys') || [];
    const pool = poolStatus();
    const project = workspace.resolveProject(null, { create: false });
    const allWorkers = workers.listWithConnections();
    const cnt = (sql, ...a) => rows(sql, ...a)[0]?.n || 0;
    const tc = project ? row(`SELECT
      SUM(CASE WHEN status IN ('in_progress','assigned','checkpointed','waiting_resume') THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN status IN ('created','ready','waiting_worker') THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN status='blocked' THEN 1 ELSE 0 END) AS blocked,
      SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed
      FROM tasks WHERE project_id=?`, project.id) : null;
    const tasksInfo = project ? {
      active: tc?.active || 0,
      pending: tc?.pending || 0,
      blocked: tc?.blocked || 0,
      completed: tc?.completed || 0,
      running: rows(`SELECT t.id, t.title, t.status, t.progress, w.name AS worker FROM tasks t LEFT JOIN workers w ON w.id=t.worker_id
        WHERE t.project_id=? AND t.status IN (?,?,?,?) ORDER BY t.updated_at DESC LIMIT 5`, project.id, 'in_progress', 'assigned', 'checkpointed', 'waiting_resume'),
    } : null;
    return {
      now: Date.now(),
      uptime: Math.round(process.uptime()),
      gemini: {
        model: model || null,
        last_model: lastModel(),
        keys: keys.length,
        keys_cooling: pool ? pool.filter(k => k.cooling).length : 0,
        keys_rejected: pool ? pool.filter(k => k.rejected).length : 0,
        keys_out_of_quota: pool && model ? pool.filter(k => k.exhausted_models.includes(model)).length : 0,
      },
      claude: {
        connected_tokens: cnt('SELECT COUNT(*) n FROM oauth_tokens WHERE expires_at>?', Date.now()),
        workers: allWorkers.map(w => ({ name: w.name, status: w.display_status, connected: w.connected, working: w.status === 'working', idle_seconds: w.idle_seconds })),
      },
      project: project ? { name: project.name } : null,
      tasks: tasksInfo,
      events: rows('SELECT type, payload, created_at FROM events ORDER BY id DESC LIMIT 8'),
    };
  }));

  // ── System ────────────────────────────────────────────────────────────────
  app.get('/api/system', wrap(async () => ({
    node: process.version,
    uptime: process.uptime(),
    memory: process.memoryUsage(),
    platform: process.platform,
    dataDir: process.env.AGENT_DATA_DIR || path.join(process.env.USERPROFILE || process.env.HOME || os.homedir(), '.agent-hub'),
    persistence: require('../db/index').persistence(),
  })));

  // Restore from a backup file (raw bytes of a .db downloaded with /api/backup). Max 100 MB.
  app.post('/api/restore', (req, res) => {
    const tmp = path.join(os.tmpdir(), `agent-hub-restore-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.db`), chunks = []; let size = 0, done = false;
    const finish = fn => { if (done) return; done = true; try { fn(); } catch (e) { res.status(400).json({ error: e.message }); } finally { try { fs.rmSync(tmp, { force: true }); } catch {} } };
    req.on('data', c => { size += c.length; if (size > 100 * 1024 * 1024) { finish(() => { throw new Error('Backup file is larger than 100 MB.'); }); req.destroy(); } else chunks.push(c); });
    req.on('error', e => finish(() => { throw e; }));
    req.on('end', () => finish(() => {
      if (!size) throw new Error('Send the backup file as the request body.');
      fs.writeFileSync(tmp, Buffer.concat(chunks));
      const R = require('../db/restore');
      res.json(req.query.check ? { valid: true, ...R.validate(tmp) } : R.restoreFrom(tmp)); // ?check=1 is a dry run
    }));
  });

  // Download a consistent SQLite-only copy. Project folders and bundles/<GH> ledgers are filesystem data and are not included.
  app.get('/api/backup', (req, res) => {
    const tmp = path.join(os.tmpdir(), `agent-hub-backup-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.db`);
    try {
      require('../db/index').snapshotTo(tmp);
      res.set('X-Agent-Hub-Backup-Scope', 'sqlite-only');
      res.set('X-Agent-Hub-Backup-Note', 'Project source, big-files imports, bundle metadata/progress/findings and Graphify files require a separate filesystem backup.');
      res.download(tmp, `agent-hub-${new Date().toISOString().slice(0, 10)}.db`, () => { try { fs.rmSync(tmp, { force: true }); } catch {} });
    } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch {} res.status(500).json({ error: e.message }); }
  });
}

module.exports = { setup };
