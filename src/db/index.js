'use strict';
const path = require('path');
const fs = require('fs');
const { migrate } = require('./schema');

let _db = null;
let _txDepth = 0;

function notifyDbWrite() {
  if (_txDepth > 0) return;
  try { require('./pgSync').scheduleBackup(); } catch {}
}

function getDb() {
  if (_db) return _db;
  const Database = require('better-sqlite3');
  const homeDir = process.env.USERPROFILE || process.env.HOME || require('os').homedir();
  const dataDir = process.env.AGENT_DATA_DIR || path.join(homeDir, '.agent-hub');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'agent-hub.db');
  _db = new Database(dbPath);
  _db.pragma('journal_mode = WAL');
  _db.pragma('foreign_keys = ON');
  migrate(_db);
  return _db;
}

function dbPath() {
  const homeDir = process.env.USERPROFILE || process.env.HOME || require('os').homedir();
  return path.join(process.env.AGENT_DATA_DIR || path.join(homeDir, '.agent-hub'), 'agent-hub.db');
}
function closeDb() { if (_db) { try { _db.close(); } catch {} _db = null; } }

// Helpers
function row(sql, ...params) { return getDb().prepare(sql).get(...params); }
function rows(sql, ...params) { return getDb().prepare(sql).all(...params); }
function run(sql, ...params)  { const r = getDb().prepare(sql).run(...params); if (r && r.changes) notifyDbWrite(); return r; }
function tx(fn) {
  _txDepth++;
  try {
    return getDb().transaction(fn)();
  } finally {
    _txDepth--;
    if (_txDepth === 0) notifyDbWrite();
  }
}

// Is the data directory on storage that survives a restart? (/tmp and the OS temp dir are wiped by PaaS spin-down/redeploy.)
function persistence() {
  const os = require('os');
  const homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir();
  const dir = path.resolve(process.env.AGENT_DATA_DIR || path.join(homeDir, '.agent-hub'));
  try {
    if (require('./pgSync').isEnabled()) return { dataDir: dir, ephemeral: false, backing: 'postgres', reason: null };
  } catch {}
  const tmp = [path.resolve(os.tmpdir()), '/tmp', '/var/tmp', '/dev/shm'];
  const hit = tmp.find(t => dir === t || dir.startsWith(t + path.sep));
  return { dataDir: dir, ephemeral: !!hit, reason: hit ? `data directory is under ${hit}, which is erased when the host restarts, spins down or redeploys` : null };
}

// Consistent point-in-time copy of the database (safe while the app is running).
function snapshotTo(file) {
  fs.rmSync(file, { force: true });
  getDb().exec(`VACUUM INTO '${String(file).replace(/'/g, "''")}'`);
  return file;
}

module.exports = { getDb, row, rows, run, tx, persistence, snapshotTo, dbPath, closeDb };
