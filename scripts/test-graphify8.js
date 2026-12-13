#!/usr/bin/env node
'use strict';
// Focused Graphify-8 integration test. Run: node scripts/test-graphify8.js
// Part A needs only Node. Part B needs the full runtime (npm install + npm run setup:graphify) and exercises the REAL
// sidecar + `graphify extract . --code-only`. If Part B cannot run it is reported as SKIPPED and the exit code is 2
// (never a silent pass); set GRAPHIFY_TEST_ALLOW_SKIP=1 to accept that.
const os = require('os'), fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
process.env.AGENT_DATA_DIR = path.join(os.tmpdir(), 'agent-hub-g8-' + Date.now());
fs.mkdirSync(process.env.AGENT_DATA_DIR, { recursive: true });
let pass = 0, fail = 0, skipped = 0;
const ok = (l, c, d = '') => { if (c) { console.log('  ✓', l); pass++; } else { console.error('  ✗', l, d); fail++; } };
const skip = l => { console.log('  - SKIP', l); skipped++; };
const section = t => console.log('\n── ' + t);
const g = require('../src/graphify/index');
let dirtyRoot = null;

(async () => {
  section('A. No runtime needed');
  ok('old regex/JS graph engine is gone', ['updateGraph', 'indexGraph', 'cachedIndex', 'freshIndex', 'queryGraph', 'neighborsOf', 'graphReport', 'digestFor'].every(k => g[k] === undefined));
  ok('storage is .agent/graphify8', g.OUT_DIR === '.agent/graphify8');
  const env = g._internal.pyEnv();
  ok('GRAPHIFY_OUT set for Python', env.GRAPHIFY_OUT === '.agent/graphify8');
  ok('Graphify setup is pinned to official graphifyy[mcp] and does not reference missing vendor folder', fs.readFileSync(path.join(__dirname, '..', 'requirements-graphify.txt'), 'utf8').includes('graphifyy[mcp]==0.9.120') && !fs.readFileSync(path.join(__dirname, 'setup-graphify.js'), 'utf8').includes('./vendor/graphify8'));
  process.env.ADMIN_PASSWORD = 'secret'; process.env.GEMINI_API_KEY = 'k'; process.env.ANTHROPIC_API_KEY = 'k';
  const e2 = g._internal.pyEnv();
  ok('no secrets / API keys leak into Python env', !('ADMIN_PASSWORD' in e2) && !('GEMINI_API_KEY' in e2) && !('ANTHROPIC_API_KEY' in e2));
  ok('Graphify Python path no longer points at an absent vendor directory', !Object.values(e2).includes(path.join(__dirname, '..', 'vendor', 'graphify8')));
  const graphifySource = fs.readFileSync(path.join(__dirname, '..', 'src/graphify/index.js'), 'utf8');
  ok('Graphify extraction bypasses VCS ignore rules so imported big-files remain indexable', /'--no-gitignore'/.test(graphifySource));
  dirtyRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-g8-dirty-'));
  g.invalidateIndex(dirtyRoot);
  ok('Project graph invalidation writes a durable marker', fs.existsSync(path.join(dirtyRoot, '.agent', 'graphify8', 'index-dirty.marker')) && g.isDirty(dirtyRoot));
  delete require.cache[require.resolve('../src/graphify/index')];
  const freshGraphify = require('../src/graphify/index');
  ok('dirty graph state survives Graphify module/process reload', freshGraphify.isDirty(dirtyRoot));

  // Missing Python/Graphify must give a clear error and not crash the process.
  const probe = `const g=require(${JSON.stringify(path.join(__dirname, '../src/graphify/index'))});
    g.legacyQuery({path:process.cwd()},'x').then(()=>console.log('NOERR'),e=>console.log(e.name+'|'+e.message.slice(0,90)));`;
  const r = spawnSync(process.execPath, ['-e', probe], { env: { PATH: path.dirname(process.execPath), GRAPHIFY_VENV: '/nonexistent', AGENT_DATA_DIR: process.env.AGENT_DATA_DIR }, encoding: 'utf8' });
  ok('runtime unavailable -> GraphifyUnavailableError, process survives', /^GraphifyUnavailableError\|/.test(r.stdout.trim()), r.stdout + r.stderr);

  section('B. Real Graphify-8 sidecar');
  let py;
  try { require('@modelcontextprotocol/sdk/client/index.js'); py = await g._internal.findPython(); } catch (e) { console.log('  runtime check:', e.message); }
  let db; try { db = require('../src/db/index'); db.getDb(); } catch {}
  if (!py) { skip('sidecar start / indexing / queries / isolation / refresh / MCP tool names / dashboard API (runtime missing)'); return; }
  ok('Python in range with Graphify-8 deps: ' + py.version, true);

  const mk = (name, files) => { const d = path.join(process.env.AGENT_DATA_DIR, name); fs.mkdirSync(d, { recursive: true }); for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(d, f), c); return d; };
  const A = mk('projA', { 'alpha.py': 'from shared import helper\n\ndef alpha_entry():\n    return helper()\n', 'shared.py': 'def helper():\n    return 1\n' });
  const B = mk('projB', { 'beta.py': 'def beta_only():\n    return 2\n' });
  // Big files are imported below the Project root, but many repositories ignore this folder in Git.
  fs.mkdirSync(path.join(A, 'big-files', 'GH-IMPORTED'), { recursive: true });
  fs.writeFileSync(path.join(A, 'big-files', 'GH-IMPORTED', 'imported.py'), 'def imported_big_file_symbol():\n    return \"indexed\"\n');
  fs.writeFileSync(path.join(A, '.gitignore'), 'big-files/\n');
  // legacy graph must survive untouched
  fs.mkdirSync(path.join(A, '.agent', 'graph'), { recursive: true });
  const legacy = path.join(A, '.agent', 'graph', 'graph.json'); fs.writeFileSync(legacy, '{"version":1,"files":{}}');
  const pa = { id: 'a', path: A }, pb = { id: 'b', path: B };

  const ia = await g.legacyIndex(pa), ib = await g.legacyIndex(pb);
  ok('indexing A works (code-only, local)', ia.status === 'indexed' && ia.stats.nodes > 0, JSON.stringify(ia).slice(0, 300));
  ok('A and B graphs are separate files', fs.existsSync(path.join(A, '.agent/graphify8/graph.json')) && fs.existsSync(path.join(B, '.agent/graphify8/graph.json')));
  ok('legacy .agent/graph untouched', fs.readFileSync(legacy, 'utf8') === '{"version":1,"files":{}}');
  ok('.agent ignored by git/graphify', fs.readFileSync(path.join(A, '.agent/.gitignore'), 'utf8').includes('*'));
  const qa = await g.legacyQuery(pa, 'alpha_entry'), qb = await g.legacyQuery(pb, 'alpha_entry');
  ok('query finds alpha in A', /alpha/i.test(qa)); ok('B does not see A symbols', !/alpha_entry/.test(qb));
  ok('imported Big files source is indexed despite Project .gitignore', /imported_big_file_symbol/.test(await g.legacyQuery(pa, 'imported_big_file_symbol')));
  ok('neighbors works', /shared|helper/i.test(await g.legacyNeighbors(pa, 'alpha.py', 1)));
  ok('affected (dependency impact) works', /alpha/i.test(await g.ops.affected(pa, { target: 'shared.py' })));
  ok('stats/hubs work', /Nodes:/.test(await g.ops.stats(pa)) && /God nodes/.test(await g.ops.hubs(pa)));
  ok('search_files backing lookup works', (await g.searchSymbols(pa, 'helper')).some(x => /shared\.py/.test(x.path)));

  fs.writeFileSync(path.join(A, 'newmod.py'), 'def brand_new_function():\n    return 3\n');   // external change
  g.invalidateIndex(A);
  ok('external change picked up on next query', /brand_new_function/.test(await g.legacyQuery(pa, 'brand_new_function')));
  ok('sidecar is one persistent process', !!g._internal.getClient && (await g._internal.getClient()) === (await g._internal.getClient()));

  if (db) {
    section('B2. MCP tools / settings (SQLite)');
    db.run('INSERT INTO projects(id,name,path) VALUES(?,?,?)', 'pA', 'A', A);
    const { executeTool } = require('../src/mcp/server');
    const gi = await executeTool('graphify_index', { project_id: 'pA' }); ok('graphify_index', gi.status === 'indexed');
    ok('graphify_query', typeof (await executeTool('graphify_query', { project_id: 'pA', query: 'helper' })).result === 'string');
    ok('graphify_neighbors', typeof (await executeTool('graphify_neighbors', { project_id: 'pA', file: 'alpha.py' })).result === 'string');
    ok('graphify_context', typeof (await executeTool('graphify_context', { project_id: 'pA', files: ['alpha.py'] })).context === 'string');
    ok('graphify8_stats', /Nodes:/.test((await executeTool('graphify8_stats', { project_id: 'pA' })).result));
    ok('client cannot override project path', /Nodes:/.test((await executeTool('graphify8_stats', { project_id: 'pA', project_path: '/etc' })).result));
    require('../src/db/settings').set('graphify_enabled', 'false');
    const d = await executeTool('graphify_query', { project_id: 'pA', query: 'helper' });
    ok('disabled -> clear disabled response, graph kept', d.status === 'disabled' && fs.existsSync(path.join(A, '.agent/graphify8/graph.json')));
    require('../src/db/settings').set('graphify_enabled', 'true');
  } else skip('SQLite-backed MCP tool tests (better-sqlite3 missing)');
})().catch(e => { console.error('TEST ERROR', e); fail++; }).finally(async () => {
  try { await g.shutdown(); } catch {}
  try { require('../src/db/index').closeDb(); } catch {}
  try { if (dirtyRoot) fs.rmSync(dirtyRoot, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(process.env.AGENT_DATA_DIR, { recursive: true, force: true }); } catch {}
  console.log(`\n${pass} passed, ${fail} failed, ${skipped} skipped`);
  process.exit(fail ? 1 : skipped && !process.env.GRAPHIFY_TEST_ALLOW_SKIP ? 2 : 0);
});
