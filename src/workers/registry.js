'use strict';
const { v4: uuid } = require('uuid');
const { row, rows, run, tx } = require('../db/index');
const { emit } = require('../events/bus');

function create(name, id) {
  id = id || uuid();
  run('INSERT INTO workers(id,name,status) VALUES(?,?,?)', id, name, 'disconnected');
  emit('worker:created', { id, name });
  return getWorker(id);
}

function getWorker(id) { return row('SELECT * FROM workers WHERE id=?', id); }
// A worker whose cooldown time has passed becomes available again by itself.
function expireCooldowns() {
  const r = run(`UPDATE workers SET status='available',cooldown_until=NULL
                 WHERE status='cooldown' AND cooldown_until IS NOT NULL AND cooldown_until <= datetime('now')`);
  if (r.changes) emit('worker:cooldown_over', { count: r.changes });
}

function listAll() { expireCooldowns(); return rows('SELECT * FROM workers ORDER BY name'); }

function listAvailable() {
  expireCooldowns();
  return rows(`SELECT * FROM workers WHERE status IN ('available','connected')
               AND (cooldown_until IS NULL OR cooldown_until < datetime('now'))`);
}

// A worker that is no longer 'working' (usage limit, cooldown, error, manually freed...) must not keep
// owning its task, or the next Claude account can never resume it.
function strandTask(id) {
  const w = getWorker(id);
  if (!w?.current_task) return;
  const r = run(`UPDATE tasks SET status='waiting_resume',worker_id=NULL,updated_at=datetime('now')
                 WHERE id=? AND worker_id=? AND status IN ('assigned','in_progress','checkpointed')`, w.current_task, id);
  if (r.changes) emit('task:stranded', { taskId: w.current_task, workerId: id, reason: 'worker ' + w.status });
  run('UPDATE workers SET current_task=NULL WHERE id=?', id);
}

function updateStatus(id, status, extra = {}) {
  const prev = getWorker(id);
  if (status !== 'working' && prev?.status === 'working') strandTask(id);
  const fields = ['status=?', "last_seen=datetime('now')"];
  const vals = [status];
  if (extra.mcpStatus !== undefined) { fields.push('mcp_status=?'); vals.push(extra.mcpStatus); }
  if (extra.currentTask !== undefined) { fields.push('current_task=?'); vals.push(extra.currentTask); }
  else if (status !== 'working' && prev?.status === 'possibly_stopped') { fields.push('current_task=NULL'); }
  if (extra.cooldownUntil !== undefined) { fields.push('cooldown_until=?'); vals.push(extra.cooldownUntil); }
  if (extra.notes !== undefined) { fields.push('notes=?'); vals.push(extra.notes); }
  if (extra.lastTool !== undefined) { fields.push('last_tool=?'); vals.push(extra.lastTool); }
  if (extra.stalledAt !== undefined) { fields.push('stalled_at=?'); vals.push(extra.stalledAt); }
  else if (status !== 'working' && prev?.status === 'possibly_stopped') { fields.push('stalled_at=NULL'); }
  vals.push(id);
  run(`UPDATE workers SET ${fields.join(',')} WHERE id=?`, ...vals);
  emit('worker:updated', { id, status, ...extra });
  return getWorker(id);
}

/** Record one real MCP command for the Claude account mapped to this worker. */
function recordActivity(id, toolName) {
  if (!id) return null;
  const w = getWorker(id);
  if (!w) return null;

  // A late command from a worker that was only heuristically declared stopped may reclaim
  // its task, but only while nobody else has claimed it. Once another worker owns it, this
  // old session is made available and cannot silently take the task back.
  if (w.status === 'possibly_stopped' && w.current_task) {
    const task = row('SELECT id,status,worker_id FROM tasks WHERE id=?', w.current_task);
    if (task && task.status === 'waiting_resume' && !task.worker_id) {
      const claimed = run(`UPDATE tasks SET status='in_progress',worker_id=?,updated_at=datetime('now')
                          WHERE id=? AND status='waiting_resume' AND worker_id IS NULL`, id, task.id);
      if (claimed.changes) {
        run(`UPDATE workers SET status='working',mcp_status='connected',last_seen=datetime('now'),
             last_tool=?,stalled_at=NULL,notes=NULL WHERE id=?`, String(toolName || '').slice(0, 80), id);
        emit('worker:recovered', { workerId: id, taskId: task.id, reason: 'MCP activity resumed before another worker claimed the task' });
        return getWorker(id);
      }
    }
    if (task?.worker_id && task.worker_id !== id) {
      run(`UPDATE workers SET status='available',mcp_status='connected',last_seen=datetime('now'),
           last_tool=?,current_task=NULL,stalled_at=NULL,notes=NULL WHERE id=?`, String(toolName || '').slice(0, 80), id);
      emit('worker:recovered', { workerId: id, taskId: task.id, reason: 'Old task already claimed by another worker' });
      return getWorker(id);
    }
    // Its task was finished, cancelled or otherwise closed while it was silent: nothing left to recover.
    if (!task || ['completed', 'verification', 'cancelled', 'failed'].includes(task.status)) {
      run(`UPDATE workers SET status='available',mcp_status='connected',last_seen=datetime('now'),
           last_tool=?,current_task=NULL,stalled_at=NULL,notes=NULL WHERE id=?`, String(toolName || '').slice(0, 80), id);
      return getWorker(id);
    }
  }

  run(`UPDATE workers SET last_seen=datetime('now'),mcp_status='connected',last_tool=? WHERE id=?`,
    String(toolName || '').slice(0, 80), id);
  return getWorker(id);
}

