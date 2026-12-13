#!/usr/bin/env node
'use strict';
// Self-contained integration test – no test framework needed.
// Run: node scripts/test.js
// Requires: npm install already done.

process.env.AGENT_DATA_DIR = require('os').tmpdir() + '/agent-hub-test-' + Date.now();
const fs   = require('fs');
const path = require('path');
fs.mkdirSync(process.env.AGENT_DATA_DIR, { recursive: true });

let pass = 0, fail = 0;
function ok(label, cond, detail = '') {
  if (cond) { console.log('  ✓', label); pass++; }
  else       { console.error('  ✗', label, detail); fail++; }
}
function section(title) { console.log('\n── ' + title); }

// ── Database ─────────────────────────────────────────────────────────────────
section('Database');
const { getDb, row, run } = require('../src/db/index');
const db = getDb();
ok('opens', !!db);
run('INSERT INTO projects(id,name,path) VALUES(?,?,?)', 'proj-1', 'Test Project', process.env.AGENT_DATA_DIR);
const proj = row('SELECT * FROM projects WHERE id=?', 'proj-1');
ok('insert/select project', proj?.name === 'Test Project');

// ── Settings ──────────────────────────────────────────────────────────────────
section('Settings');
const { get, set, getJson, setJson } = require('../src/db/settings');
set('test_key', 'hello');
ok('set/get', get('test_key') === 'hello');
setJson('test_arr', [1,2,3]);
ok('setJson/getJson', JSON.stringify(getJson('test_arr')) === '[1,2,3]');
ok('default port', get('mcp_port') === '3002');

// ── Worker registry ───────────────────────────────────────────────────────────
section('Workers');
const workers = require('../src/workers/registry');
const w1 = workers.create('Claude-1');
ok('create worker', !!w1?.id);
workers.updateStatus(w1.id, 'available');
ok('listAvailable', workers.listAvailable().some(w => w.id === w1.id));
workers.setCooldown(w1.id, 1);
ok('cooldown removes from available', !workers.listAvailable().some(w => w.id === w1.id));
workers.markAvailable(w1.id);
ok('markAvailable restores', workers.listAvailable().some(w => w.id === w1.id));

// ── Task manager ──────────────────────────────────────────────────────────────
section('Tasks');
const tasks = require('../src/tasks/manager');
const t1 = tasks.create({ projectId: 'proj-1', title: 'Build auth', description: 'Add JWT auth', objective: 'Auth works', acceptance: 'Login succeeds' });
ok('create task', !!t1?.id);
ok('initial status', t1.status === 'created');

tasks.assign(t1.id, w1.id);
const assigned = tasks.getTask(t1.id);
ok('assign', assigned?.status === 'assigned' && assigned?.worker_id === w1.id);

tasks.updateStatus(t1.id, 'in_progress', { progress: 30 });
ok('updateStatus + progress', tasks.getTask(t1.id)?.progress === 30);

const cp = tasks.saveCheckpoint(t1.id, w1.id, 'Created login endpoint', { files: ['src/auth.js'], done: ['route'], remaining: ['tests'] });
ok('saveCheckpoint', !!cp?.id);
const latestCp = tasks.getLatestCheckpoint(t1.id);
ok('getLatestCheckpoint', latestCp?.label === 'Created login endpoint');

const hf = tasks.saveHandoff(t1.id, w1.id, {
  summary: 'Auth route done, tests pending',
  completedSteps: ['Created /api/login', 'JWT signing'],
  pendingSteps: ['Write tests', 'Hash passwords'],
  filesCreated: ['src/auth.js'],
  filesModified: ['src/index.js'],
  decisions: ['Used HS256'],
  errors: [],
  nextActions: ['Write test suite'],
});
ok('saveHandoff', !!hf?.task_id);
const hf2 = tasks.getHandoff(t1.id);
ok('getHandoff', Array.isArray(hf2?.pending_steps) && hf2.pending_steps.includes('Write tests'));

// Claim / release — tested inside async block below after workspace tests

// ── Graphify ──────────────────────────────────────────────────────────────────
section('Graphify');
const graphify = require('../src/graphify/index');
// Write a tiny JS project to temp dir
const gDir = path.join(process.env.AGENT_DATA_DIR, 'gtest');
fs.mkdirSync(gDir, { recursive: true });
fs.writeFileSync(path.join(gDir, 'a.js'), `'use strict';\nconst b = require('./b');\nexport function hello() { return b.world(); }`);
fs.writeFileSync(path.join(gDir, 'b.js'), `'use strict';\nexport function world() { return 'world'; }`);
ok('adapter exports Graphify-8 API', typeof graphify.legacyIndex === 'function' && graphify.ENGINE === 'graphify-8');
ok('old JS engine removed', graphify.updateGraph === undefined && graphify.queryGraph === undefined && graphify.cachedIndex === undefined);
ok('storage dir is .agent/graphify8', graphify.OUT_DIR === '.agent/graphify8');

// ── Workspace ─────────────────────────────────────────────────────────────────
section('Workspace');
const ws = require('../src/project/workspace');
// Create a fake project record pointing at gDir
run('INSERT INTO projects(id,name,path) VALUES(?,?,?)', 'proj-ws', 'WS Test', gDir);

