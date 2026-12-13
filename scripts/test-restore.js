#!/usr/bin/env node
'use strict';
// Backup -> data wiped -> restore test. Run: node [-r ./scripts/test-support/shims.js] scripts/test-restore.js
const os = require('os'), fs = require('fs'), path = require('path'), { spawnSync } = require('child_process');
const base = path.join(os.tmpdir(), 'ah-restore-' + Date.now()); fs.mkdirSync(base, { recursive: true });
const shim = process.execArgv.concat(process.argv.slice(1, 1)); const SELF = __filename;
let bad = 0; const ok = (l, c, d = '') => { console.log(c ? '  ✓' : '  ✗', l, c ? '' : d); if (!c) bad++; };
const src = p => require('path').join(__dirname, '..', 'src', p);

if (process.argv[2] === 'child') {
  const [, , , mode, dir, file] = process.argv; process.env.AGENT_DATA_DIR = dir;
  const db = require(src('db/index')), R = require(src('db/restore'));
  const out = o => console.log('JSON' + JSON.stringify(o));
  if (mode === 'seed') {
    const workers = require(src('workers/registry')), tasks = require(src('tasks/manager'));
    db.run('INSERT INTO projects(id,name,path) VALUES(?,?,?)', 'p1', 'Site', path.join(dir, 'projects', 'site'));
    db.run('INSERT INTO oauth_clients(client_id,redirect_uris,name) VALUES(?,?,?)', 'c1', '[]', 'Claude 1');
    const w0 = workers.ensureForClient('c1', 'Claude 1'); const w = { id: typeof w0 === 'string' ? w0 : (w0.id || w0.worker_id) };
    db.run('INSERT INTO oauth_tokens(token,refresh,client_id,expires_at) VALUES(?,?,?,?)', 'hashA', 'hashR', 'c1', Date.now() + 1e9);
    const t = tasks.create({ projectId: 'p1', title: 'Half done task', description: 'd', objective: 'o', acceptance: 'a' });
    tasks.saveHandoff(t.id, w.id, { summary: 'left off at step 3', pending_steps: ['step 4'] });
    db.run(`INSERT INTO file_memory(id,project_id,file_path,file_hash,purpose) VALUES('m1','p1','a.js','abc','does a')`);
    R.validate; db.snapshotTo(file); out({ worker: w.id, task: t.id });
  } else if (mode === 'boot') {      // fresh empty data dir + backup waiting in <dir>/restore
    db.getDb(); const r = R.autoRestoreIfEmpty();
    out({ r, workers: db.rows('SELECT name FROM workers').map(x => x.name), tasks: db.rows('SELECT title,status FROM tasks'), token: !!db.row(`SELECT 1 x FROM oauth_tokens WHERE token='hashA'`), client: !!db.row(`SELECT 1 x FROM oauth_clients WHERE client_id='c1'`),
      handoff: (db.row('SELECT summary FROM handoffs LIMIT 1') || {}).summary, mem: db.row('SELECT purpose FROM file_memory').purpose, dirExists: fs.existsSync(path.join(dir, 'projects', 'site')), left: fs.existsSync(path.join(dir, 'restore', 'agent-hub.db')) });
  } else if (mode === 'manual') {    // restore over a NON-empty db
    db.run('INSERT INTO projects(id,name,path) VALUES(?,?,?)', 'other', 'Other', path.join(dir, 'o')); db.row('SELECT 1');
    const r = R.restoreFrom(file); out({ r, projects: db.rows('SELECT id FROM projects').map(x => x.id), safety: r.safety_copy && fs.existsSync(r.safety_copy) });
  } else if (mode === 'bad') {
    const res = {}; for (const [k, f] of Object.entries(JSON.parse(file))) { try { R.validate(f); res[k] = 'accepted'; } catch (e) { res[k] = e.message; } } out(res);
  } else if (mode === 'skip') { db.run('INSERT INTO projects(id,name,path) VALUES(?,?,?)', 'keep', 'Keep', dir); out({ r: R.autoRestoreIfEmpty(), projects: db.rows('SELECT id FROM projects').map(x => x.id) }); }
  process.exit(0);
}
const child = (mode, dir, file) => { const r = spawnSync(process.execPath, [...process.execArgv, SELF, 'child', mode, dir, file || ''], { encoding: 'utf8' }); const l = r.stdout.split('\n').find(x => x.startsWith('JSON')); if (!l) throw new Error(mode + ' failed: ' + r.stderr.slice(-500)); return JSON.parse(l.slice(4)); };
const A = path.join(base, 'old-host'), B = path.join(base, 'new-host'), bk = path.join(base, 'backup.db');
fs.mkdirSync(A); fs.mkdirSync(path.join(B, 'restore'), { recursive: true });
child('seed', A, bk); ok('backup file created from a populated hub', fs.statSync(bk).size > 0);
fs.rmSync(A, { recursive: true, force: true });                         // the host restarted: everything under the data dir is gone
fs.copyFileSync(bk, path.join(B, 'restore', 'agent-hub.db'));
const r = child('boot', B);
ok('startup restores into the EMPTY database', r.r && r.r.restored && r.r.reason === 'startup');
ok('Claude accounts (workers) are back', r.workers.includes('Claude 1'));
ok('Claude connections (OAuth client + token) are back, so accounts need no re-login', r.token && r.client);
ok('tasks, handoff and graph memory are back', r.tasks.length === 1 && r.handoff === 'left off at step 3' && r.mem === 'does a');
ok('project folder inside the data dir is recreated; restore file consumed', r.dirExists && !r.left);
const r2 = child('manual', path.join(base, 'host3'), bk);
ok('manual restore over existing data works, replaces it, and keeps a safety copy', r2.r.restored && JSON.stringify(r2.projects) === '["p1"]' && r2.safety, JSON.stringify(r2));
const corrupt = path.join(base, 'corrupt.db'); fs.writeFileSync(corrupt, 'this is not sqlite at all'.repeat(50));
const {DatabaseSync} = require('node:sqlite'); const other = path.join(base, 'other.db'); new DatabaseSync(other).exec('CREATE TABLE x(a)');
const newer = path.join(base, 'newer.db'); fs.copyFileSync(bk, newer); { const d = new DatabaseSync(newer); d.exec('INSERT INTO schema_version VALUES (999)'); d.close(); }
const v = child('bad', path.join(base, 'host4'), JSON.stringify({ corrupt, other, newer }));
ok('garbage file rejected', v.corrupt !== 'accepted'); ok('non-Agent-Hub database rejected', /Not an Agent Hub backup/.test(v.other)); ok('backup from a newer version rejected', /newer Agent Hub/.test(v.newer));
fs.mkdirSync(path.join(base, 'host5', 'restore'), { recursive: true }); fs.copyFileSync(bk, path.join(base, 'host5', 'restore', 'agent-hub.db'));
const s = child('skip', path.join(base, 'host5'));
ok('startup NEVER restores over a database that already has data', s.r === null && JSON.stringify(s.projects) === '["keep"]');
try { require(src('db/index')).closeDb(); } catch {}
try { fs.rmSync(base, { recursive: true, force: true }); } catch {}
console.log(bad ? `\n${bad} FAILED` : '\nall passed'); process.exit(bad ? 1 : 0);