/**
 * Once another worker has taken over a task, any worker still flagged 'possibly_stopped' for that
 * task must stop showing as "not responding" (and offering a continuation prompt for a task that is
 * already being worked on). It is parked as 'disconnected', not 'available', so a dead account is not
 * proposed as the next worker. If it really is alive it becomes available again when it re-registers.
 */
function clearStalledOwners(taskId, exceptWorkerId) {
  const old = rows(`SELECT id FROM workers WHERE status='possibly_stopped' AND current_task=? AND id<>?`, taskId, exceptWorkerId || '');
  for (const w of old) {
    run(`UPDATE workers SET status='disconnected',mcp_status='disconnected',current_task=NULL,stalled_at=NULL,
         notes='Its task was taken over by another account.' WHERE id=?`, w.id);
    emit('worker:updated', { id: w.id, status: 'disconnected', reason: 'task taken over' });
  }
  return old.length;
}

/**
 * A no-command timeout is only a heuristic: Claude may be thinking for a long time.
 * Release the task so another account can resume, but retain the old task id on the worker
 * so the dashboard can display the alert and offer a continuation prompt.
 */
function checkForStalledWorkers(timeoutMs = 180000) {
  const seconds = Math.max(60, Math.floor(Number(timeoutMs) / 1000) || 180);
  const stale = rows(`SELECT * FROM workers
    WHERE status='working' AND current_task IS NOT NULL AND last_seen IS NOT NULL
      AND datetime(last_seen) <= datetime('now', ?)` , `-${seconds} seconds`);
  let count = 0;
  for (const w of stale) {
    const task = row('SELECT id,title,status,progress FROM tasks WHERE id=?', w.current_task);
    if (!task || !['assigned','in_progress','checkpointed'].includes(task.status)) continue;
    // A task already at 100% progress is done waiting for verification — never strand it to waiting_resume.
    if (Number(task.progress) >= 100) {
      run(`UPDATE tasks SET status='verification',worker_id=NULL,updated_at=datetime('now') WHERE id=? AND worker_id=?`, task.id, w.id);
      run(`UPDATE workers SET status='available',current_task=NULL,stalled_at=NULL,notes=NULL WHERE id=? AND current_task=?`, w.id, task.id);
      emit('task:updated', { id: task.id, status: 'verification', progress: 100 });
      emit('worker:updated', { id: w.id, status: 'available', currentTask: null, reason: 'task at 100%' });
      continue;
    }
    const released = run(`UPDATE tasks SET status='waiting_resume',worker_id=NULL,updated_at=datetime('now')
                          WHERE id=? AND worker_id=? AND status IN ('assigned','in_progress','checkpointed')`, task.id, w.id);
    if (!released.changes) continue;
    const changed = run(`UPDATE workers SET status='possibly_stopped',mcp_status='stalled',stalled_at=datetime('now'),
                         notes=?,last_tool=COALESCE(last_tool,'')
                         WHERE id=? AND status='working' AND current_task=?`,
      `No MCP activity for ${Math.floor(seconds / 60)} minutes; task released for continuation.`, w.id, task.id);
    if (!changed.changes) continue;
    count++;
    emit('worker:stalled', {
      workerId: w.id, workerName: w.name, taskId: task.id, taskTitle: task.title,
      timeoutMs: seconds * 1000, lastSeen: w.last_seen, lastTool: w.last_tool || null,
      heuristic: true,
      message: `${w.name} has no recent MCP activity. This may mean Claude stopped, but it can also mean Claude is still thinking.`
    });
  }
  return count;
}

