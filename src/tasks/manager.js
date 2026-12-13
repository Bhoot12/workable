'use strict';
const { v4: uuid } = require('uuid');
const { row, rows, run, tx } = require('../db/index');
const { emit } = require('../events/bus');

const VALID_STATUSES = ['created','planning','ready','assigned','in_progress','checkpointed',
  'waiting_worker','waiting_resume','blocked','verification','completed','failed','cancelled'];

function create({ projectId, title, description, objective, acceptance, priority = 5, parentId }) {
  const id = uuid();
  run(`INSERT INTO tasks(id,parent_id,title,description,objective,acceptance,status,priority,project_id)
       VALUES(?,?,?,?,?,?,?,?,?)`,
    id, parentId || null, title, description, objective, acceptance, 'created', priority, projectId);
  emit('task:created', { id, title, status: 'created' });
  return getTask(id);
}

function getTask(id) { return row('SELECT * FROM tasks WHERE id=?', id); }

function listTasks(projectId, statuses) {
  if (statuses?.length) {
    const ph = statuses.map(() => '?').join(',');
    return rows(`SELECT * FROM tasks WHERE project_id=? AND status IN (${ph}) ORDER BY priority,created_at`, projectId, ...statuses);
  }
  return rows('SELECT * FROM tasks WHERE project_id=? ORDER BY priority,created_at', projectId);
}

function updateStatus(id, status, extra = {}) {
  if (!VALID_STATUSES.includes(status)) throw new Error(`Invalid status: ${status}`);
  const fields = ['status=?', "updated_at=datetime('now')"];
  const vals = [status];
  const eventExtra = { ...extra };
  if (extra.progress !== undefined && extra.progress !== null) {
    const p = Number(extra.progress);
    if (Number.isFinite(p)) {
      const clamped = Math.min(100, Math.max(0, p));
      fields.push('progress=?');
      vals.push(clamped);
      eventExtra.progress = clamped;
    }
  }
  if (extra.blocked_reason !== undefined) { fields.push('blocked_reason=?'); vals.push(extra.blocked_reason); }
  if (status === 'completed') { fields.push("completed_at=datetime('now')"); }
  vals.push(id);
  let released = [];
  tx(() => {
    run(`UPDATE tasks SET ${fields.join(',')} WHERE id=?`, ...vals);
    if (['completed', 'cancelled', 'failed'].includes(status)) {
      released = rows('SELECT id FROM workers WHERE current_task=?', id);
      if (released.length) {
        run(`UPDATE workers SET status=CASE WHEN status IN ('working','possibly_stopped') THEN 'available' ELSE status END,
             current_task=NULL,stalled_at=NULL,notes=NULL WHERE current_task=?`, id);
      }
    }
  });
  for (const w of released) emit('worker:updated', { id: w.id, taskId: id, reason: `task ${status}` });
  emit('task:updated', { id, status, ...eventExtra });
  return getTask(id);
}

function _assignInTx(id, workerId) {
  const task = getTask(id);
  if (!task) throw new Error('Task not found');
  const worker = row('SELECT * FROM workers WHERE id=?', workerId);
  if (!worker) throw new Error('Worker not found');
  if (worker.current_task && worker.current_task !== id) {
    run(`UPDATE tasks SET status='waiting_resume',worker_id=NULL,updated_at=datetime('now')
         WHERE id=? AND worker_id=? AND status IN ('assigned','in_progress','checkpointed')`,
      worker.current_task, workerId);
  }
  const cleared = rows('SELECT id,status FROM workers WHERE current_task=? AND id<>?', id, workerId);
  if (cleared.length) {
    run(`UPDATE workers SET
           status=CASE WHEN status='working' THEN 'available' WHEN status='possibly_stopped' THEN 'disconnected' ELSE status END,
           mcp_status=CASE WHEN status='possibly_stopped' THEN 'disconnected' ELSE mcp_status END,
           current_task=NULL,stalled_at=NULL
         WHERE current_task=? AND id<>?`, id, workerId);
  }
  run(`UPDATE tasks SET status='assigned',worker_id=?,updated_at=datetime('now') WHERE id=?`, workerId, id);
  run(`UPDATE workers SET status='working',current_task=?,last_seen=datetime('now'),stalled_at=NULL,notes=NULL WHERE id=?`, id, workerId);
  return cleared;
}

function assign(id, workerId) {
  const cleared = tx(() => _assignInTx(id, workerId));
  for (const w of cleared) emit('worker:updated', { id: w.id, currentTask: null, reason: 'task reassigned' });
  emit('task:assigned', { id, workerId });
  return getTask(id);
}

const OPEN = ['created','ready','waiting_worker','waiting_resume'];
const HELD = ['assigned','in_progress','checkpointed'];

function claimTask(taskId, workerId) {
  // Atomic claim – only succeeds if task is claimable
  const cleared = tx(() => {
    const task = getTask(taskId);
    if (!task) throw new Error('Task not found');
    if (!row('SELECT 1 FROM workers WHERE id=?', workerId)) throw new Error('Unknown worker_id. Call register_worker first.');
    if (!OPEN.includes(task.status) && !HELD.includes(task.status)) throw new Error(`Task ${taskId} is not claimable (status: ${task.status})`);
    if (HELD.includes(task.status) && task.worker_id && task.worker_id !== workerId) {
      // A previous worker that hit its usage limit can't release the task itself, so allow
      // takeover unless that worker is still marked as actively working.
      const owner = row('SELECT name,status FROM workers WHERE id=?', task.worker_id);
      if (owner?.status === 'working')
        throw new Error(`Task is held by working worker "${owner.name}". If that account hit its limit, mark it usage_limit/cooldown in Agent Hub (or have it call release_task).`);
      run(`UPDATE workers SET current_task=NULL WHERE id=? AND current_task=?`, task.worker_id, taskId);
    }
    return _assignInTx(taskId, workerId);
  });
  for (const w of cleared) emit('worker:updated', { id: w.id, currentTask: null, reason: 'task claimed' });
  emit('task:assigned', { id: taskId, workerId });
  return getTask(taskId);
}

