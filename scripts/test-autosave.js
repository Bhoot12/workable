#!/usr/bin/env node
'use strict';
// Tests for automatic progress saving. The Graphify Python engine is STUBBED (indexProject is counted, not run);
// everything else (SQLite, workspace writes, memory, resume bundle, folder watcher) is real.
// Run: node -r ./scripts/test-support/shims.js scripts/test-autosave.js
const os = require('os'), fs = require('fs'), path = require('path');
process.env.AGENT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-autosave-'));
process.env.AUTOSAVE_DEBOUNCE_MS = '150'; process.env.AUTOSAVE_MAX_WAIT_MS = '600';

let pass = 0, fail = 0;
const ok = (l, c, d = '') => { if (c) { console.log('  ✓', l); pass++; } else { console.error('  ✗', l, d); fail++; } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const waitFor = async (fn, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await sleep(50); } return false; };

(async () => {
  const graphify = require('../src/graphify/index');
  let indexCalls = 0; graphify.indexProject = async () => { indexCalls++; return { status: 'stub' }; };
  const { row, rows, run } = require('../src/db/index');
  const workspace = require('../src/project/workspace');
  const tasks = require('../src/tasks/manager');
  const workers = require('../src/workers/registry');
  const memory = require('../src/graphify/memory');
  const autosave = require('../src/project/autosave'); autosave.enableWatching();

  const project = workspace.createManagedProject('AutoDemo');
  const w = workers.register ? workers.register('w-a', 'Claude A') : null;
  if (!row('SELECT 1 FROM workers WHERE id=?', 'w-a')) run(`INSERT INTO workers(id,name,status) VALUES('w-a','Claude A','available')`);
  const task = tasks.create({ projectId: project.id, title: 'Build', description: 'Build the thing', objective: 'o', acceptance: 'a' });
  tasks.claimTask(task.id, 'w-a'); tasks.updateStatus(task.id, 'in_progress', {});
  const mem = f => row(`SELECT * FROM file_memory WHERE project_id=? AND file_path=? AND state IN ('current','stale','deleted') ORDER BY rowid DESC LIMIT 1`, project.id, f);
  const autoCps = () => rows(`SELECT * FROM task_memory WHERE task_id=? AND kind='checkpoint' AND checkpoint_id IS NULL`, task.id); // automatic memory snapshots

  console.log('── writes through the hub tools are saved without any worker action');
  await workspace.createFile(project.id, 'src/server.js', '// HTTP server entry point\nfunction startServer() {}\nclass Router {}\nconst handle = (req) => req;\n', task.id);
  await workspace.createFile(project.id, 'README.md', '# Demo\n## Usage\ntext\n', task.id);
  ok('nothing is saved instantly (batched)', !mem('src/server.js'));
  ok('summary appears automatically after the debounce', await waitFor(() => mem('src/server.js') && mem('README.md')));
  const m = mem('src/server.js');
  ok('summary is hash-verified against the current file', memory.getMemory(project, 'src/server.js').state === 'verified');
  ok('purpose taken from the file header, marked [auto]', /^\[auto\] HTTP server entry point/.test(m.purpose), m.purpose);
  ok('symbols extracted (functions/classes/arrows)', ['startServer', 'Router', 'handle'].every(n => m.symbols.includes(n)), m.symbols);
  ok('graph refreshed in the background', indexCalls >= 1);
  ok('an automatic memory snapshot was recorded for the task', autoCps().length === 1 && JSON.parse(autoCps()[0].data).files.length === 2);
  ok('worker-visible checkpoints untouched (get_latest_checkpoint unaffected)', !tasks.getLatestCheckpoint(task.id));
  ok('auto checkpoint did NOT change the task status', tasks.getTask(task.id).status === 'in_progress');
  const snap = memory.latestSnapshot(task.id, 'checkpoint');
  ok('memory snapshot lists both files with verified summaries', snap && snap.snap.files.length === 2 && snap.snap.files.every(f => f.summary === 'verified'));

  console.log('── worker knowledge is preserved and steps are carried over');
  memory.saveMemory(project, { file_path: 'src/server.js', purpose: 'Express app bootstrap with auth', decisions: ['use helmet'], task_id: task.id }, { workerId: 'w-a' });
  memory.recordCheckpoint(project, task, 'w-a', null, { completed_steps: ['scaffold'], pending_steps: ['add routes'], decisions: ['plain JS'] });
  await workspace.updateFile(project.id, 'src/server.js', '// HTTP server entry point\nfunction startServer() {}\nfunction addRoutes() {}\n', null, task.id);
  ok('edited file is re-summarised automatically', await waitFor(() => /auto-refreshed/.test((mem('src/server.js') || {}).purpose || '')));
  const m2 = mem('src/server.js');
  ok('worker purpose + decisions kept after auto refresh', /Express app bootstrap with auth/.test(m2.purpose) && /helmet/.test(m2.decisions), m2.purpose);
  ok('new symbol picked up, removed ones dropped', m2.symbols.includes('addRoutes') && !m2.symbols.includes('Router'));
  await waitFor(() => autoCps().length >= 2);
  const snap2 = memory.latestSnapshot(task.id, 'checkpoint').snap;
  ok('auto snapshot keeps the worker\'s completed/pending steps', snap2.completed_steps.includes('scaffold') && snap2.pending_steps.includes('add routes') && snap2.decisions.includes('plain JS'), JSON.stringify(snap2.pending_steps));

  console.log('── continuous work: bursts are batched, long runs still save');
  const before = autoCps().length;
  for (let i = 0; i < 12; i++) { await workspace.createFile(project.id, `src/m${i}.js`, `// module ${i}\nfunction f${i}() {}\n`, task.id); await sleep(60); }
  ok('all 12 files summarised', await waitFor(() => mem('src/m11.js') && mem('src/m0.js')));
  const added = autoCps().length - before;
  ok('saved in a few batches, not once per write', added >= 1 && added <= 5, added);
  ok('snapshots are pruned to a bounded number', autoCps().length <= 20);

  console.log('── files written directly into the project folder (no hub tool)');
  fs.writeFileSync(path.join(project.path, 'direct.py'), '"""Direct edit helper"""\ndef helper():\n    pass\n');
  const viaWatcher = await waitFor(() => mem('direct.py'), 2500);
  if (!viaWatcher) { await autosave.flushProject(project.id, { catchUp: true }); }
  ok('direct file saved (by watcher, or at the latest by the resume catch-up scan)', !!mem('direct.py'));
  ok('...and attributed to the active task (listed in its manifest)', memory.taskManifest(task.id).some(f => f.path === 'direct.py'));

  console.log('── deletion');
  await workspace.deleteFile(project.id, 'README.md', task.id);
  await waitFor(() => (mem('README.md') || {}).state === 'deleted');
  ok('deleted file marked deleted, not stale-verified', (mem('README.md') || {}).state === 'deleted');

  console.log('── next account resumes from memory');
  run(`UPDATE tasks SET status='waiting_resume', worker_id=NULL WHERE id=?`, task.id);
  fs.writeFileSync(path.join(project.path, 'late.js'), '// written just before the limit hit\nfunction late() {}\n'); // not yet flushed
  const bundle = await memory.resumeBundle(project, tasks.getTask(task.id), 'w-b');
  ok('resume flushes pending saves first (late file is summarised)', !!mem('late.js'));
  ok('every changed file has a verified summary to reuse', bundle.summaries_reused >= 14, bundle.summaries_reused);
  ok('almost nothing needs to be re-read from source', bundle.needs_source_read.length === 0, JSON.stringify(bundle.needs_source_read));
  ok('worker steps survive into the resume bundle', bundle.completed_steps.includes('scaffold') && bundle.pending_steps.includes('add routes'));

  console.log('── switch off');
  run(`INSERT OR REPLACE INTO settings VALUES ('auto_save','false')`);
  await workspace.createFile(project.id, 'off.js', '// off\nfunction off() {}\n', task.id);
  await sleep(500);
  ok('auto_save=false stops automatic saving', !mem('off.js'));
  run(`DELETE FROM settings WHERE key='auto_save'`);

  autosave.stop();
  try { require('../src/db/index').closeDb(); } catch {}
  try { fs.rmSync(process.env.AGENT_DATA_DIR, { recursive: true, force: true }); } catch {}
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error(e);
  try { require('../src/project/autosave').stop(); } catch {}
  try { require('../src/db/index').closeDb(); } catch {}
  try { fs.rmSync(process.env.AGENT_DATA_DIR, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