function setCooldown(id, minutes = 60) {
  const until = new Date(Date.now() + minutes * 60000).toISOString().replace('T', ' ').slice(0, 19);
  return updateStatus(id, 'cooldown', { cooldownUntil: until });
}

function markAvailable(id) {
  return updateStatus(id, 'available', { cooldownUntil: null, currentTask: null, stalledAt: null, notes: null });
}

// Deleting a worker must not violate the tasks FK or leave tasks owned by nobody-in-particular.
function remove(id) {
  tx(() => {
    run(`UPDATE tasks SET status='waiting_resume',updated_at=datetime('now') WHERE worker_id=? AND status IN ('assigned','in_progress','checkpointed')`, id);
    run('UPDATE tasks SET worker_id=NULL WHERE worker_id=?', id);
    // Removing an account also disconnects its Claude connection(s); otherwise the next sync would just recreate it.
    for (const c of rows('SELECT client_id FROM oauth_clients WHERE worker_id=?', id)) {
      run('DELETE FROM oauth_tokens WHERE client_id=?', c.client_id);
      run('DELETE FROM oauth_clients WHERE client_id=?', c.client_id);
    }
    run('DELETE FROM workers WHERE id=?', id);
  });
  emit('worker:removed', { id });
}

function findByName(name) { return row('SELECT * FROM workers WHERE lower(name)=lower(?)', String(name).trim()); }

/**
 * The worker behind a Claude connection (OAuth client). Uses the existing mapping; otherwise finds a worker with the
 * given name or creates one ("Claude 1", "Claude 2"...), so each connected account gets exactly one identity.
 */
function ensureForClient(clientId, name) {
  const c = row('SELECT worker_id FROM oauth_clients WHERE client_id=?', clientId);
  if (!c) return null;
  if (c.worker_id && getWorker(c.worker_id)) return c.worker_id;
  const wanted = String(name || '').trim().slice(0, 80);
  let w = wanted && findByName(wanted);
  if (!w) {
    let n = 1;
    while (findByName(`Claude ${n}`)) n++;
    w = create(wanted || `Claude ${n}`, `claude-${clientId.slice(0, 8)}`);
    updateStatus(w.id, 'available', { mcpStatus: 'connected' });
  }
  run('UPDATE oauth_clients SET worker_id=? WHERE client_id=?', w.id, clientId);
  return w.id;
}

/** Point a connection at a worker. A placeholder worker it used before is deleted if it never did anything (no duplicates). */
function bindClient(clientId, workerId) {
  const old = row('SELECT worker_id FROM oauth_clients WHERE client_id=?', clientId)?.worker_id;
  run('UPDATE oauth_clients SET worker_id=? WHERE client_id=?', workerId, clientId);
  const w = old && old !== workerId && getWorker(old);
  if (w && !w.current_task && !row('SELECT 1 FROM tasks WHERE worker_id=?', old) && !row('SELECT 1 FROM checkpoints WHERE worker_id=?', old)
      && !row('SELECT 1 FROM oauth_clients WHERE worker_id=?', old)) remove(old);
}

/** Workers plus what the dashboard needs to show them honestly: live connection, idle time, display status. */
function listWithConnections() {
  const now = Date.now();
  // Any connection with a live token but no worker yet (connected before this fix) gets its worker now.
  for (const c of rows(`SELECT client_id FROM oauth_clients c WHERE (worker_id IS NULL OR worker_id NOT IN (SELECT id FROM workers))
      AND EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id=c.client_id AND t.expires_at>?)`, now)) ensureForClient(c.client_id);
  const connRows = rows(`SELECT c.worker_id, COUNT(*) AS n
    FROM oauth_clients c
    WHERE c.worker_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.client_id=c.client_id AND t.expires_at>?)
    GROUP BY c.worker_id`, now);
  const connMap = new Map(connRows.map(r => [r.worker_id, r.n]));
  return listAll().map(w => {
    const connections = connMap.get(w.id) || 0;
    const idle = w.last_seen ? Math.max(0, Math.round((now - Date.parse(w.last_seen.replace(' ', 'T') + 'Z')) / 1000)) : null;
    const connected = connections > 0 || (w.mcp_status === 'connected' && idle !== null && idle < 300);
    const display_status = ['available', 'connected'].includes(w.status) && !connected ? 'disconnected' : w.status;
    return { ...w, connections, connected, idle_seconds: idle, display_status };
  });
}

module.exports = {
  create, getWorker, listAll, listWithConnections, ensureForClient, bindClient, findByName, listAvailable, updateStatus, setCooldown, markAvailable, remove,
  recordActivity, checkForStalledWorkers, clearStalledOwners,
};
