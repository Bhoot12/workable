#!/usr/bin/env node
'use strict';
// Tests for: Gemini model discovery/rotation, the smarter supervisor, managed projects,
// worker cooldown expiry, new MCP handoff tools, and the full OAuth login + token flow.
// Run: node scripts/test-v2.js     (everything Google-related is SIMULATED, no real API calls are made)

process.env.AGENT_DATA_DIR = require('os').tmpdir() + '/agent-hub-test2-' + Date.now();
const fs = require('fs'), path = require('path'), crypto = require('crypto'), http = require('http'), https = require('https');
fs.mkdirSync(process.env.AGENT_DATA_DIR, { recursive: true });

let pass = 0, fail = 0;
const ok = (label, cond, detail = '') => { if (cond) { console.log('  ✓', label); pass++; } else { console.error('  ✗', label, detail); fail++; } };
const section = t => console.log('\n── ' + t);

(async () => {
  const { getDb, row, rows, run } = require('../src/db/index');
  const { set, setJson, get } = require('../src/db/settings');
  getDb();

  // ── Migrations ──────────────────────────────────────────────────────────
  section('Database migration');
  ok('chat_messages table exists', !!row("SELECT name FROM sqlite_master WHERE name='chat_messages'"));
  ok('schema at v8', row('SELECT MAX(version) v FROM schema_version').v === 8, JSON.stringify(row('SELECT MAX(version) v FROM schema_version')));

  // ── Model ranking ───────────────────────────────────────────────────────
  section('Gemini model discovery');
  const { rankModels } = require('../src/gemini/models');
  const G = ['generateContent'];
  const ranked = rankModels([
    { name: 'gemini-2.0-flash', methods: G }, { name: 'gemini-1.5-pro', methods: G },           // retired
    { name: 'gemini-3.5-flash', methods: G }, { name: 'gemini-3.7-flash', methods: G }, { name: 'gemini-3.6-flash', methods: G },
    { name: 'gemini-3.1-pro-preview', methods: G }, { name: 'gemini-2.5-pro', methods: G },
    { name: 'gemini-3.5-flash-lite', methods: G }, { name: 'gemini-3-flash-preview', methods: G },
    { name: 'gemini-3.1-flash-image', methods: G }, { name: 'gemini-2.5-pro-preview-tts', methods: G }, // not chat models
    { name: 'gemini-embedding-001', methods: ['embedContent'] }, { name: 'gemini-3.7-flash-live', methods: G },
  ]);
  ok('newest stable flash is first', ranked[0] === 'gemini-3.7-flash', ranked.join(','));
  ok('every model Google lists for text generation is offered (no hard-coded retirement list)', ranked.includes('gemini-2.0-flash') && ranked.includes('gemini-1.5-pro'));
  ok('image / tts / live / embedding excluded', !ranked.some(m => /image|tts|live|embed/.test(m)));
  ok('stable flash before preview flash', ranked.indexOf('gemini-3.5-flash') < ranked.indexOf('gemini-3-flash-preview'));
  ok('lite models come last', ranked.indexOf('gemini-3.5-flash-lite') > ranked.indexOf('gemini-3.1-pro-preview'));

  // ── Gemini client with a SIMULATED Google ───────────────────────────────
  section('Gemini client (simulated Google API)');
  const calls = [];
  let script = () => ({ status: 200, body: '{}' });
  https.request = (url, opts, cb) => {
    const rec = { url: String(url), key: opts.headers['x-goog-api-key'], body: null, method: opts.method };
    calls.push(rec);
    const handlers = {};
    return {
      on(e, f) { handlers[e] = f; return this; }, setTimeout() {}, write(d) { rec.body = JSON.parse(d); },
      end() {
        const r = script(rec);
        const res = new (require('events'))(); res.statusCode = r.status;
        setImmediate(() => { cb(res); res.emit('data', Buffer.from(r.body)); res.emit('end'); });
      },
      destroy() {},
    };
  };
  const modelList = JSON.stringify({ models: [
    { name: 'models/gemini-2.0-flash', supportedGenerationMethods: G }, { name: 'models/gemini-3.7-flash', supportedGenerationMethods: G },
    { name: 'models/gemini-3.6-flash', supportedGenerationMethods: G }, { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: G },
  ] });
  const okAnswer = txt => ({ status: 200, body: JSON.stringify({ candidates: [{ content: { parts: [{ text: 'thinking…', thought: true }, { text: txt }] } }] }) });

  setJson('gemini_keys', ['KEY_A_xxxxxxxxxxxx', 'KEY_B_xxxxxxxxxxxx']);
  set('gemini_model', 'gemini-2.0-flash'); // an explicit choice: must be used exactly, never swapped
  const client = require('../src/gemini/client');
  client.invalidatePool();
  script = rec => rec.method === 'GET' ? { status: 200, body: modelList } : okAnswer('hello');
  let out = await client.generate('hi');
  const post = calls.find(c => c.method === 'POST');
  ok('answer returned, "thought" parts dropped', out === 'hello', out);
  ok('chosen model is used exactly', /models\/gemini-2\.0-flash:generateContent/.test(post.url), post.url);
  set('gemini_model', 'gemini-3.7-flash'); client.invalidatePool(); // the rest of this suite uses a manually chosen model
  ok('API key sent in header, not in URL', !post.url.includes('KEY_A') && post.key === 'KEY_A_xxxxxxxxxxxx');

  // history is sent as conversation turns
  calls.length = 0;
  await client.generate('and now?', { history: [{ role: 'user', text: 'first' }, { role: 'model', text: 'reply' }] });
  const sent = calls.find(c => c.method === 'POST').body.contents;
  ok('conversation history sent (3 turns)', sent.length === 3 && sent[0].role === 'user' && sent[1].role === 'model' && sent[2].parts[0].text === 'and now?');

  // 429 on key A -> switches to key B straight away
  calls.length = 0; client.invalidatePool();
  let first = true;
  script = rec => rec.method === 'GET' ? { status: 200, body: modelList }
    : (rec.key.startsWith('KEY_A') && first ? (first = false, { status: 429, body: 'quota per minute' }) : okAnswer('from B'));
  const t0 = Date.now();
  out = await client.generate('x');
  ok('rate-limited key rotates to the next key', out === 'from B' && Date.now() - t0 < 3000, `${out} ${Date.now() - t0}ms`);

  // 404 model -> clear error, never a silent switch to another model
  calls.length = 0; client.invalidatePool();
  script = rec => rec.method === 'GET' ? { status: 200, body: modelList }
    : (/3\.7-flash:/.test(rec.url) ? { status: 404, body: 'not found' } : okAnswer('fallback model'));
  let nfErr = null; try { await client.generate('x'); } catch (e) { nfErr = e; }
  ok('unavailable chosen model errors instead of falling back', /3\.7-flash.*not replaced/.test(nfErr?.message || ''), nfErr?.message);

  // invalid key -> marked rejected, other key used
  calls.length = 0; client.invalidatePool();
  script = rec => rec.method === 'GET' ? { status: 200, body: modelList }
    : (rec.key.startsWith('KEY_A') ? { status: 400, body: '{"error":{"message":"API key not valid. Please pass a valid API key.","details":[{"reason":"API_KEY_INVALID"}]}}' } : okAnswer('B works'));
  out = await client.generate('x');
  ok('invalid key skipped, working key used', out === 'B works');

  // discovery failure: a chosen model is still tried directly; with none chosen there is a clear error
  calls.length = 0; client.invalidatePool();
  script = rec => rec.method === 'GET' ? { status: 500, body: 'down' } : okAnswer('direct answer');
  set('gemini_model', ''); let discErr = null; try { await client.generate('x'); } catch (e) { discErr = e; }
  ok('no model selected: clear error', /No Gemini model selected/.test(discErr?.message || ''), discErr?.message);
  set('gemini_model', 'gemini-3.6-flash'); client.invalidatePool();
  out = await client.generate('x');
  ok('chosen model still works if discovery is down', out === 'direct answer' && /gemini-3\.6-flash/.test(calls.filter(c => c.method === 'POST').at(-1).url));
  set('gemini_model', 'gemini-3.7-flash'); client.invalidatePool();

  // ── Supervisor (Gemini simulated) ───────────────────────────────────────
  section('Supervisor');
  const supervisor = require('../src/gemini/supervisor');
  const tasks = require('../src/tasks/manager'), workers = require('../src/workers/registry');
  client.invalidatePool(); setJson('gemini_keys', ['KEY_A_xxxxxxxxxxxx']); set('gemini_model', 'gemini-3.7-flash');
  let lastPrompt = null, lastHistory = null;
  const reply = obj => ({ status: 200, body: JSON.stringify({ candidates: [{ content: { parts: [{ text: typeof obj === 'string' ? obj : JSON.stringify(obj) }] } }] }) });
  script = rec => { if (rec.method === 'GET') return { status: 200, body: modelList }; lastPrompt = rec.body.contents.at(-1).parts[0].text; lastHistory = rec.body.contents.slice(0, -1); return reply(next); };

  let next = { intent: 'chat', reply: 'Hi! Tell me what you want to build.', tasks: [] };
  let r = await supervisor.handleUserMessage('hello, who are you?', null);
  ok('chat works with NO project selected', r.reply.startsWith('Hi!') && r.tasksCreated === undefined || r.tasksCreated === 0, JSON.stringify(r).slice(0, 200));
  ok('no project or task was created by small talk', rows('SELECT * FROM projects').length === 0 && rows('SELECT * FROM tasks').length === 0);

  next = { intent: 'plan', reply: 'I will split this in two.', project_name: 'Dashboard App', tasks: [
    { title: 'Build layout', description: 'Create the page layout', objective: 'Layout exists', acceptance: 'Layout renders', priority: 2 },
    { title: 'Add charts', description: 'Add analytics charts', objective: 'Charts work', acceptance: 'Charts visible', priority: 99 },
    { title: '', description: 'malformed task is skipped' },
  ] };
  r = await supervisor.handleUserMessage('Build a dashboard with analytics', null);
  ok('coding request creates tasks', r.tasksCreated === 2, JSON.stringify(r).slice(0, 300));
  ok('a managed workspace was created automatically', rows('SELECT * FROM projects').length === 1 && fs.existsSync(rows('SELECT * FROM projects')[0].path));
  ok('workspace is the active project', get('active_project') === rows('SELECT * FROM projects')[0].id);
  ok('malformed task skipped, priority clamped to 1-10', rows('SELECT priority FROM tasks ORDER BY priority').map(x => x.priority).join() === '2,10');
  ok('reply tells the user to start Claude themselves', /connect one first/.test(r.reply));
  ok('reply says a workspace was created', /created a workspace/.test(r.reply));

  next = 'Sure! Here is a plain-text answer, not JSON.';
  r = await supervisor.handleUserMessage('what is a database?', get('active_project'));
  ok('non-JSON model answer is shown, not an error', r.reply.startsWith('Sure! Here is a plain-text answer, not JSON.') && r.tasksCreated === 0, r.reply);

  next = { intent: 'status', reply: 'Two tasks are waiting.', tasks: [{ title: 'should be ignored', description: 'x' }] };
  const before = rows('SELECT * FROM tasks').length;
  r = await supervisor.handleUserMessage('how is it going?', get('active_project'));
  ok('status question never creates tasks', rows('SELECT * FROM tasks').length === before);
  ok('live task list is given to Gemini as context', /Build layout/.test(lastPrompt) && /Add charts/.test(lastPrompt));
  ok('earlier conversation is sent to Gemini (memory)', lastHistory.length >= 4, String(lastHistory.length));
  const hist = supervisor.loadHistory(100);
  // 4 user messages + 4 replies so far (small talk, plan, plain-text question, status question)
  ok('conversation is saved (survives refresh)', hist.length === 8 && hist[0].role === 'user' && hist[1].role === 'assistant', 'saved ' + hist.length);

  // fenced JSON
  next = '```json\n{"intent":"chat","reply":"fenced ok","tasks":[]}\n```';
  r = await supervisor.handleUserMessage('test fences', null);
  ok('JSON wrapped in code fences is parsed', r.reply === 'fenced ok', r.reply);

  // Gemini down -> readable message, no crash
  script = rec => rec.method === 'GET' ? { status: 200, body: modelList } : { status: 400, body: 'bad request body' };
  r = await supervisor.handleUserMessage('this will fail', null);
  ok('Gemini failure becomes a readable reply', r.error === true && /couldn't reach Gemini/.test(r.reply), r.reply);

  // ── Worker cooldown ─────────────────────────────────────────────────────
  section('Worker cooldown');
  const w = workers.create('Claude-T');
  workers.markAvailable(w.id);
  workers.setCooldown(w.id, 60);
  ok('cooling worker is not available', !workers.listAvailable().some(x => x.id === w.id));
  run(`UPDATE workers SET cooldown_until=datetime('now','-1 minute') WHERE id=?`, w.id);
  ok('cooldown expires by itself', workers.listAvailable().some(x => x.id === w.id) && workers.getWorker(w.id).status === 'available');

  // ── New MCP tools ───────────────────────────────────────────────────────
  section('MCP handoff tools');
  const mcp = require('../src/mcp/server');
  const x = mcp.executeTool;
  const pid = get('active_project');
  ok('tool list has the new tools', ['create_task', 'cancel_task', 'resume_task', 'set_worker_cooldown', 'mark_worker_available', 'report_worker_error'].every(n => mcp.TOOLS.some(t => t.name === n)));
  const reg = await x('register_worker', { worker_id: 'claude-acct-1', name: 'Account 1' });
  ok('register_worker keeps the id Claude chose', reg.worker_id === 'claude-acct-1' && !!workers.getWorker('claude-acct-1'));
  let threw = false; try { await x('register_worker', { worker_id: 'bad id!', name: 'x' }); } catch { threw = true; }
  ok('register_worker rejects unsafe ids', threw);
  const nt = await x('create_task', { project_id: pid, title: 'Follow-up', description: 'Do more' });
  ok('create_task works', nt.status === 'created' && nt.acceptance.length > 0);
  threw = false; try { await x('create_task', { project_id: 'nope', title: 't', description: 'd' }); } catch { threw = true; }
  ok('create_task rejects unknown project', threw);
  threw = false; try { await x('create_task', { project_id: pid, title: ' ', description: 'd' }); } catch { threw = true; }
  ok('create_task rejects empty title', threw);

  // Full account-switch story
  const t = tasks.create({ projectId: pid, title: 'Handoff demo', description: 'd', objective: 'o', acceptance: 'a' });
  await x('register_worker', { worker_id: 'claude-acct-2', name: 'Account 2' });
  await x('claim_task', { task_id: t.id, worker_id: 'claude-acct-1' });
  await x('save_checkpoint', { task_id: t.id, worker_id: 'claude-acct-1', label: 'step 1', data: { done: ['layout'] } });
  let blocked = false; try { await x('resume_task', { task_id: t.id, worker_id: 'claude-acct-2' }); } catch (e) { blocked = /held by working worker/.test(e.message); }
  ok('account 2 cannot steal a task from a worker that is still working', blocked);
  await x('save_handoff', { task_id: t.id, worker_id: 'claude-acct-1', summary: 'layout done', completed_steps: ['layout'], pending_steps: ['charts'] });
  ok('saving a handoff frees the task for the next account', tasks.getTask(t.id).status === 'waiting_resume' && tasks.getTask(t.id).worker_id === null);
  await x('set_worker_cooldown', { worker_id: 'claude-acct-1', minutes: 120 });
  ok('limit hit afterwards leaves the task free', tasks.getTask(t.id).status === 'waiting_resume' && tasks.getTask(t.id).worker_id === null);
  const resumed = await x('resume_task', { task_id: t.id, worker_id: 'claude-acct-2' });
  ok('resume_task returns task + checkpoint + handoff + git status in one call',
    resumed.task.worker_id === 'claude-acct-2' && resumed.latest_checkpoint?.label === 'step 1' && resumed.handoff?.summary === 'layout done' && !!resumed.git_status && /Do not trust/.test(resumed.instructions));
  await x('report_worker_error', { worker_id: 'claude-acct-2', error: 'tool crashed' });
  ok('report_worker_error frees the task for the next worker', tasks.getTask(t.id).status === 'waiting_resume' && workers.getWorker('claude-acct-2').status === 'error');
  const c = await x('cancel_task', { task_id: nt.id, reason: 'not needed' });
  ok('cancel_task cancels', c.status === 'cancelled');

  // ── OAuth login + token flow, with Express-style body handling ──────────
  section('OAuth flow (PIN page → token → MCP call)');
  set('mcp_token', 'secretpin123');
  const handler = mcp.createServer();
  // Emulates Express 4 + express.json(): req.body = {} on EVERY request, real parsed body only for JSON.
  const srv = http.createServer((req, res) => {
    req.body = {};
    if ((req.headers['content-type'] || '').includes('application/json')) {
      let b = ''; req.on('data', d => b += d);
      req.on('end', () => { try { req.body = JSON.parse(b || '{}'); } catch {} req._body = true; handler(req, res); });
    } else handler(req, res);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const rq = (method, p, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const q = http.request(base + p, { method, headers }, res => { let d = ''; res.on('data', c => d += c); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d })); });
    q.on('error', reject); if (body) q.write(body); q.end();
  });
  const form = o => new URLSearchParams(o).toString();
  const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };

  const meta = await rq('GET', '/.well-known/oauth-authorization-server');
  ok('discovery metadata served', JSON.parse(meta.body).code_challenge_methods_supported[0] === 'S256');
  const redirect = 'https://claude.ai/api/mcp/auth_callback';
  const reg2 = JSON.parse((await rq('POST', '/oauth/register', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirect] }) })).body);
  ok('dynamic client registration', !!reg2.client_id);
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const authz = await rq('GET', '/oauth/authorize?' + form({ client_id: reg2.client_id, redirect_uri: redirect, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'st8' }));
  const code = /name="code" value="([0-9a-f]+)"/.exec(authz.body)?.[1];
  ok('approval page shows with a code', authz.status === 200 && !!code);

  const bad = await rq('POST', '/oauth/approve', { headers: FORM, body: form({ code, state: 'st8', pin: 'wrong' }) });
  ok('wrong PIN is rejected with a message (not "expired")', bad.status === 401 && /Wrong PIN/.test(bad.body), bad.body.slice(0, 120));
  const good = await rq('POST', '/oauth/approve', { headers: FORM, body: form({ code, state: 'st8', pin: 'secretpin123' }) });
  const loc = new URL(good.headers.location || 'http://x');
  ok('correct PIN redirects back to Claude with the code', good.status === 302 && loc.origin + loc.pathname === redirect && loc.searchParams.get('code') === code && loc.searchParams.get('state') === 'st8', good.body.slice(0, 160));
  const wrongV = await rq('POST', '/oauth/token', { headers: FORM, body: form({ grant_type: 'authorization_code', code, code_verifier: 'wrong-verifier', redirect_uri: redirect, client_id: reg2.client_id }) });
  ok('wrong PKCE verifier is rejected', wrongV.status === 400);
  const tok = await rq('POST', '/oauth/token', { headers: FORM, body: form({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect, client_id: reg2.client_id }) });
  const tokens = JSON.parse(tok.body);
  ok('code exchanged for access + refresh token', tok.status === 200 && !!tokens.access_token && !!tokens.refresh_token, tok.body.slice(0, 160));
  const reuse = await rq('POST', '/oauth/token', { headers: FORM, body: form({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect, client_id: reg2.client_id }) });
  ok('authorization code cannot be used twice', reuse.status === 400);
  const noAuth = await rq('POST', '/mcp', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  ok('/mcp without token → 401 with discovery header', noAuth.status === 401 && /resource_metadata/.test(noAuth.headers['www-authenticate'] || ''));
  const list = await rq('POST', '/mcp', { headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tokens.access_token }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) });
  ok('/mcp with the new token lists tools', JSON.parse(list.body).result.tools.length === mcp.TOOLS.length);
  const refreshed = await rq('POST', '/oauth/token', { headers: FORM, body: form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }) });
  ok('refresh token gives a new access token', refreshed.status === 200 && !!JSON.parse(refreshed.body).access_token);
  srv.close();
  try { require('../src/db/index').closeDb(); } catch {}
  try { fs.rmSync(process.env.AGENT_DATA_DIR, { recursive: true, force: true }); } catch {}

  console.log('\n══════════════════════════════════════════');
  console.log(`  ${pass} passed  ${fail} failed`);
  console.log('══════════════════════════════════════════');
  process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error('TEST CRASH', e);
  try { require('../src/db/index').closeDb(); } catch {}
  try { fs.rmSync(process.env.AGENT_DATA_DIR, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
