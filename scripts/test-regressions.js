#!/usr/bin/env node
'use strict';
// Automated regression suite for M1/M2 stabilization, security, Graphify-8, handoff/stall, and performance fixes.
// Run: node -r ./scripts/test-support/shims.js scripts/test-regressions.js
const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-reg-'));
process.env.AGENT_DATA_DIR = DATA;
process.env.AUTO_SAVE = 'false';

let pass = 0;
let fail = 0;
const ok = (label, cond, detail = '') => {
  if (cond) {
    console.log('  ✓', label);
    pass++;
  } else {
    console.error('  ✗', label, detail ? '-> ' + detail : '');
    fail++;
  }
};
const section = name => console.log('\n── ' + name);

function makeStoredZip(files) {
  const { crc32 } = require('../src/gemini/attachments');
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBytes = Buffer.from(name);
    const data = Buffer.from(text);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

function httpRequest(urlStr, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: opts.method || 'GET',
        headers: opts.headers || {},
      },
      res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (opts.chunks) {
      for (const c of opts.chunks) req.write(c);
    } else if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

(async () => {
  const db = require('../src/db/index');
  const { getDb, row, rows, run } = db;
  const settings = require('../src/db/settings');
  const workers = require('../src/workers/registry');
  const tasks = require('../src/tasks/manager');
  const workspace = require('../src/project/workspace');
  const transfer = require('../src/project/transfer');
  const graphify = require('../src/graphify/index');
  const mcp = require('../src/mcp/server');
  const bus = require('../src/events/bus');
  const { publicUrlFromRequest } = require('../src/util/url');
  const { crc32 } = require('../src/gemini/attachments');
  const express = require('express');
  const { setup: setupRoutes } = require('../src/api/routes');

  const conn = getDb();

  // ── 1. Schema v8 & Query Optimization ──────────────────────────────────────
  section('1. Schema v8, indexes & N+1 elimination');
  ok('schema_version is at v8', row('SELECT MAX(version) v FROM schema_version').v === 8);
  const idxNames = rows(`SELECT name FROM sqlite_master WHERE type='index'`).map(r => r.name);
  ok(
    'v8 indexes exist (tasks, oauth_tokens, file_changes)',
    ['idx_tasks_project_status', 'idx_oauth_tokens_expires', 'idx_file_changes_task_path'].every(n => idxNames.includes(n)),
    idxNames.join(',')
  );

  const proj = workspace.createManagedProject('RegProject');
  const deadProj = workspace.createManagedProject('DeletedProject');
  run('UPDATE projects SET active=0 WHERE id=?', deadProj.id);

  // Seed 20 workers & OAuth clients to verify O(1) query count in listWithConnections()
  for (let i = 0; i < 20; i++) {
    const w = workers.create(`PerfWorker-${i}`);
    const cid = `perf-cid-${i}`;
    run('INSERT INTO oauth_clients(client_id,redirect_uris,name,worker_id) VALUES(?,?,?,?)', cid, '[]', w.name, w.id);
    run('INSERT INTO oauth_tokens(token,refresh,client_id,expires_at) VALUES(?,?,?,?)', `ptok-${i}`, `pref-${i}`, cid, Date.now() + 3600000);
  }
  const origPrepare = conn.prepare.bind(conn);
  let prepareCount = 0;
  conn.prepare = sql => {
    prepareCount++;
    return origPrepare(sql);
  };
  const listedWorkers = workers.listWithConnections();
  conn.prepare = origPrepare;
  ok('workers.listWithConnections() runs without N+1 per-worker queries', listedWorkers.length === 20 && prepareCount <= 4, `queries=${prepareCount}`);

  // ── 2. Graphify-8 fixes & HTTP routes ──────────────────────────────────────
  section('2. Graphify-8 exclusions, busy/background indexing & routes');
  ok('GraphifyBusyError exported with GRAPHIFY_BUSY', typeof graphify.GraphifyBusyError === 'function' && new graphify.GraphifyBusyError('busy').code === 'GRAPHIFY_BUSY');
  ok('warmup() exported', typeof graphify.warmup === 'function');
  const graphifySrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'graphify', 'index.js'), 'utf8');
  ok('extractOnce keeps --no-gitignore and excludes .agent', /'--no-gitignore'/.test(graphifySrc) && /'--exclude',\s*'\.agent'/.test(graphifySrc));
  graphify.invalidateIndex(proj.path);
  if (graphify._internal && typeof graphify._internal.ensureIgnore === 'function') {
    graphify._internal.ensureIgnore(proj.path);
    ok(
      'ensureIgnore writes both .gitignore and .graphifyignore',
      fs.existsSync(path.join(proj.path, '.agent', '.gitignore')) && fs.existsSync(path.join(proj.path, '.agent', '.graphifyignore'))
    );
  } else {
    ok('graphify index.js references .graphifyignore', /\.graphifyignore/.test(graphifySrc));
  }

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  setupRoutes(app);
  const apiServer = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${apiServer.address().port}`;

  const deadPost = await httpRequest(`${baseUrl}/api/projects/${deadProj.id}/graphify`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const deadGet = await httpRequest(`${baseUrl}/api/projects/${deadProj.id}/graphify`);
  ok('inactive project rejected on POST/GET /api/projects/:id/graphify', deadPost.status === 400 && deadGet.status === 400, `${deadPost.status}/${deadGet.status}`);

  const eventsSeen = [];
  const offIndexing = bus.on('graphify:indexing', p => eventsSeen.push({ t: 'indexing', p }));
  const offIndexed = bus.on('graphify:indexed', p => eventsSeen.push({ t: 'indexed', p }));
  const origLegacyIndex = graphify.legacyIndex;

  graphify.legacyIndex = async () => ({ status: 'indexing', engine: 'graphify-8', force: false, indexed: false, message: 'still running' });
  const bgRes = await httpRequest(`${baseUrl}/api/projects/${proj.id}/graphify`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  ok(
    'background indexing returns 200 {indexed:false} and does NOT emit graphify:indexed',
    bgRes.status === 200 && bgRes.json?.indexed === false && eventsSeen.some(e => e.t === 'indexing') && !eventsSeen.some(e => e.t === 'indexed'),
    JSON.stringify(eventsSeen)
  );

  eventsSeen.length = 0;
  graphify.legacyIndex = async () => ({ status: 'indexed', engine: 'graphify-8', indexed: true, stats: { nodes: 2 } });
  const doneRes = await httpRequest(`${baseUrl}/api/projects/${proj.id}/graphify`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  ok('completed index emits graphify:indexed', doneRes.status === 200 && doneRes.json?.indexed === true && eventsSeen.some(e => e.t === 'indexed'));
  graphify.legacyIndex = origLegacyIndex;
  offIndexing();
  offIndexed();

  // Settings graphify_enabled persistence
  const setOff = await httpRequest(`${baseUrl}/api/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ graphify_enabled: 'false' }) });
  const gOff = await httpRequest(`${baseUrl}/api/projects/${proj.id}/graphify`);
  ok('POST /api/settings persists graphify_enabled=false', setOff.status === 200 && settings.get('graphify_enabled') === 'false' && gOff.json?.enabled === false);
  await httpRequest(`${baseUrl}/api/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ graphify_enabled: 'true' }) });
  ok('POST /api/settings restores graphify_enabled=true', settings.get('graphify_enabled') === 'true');

  // ── 3. Handoff, Task Assignment, Stall Monitor & MCP Security ─────────────
  section('3. Handoff, assignment, stall monitor & MCP security');
  run('INSERT INTO oauth_clients(client_id,redirect_uris,name) VALUES(?,?,?)', 'cid-a', '[]', 'Claude A');
  run('INSERT INTO oauth_clients(client_id,redirect_uris,name) VALUES(?,?,?)', 'cid-b', '[]', 'Claude B');
  const regA = await mcp.executeTool('register_worker', { name: 'WorkerAlpha', worker_id: 'w-alpha' }, { clientId: 'cid-a' });
  const regB = await mcp.executeTool('register_worker', { name: 'WorkerBeta', worker_id: 'w-beta' }, { clientId: 'cid-b' });

  // Hijack prevention
  run('INSERT INTO oauth_clients(client_id,redirect_uris,name) VALUES(?,?,?)', 'cid-c', '[]', 'Claude C');
  const hijackById = await mcp.executeTool('register_worker', { name: 'Attacker', worker_id: 'w-alpha' }, { clientId: 'cid-b' }).then(() => null, e => e.message);
  const hijackByName = await mcp.executeTool('register_worker', { name: 'WorkerAlpha' }, { clientId: 'cid-c' }).then(() => null, e => e.message);
  ok('register_worker rejects cross-client hijack by worker_id', /already owned|another|bound/i.test(hijackById || ''), hijackById);
  ok('register_worker rejects cross-client hijack by name', /already owned|another|bound/i.test(hijackByName || ''), hijackByName);
  ok('victim worker binding and status unchanged after hijack attempt', row('SELECT worker_id FROM oauth_clients WHERE client_id=?', 'cid-a').worker_id === 'w-alpha' && row('SELECT worker_id FROM oauth_clients WHERE client_id=?', 'cid-b').worker_id === 'w-beta' && !row('SELECT worker_id FROM oauth_clients WHERE client_id=?', 'cid-c').worker_id);

  // get_next_task read-only check
  const t1 = tasks.create({ projectId: proj.id, title: 'Task One', description: 'First task', objective: 'o1', acceptance: 'a1' });
  const nextRes = await mcp.executeTool('get_next_task', { project_id: proj.id, worker_id: 'w-alpha' }, { clientId: 'cid-a' });
  ok(
    'get_next_task does not falsely mark worker working or claim task',
    nextRes?.id === t1.id && workers.getWorker('w-alpha').status === 'available' && !workers.getWorker('w-alpha').current_task && !tasks.getTask(t1.id).worker_id,
    JSON.stringify(nextRes)
  );

  // assign() refreshes last_seen & clears prior owners/tasks
  run(`UPDATE workers SET last_seen=datetime('now','-10 minutes') WHERE id=?`, 'w-alpha');
  tasks.assign(t1.id, 'w-alpha');
  const stalledAfterFreshAssign = workers.checkForStalledWorkers(180000);
  ok('assign() refreshes last_seen so fresh assignment is not immediately flagged stalled', stalledAfterFreshAssign === 0 && workers.getWorker('w-alpha').status === 'working', `stalled=${stalledAfterFreshAssign}`);

  // Reassigning t1 to w-beta frees w-alpha; assigning t2 to w-beta strands t1
  tasks.assign(t1.id, 'w-beta');
  ok('reassigning task clears previous owner current_task', workers.getWorker('w-alpha').status === 'available' && !workers.getWorker('w-alpha').current_task);
  const t2 = tasks.create({ projectId: proj.id, title: 'Task Two', description: 'Second task', objective: 'o2', acceptance: 'a2' });
  tasks.assign(t2.id, 'w-beta');
  ok('assigning a new task to busy worker strands prior task to waiting_resume', tasks.getTask(t1.id).status === 'waiting_resume' && !tasks.getTask(t1.id).worker_id && workers.getWorker('w-beta').current_task === t2.id);

  // Stall detection -> recovery -> manual status change -> task cancel
  const stalledEvents = [];
  const recoveredEvents = [];
  const offStall = bus.on('worker:stalled', p => stalledEvents.push(p));
  const offRec = bus.on('worker:recovered', p => recoveredEvents.push(p));
  run(`UPDATE workers SET last_seen=datetime('now','-10 minutes') WHERE id=?`, 'w-beta');
  const flagged = workers.checkForStalledWorkers(180000);
  ok(
    'checkForStalledWorkers marks stale worker possibly_stopped and emits payload',
    flagged === 1 && workers.getWorker('w-beta').status === 'possibly_stopped' && !!workers.getWorker('w-beta').stalled_at && stalledEvents[0]?.workerName === 'WorkerBeta',
    `flagged=${flagged}`
  );
  workers.recordActivity('w-beta', 'get_task');
  ok(
    'recordActivity recovers possibly_stopped worker to working and clears stalled_at',
    workers.getWorker('w-beta').status === 'working' && !workers.getWorker('w-beta').stalled_at && recoveredEvents.length === 1
  );
  offStall();
  offRec();

  run(`UPDATE workers SET last_seen=datetime('now','-10 minutes') WHERE id=?`, 'w-beta');
  workers.checkForStalledWorkers(180000);
  workers.updateStatus('w-beta', 'cooldown');
  ok('manual updateStatus from possibly_stopped clears stalled_at and current_task', workers.getWorker('w-beta').status === 'cooldown' && !workers.getWorker('w-beta').stalled_at && !workers.getWorker('w-beta').current_task);

  // Cancel task via API releases worker
  const t3 = tasks.create({ projectId: proj.id, title: 'Task Three', description: 'Cancel test', objective: 'o3', acceptance: 'a3' });
  tasks.assign(t3.id, 'w-alpha');
  const cancelRes = await httpRequest(`${baseUrl}/api/tasks/${t3.id}/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'cancelled' }),
  });
  ok('cancelling task via API releases holding worker', cancelRes.status === 200 && workers.getWorker('w-alpha').status === 'available' && !workers.getWorker('w-alpha').current_task);

  // Cancel stalled task via MCP must clear stalled_at and emit worker:updated
  const t4 = tasks.create({ projectId: proj.id, title: 'Task Four', description: 'MCP cancel stalled test', objective: 'o4', acceptance: 'a4' });
  tasks.assign(t4.id, 'w-beta');
  run(`UPDATE workers SET last_seen=datetime('now','-10 minutes') WHERE id=?`, 'w-beta');
  workers.checkForStalledWorkers(180000);
  const cancelWorkerEvents = [];
  const offCancelW = bus.on('worker:updated', p => cancelWorkerEvents.push(p));
  await mcp.executeTool('cancel_task', { task_id: t4.id }, {});
  offCancelW();
  const wBetaAfterCancel = workers.getWorker('w-beta');
  ok(
    'MCP cancel_task releases stalled worker, clears stalled_at, and emits worker:updated',
    tasks.getTask(t4.id).status === 'cancelled' && wBetaAfterCancel.status === 'available' && !wBetaAfterCancel.current_task && !wBetaAfterCancel.stalled_at && cancelWorkerEvents.some(e => e.id === 'w-beta'),
    JSON.stringify({ worker: wBetaAfterCancel, events: cancelWorkerEvents })
  );

  // Progress clamping & releaseTask on completed/cancelled
  tasks.updateStatus(t2.id, 'in_progress', { progress: 180 });
  ok('updateStatus clamps progress to [0, 100]', tasks.getTask(t2.id).progress === 100);
  const relErr = (() => { try { tasks.releaseTask(t3.id, 'w-alpha'); return null; } catch (e) { return e.message; } })();
  ok('releaseTask rejects already-cancelled task', /cancelled|completed|cannot/i.test(relErr || ''), relErr);

  // complete_task / save_handoff nonexistent task & notes clearing
  const hoMissing = await mcp.executeTool('save_handoff', { task_id: 'no-such-task', summary: 'x' }, { clientId: 'cid-a' }).then(() => null, e => e.message);
  const ctMissing = await mcp.executeTool('complete_task', { task_id: 'no-such-task', summary: 'x' }, { clientId: 'cid-a' }).then(() => null, e => e.message);
  ok('save_handoff and complete_task validate task existence cleanly', /not found/i.test(hoMissing || '') && /not found/i.test(ctMissing || ''), `${hoMissing} | ${ctMissing}`);

  tasks.assign(t2.id, 'w-alpha');
  run(`UPDATE workers SET notes='old note' WHERE id=?`, 'w-alpha');
  await mcp.executeTool('complete_task', { task_id: t2.id, summary: 'all done' }, { clientId: 'cid-a' });
  ok('complete_task releases worker and clears notes', workers.getWorker('w-alpha').status === 'available' && !workers.getWorker('w-alpha').notes);
  tasks.updateStatus(t2.id, 'completed');

  // Dashboard consolidated query accuracy
  const dash = await httpRequest(`${baseUrl}/api/dashboard`);
  const stat = await httpRequest(`${baseUrl}/api/status`);
  ok(
    '/api/dashboard and /api/status return consistent task counts',
    dash.status === 200 && stat.status === 200 && dash.json?.tasks?.completed === 1 && stat.json?.tasks?.completed === 1 && dash.json?.tasks?.active === 1,
    `dash=${JSON.stringify(dash.json?.tasks)} stat=${JSON.stringify(stat.json?.tasks)}`
  );

  // ── 4. Security, Proxy Headers, UTF-8 Chunking & ZIP Validation ───────────
  section('4. Security, proxy headers, UTF-8 split chunk & Windows ZIP checks');
  // Multi-value forwarded headers
  const proxyUrl = publicUrlFromRequest({
    headers: { 'x-forwarded-proto': 'https, http', 'x-forwarded-host': 'hub.example.com, 10.0.0.2:3001', host: '127.0.0.1:3001' },
    socket: {},
  });
  ok('publicUrlFromRequest parses multi-value x-forwarded-proto/host', proxyUrl === 'https://hub.example.com', proxyUrl);

  // UTF-8 multi-byte split across chunks on MCP server
  const mcpSrv = mcp.startMcpServer(0);
  await new Promise(resolve => (mcpSrv.listening ? resolve() : mcpSrv.once('listening', resolve)));
  const mcpPort = mcpSrv.address().port;
  const emojiBytes = Buffer.from('🚀中');
  const payloadPre = Buffer.from(JSON.stringify({ client_name: 'SPLIT_NAME' }).split('SPLIT_NAME')[0]);
  const payloadPost = Buffer.from(JSON.stringify({ client_name: 'SPLIT_NAME', redirect_uris: ['https://claude.ai/cb'] }).split('SPLIT_NAME')[1]);
  const splitRes = await httpRequest(`http://127.0.0.1:${mcpPort}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    chunks: [Buffer.concat([payloadPre, emojiBytes.subarray(0, 2)]), Buffer.concat([emojiBytes.subarray(2), payloadPost])],
  });
  const regRow = splitRes.json?.client_id ? row('SELECT name FROM oauth_clients WHERE client_id=?', splitRes.json.client_id) : null;
  ok('MCP readBody preserves multi-byte UTF-8 split across chunks', splitRes.status === 201 && regRow?.name === '🚀中', JSON.stringify(regRow));
  mcpSrv.close();

  // Windows reserved device names & trailing dot/space in importProjectZip
  const reservedZip = makeStoredZip({
    'CON.txt': 'bad',
    'sub/nul': 'bad',
    'COM1.js': 'bad',
    'trailing.': 'bad',
    'space ': 'bad',
    'safe.js': 'console.log(1);\n',
  });
  const zipRes = transfer.importProjectZip(proj, reservedZip, { overwrite: false, name: 'reserved.zip' });
  ok(
    'importProjectZip rejects Windows reserved names and trailing dot/space',
    zipRes.files === 1 && zipRes.skipped.length === 5 && fs.existsSync(path.join(proj.path, 'safe.js')) && !fs.existsSync(path.join(proj.path, 'trailing.')),
    JSON.stringify(zipRes)
  );

  // Fast CRC32 test vector
  ok('attachments.crc32 matches standard IEEE CRC-32 vector', crc32(Buffer.from('123456789')) === 0xcbf43926);

  // Bundle fast mtime/size short-circuit
  const bundles = require('../src/bundles');
  const bZip = makeStoredZip({ 'src/a.js': 'function alpha() { return 1; }\n', 'src/b.js': 'function beta() { return 2; }\n' });
  const createdBundle = bundles.create(bZip, 'perf-bundle.zip', proj);
  const idxPath = path.join(DATA, 'bundles', createdBundle.code, 'index.json');
  const idxJson = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
  ok('bundle index stores mtimeMs for fast change detection', idxJson.files.every(f => typeof f.mtimeMs === 'number' && f.mtimeMs > 0));
  const listBefore = bundles.list().find(b => b.code === createdBundle.code);
  const listAfter = bundles.list().find(b => b.code === createdBundle.code);
  ok('repeated bundles.list() preserves bundle metadata on unchanged files', !!listBefore && listAfter?.files === listBefore.files);

  section('6. Extension heartbeat, handoff & atomic claim');
  settings.set('active_project', proj.id);
  run(`UPDATE tasks SET status='cancelled' WHERE status='waiting_resume'`);
  const wA = workers.create('ExtWorkerA');
  const wB = workers.create('ExtWorkerB');
  const wC = workers.create('ExtWorkerC');
  workers.markAvailable(wB.id);
  workers.markAvailable(wC.id);
  const extTask = tasks.create({ projectId: proj.id, title: 'Ext Handoff Task', description: 'Verify extension handoff', objective: 'Obj', acceptance: 'Acc' });
  tasks.assign(extTask.id, wA.id);
  run(`UPDATE workers SET status='possibly_stopped', stalled_at=datetime('now'), last_tool='read_file' WHERE id=?`, wA.id);
  run(`UPDATE tasks SET status='waiting_resume', worker_id=NULL WHERE id=?`, extTask.id);

  // Heartbeat with state=generating recovers possibly_stopped worker if task is still unclaimed
  const hbRes = await httpRequest(`${baseUrl}/api/workers/${wA.id}/heartbeat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ state: 'generating' }),
  });
  ok('extension heartbeat generating recovers possibly_stopped worker', hbRes.status === 200 && hbRes.json?.worker?.status === 'working' && tasks.getTask(extTask.id)?.worker_id === wA.id, JSON.stringify(hbRes.json));

  // Extension-confirmed exhaustion puts worker A in cooldown and strands task to waiting_resume
  const hoRes = await httpRequest(`${baseUrl}/api/workers/${wA.id}/handoff`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: '5-hour limit reached', cooldownMinutes: 120 }),
  });
  const afterHoWorker = workers.getWorker(wA.id);
  const afterHoTask = tasks.getTask(extTask.id);
  ok('extension handoff puts worker in cooldown and strands task', hoRes.status === 200 && afterHoWorker?.status === 'cooldown' && afterHoTask?.status === 'waiting_resume' && afterHoTask?.worker_id === null, JSON.stringify(hoRes.json));

  // Worker B claims atomically; Worker C gets claimed: false
  const claimB = await httpRequest(`${baseUrl}/api/workers/${wB.id}/claim-handoff`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ includeNew: false }),
  });
  const claimC = await httpRequest(`${baseUrl}/api/workers/${wC.id}/claim-handoff`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ includeNew: false }),
  });
  ok('extension claim-handoff atomically assigns stranded task to Worker B with resume prompt', claimB.status === 200 && claimB.json?.claimed === true && claimB.json?.isResume === true && claimB.json?.task?.id === extTask.id && /resume_task/.test(claimB.json?.prompt || ''), JSON.stringify(claimB.json));
  ok('second simultaneous worker claim returns claimed: false', claimC.status === 200 && claimC.json?.claimed === false, JSON.stringify(claimC.json));

  // Verify deleting a task releases worker and removes task
  const delTask = tasks.create({ projectId: proj.id, title: 'Delete Me Task', description: 'Check delete', objective: 'Obj', acceptance: 'Acc' });
  tasks.assign(delTask.id, wC.id);
  const delTaskRes = await httpRequest(`${baseUrl}/api/tasks/${delTask.id}`, { method: 'DELETE' });
  ok('DELETE /api/tasks/:id removes task and frees holding worker', delTaskRes.status === 200 && !tasks.getTask(delTask.id) && workers.getWorker(wC.id)?.status === 'available' && !workers.getWorker(wC.id)?.current_task, JSON.stringify(delTaskRes.json));

  // Verify deleting a project cancels its tasks and claim-handoff ignores deleted projects
  const delProj = workspace.createManagedProject('DeleteProjCheck');
  const ghostTask = tasks.create({ projectId: delProj.id, title: 'Ghost Task', description: 'Should be cancelled on project delete', objective: 'Obj', acceptance: 'Acc' });
  run(`UPDATE tasks SET status='waiting_resume', worker_id=NULL WHERE id=?`, ghostTask.id);
  await httpRequest(`${baseUrl}/api/projects/${delProj.id}`, { method: 'DELETE' });
  const ghostAfter = tasks.getTask(ghostTask.id);
  const claimGhost = await httpRequest(`${baseUrl}/api/workers/${wC.id}/claim-handoff`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ includeNew: true }),
  });
  ok('DELETE /api/projects/:id cancels project tasks and claim-handoff ignores deleted projects', ghostAfter?.status === 'cancelled' && claimGhost.status === 200 && claimGhost.json?.claimed === false, JSON.stringify({ ghostAfter, claimGhost: claimGhost.json }));

  // Verify 100%-progress task cannot be stalled or re-claimed by handoff
  const done100 = tasks.create({ projectId: proj.id, title: 'Hundred Pct Task', description: 'Check 100% guard', objective: 'Obj', acceptance: 'Acc' });
  tasks.assign(done100.id, wC.id);
  await mcp.executeTool('update_task', { task_id: done100.id, progress: 100 }, {});
  ok('update_task at progress=100 moves task to verification and frees worker',
    tasks.getTask(done100.id)?.status === 'verification' && workers.getWorker(wC.id)?.status === 'available' && !workers.getWorker(wC.id)?.current_task);

  const stalled100 = tasks.create({ projectId: proj.id, title: 'Stalled 100 Task', description: 'Check stall 100% guard', objective: 'Obj', acceptance: 'Acc' });
  tasks.assign(stalled100.id, wC.id);
  run(`UPDATE tasks SET progress=100 WHERE id=?`, stalled100.id);
  run(`UPDATE workers SET last_seen=datetime('now','-10 minutes') WHERE id=?`, wC.id);
  workers.checkForStalledWorkers(180000);
  ok('checkForStalledWorkers does not strand 100%-progress task to waiting_resume',
    tasks.getTask(stalled100.id)?.status === 'verification' && workers.getWorker(wC.id)?.status === 'available');

  run(`UPDATE tasks SET status='waiting_resume', worker_id=NULL WHERE id=?`, stalled100.id);
  const claim100 = await httpRequest(`${baseUrl}/api/workers/${wC.id}/claim-handoff`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ includeNew: true }),
  });
  ok('claim-handoff ignores tasks already at 100% progress', claim100.status === 200 && claim100.json?.claimed === false, JSON.stringify(claim100.json));

  // Verify extension manifest is valid JSON
  const extManifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'extension', 'manifest.json'), 'utf8'));
  ok('extension manifest.json is valid MV3', extManifest.manifest_version === 3 && Array.isArray(extManifest.content_scripts), JSON.stringify(extManifest));

  // Verify pgSync SSL config, managed project pack/unpack, and round-trip restore
  const pgSync = require('../src/db/pgSync');
  ok('pgSync disables SSL for Render internal hostname and enables for external',
    pgSync._internal.sslConfigFor('postgresql://u:p@dpg-abc123-a/workable_db') === false &&
    typeof pgSync._internal.sslConfigFor('postgresql://u:p@dpg-abc123-a.oregon-postgres.render.com/workable_db') === 'object');
  const packedProj = pgSync._internal.packManagedProjects();
  ok('pgSync packs managed projects into gzip buffer', Buffer.isBuffer(packedProj) && packedProj[0] === 0x1f && packedProj[1] === 0x8b);
  const pgStore = new Map();
  const fakePgModule = {
    Pool: class FakePool {
      on() {}
      async end() {}
      async query(sql, params = []) {
        if (/CREATE TABLE/i.test(sql)) return { rows: [] };
        if (/INSERT INTO agent_hub_snapshots/i.test(sql)) {
          const id = sql.includes("'main'") ? 'main' : 'projects';
          pgStore.set(id, params[0]);
          return { rows: [] };
        }
        if (/SELECT id, data FROM agent_hub_snapshots/i.test(sql)) {
          return { rows: Array.from(pgStore.entries()).map(([id, data]) => ({ id, data })) };
        }
        return { rows: [] };
      }
    },
  };
  // Inject fake pg in Module._load cleanly for pgSync round-trip
  const Mod = require('module');
  const origLoad = Mod._load;
  Mod._load = function (req, parent, isMain) {
    if (req === 'pg') return fakePgModule;
    return origLoad.call(this, req, parent, isMain);
  };
  const prevDbUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgresql://u:p@dpg-test-a/workable_db';
  try {
    const backed = await pgSync.runBackupNow({ includeProjects: true });
    const perPg = db.persistence();
    ok('pgSync backs up SQLite + projects to Postgres and marks persistence non-ephemeral',
      backed.ok && pgStore.has('main') && pgStore.has('projects') && perPg.ephemeral === false && perPg.backing === 'postgres',
      JSON.stringify({ backed, perPg }));
    db.closeDb();
    fs.rmSync(db.dbPath(), { force: true });
    for (const ext of ['-wal', '-shm']) fs.rmSync(db.dbPath() + ext, { force: true });
    const restored = await pgSync.restoreIfEmpty();
    db.getDb();
    ok('pgSync restores deleted local SQLite DB + workers from Postgres snapshot',
      restored.restored === true && workers.listAll().some(w => w.name === 'ExtWorkerB'),
      JSON.stringify(restored));
  } finally {
    await pgSync.close();
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDbUrl;
    Mod._load = origLoad;
  }

  apiServer.close();

  // Malformed Origin header on booted src/index.js must return 403 (not 500)
  section('5. Booted src/index.js local Origin guard');
  const freePort = await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
  const bootData = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-boot-reg-'));
  const bootOut = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['-r', path.join(__dirname, 'test-support', 'shims.js'), path.join(__dirname, '..', 'src', 'index.js')],
      {
        env: {
          ...process.env,
          AGENT_DATA_DIR: bootData,
          PORT: String(freePort),
          GRAPHIFY_PREWARM: 'false',
          AUTO_SAVE: 'false',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('boot timed out: ' + out + err));
    }, 15000);
    child.stdout.on('data', d => {
      out += d.toString();
      const m = /\[API\] Listening on http:\/\/[^:]+:(\d+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve({ child, port: Number(m[1]) || freePort });
      }
    });
    child.stderr.on('data', d => { err += d.toString(); });
    child.on('exit', code => {
      clearTimeout(timer);
      if (!/\[API\] Listening/.test(out)) reject(new Error(`boot exited ${code}: ${err} ${out}`));
    });
  });

  try {
    const badOrigin = await httpRequest(`http://127.0.0.1:${bootOut.port}/api/auth/status`, {
      headers: { Host: `127.0.0.1:${bootOut.port}`, Origin: 'http://[malformed' },
    });
    const okStatus = await httpRequest(`http://127.0.0.1:${bootOut.port}/api/auth/status`, {
      headers: { Host: `127.0.0.1:${bootOut.port}` },
    });
    ok('malformed Origin returns 403 (not 500)', badOrigin.status === 403 && okStatus.status === 200, `bad=${badOrigin.status}, ok=${okStatus.status}`);
  } finally {
    bootOut.child.kill();
    await new Promise(r => bootOut.child.once('exit', r));
    try { fs.rmSync(bootData, { recursive: true, force: true }); } catch {}
  }

  db.closeDb();
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}

  console.log(`\n══════════════════════════════════════════`);
  console.log(`  ${pass} passed  ${fail} failed`);
  console.log(`══════════════════════════════════════════`);
  process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error('REGRESSION SUITE CRASH:', e);
  try { require('../src/db/index').closeDb(); } catch {}
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
