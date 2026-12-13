'use strict';
const tasks = require('../tasks/manager');
const workers = require('./registry');
const graphify = require('../graphify/index');
const { row, rows } = require('../db/index');
const { get } = require('../db/settings');

function getServerUrl() { return require('../util/url').publicUrl(); }

async function initialPrompt(taskId, workerId) {
  const task = tasks.getTask(taskId);
  const worker = workers.getWorker(workerId);
  const project = row('SELECT * FROM projects WHERE id=?', task?.project_id);
  const serverUrl = getServerUrl();

  // Graphify context
  let graphCtx = '';
  if (project) {
    const rep = await graphify.report(project, 1500);
    if (rep) graphCtx = `\nCODEBASE GRAPH:\n${rep}`;
  }

  return `You are a coding worker connected to a shared MCP server.
Your worker name: ${worker?.name || workerId}
Your worker ID: ${workerId}
MCP server: ${serverUrl}

YOUR ASSIGNED TASK
Task ID: ${taskId}
Title: ${task?.title || 'Unknown'}
Objective: ${task?.objective || ''}
Description: ${task?.description || ''}
Acceptance criteria: ${task?.acceptance || ''}
Project ID: ${task?.project_id || ''}
Project: ${project?.name || ''} (${project?.path || ''})
${graphCtx}

INSTRUCTIONS
1. Call register_worker with worker_id="${workerId}" and your worker name if this Claude account has not registered yet.
2. Call get_task with task_id="${taskId}" to load your full task details.
3. Call claim_task(task_id="${taskId}", worker_id="${workerId}") to confirm this account owns the task and mark it active.
4. Call graphify_context with project_id="${task?.project_id || ''}" to understand the codebase structure relevant to your task.
5. Use list_files with project_id="${task?.project_id || ''}" and read relevant files with read_file before editing them.
6. Use update_file or create_file to make changes. Include project_id="${task?.project_id || ''}" and task_id="${taskId}" in every create_file, update_file and delete_file call.
7. Agent Hub also saves your file changes automatically (a checkpoint, a hash-verified summary per file and a refreshed code graph), but those automatic summaries are only derived from the code: your own steps, decisions and purposes are what make the handoff good. After each meaningful change, call save_checkpoint with completed_steps, pending_steps and decisions in data, plus file_summaries (a short implementation summary for each file you created or changed: file_path, purpose, details, symbols, dependencies). These summaries are saved to shared project memory, hash-verified, so the next Claude account can continue without re-reading your files. Never write a summary for code you did not verify.
8. Update task progress with update_task (progress 0-100).
9. If you encounter blockers, call report_blocker.
10. When finished, call complete_task with a summary of all changes made.

RULES
- Never claim a step is done unless you verified the actual file contents.
- Save checkpoints before risky changes.
- Do not rebuild things the previous worker already completed.
- Do not delete existing functionality without explicit instruction.
- Keep checkpoints compact - describe what changed, not the full code.

Start by calling get_task with task_id="${taskId}" now.`;
}

function resumePrompt(taskId, workerId) {
  const task = tasks.getTask(taskId);
  const worker = workers.getWorker(workerId);
  const handoff = tasks.getHandoff(taskId);
  const checkpoint = tasks.getLatestCheckpoint(taskId);
  const project = row('SELECT * FROM projects WHERE id=?', task?.project_id);
  const serverUrl = getServerUrl();
  let handoffBlock = '';
  if (handoff) {
    handoffBlock = `
HANDOFF FROM PREVIOUS WORKER (${handoff.from_worker || 'unknown'})
Summary: ${handoff.summary}
Completed steps: ${(handoff.completed_steps || []).join(', ') || 'none'}
Pending steps: ${(handoff.pending_steps || []).join(', ') || 'none'}
Files touched: ${(handoff.files_created || []).length} created, ${(handoff.files_modified || []).length} modified (the verified per-file state is in the resume_task response)
Key decisions: ${(handoff.decisions || []).join(', ') || 'none'}
Errors encountered: ${(handoff.errors || []).join(', ') || 'none'}
Next actions: ${(handoff.next_actions || []).join(', ') || 'none'}
Git ref: ${handoff.git_ref || 'none'}`;
  }

  let checkpointBlock = '';
  if (checkpoint) {
    checkpointBlock = `\nLAST CHECKPOINT (${checkpoint.created_at}):\n${
      typeof checkpoint.data === 'string' ? checkpoint.data.slice(0, 1000) : JSON.stringify(checkpoint.data).slice(0, 1000)
    }`;
  }

  return `Resume an unfinished coding task from the shared MCP server.
Your worker name: ${worker?.name || workerId}
Your worker ID: ${workerId}
MCP server: ${serverUrl}

TASK TO RESUME
Task ID: ${taskId}
Title: ${task?.title || 'Unknown'}
Objective: ${task?.objective || ''}
Full task description: ${task?.description || ''}
Acceptance criteria: ${task?.acceptance || ''}
Current task status: ${task?.status || 'unknown'}
Current progress: ${task?.progress || 0}%
Project ID: ${task?.project_id || ''}
Shared project: ${project?.name || ''} (${project?.path || ''})
${handoffBlock}
${checkpointBlock}

RESUME INSTRUCTIONS
1. If this Claude account has not registered yet, call register_worker with worker_id="${workerId}" and your worker name.
2. Call resume_task ONCE with task_id="${taskId}" and worker_id="${workerId}". Its response already contains the task, latest checkpoint, handoff, git status and hash-verified project memory (memory.files, memory.needs_source_read, memory.pending_steps, memory.dependency_context). Do NOT call get_latest_checkpoint, get_handoff, git_status, list_files or graphify_context afterwards for the same information.
3. Trust only summaries whose state is "verified" (their file hash matches the file on disk). Reuse them instead of re-reading those files.
4. Read source with read_file(project_id="${task?.project_id || ''}", file_path="...") ONLY for: files listed in memory.needs_source_read (changed, stale or unsummarized), files you are about to modify, and any file where correctness or security needs the original source.
5. Work out the unfinished steps from memory.pending_steps, the handoff and the task acceptance criteria. Do not redo completed steps.
6. If you need more graph context, call graphify_task_context(project_id="${task?.project_id || ''}", task_id="${taskId}") (bounded) rather than reading the project.
7. Continue the task. Include project_id="${task?.project_id || ''}" and task_id="${taskId}" on every create_file, update_file and delete_file call.
8. After each meaningful step call save_checkpoint with completed_steps, pending_steps, decisions and file_summaries for the files you changed (or call graphify_save_memory).
9. When finished, call complete_task with a full summary and created/modified file lists.

Never trade correctness for token savings: if a summary is missing, stale or doubtful, read the file.`;
}

module.exports = { initialPrompt, resumePrompt };
