# Claude worker inactivity and handoff

## What happens

1. Gemini creates a task from the task description you provide. Start the task with the normal Agent Hub worker prompt and keep the Claude account's Workable MCP connection enabled.
2. Every MCP tool command updates that worker's last-activity time and records the last tool used.
3. By default, Agent Hub checks every 15 seconds. If a worker marked `working` has made no MCP tool call for 3 minutes, Agent Hub marks it `possibly_stopped`, releases its task to `waiting_resume`, and shows an in-app warning.
4. Open **Workers**. Agent Hub selects another available Claude worker and prepares a continuation prompt. Copy it, open that worker's Claude chat, make sure Workable MCP is enabled, and paste the prompt.
5. The next worker calls `resume_task`, receives the task, last checkpoint, handoff and file-change history, checks Git status, then reads the actual shared project files before continuing. It should not restart completed work.

## Settings

The default inactivity timeout is 3 minutes (`worker_stall_timeout_ms=180000`). Change it in **Settings → Advanced**. The monitor interval defaults to 15 seconds (`worker_monitor_interval_ms=15000`) and can be changed through `POST /api/settings`.

## Important limitations

- This is a no-MCP-activity heuristic. It cannot prove Claude crashed or detect an account usage-limit event directly; Claude may simply be thinking for a long time.
- Agent Hub cannot start a Claude chat or paste the prompt into another account. You still open the next account and paste the generated prompt yourself.
- Both Claude accounts must connect to the same Agent Hub server and shared project workspace for the continuation account to see the previous account's files.
- If the original account resumes before another worker claims the task, Agent Hub may safely restore its claim. After another worker claims it, the old account's changes to that task (file writes, checkpoints, handoff, progress, complete/release/blocker) are rejected, and the old account stops showing as "not responding" (it is parked as `disconnected` until it registers again).
