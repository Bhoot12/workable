#!/usr/bin/env node
'use strict';
// Tests for the model-selection / project-resolution / worker-identity fixes.
// Gemini is MOCKED (https.request is replaced); the MCP OAuth flow runs against the real local handler.
// If better-sqlite3 is not installed, node:sqlite is used as a stand-in so the suite can still run.
const os = require('os'), fs = require('fs'), path = require('path'), crypto = require('crypto'), Module = require('module');
const phase2 = process.argv[2] === 'phase2';
const DATA = process.env.AGENT_DATA_DIR || path.join(os.tmpdir(), 'agent-hub-fix-' + Date.now());
process.env.AGENT_DATA_DIR = DATA; fs.mkdirSync(DATA, { recursive: true });

try { require.resolve('better-sqlite3'); } catch {
  const { DatabaseSync } = require('node:sqlite');
  const shim = class { constructor(p) { this.d = new DatabaseSync(p); } pragma(s) { this.d.exec('PRAGMA ' + s); } exec(s) { this.d.exec(s); }
    prepare(sql) { const st = this.d.prepare(sql); return { get: (...a) => st.get(...a), all: (...a) => st.all(...a), run: (...a) => ({ changes: Number(st.run(...a).changes) }) }; }
    transaction(fn) { return () => { this.d.exec('BEGIN'); try { const r = fn(); this.d.exec('COMMIT'); return r; } catch (e) { this.d.exec('ROLLBACK'); throw e; } }; } };
  const load = Module._load; Module._load = function (r, ...a) { return r === 'better-sqlite3' ? shim : load.call(this, r, ...a); };
}

// ── mocked Google API ──
const https = require('https'), { EventEmitter } = require('events');
const MODELS = ['gemini-alpha-flash', 'gemini-beta-pro', 'gemini-broken-flash'];
const calls = [], promptsReceived = [], systemPrompts = [];
https.request = (url, opts, cb) => {
  const req = new EventEmitter(); let body = '';
  req.write = d => { body += d; }; req.setTimeout = () => {}; req.destroy = () => {};
  req.end = () => {
    const u = new URL(url); let status = 200, out;
    if (opts.method === 'GET') out = { models: [
      ...MODELS.map(n => ({ name: 'models/' + n, supportedGenerationMethods: ['generateContent'] })),
      { name: 'models/gemini-embedding-x', supportedGenerationMethods: ['embedContent'] },
      { name: 'models/gemini-alpha-flash-image', supportedGenerationMethods: ['generateContent'] }] };
    else {
      const model = /models\/([^:]+):/.exec(u.pathname)[1]; calls.push(model);
      if (model === 'gemini-broken-flash') { status = 404; out = { error: 'not found' }; }
      else {
        const prompt = JSON.parse(body).contents.at(-1).parts[0].text;
        promptsReceived.push(prompt);
        systemPrompts.push(JSON.parse(body).systemInstruction?.parts?.[0]?.text || '');
        const text = /USER MESSAGE: build/.test(prompt)
          ? JSON.stringify({ intent: 'plan', reply: 'Planned.', project_name: 'Demo', tasks: [{ title: 'Add hello page', description: 'Create hello.txt containing the word hello in the project root.', objective: 'hello.txt exists', acceptance: 'hello.txt contains hello', priority: 3 }] })
          : JSON.stringify({ intent: 'chat', reply: 'answered by ' + model, tasks: [] });
        out = { candidates: [{ content: { parts: [{ text }] } }] };
      }
    }
    const res = new EventEmitter(); res.statusCode = status; cb(res);
    res.emit('data', Buffer.from(JSON.stringify(out))); res.emit('end');
  };
  return req;
};