(async () => {
  const files = await ws.listFiles('proj-ws');
  ok('listFiles', Array.isArray(files) && files.length > 0);

  const content = await ws.readFile('proj-ws', 'a.js');
  ok('readFile', content.includes('hello'));

  await ws.createFile('proj-ws', 'c.js', `export const c = 42;`);
  ok('createFile', fs.existsSync(path.join(gDir, 'c.js')));

  let dup = false;
  try { await ws.createFile('proj-ws', 'c.js', 'x'); } catch { dup = true; }
  ok('createFile dup blocked', dup);

  await ws.updateFile('proj-ws', 'c.js', `export const c = 99;`);
  const updated = await ws.readFile('proj-ws', 'c.js');
  ok('updateFile', updated.includes('99'));

  const hash = await ws.getFileHash('proj-ws', 'c.js');
  ok('getFileHash', hash.length === 40);

  let hashFail = false;
  try { await ws.updateFile('proj-ws', 'c.js', 'bad', 'wronghash000000000000000000000000000000000'); } catch { hashFail = true; }
  ok('hash mismatch blocked', hashFail);

  const deleted = await ws.deleteFile('proj-ws', 'c.js');
  ok('deleteFile', deleted.deleted === 'c.js' && !fs.existsSync(path.join(gDir, 'c.js')));

  let traversal = false;
  try { await ws.readFile('proj-ws', '../../etc/passwd'); } catch { traversal = true; }
  ok('path traversal blocked', traversal);

  const search = await ws.searchFiles('proj-ws', 'a.js');
  ok('searchFiles', search.some(r => r.path.includes('a.js')));

  // ── Claim / release ───────────────────────────────────────────────────────
  section('Claim / Release');
  const w2 = workers.create('Claude-2');
  workers.markAvailable(w2.id);
  // Reset task to unclaimed state
  run('UPDATE tasks SET status=\'waiting_worker\', worker_id=NULL WHERE id=?', t1.id);
  run('UPDATE workers SET status=\'available\', current_task=NULL WHERE id=?', w1.id);
  const claimed = tasks.claimTask(t1.id, w2.id);
  ok('claimTask', claimed?.worker_id === w2.id);
  let threw = false;
  try { tasks.claimTask(t1.id, w1.id); } catch { threw = true; }
  ok('double-claim blocked', threw);
  tasks.releaseTask(t1.id, w2.id);
  ok('releaseTask', tasks.getTask(t1.id)?.status === 'waiting_worker');
  ok('getNextTask', !!tasks.getNextTask('proj-1', w1.id));

  // ── Prompt generator ─────────────────────────────────────────────────────
  section('Prompts');
  const prompts = require('../src/workers/prompts');
  tasks.updateStatus(t1.id, 'waiting_worker');
  tasks.assign(t1.id, w1.id);
  const ip = await prompts.initialPrompt(t1.id, w1.id);
  ok('initialPrompt contains task ID', ip.includes(t1.id));
  ok('initialPrompt contains worker ID', ip.includes(w1.id));
  ok('initialPrompt has instructions', ip.includes('save_checkpoint'));

  const rp = prompts.resumePrompt(t1.id, w1.id);
  ok('resumePrompt contains task ID', rp.includes(t1.id));
  ok('resumePrompt: single resume_task call, targeted reads, no read-everything order', rp.includes('resume_task ONCE') && rp.includes('needs_source_read') && !/every file named/i.test(rp));
  ok('resumePrompt includes handoff', rp.includes('Auth route done'));

  // ── MCP tool execution ───────────────────────────────────────────────────
  section('MCP Tools');
  const { executeTool } = require('../src/mcp/server');

  const tResult = await executeTool('get_task', { task_id: t1.id });
  ok('MCP get_task', tResult?.id === t1.id);

  const listResult = await executeTool('list_tasks', { project_id: 'proj-1' });
  ok('MCP list_tasks', Array.isArray(listResult));

  const fileResult = await executeTool('read_file', { project_id: 'proj-ws', file_path: 'a.js' });
  ok('MCP read_file', fileResult?.content?.includes('hello'));

  // Without a Python/Graphify-8 runtime the tool must fail with a clear error (never crash); with one it returns text.
  let graphOk = false;
  try { const gr = await executeTool('graphify_query', { project_id: 'proj-ws', query: 'world' }); graphOk = typeof gr?.result === 'string'; }
  catch (e) { graphOk = /Graphify/i.test(e.message); }
  ok('MCP graphify_query (result or clear Graphify error)', graphOk);

  // Use a dedicated task for checkpoint MCP tests to avoid ordering issues
  const mcpTask = tasks.create({ projectId: 'proj-1', title: 'MCP test', description: 'D', objective: 'O', acceptance: 'A' });
  tasks.assign(mcpTask.id, w1.id);
  const cpResult = await executeTool('save_checkpoint', {
    task_id: mcpTask.id, worker_id: w1.id, label: 'MCP test checkpoint',
    data: { done: ['step1'], remaining: ['step2'] }
  });
  ok('MCP save_checkpoint', !!cpResult?.id);

  const latestResult = await executeTool('get_latest_checkpoint', { task_id: mcpTask.id });
  ok('MCP get_latest_checkpoint', latestResult?.label === 'MCP test checkpoint');

  const workerResult = await executeTool('list_workers', {});
  ok('MCP list_workers', Array.isArray(workerResult));

  // ── Event bus ─────────────────────────────────────────────────────────────
  section('Events');
  const bus = require('../src/events/bus');
  let received = null;
  bus.on('test:event', p => { received = p; });
  bus.emit('test:event', { value: 42 });
  ok('emit/on', received?.value === 42);

  // ── Summary ───────────────────────────────────────────────────────────────
  console.log(`\n${'═'.repeat(42)}`);
  console.log(`  ${pass} passed  ${fail} failed`);
  console.log('═'.repeat(42));
  try { require('../src/db/index').closeDb(); } catch {}
  try { fs.rmSync(process.env.AGENT_DATA_DIR, { recursive: true, force: true }); } catch {}
  if (fail > 0) process.exit(1);

})().catch(e => {
  console.error('\nUnhandled error in tests:', e);
  try { require('../src/db/index').closeDb(); } catch {}
  try { fs.rmSync(process.env.AGENT_DATA_DIR, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
