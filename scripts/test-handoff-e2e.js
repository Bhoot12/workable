#!/usr/bin/env node
'use strict';
// End-to-end Claude-account handoff test (Phase 2). Run: node [-r ./scripts/test-support/shims.js] scripts/test-handoff-e2e.js
// REAL here: Agent Hub MCP tool layer (executeTool), SQLite persistence + migration, hash verification, resume logic, prompts, and the
//            official graphifyy Graphify-8 MCP server (every graph query goes through python tests/graphify8_call.py -> graphify.serve over stdio).
// SYNTHETIC: graph.json is produced by Graphify-8's own to_json() from a spec derived from the files, because the tree-sitter grammars
//            used by `graphify extract` are not installable in every environment. "Restart" = module cache purge + fresh DB connection.
const os = require('os'), fs = require('fs'), path = require('path'), crypto = require('crypto'), { spawnSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const DATA = path.join(os.tmpdir(), 'agent-hub-e2e-' + Date.now()); fs.mkdirSync(DATA, { recursive: true });
process.env.AGENT_DATA_DIR = DATA;
process.env.AUTO_SAVE = 'false';
const PROJECT = path.join(DATA, 'demo-project'); fs.mkdirSync(PROJECT, { recursive: true });
const graphifyVenvPython = path.join(process.env.GRAPHIFY_VENV || path.join(ROOT, '.venv-graphify'), process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
function findGraphifyPython() {
  const cands = [];
  if (process.env.GRAPHIFY_TEST_PYTHON) cands.push({ cmd: process.env.GRAPHIFY_TEST_PYTHON, pre: [] });
  if (process.env.GRAPHIFY_PYTHON) cands.push({ cmd: process.env.GRAPHIFY_PYTHON, pre: [] });
  if (fs.existsSync(graphifyVenvPython)) cands.push({ cmd: graphifyVenvPython, pre: [] });
  if (process.platform === 'win32') {
    for (const v of ['-3.13', '-3.12', '-3.11', '-3.14', '-3']) cands.push({ cmd: 'py', pre: [v] });
  }
  for (const cmd of ['python3.13', 'python3.12', 'python3.11', 'python3.14', 'python3', 'python']) cands.push({ cmd, pre: [] });
  for (const c of cands) {
    if (path.isAbsolute(c.cmd) && !fs.existsSync(c.cmd)) continue;
    const r = spawnSync(c.cmd, [...c.pre, '-c', 'import graphify.serve, mcp'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
    if (r.status === 0) return c;
  }
  return null;
}
const PY = findGraphifyPython();
let pass = 0, fail = 0, skipped = 0;
const ok = (l, c, d = '') => { if (c) { console.log('  ✓', l); pass++; } else { console.error('  ✗', l, d); fail++; } };
const sec = t => console.log('\n── ' + t);
const est = x => x === undefined ? 0 : Math.ceil((typeof x === 'string' ? x : JSON.stringify(x)).length / 4);

// No LLM / network may be touched anywhere in this flow.
let netCalls = 0;
for (const m of ['http', 'https']) { const mod = require(m); for (const f of ['request', 'get']) { const o = mod[f]; mod[f] = function (...a) { const u = String(a[0] && (a[0].href || a[0].host || a[0])); if (!/127\.0\.0\.1|localhost/.test(u)) netCalls++; return o.apply(this, a); }; } }
if (global.fetch) global.fetch = () => { netCalls++; return Promise.reject(new Error('network blocked in test')); };

const callGraph = (root, tool, args) => { const r = spawnSync(PY.cmd, [...PY.pre, '-I', path.join(ROOT, 'tests/graphify8_call.py'), root, tool, JSON.stringify(args)], { encoding: 'utf8', timeout: 90000 }); if (r.status !== 0) throw new Error(`graphify call ${tool} failed: ${r.stderr.slice(-300)}`); return r.stdout.trim(); };
let graphCalls = 0;
function boot() { // "start Agent Hub": fresh module graph, fresh DB connection, Graphify ops routed to the real vendored sidecar
  for (const k of Object.keys(require.cache)) if (k.startsWith(path.join(ROOT, 'src'))) delete require.cache[k];
  const g = require('../src/graphify/index');
  const via = (tool, map) => async (p, a = {}) => { graphCalls++; return callGraph(p.path, tool, map(a)); };
  g.ops.query = via('query_graph', a => ({ question: a.question, seeds: a.seeds, depth: a.depth, mode: a.mode, token_budget: a.token_budget }));
  g.ops.affected = via('affected', a => ({ target: a.target, depth: a.depth }));
  g.ops.hubs = via('god_nodes', a => ({ top_n: a.top_n })); g.ops.stats = via('graph_stats', () => ({}));
  g.ops.node = via('get_node', a => ({ label: a.label })); g.ops.path = via('shortest_path', a => ({ source: a.source, target: a.target }));
  return { g, mcp: require('../src/mcp/server'), tasks: require('../src/tasks/manager'), db: require('../src/db/index'), prompts: require('../src/workers/prompts'), memory: require('../src/graphify/memory') };
}
const N = 15, mod = i => `src/mod/m${String(i).padStart(2, '0')}.js`;
const source = (i, v = 1) => `'use strict';\n// module ${i} v${v}\n${i > 1 ? `const prev = require('./m${String(i - 1).padStart(2, '0')}');\n` : ''}const base = require('./m01');\n\n` +
  ['init', 'run', 'close'].map(f => `function ${f}${i}(input) {\n  // ${f} step of module ${i}: validates the input, applies business rule ${i}.${v} and returns a normalized result object\n  if (!input) throw new Error('input required');\n  return { module: ${i}, step: '${f}', rule: ${i + v}, value: input };\n}`).join('\n\n') + `\n\nmodule.exports = { init${i}, run${i}, close${i} };\n`;
function rebuildGraph(g) {
  const nodes = [], edges = [];
  for (const f of fs.readdirSync(path.join(PROJECT, 'src/mod')).sort()) {
    const rel = 'src/mod/' + f, txt = fs.readFileSync(path.join(PROJECT, rel), 'utf8'), id = 'f_' + f.replace(/\W/g, '_');
    nodes.push({ id, label: f, source_file: rel, loc: 'L1' });
    for (const m of txt.matchAll(/^function (\w+)\(/gm)) { const line = txt.slice(0, m.index).split('\n').length; nodes.push({ id: id + '_' + m[1], label: m[1] + '()', source_file: rel, loc: 'L' + line }); edges.push({ s: id, t: id + '_' + m[1], relation: 'contains' }); }
    for (const m of txt.matchAll(/require\('\.\/(m\d+)'\)/g)) edges.push({ s: id, t: 'f_' + m[1].replace(/\W/g, '_') + '_js', relation: 'imports' });
  }
  const spec = path.join(DATA, 'spec.json'); fs.writeFileSync(spec, JSON.stringify({ nodes, edges }));
  const r = spawnSync(PY.cmd, [...PY.pre, '-I', path.join(ROOT, 'tests/graphify8_build_graph.py'), PROJECT, spec], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('graph build failed ' + r.stderr);
  const st = g._internal.state.get(path.resolve(PROJECT)); if (st) st.dirty = false; // an index run clears the dirty flag
}

let h = null;
(async () => {
  if (!PY) {
    console.log('  - SKIP Graphify-8 MCP sidecar unavailable (missing python with graphify + mcp)');
    skipped++;
    return;
  }
  h = boot();
  const { run, row, rows } = h.db;
  sec('Migration');
  ok('schema migrated additively to v8 with memory tables', row('SELECT MAX(version) v FROM schema_version').v === 8 && !!row(`SELECT 1 x FROM sqlite_master WHERE name='file_memory'`) && !!row(`SELECT 1 x FROM sqlite_master WHERE name='task_memory'`) && !!row(`SELECT 1 x FROM sqlite_master WHERE name='memory_events'`));
  run('INSERT INTO projects(id,name,path) VALUES(?,?,?)', 'p1', 'Demo', PROJECT);
  const mkAcct = async (name, cid) => { run('INSERT INTO oauth_clients(client_id,redirect_uris,name) VALUES(?,?,?)', cid, '[]', name); const r = await h.mcp.executeTool('register_worker', { name }, { clientId: cid }); return { cid, wid: r.worker_id }; };
  const call = (acct, tool, args = {}) => h.mcp.executeTool(tool, { ...args }, { clientId: acct.cid });

  sec('1-2. Account A registers, starts a task');
  const A = await mkAcct('Claude A', 'cA');
  const task = h.tasks.create({ projectId: 'p1', title: 'Build the module pipeline', description: 'Create modules m01..m15 and a pipeline entry that chains them', objective: 'Pipeline of 15 modules plus an entry file', acceptance: 'all modules exist and entry chains them', priority: 3 });
  await call(A, 'claim_task', { task_id: task.id });
  ok('A owns the task', h.tasks.getTask(task.id).worker_id === A.wid);

  sec('3-4. A modifies 15 files, Graphify-8 graph is updated');
  for (let i = 1; i <= N; i++) await call(A, 'create_file', { file_path: mod(i), content: source(i), task_id: task.id });
  rebuildGraph(h.g);
  ok('15 file changes logged', rows('SELECT * FROM file_changes WHERE task_id=?', task.id).length === N);
  ok('Graphify-8 graph.json exists at .agent/graphify8', fs.existsSync(path.join(PROJECT, '.agent/graphify8/graph.json')));

  sec('5. A saves implementation memory (10 via tool, 2 via checkpoint; 3 left unsummarized)');
  for (let i = 1; i <= 10; i++) await call(A, 'graphify_save_memory', { task_id: task.id, file_path: mod(i), purpose: `Module ${i} of the pipeline`, details: `Applies rule ${i}; do not duplicate validation, base module m01 owns it.`, symbols: [{ name: `run${i}`, purpose: 'executes the module step' }], dependencies: i > 1 ? [mod(i - 1)] : [], decisions: ['validation stays in m01'] });
  const bad = await call(A, 'graphify_save_memory', { task_id: task.id, file_path: '../../etc/passwd', purpose: 'x' }).then(() => null, e => e.message);
  ok('traversal path rejected', /traversal|inside the project|relative/i.test(bad || ''), bad);
  const abs = await call(A, 'graphify_save_memory', { task_id: task.id, file_path: path.join(PROJECT, mod(1)), purpose: 'x' }).then(() => null, e => e.message);
  ok('absolute path rejected', /relative/i.test(abs || ''), abs);
  const noPurpose = await call(A, 'graphify_save_memory', { task_id: task.id, file_path: mod(1) }).then(() => null, e => e.message);
  ok('missing purpose rejected (validated input)', /purpose/i.test(noPurpose || ''), noPurpose);

  sec('6. A creates a checkpoint (summaries + steps + decisions + errors)');
  const cp = await call(A, 'save_checkpoint', { task_id: task.id, worker_id: A.wid, label: 'modules 1-12 done', data: {
    completed_steps: ['modules m01-m12 created'], pending_steps: ['create pipeline entry src/pipeline.js chaining m01..m15', 'review m13-m15'], decisions: ['validation stays in m01'], errors: ['m14 rule 14 untested'],
    file_summaries: [11, 12].map(i => ({ file_path: mod(i), purpose: `Module ${i} of the pipeline`, details: `Rule ${i}`, symbols: [`run${i}`] })) } });
  ok('checkpoint recorded into graph memory', cp.memory && cp.memory.recorded === true && cp.memory.summaries_saved === 2, JSON.stringify(cp.memory));
  const dup = await call(A, 'save_checkpoint', { task_id: task.id, worker_id: A.wid, label: 'again', data: { completed_steps: ['modules m01-m12 created'], pending_steps: ['create pipeline entry src/pipeline.js chaining m01..m15', 'review m13-m15'], decisions: ['validation stays in m01'], errors: ['m14 rule 14 untested'] } });
  ok('identical checkpoint is not stored twice (compact)', dup.memory.recorded === false);

  await call(A, 'update_file', { file_path: mod(3), content: source(3, 2), task_id: task.id }); // A edits m03 AFTER summarizing it
  const m3 = await call(A, 'graphify_get_memory', { file_path: mod(3) });
  ok('summary becomes STALE when the file changes and is not shown as verified', m3.state === 'stale' && !m3.summary && !!m3.stale_summary, JSON.stringify(m3).slice(0, 200));
  const st0 = await call(A, 'graphify_memory_status', { task_id: task.id });
  ok('memory status counts valid/stale/missing (11 valid, 1 stale, 3 missing)', st0.counts.valid === 11 && st0.counts.stale === 1 && st0.counts.missing === 3, JSON.stringify(st0.counts));

  sec('7. A saves a handoff (usage limit reached)');
  const ho = await call(A, 'save_handoff', { task_id: task.id, worker_id: A.wid, summary: 'm01-m15 created, entry file still to do', completed_steps: ['modules m01-m12 created', 'm13-m15 created unreviewed'], pending_steps: ['create pipeline entry src/pipeline.js chaining m01..m15', 'review m13-m15'], decisions: ['validation stays in m01'], errors: ['m14 rule 14 untested'], files_created: Array.from({ length: N }, (_, i) => mod(i + 1)), next_actions: ['write src/pipeline.js'] });
  ok('handoff stored with memory snapshot (graph version, hashes, files to verify)', ho.memory && ho.memory.graph_version && ho.memory.files === N && ho.memory.files_to_verify.length === 4, JSON.stringify(ho.memory));
  ok('task released for the next account', ho.task_status === 'waiting_resume');
  ok('portable versioned export written atomically', fs.existsSync(path.join(PROJECT, '.agent/graphify8/agent-hub/tasks', task.id + '.json')) && !fs.readdirSync(path.join(PROJECT, '.agent/graphify8/agent-hub/tasks')).some(f => f.endsWith('.tmp')));
  ok('old-format storage untouched (.agent/graph not created/overwritten)', !fs.existsSync(path.join(PROJECT, '.agent/graph')));

  sec('8-9. Restart Agent Hub and the Graphify-8 sidecar');
  h = boot(); // fresh modules + new DB connection; each graph call below also starts a brand-new Graphify-8 server process
  const g2 = await h.mcp.executeTool('graphify_get_memory', { file_path: mod(5), project_id: 'p1' }, {});
  ok('summary survived restart and is still verified (unchanged file reused)', g2.state === 'verified' && g2.summary.purpose === 'Module 5 of the pipeline' && g2.summary.decisions[0] === 'validation stays in m01', JSON.stringify(g2).slice(0, 200));
  ok('task snapshots survived restart', !!h.memory.latestSnapshot(task.id, 'handoff') && !!h.memory.latestSnapshot(task.id, 'checkpoint'));
  fs.writeFileSync(path.join(PROJECT, mod(7)), source(7, 9)); // someone edits m07 outside Agent Hub after the handoff
  const m7 = await h.mcp.executeTool('graphify_get_memory', { file_path: mod(7), project_id: 'p1' }, {});
  ok('external change detected by hash (summary stale)', m7.state === 'stale');

  sec('10-12. Account B registers, resumes once, retrieves knowledge');
  const B = await mkAcct('Claude B', 'cB');
  const callsBefore = graphCalls;
  const rp = h.prompts.resumePrompt(task.id, B.wid);
  ok('resume prompt does NOT order reading all files', !/every file named|Read the real contents of every/i.test(rp) && /resume_task ONCE/.test(rp) && /needs_source_read/.test(rp));
  ok('resume prompt names no changed file lists to read', !mod(1).length || !rp.includes(mod(2)));
  const res = await call(B, 'resume_task', { task_id: task.id, worker_id: B.wid });
  const mem = res.memory;
  ok('resume uses the saved handoff snapshot', mem.snapshot_source === 'handoff');
  ok('B inherited A\'s completed and pending work', mem.completed_steps.includes('modules m01-m12 created') && mem.pending_steps[0].includes('src/pipeline.js'));
  ok('decisions + unresolved errors carried over', mem.decisions.includes('validation stays in m01') && mem.unresolved_errors.includes('m14 rule 14 untested'));
  const expectRead = [mod(3), mod(7), mod(13), mod(14), mod(15)].sort();
  ok('changed/stale/missing files identified exactly (m03 stale, m07 changed externally, m13-m15 unsummarized)', JSON.stringify([...mem.needs_source_read].sort()) === JSON.stringify(expectRead), JSON.stringify(mem.needs_source_read));
  ok('10 unchanged verified summaries reused without regeneration', mem.summaries_reused === 10 && mem.files.filter(f => f.must_read === false).length === 10);
  const reused = mem.files.find(f => f.path === mod(5));
  ok('reused summary carries A\'s knowledge', reused && reused.purpose === 'Module 5 of the pipeline' && reused.dependencies.includes(mod(4)));
  ok('stale summary is NOT presented as verified', ['src/mod/m03.js', 'src/mod/m07.js'].every(p => { const f = mem.files.find(x => x.path === p); return f.must_read && f.state === 'stale' && !f.purpose; }));
  ok('graph is reported STALE (files newer than graph) - never presented as current', mem.graph.state === 'stale');
  ok('relevant dependencies retrieved from real Graphify-8', mem.metrics.graph_nodes_retrieved > 0 && /m0\d|m1\d/.test(JSON.stringify(mem.dependency_context)), JSON.stringify(mem.metrics));
  ok('resume is bounded', est(res) < 6000 && est(JSON.stringify(mem.dependency_context)) <= h.memory.contextTokens() + 50, 'tokens ' + est(res));
  ok('resume response has no duplicate recent_file_changes dump', res.recent_file_changes === undefined);

  sec('13. B reads only what needs verification, then continues the unfinished work');
  const readsBefore = rows(`SELECT * FROM memory_events WHERE task_id=? AND kind='read'`, task.id).length;
  for (const p of mem.needs_source_read) await call(B, 'read_file', { file_path: p });
  for (const p of mem.needs_source_read) await call(B, 'graphify_save_memory', { task_id: task.id, file_path: p, purpose: `Module ${/m(\d+)/.exec(p)[1] * 1} (re-verified by B)`, details: 'verified against source' });
  await call(B, 'create_file', { file_path: 'src/pipeline.js', content: "'use strict';\n" + Array.from({ length: N }, (_, i) => `const m${i + 1} = require('./mod/m${String(i + 1).padStart(2, '0')}');`).join('\n') + '\nmodule.exports = { chain: [' + Array.from({ length: N }, (_, i) => 'm' + (i + 1)).join(',') + '] };\n', task_id: task.id });
  await call(B, 'graphify_save_memory', { task_id: task.id, file_path: 'src/pipeline.js', purpose: 'Pipeline entry chaining m01..m15', dependencies: [mod(1), mod(15)] });
  const cpB = await call(B, 'save_checkpoint', { task_id: task.id, worker_id: B.wid, label: 'entry done', data: { completed_steps: ['pipeline entry created'], pending_steps: ['review m13-m15'] } });
  const readTotal = rows(`SELECT * FROM memory_events WHERE task_id=? AND kind='read'`, task.id).length - readsBefore;
  ok('B read exactly the 5 flagged files, not all 15 (necessary verification still happened)', readTotal === 5, 'reads=' + readTotal);
  ok('B did not repeat finished work (only the pending entry file was created by B)', rows('SELECT file_path FROM file_changes WHERE task_id=? AND worker_id=?', task.id, B.wid).map(r => r.file_path).join() === 'src/pipeline.js');
  const st1 = await call(B, 'graphify_memory_status', { task_id: task.id });
  ok('after B, all 16 task files have verified summaries', st1.counts.valid === 16 && st1.counts.stale === 0 && st1.counts.missing === 0, JSON.stringify(st1.counts));
  const metrics = st1.metrics;
  ok('stale summaries refreshed counted', metrics.stale_summaries_refreshed_since_resume >= 2, JSON.stringify(metrics));
  rebuildGraph(h.g);
  const tc = await call(B, 'graphify_task_context', { task_id: task.id, files: ['src/pipeline.js'], token_budget: 600 });
  ok('graphify_task_context bounded by budget and graph now current', tc.graph_state === 'current' && est(tc.related || '') <= 650, tc.graph_state);

  sec('Rename / delete handling (Account C)');
  const releaseB = await call(B, 'save_handoff', { task_id: task.id, worker_id: B.wid, summary: 'entry done; renaming m05 for clarity', pending_steps: ['review m13-m15'] });
  const content5 = fs.readFileSync(path.join(PROJECT, mod(5)), 'utf8');
  const C = await mkAcct('Claude C', 'cC');
  await call(C, 'claim_task', { task_id: task.id });
  await call(C, 'create_file', { file_path: 'src/mod/m05_renamed.js', content: content5, task_id: task.id });
  await call(C, 'delete_file', { file_path: mod(5), task_id: task.id });
  await call(C, 'release_task', { task_id: task.id, worker_id: C.wid });
  const resC = await call(C, 'resume_task', { task_id: task.id, worker_id: C.wid });
  const moved = resC.memory.files.find(f => f.path === 'src/mod/m05_renamed.js'), gone = resC.memory.files.find(f => f.path === mod(5));
  ok('renamed file inherits the verified summary', moved && moved.state === 'verified' && moved.purpose === 'Module 5 of the pipeline' && moved.renamed_from === mod(5), JSON.stringify(moved));
  ok('deleted file reported as deleted with its new name', gone && gone.state === 'deleted' && gone.renamed_to === 'src/mod/m05_renamed.js');
  const hist = rows(`SELECT state FROM file_memory WHERE file_path=?`, mod(5)).map(r => r.state);
  ok('older summaries preserved as historical/deleted records', hist.length >= 1 && !hist.includes('current'), hist.join());

  sec('Handoff without save_handoff (usage-limit crash) still resumes from checkpoints');
  const D = await mkAcct('Claude D', 'cD');
  const t2 = h.tasks.create({ projectId: 'p1', title: 'crash task', description: 'd', objective: 'o', acceptance: 'a' });
  await call(D, 'claim_task', { task_id: t2.id });
  await call(D, 'create_file', { file_path: 'src/crash.js', content: 'module.exports = 1;\n', task_id: t2.id });
  await call(D, 'save_checkpoint', { task_id: t2.id, worker_id: D.wid, label: 'cp', data: { pending_steps: ['finish crash.js'], file_summaries: [{ file_path: 'src/crash.js', purpose: 'crash demo' }] } });
  await call(D, 'set_worker_cooldown', { worker_id: D.wid, minutes: 30 });
  const E = await mkAcct('Claude E', 'cE');
  const resE = await call(E, 'resume_task', { task_id: t2.id, worker_id: E.wid });
  ok('resume works from checkpoint memory alone', resE.memory.snapshot_source === 'checkpoint' && resE.memory.summaries_reused === 1 && resE.memory.needs_source_read.length === 0);

  sec('Measurement (estimates, THIS 15-file scenario only)');
  // Reconstruction of what the removed resume workflow told the account to do: resume_task (old shape) + get_latest_checkpoint +
  // graphify_context + git_status + list_files + read_file for EVERY file in the handoff / recent file changes.
  const task2 = h.tasks.getTask(task.id), handoff = h.tasks.getHandoff(task.id), lastCp = h.tasks.getLatestCheckpoint(task.id);
  const oldResume = { task: task2, latest_checkpoint: lastCp, recent_checkpoints: h.tasks.getCheckpoints(task.id).slice(0, 5).map(c => ({ label: c.label, created_at: c.created_at })), handoff, git_status: { enabled: false },
    recent_file_changes: rows('SELECT file_path,action,worker_id,created_at FROM file_changes WHERE task_id=? ORDER BY created_at DESC LIMIT 30', task.id),
    instructions: 'Do not trust the summary blindly: read the files listed in the handoff and recent_file_changes and compare with git_status, then continue from the last step you verified. Save a checkpoint after each meaningful step.' };
  const hubs = callGraph(PROJECT, 'god_nodes', { top_n: 10 }) + callGraph(PROJECT, 'graph_stats', {});
  const filesAll = [...new Set([...handoff.files_created, ...oldResume.recent_file_changes.map(f => f.file_path)])].filter(f => fs.existsSync(path.join(PROJECT, f)));
  const oldTokens = est(oldResume) + est(lastCp) + est(hubs) + est(filesAll.join('\n')) + filesAll.reduce((s, f) => s + est(fs.readFileSync(path.join(PROJECT, f), 'utf8')), 0);
  const newReads = mem.needs_source_read.reduce((s, f) => s + est(fs.readFileSync(path.join(PROJECT, f), 'utf8')), 0);
  const newTokens = est(res) + newReads;
  console.log(`  old workflow (reconstructed): ~${oldTokens} est. tokens, ${filesAll.length} source files read, ~5 context calls`);
  console.log(`  new workflow (measured)     : ~${newTokens} est. tokens, ${mem.needs_source_read.length} source files read, 1 resume call (resume response ~${est(res)} tokens)`);
  console.log(`  graph nodes retrieved: ${mem.metrics.graph_nodes_retrieved}, edges: ${mem.metrics.graph_edges_retrieved}, summaries reused: ${mem.summaries_reused}`);
  console.log('  (chars/4 estimates of context returned to Claude; NOT Claude billing; one synthetic scenario - not a general savings figure)');
  ok('new workflow reads fewer files and returns fewer estimated tokens in this scenario', mem.needs_source_read.length < filesAll.length && newTokens < oldTokens);

  sec('No LLM / network');
  ok('no network or LLM request was made during the whole flow', netCalls === 0, 'netCalls=' + netCalls);
  const srcText = ['src/graphify/memory.js', 'src/graphify/index.js'].map(f => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n');
  ok('memory/graph code references no LLM client', !/gemini|anthropic|openai|node-fetch|require\(['"]https?['"]\)/i.test(srcText.replace(/GEMINI_API_KEY|ANTHROPIC_API_KEY/g, '')));
  console.log(`\n${pass} passed, ${fail} failed  (graph tool calls through real Graphify-8 server: ${graphCalls})`);
})().catch(e => { console.error('TEST ERROR', e); fail++; }).finally(() => {
  try { h?.db?.closeDb?.(); } catch {}
  try { require('../src/db/index').closeDb(); } catch {}
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
  process.exit(fail ? 1 : skipped && process.env.GRAPHIFY_TEST_ALLOW_SKIP !== '1' ? 2 : 0);
});