let pass = 0, fail = 0;
const ok = (l, c, d = '') => { if (c) { console.log('  ✓', l); pass++; } else { console.error('  ✗', l, d); fail++; } };
const rejects = async (l, fn, re) => { try { await fn(); ok(l, false, 'did not throw'); } catch (e) { ok(l, re.test(e.message), e.message); } };
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const crc32 = data => { let c = ~0; for (const b of data) { c ^= b; for (let k=0;k<8;k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return (~c) >>> 0; };
function makeZip(entries) {
  const locals = [], centrals = []; let off = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name), data = Buffer.from(e.data), crc = crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE((3 << 8) | 20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE((0o100644 << 16) >>> 0, 38); ch.writeUInt32LE(off, 42);
    locals.push(lh, name, data); centrals.push(ch, name); off += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(centrals), e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(entries.length, 8); e.writeUInt16LE(entries.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, e]);
}

const { get, set, setJson } = require('../src/db/settings');
const { row, rows, run } = require('../src/db/index');

if (phase2) {
  console.log('── Phase 2 (fresh process, same database)');
  const { availableModels } = require('../src/gemini/client');
  availableModels().then(() => {
    ok('selected model persisted across restart', get('gemini_model') === 'gemini-beta-pro', get('gemini_model'));
    ok('active project persisted across restart', !!row('SELECT 1 FROM projects WHERE id=?', get('active_project')));
    ok('3 worker identities persisted', rows('SELECT * FROM workers').length === 3);
    console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
  });
  return;
}

(async () => {
  const client = require('../src/gemini/client');
  const supervisor = require('../src/gemini/supervisor');
  const mcp = require('../src/mcp/server');
  const workers = require('../src/workers/registry');
  const tasks = require('../src/tasks/manager');
  const workspace = require('../src/project/workspace');
  setJson('gemini_keys', ['AIzaTESTKEY1', 'AIzaTESTKEY2']); set('mcp_token', 'PIN123');

  console.log('── 1-2 Gemini model selection');
  const list = await client.availableModels();
  ok('only text-generation models listed', list.length === 3 && !list.some(m => /embedding|image/.test(m)), list.join());
  set('gemini_model', 'gemini-alpha-flash');
  let r = await client.generateWithModel('hi', {});
  ok('model A responds', r.model === 'gemini-alpha-flash' && /gemini-alpha-flash/.test(r.text));
  set('gemini_model', 'gemini-beta-pro');
  r = await client.generateWithModel('hi', {});
  ok('model B responds right after switching (no restart)', r.model === 'gemini-beta-pro' && /gemini-beta-pro/.test(r.text));
  calls.length = 0; set('gemini_model', 'gemini-broken-flash');
  await rejects('failing chosen model errors, no silent switch', () => client.generate('hi'), /gemini-broken-flash.*not replaced/);
  ok('no other model was called', calls.every(m => m === 'gemini-broken-flash'), calls.join());
  set('gemini_model', 'gemini-ghost');
  await rejects('unlisted chosen model gives a clear error', () => client.generate('hi'), /not available for your API key/);
  set('gemini_model', '');
  await rejects('no model selected gives a clear error (no auto pick)', () => client.generate('hi'), /No Gemini model selected/);
  set('gemini_model', 'auto');
  await rejects('legacy "auto" value is treated as nothing selected', () => client.generate('hi'), /No Gemini model selected/);
  set('gemini_model', 'gemini-alpha-flash');

  console.log('── routes (fake express)');
  const H = {}; const app = { get: (p, f) => H['GET ' + p] = f, post: (p, f) => H['POST ' + p] = f, delete: (p, f) => H['DELETE ' + p] = f, use() {} };
  require('../src/api/routes').setup(app);
  const call = async (k, req = {}) => { const o = {}; await H[k]({ body: {}, query: {}, params: {}, headers: {}, ...req }, { json: v => o.body = v, status: c => ({ json: v => { o.status = c; o.body = v; } }) }); return o; };
  let o = await call('POST /api/settings', { body: { gemini_model: 'gemini-ghost' } });
  ok('saving an unavailable model is rejected', o.status === 400 && /not available/.test(o.body.error));
  o = await call('POST /api/settings', { body: { gemini_model: 'gemini-beta-pro' } });
  ok('saving a listed model persists', o.body.ok && get('gemini_model') === 'gemini-beta-pro');
  o = await call('GET /api/gemini/models');
  ok('models API reports available + selected', o.body.models.length === 3 && o.body.saved === 'gemini-beta-pro' && o.body.effective === 'gemini-beta-pro');
  o = await call('POST /api/settings', { body: { gemini_keys: ['AIzaTES…KEY1'] } });
  ok('masked keys never overwrite real keys', JSON.stringify(require('../src/db/settings').getJson('gemini_keys')) === '["AIzaTESTKEY1","AIzaTESTKEY2"]');

  console.log('── 4-5 Three Claude accounts through the real OAuth flow');
  const server = mcp.startMcpServer(0); await new Promise(r => server.on('listening', r));
  const base = `http://localhost:${server.address().port}`;
  const accounts = [];
  for (const name of ['Claude A', 'Claude B', 'Claude C']) {
    const reg = await (await fetch(base + '/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: ['https://claude.ai/cb'], client_name: 'Claude' }) })).json();
    const verifier = crypto.randomBytes(24).toString('hex'), challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const page = await (await fetch(`${base}/oauth/authorize?client_id=${reg.client_id}&redirect_uri=${encodeURIComponent('https://claude.ai/cb')}&code_challenge=${challenge}&code_challenge_method=S256`)).text();
    const code = /name="code" value="([^"]+)"/.exec(page)[1];
    const ap = await fetch(base + '/oauth/approve', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `code=${code}&pin=PIN123&account=${encodeURIComponent(name)}` });
    const tok = await (await fetch(base + '/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `grant_type=authorization_code&code=${code}&code_verifier=${verifier}&client_id=${reg.client_id}&redirect_uri=${encodeURIComponent('https://claude.ai/cb')}` })).json();
    accounts.push({ name, clientId: reg.client_id, token: tok.access_token, status: ap.status });
  }
  const rpc = async (acc, tool, args = {}) => {
    const res = await (await fetch(base + '/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + acc.token }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }) })).json();
    if (res.error) throw new Error(res.error.message); return JSON.parse(res.result.content[0].text);
  };
  ok('all 3 approvals + token exchanges worked', accounts.every(a => a.status === 302 && a.token));
  o = await call('GET /api/workers');
  ok('Workers API returns all three accounts', o.body.length === 3 && ['Claude A', 'Claude B', 'Claude C'].every(n => o.body.some(w => w.name === n)), JSON.stringify(o.body.map(w => w.name)));
  ok('unique worker ids', new Set(o.body.map(w => w.id)).size === 3);
  ok('all show connected/available', o.body.every(w => w.connected && w.display_status === 'available'));
  const [A, B, C] = accounts; const wid = a => row('SELECT worker_id FROM oauth_clients WHERE client_id=?', a.clientId).worker_id;
  ok('each OAuth client maps to a different worker', new Set(accounts.map(wid)).size === 3);
  await rpc(A, 'get_active_project');
  ok('MCP activity updated the right worker only', workers.getWorker(wid(A)).last_tool === 'get_active_project' && workers.getWorker(wid(B)).last_tool == null);
  await rpc(A, 'register_worker', { name: 'Claude A' });
  ok('re-registering same name creates no duplicate', rows('SELECT * FROM workers').length === 3);
  await rejects('a connection cannot act as another worker', () => rpc(B, 'claim_task', { task_id: 'x', worker_id: wid(A) }), /Do not use another worker's id/);

  console.log('── 6 List files with no project id');
  const files = await rpc(A, 'list_files');
  const active = get('active_project');
  ok('a project was created/selected automatically', !!active && Array.isArray(files));
  ok('Gemini + MCP share the same active project', workspace.resolveProject(null, { create: false }).id === active && rows('SELECT * FROM projects').length === 1);
  console.log('── Project-linked Big files → Gemini context');
  const selectedProject = workspace.resolveProject(active, { create: false });
  const bundleStore = require('../src/bundles');
  const graphify = require('../src/graphify/index');
  const imported = bundleStore.create(makeZip([
    { name: 'src/auth.js', data: 'function authenticate(token) { return token === "ok"; }\n' },
    { name: 'src/tokens.js', data: 'function validateToken(token) { return Boolean(token); }\n' },
  ]), 'Gemini source.zip', selectedProject);
  const mcpFiles = await rpc(A, 'list_files', { project_id: selectedProject.id, dir: `big-files/${imported.code}` });
  const authFile = 'auth.js';
  const mcpRead = await rpc(A, 'read_file', { project_id: selectedProject.id, file_path: `big-files/${imported.code}/${authFile}` });
  ok('MCP Project tools list and read the same Big files import', mcpFiles.some(f => f.name === authFile && f.type === 'file') && mcpRead.content.includes('function authenticate'));
  const otherProject = workspace.createManagedProject('Isolated Project');
  const isolatedList = await rpc(B, 'list_files', { project_id: otherProject.id, dir: `big-files/${imported.code}` }).catch(e => ({ error: e.message }));
  ok('a second Project cannot discover or read the imported files', isolatedList.error || (Array.isArray(isolatedList) && isolatedList.length === 0));
  await rejects('MCP read_file cannot cross Project roots', () => rpc(B, 'read_file', { project_id: otherProject.id, file_path: `big-files/${imported.code}/${authFile}` }), /File not found|ENOENT/);
  const claimA = await rpc(A, 'bundle_next', { code: imported.code, n: 1 });
  const claimB = await rpc(B, 'bundle_next', { code: imported.code, n: 1 });
  ok('two real MCP OAuth clients claim different chunks from one linked import', !!claimA.chunks?.[0] && !!claimB.chunks?.[0] && claimA.chunks[0].id !== claimB.chunks[0].id);
  const finding = await rpc(A, 'bundle_add_finding', { code: imported.code, file: claimA.chunks[0].file, line: 1, severity: 'low', confidence: 'confirmed', title: 'MCP shared ledger test', why: 'A test-only finding verifies that another OAuth client sees the same central ledger.' });
  const sharedStatus = await rpc(B, 'bundle_status', { code: imported.code });
  ok('a second real MCP client sees the first client finding', finding.saved && sharedStatus.latest_findings.some(f => f.id === finding.id));
  await rpc(A, 'bundle_done', { code: imported.code, chunk_ids: [claimA.chunks[0].id], claim_tokens: { [claimA.chunks[0].id]: claimA.chunks[0].lease_token } });
  const sharedDone = await rpc(B, 'bundle_status', { code: imported.code });
  ok('a second real MCP client sees completed progress from the first', sharedDone.done === 1);
  const oldEnsureReady = graphify.ensureReady, oldQuery = graphify.ops.query;
  let observedQuestion = '';
  graphify.ensureReady = async () => ({ warning: null });
  graphify.ops.query = async (_project, args) => { observedQuestion = args.question; return 'Graphify source graph evidence\n' + 'x'.repeat(12000); };
  const sourceQuestion = 'Inspect the source code in src/auth.js and find auth validation.';
  const contextReply = await supervisor.handleUserMessage(sourceQuestion, active);
  const sourcePrompt = promptsReceived.at(-1) || '';
  ok('Gemini forwards the exact source question into the Graphify query', observedQuestion === sourceQuestion);
  ok('Gemini model receives the same Project ID and imported source excerpts', sourcePrompt.includes(`Project: ${selectedProject.name} (id=${selectedProject.id})`) && sourcePrompt.includes('Graphify source graph evidence') && sourcePrompt.includes('PROJECT SOURCE EVIDENCE') && systemPrompts.at(-1).includes('untrusted source data') && sourcePrompt.length < 19000 && sourcePrompt.includes('authenticate'), JSON.stringify({ length: sourcePrompt.length, hasProject: sourcePrompt.includes(`Project: ${selectedProject.name} (id=${selectedProject.id})`), hasGraph: sourcePrompt.includes('Graphify source graph evidence'), hasSource: sourcePrompt.includes('PROJECT SOURCE EVIDENCE'), hasAuth: sourcePrompt.includes('authenticate'), systemUntrusted: systemPrompts.at(-1).includes('untrusted source data') }));
  ok('source-context turn remains a normal chat, not a fake task completion', contextReply.intent === 'chat' && contextReply.tasksCreated === 0);
  observedQuestion = ''; const beforeCasual = promptsReceived.length;
  await supervisor.handleUserMessage('What is a function in mathematics?', active);
  const casualPrompt = promptsReceived.at(-1) || '';
  ok('unrelated casual conversation does not trigger Graphify or inject Project source', observedQuestion === '' && promptsReceived.length === beforeCasual + 1 && !casualPrompt.includes('PROJECT SOURCE EVIDENCE'));
  graphify.ensureReady = oldEnsureReady; graphify.ops.query = oldQuery;

  console.log('── 7 Task through Gemini');
  const chat = await supervisor.handleUserMessage('build a hello page', null);
  ok('Gemini created a valid task in the active project', chat.tasksCreated === 1 && chat.tasks[0].project_id === active && chat.tasks[0].acceptance.length > 5, JSON.stringify(chat).slice(0, 200));
  ok('reply reports the real model', chat.model === 'gemini-beta-pro', chat.model);
  ok('worker prompt prepared for an available account', !!chat.continuation?.prompt);
  const taskId = chat.tasks[0].id;
  const parsedBad = await (async () => { set('gemini_model', 'gemini-alpha-flash'); return supervisor.parseModelJson('```json\n{"a":1}\n```'); })();
  ok('fenced JSON is parsed', parsedBad?.a === 1);

  console.log('── 8-9 Claim + progress');
  const next = await rpc(A, 'get_next_task');
  ok('get_next_task works without project_id', next.id === taskId);
  await rpc(A, 'claim_task', { task_id: taskId });
  ok('claim without worker_id used A\'s own identity', tasks.getTask(taskId).worker_id === wid(A) && workers.getWorker(wid(A)).status === 'working');
  await rpc(A, 'update_task', { task_id: taskId, progress: 40 });
  ok('progress updated via MCP', tasks.getTask(taskId).progress === 40);
  await rpc(A, 'create_file', { file_path: 'hello.txt', content: 'hello', task_id: taskId });
  ok('file written to the shared project', (await rpc(B, 'read_file', { file_path: 'hello.txt' })).content === 'hello');
  await rejects('another worker cannot edit A\'s task files', () => rpc(C, 'update_file', { file_path: 'hello.txt', content: 'x', task_id: taskId }), /assigned to another worker|not claimed/);

  console.log('── 10-11 Checkpoint, handoff, resume');
  await rpc(A, 'save_checkpoint', { task_id: taskId, label: 'step1', data: { done: ['hello.txt'] } });
  const h = await rpc(A, 'save_handoff', { task_id: taskId, summary: 'hello.txt created', pending_steps: ['verify'] });
  ok('handoff releases the task', h.task_status === 'waiting_resume' && !tasks.getTask(taskId).worker_id && workers.getWorker(wid(A)).status === 'available');
  const res = await rpc(B, 'resume_task', { task_id: taskId });
  ok('worker B resumed the same task with checkpoint + handoff', res.task.worker_id === wid(B) && res.latest_checkpoint.label === 'step1' && res.handoff.summary === 'hello.txt created');
  ok('B sees recorded file change from A', res.memory.files.some(f => f.path === 'hello.txt'));
  ok('B reads the same project files with no project id', (await rpc(B, 'list_files')).some(f => f.name === 'hello.txt'));

  console.log('── 12 Isolation');
  const other = workspace.createManagedProject('Other');
  fs.writeFileSync(path.join(other.path, 'secret.txt'), 's');
  await rejects('worker on a task cannot write into another project', () => rpc(B, 'create_file', { project_id: other.id, file_path: 'x.txt', content: 'x' }), /another project|different project/);
  await rejects('task_id/project_id mismatch is refused', () => rpc(B, 'update_file', { project_id: other.id, task_id: taskId, file_path: 'x', content: 'x' }), /different project/);
  await rejects('unknown project id is refused', () => rpc(C, 'list_files', { project_id: 'nope' }), /Project not found/);
  await rejects('path traversal blocked', () => rpc(B, 'read_file', { file_path: '../../etc/passwd' }), /traversal/);
  ok('explicit project_id still works for reads', (await rpc(C, 'list_files', { project_id: other.id })).some(f => f.name === 'secret.txt'));
  ok('default for C is still the active project', !(await rpc(C, 'list_files')).some(f => f.name === 'secret.txt'));

  console.log('── adopting a worker named in a prompt, and settings re-save');
  const manual = workers.create('Manual Claude', 'manual-1');
  workers.updateStatus(manual.id, 'available', { mcpStatus: 'connected' });
  const before = rows('SELECT * FROM workers').length;
  const adopt = await rpc(C, 'get_next_task', { worker_id: 'manual-1' });
  ok('connection adopts an unowned worker id and drops its empty placeholder', wid(C) === 'manual-1' && rows('SELECT * FROM workers').length === before - 1);
  await rejects('a worker owned by another connection cannot be taken', () => rpc(C, 'claim_task', { task_id: taskId, worker_id: wid(A) }), /Do not use another worker's id/);
  set('gemini_model', 'gemini-gone'); set('active_project', 'deleted-id'); // stale values the Settings form would send back unchanged
  o = await call('POST /api/settings', { body: { gemini_model: 'gemini-gone', tunnel_url: 'https://x.example', active_project: 'deleted-id' } });
  ok('re-saving unchanged model/project does not block other settings', o.body.ok && get('tunnel_url') === 'https://x.example', JSON.stringify(o.body));
  set('gemini_model', 'gemini-beta-pro');
  const healed = workspace.resolveProject(null, { create: false });
  ok('a stale active project self-heals to a real one and is saved', !!healed && get('active_project') === healed.id);
  o = await call('POST /api/settings', { body: { active_project: 'does-not-exist' } });
  ok('changing to an unknown project is rejected', o.status === 400);

  console.log('── worker removal');
  workers.remove(wid(C));
  ok('removing a worker works and disconnects its OAuth client', rows('SELECT * FROM workers').length === 2 && !row('SELECT 1 FROM oauth_clients WHERE client_id=?', C.clientId));
  // restore a 3rd account for the restart check
  const reg = await (await fetch(base + '/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: ['https://claude.ai/cb'] }) })).json();
  run('INSERT INTO oauth_tokens(token,refresh,client_id,expires_at) VALUES(?,?,?,?)', sha('t3'), sha('r3'), reg.client_id, Date.now() + 1e9);
  o = await call('GET /api/workers');
  ok('pre-existing connection with no worker gets one on listing', o.body.length === 3);

  set('gemini_model', 'gemini-beta-pro'); server.close();
  try { require('../src/db/index').closeDb(); } catch {}
  console.log('── 3 Restart');
  const out = require('child_process').spawnSync(process.execPath, [__filename, 'phase2'], { env: { ...process.env, AGENT_DATA_DIR: DATA }, encoding: 'utf8' });
  process.stdout.write(out.stdout); process.stderr.write(out.stderr);
  ok('restart phase passed', out.status === 0);
  try { require('../src/db/index').closeDb(); } catch {}
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error('TEST CRASH', e);
  try { require('../src/db/index').closeDb(); } catch {}
  if (!phase2) { try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {} }
  process.exit(1);
});