function releaseTask(taskId, workerId) {
  const task = getTask(taskId);
  if (!task) throw new Error('Task not found');
  if (['completed', 'cancelled'].includes(task.status)) {
    throw new Error(`Cannot release task in status: ${task.status}`);
  }
  tx(() => {
    run(`UPDATE tasks SET status='waiting_worker',worker_id=NULL,updated_at=datetime('now') WHERE id=?`, taskId);
    run(`UPDATE workers SET status='available',current_task=NULL WHERE id=?`, workerId);
  });
  emit('task:released', { taskId, workerId });
  return getTask(taskId);
}

// A saved handoff means "I am stopping": free the task and the worker so another account can resume it.
function handoffRelease(taskId, workerId) {
  tx(() => {
    run(`UPDATE tasks SET status='waiting_resume',worker_id=NULL,updated_at=datetime('now')
         WHERE id=? AND worker_id=? AND status IN ('assigned','in_progress','checkpointed')`, taskId, workerId);
    run(`UPDATE workers SET status='available',current_task=NULL WHERE id=? AND current_task=?`, workerId, taskId);
  });
  emit('task:handed_off', { taskId, workerId });
  return getTask(taskId);
}

function getNextTask(projectId, workerId) {
  const task = row(
    `SELECT * FROM tasks WHERE project_id=? AND (
       (status IN ('created','ready','waiting_worker','waiting_resume') AND (worker_id IS NULL OR worker_id=?))
       OR (status IN ('assigned','in_progress','checkpointed')
           AND (worker_id=? OR worker_id IN (SELECT id FROM workers WHERE status!='working'))))
     ORDER BY priority,created_at LIMIT 1`,
    projectId, workerId, workerId
  );
  return task || null;
}

function saveCheckpoint(taskId, workerId, label, data) {
  const t = getTask(taskId);
  if (!t) throw new Error('Task not found');
  const id = uuid();
  run('INSERT INTO checkpoints(id,task_id,worker_id,label,data) VALUES(?,?,?,?,?)',
    id, taskId, workerId, label, typeof data === 'string' ? data : JSON.stringify(data));
  // Don't drag finished/blocked/under-verification tasks back to 'checkpointed'.
  if (!['completed','cancelled','failed','blocked','verification'].includes(t.status)) updateStatus(taskId, 'checkpointed', {});
  emit('checkpoint:saved', { id, taskId, label });
  return { id, taskId, label };
}

function getLatestCheckpoint(taskId) {
  return row('SELECT * FROM checkpoints WHERE task_id=? ORDER BY rowid DESC LIMIT 1', taskId);
}

function getCheckpoints(taskId) {
  return rows('SELECT * FROM checkpoints WHERE task_id=? ORDER BY rowid DESC', taskId);
}

function saveHandoff(taskId, fromWorker, data) {
  const id = uuid();
  const existing = row('SELECT id FROM handoffs WHERE task_id=?', taskId);
  if (existing) {
    run(`UPDATE handoffs SET from_worker=?,summary=?,completed_steps=?,pending_steps=?,
         files_created=?,files_modified=?,decisions=?,errors=?,next_actions=?,git_ref=?,updated_at=datetime('now')
         WHERE task_id=?`,
      fromWorker, data.summary, JSON.stringify(data.completedSteps||[]),
      JSON.stringify(data.pendingSteps||[]), JSON.stringify(data.filesCreated||[]),
      JSON.stringify(data.filesModified||[]), JSON.stringify(data.decisions||[]),
      JSON.stringify(data.errors||[]), JSON.stringify(data.nextActions||[]),
      data.gitRef||null, taskId);
  } else {
    run(`INSERT INTO handoffs(id,task_id,from_worker,summary,completed_steps,pending_steps,
         files_created,files_modified,decisions,errors,next_actions,git_ref)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, taskId, fromWorker, data.summary,
      JSON.stringify(data.completedSteps||[]), JSON.stringify(data.pendingSteps||[]),
      JSON.stringify(data.filesCreated||[]), JSON.stringify(data.filesModified||[]),
      JSON.stringify(data.decisions||[]), JSON.stringify(data.errors||[]),
      JSON.stringify(data.nextActions||[]), data.gitRef||null);
  }
  emit('handoff:saved', { taskId, fromWorker });
  return getHandoff(taskId);
}

function getHandoff(taskId) {
  const h = row('SELECT * FROM handoffs WHERE task_id=?', taskId);
  if (!h) return null;
  for (const f of ['completed_steps','pending_steps','files_created','files_modified','decisions','errors','next_actions']) {
    try { h[f] = JSON.parse(h[f]); } catch { h[f] = []; }
  }
  return h;
}

module.exports = {
  create, getTask, listTasks, updateStatus, assign, claimTask, releaseTask,
  getNextTask, handoffRelease, saveCheckpoint, getLatestCheckpoint, getCheckpoints, saveHandoff, getHandoff
};
