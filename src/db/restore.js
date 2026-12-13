'use strict';
// Restore Agent Hub's state (workers, Claude connections, tasks, checkpoints, handoffs, graph memory, settings) from a backup
// downloaded with GET /api/backup. Manual: POST /api/restore (dashboard button). Automatic: on startup, if the database is
// empty and a backup exists at <dataDir>/restore/agent-hub.db (or AGENT_RESTORE_FILE).
const fs = require('fs');
const path = require('path');
const dbm = require('./index');
const { LATEST_VERSION } = require('./schema');
let busy = false;

function openRO(file) {
  const Database = require('better-sqlite3');
  return new Database(file, { readonly: true, fileMustExist: true });
}

// Refuse anything that is not a healthy Agent Hub database of this or an older version.
function validate(file) {
  let b;
  try { b = openRO(file); } catch (e) { throw new Error('That file is not a readable SQLite database: ' + e.message); }
  try {
    const ic = b.prepare('PRAGMA integrity_check').get();
    if (!ic || Object.values(ic)[0] !== 'ok') throw new Error('The backup file is corrupt (integrity check failed).');
    const tables = new Set(b.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map(r => r.name));
    for (const t of ['schema_version', 'workers', 'tasks', 'projects']) if (!tables.has(t)) throw new Error(`Not an Agent Hub backup (table "${t}" missing).`);
    const v = b.prepare('SELECT MAX(version) v FROM schema_version').get().v || 0;
    if (v > LATEST_VERSION) throw new Error(`This backup comes from a newer Agent Hub (schema v${v}, this version understands v${LATEST_VERSION}). Update Agent Hub first.`);
    const n = t => tables.has(t) ? b.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n : 0;
    return { schema_version: v, workers: n('workers'), tasks: n('tasks'), projects: n('projects'), checkpoints: n('checkpoints'), handoffs: n('handoffs'), file_summaries: n('file_memory') };
  } finally { b.close(); }
}

function restoreFrom(file, { reason = 'manual' } = {}) {
  if (busy) throw new Error('A restore is already running.');
  busy = true;
  try {
    const info = validate(file);
    const dest = dbm.dbPath(), dir = path.dirname(dest);
    // Safety copy of whatever is there now, so a wrong restore can be undone.
    let safety = null;
    try { fs.mkdirSync(path.join(dir, 'backups'), { recursive: true }); safety = path.join(dir, 'backups', `pre-restore-${Date.now()}.db`); dbm.snapshotTo(safety); } catch { safety = null; }
    const staged = dest + '.restoring';
    fs.copyFileSync(file, staged);
    dbm.closeDb();
    for (const x of ['-wal', '-shm']) fs.rmSync(dest + x, { force: true });
    fs.renameSync(staged, dest);
    dbm.getDb();                                   // reopens and runs additive migrations if the backup is older
    // Project folders from the old host may not exist here: recreate folders that live inside the data directory.
    const missing = [], remapped = [];
    const marker = path.sep + 'projects' + path.sep;
    for (const p of dbm.rows('SELECT id,name,path FROM projects')) {
      if (fs.existsSync(p.path)) continue;
      // Managed projects live in <dataDir>/projects/<name>; if the data directory moved, follow it.
      const i = p.path.replace(/\\/g, path.sep).lastIndexOf(marker);
      if (i >= 0) {
        const np = path.join(dir, 'projects', p.path.replace(/\\/g, path.sep).slice(i + marker.length));
        fs.mkdirSync(np, { recursive: true });
        dbm.run('UPDATE projects SET path=? WHERE id=?', fs.realpathSync(np), p.id);
        remapped.push({ id: p.id, name: p.name, path: np }); continue;
      }
      missing.push({ id: p.id, name: p.name, path: p.path });
    }
    try { require('../events/bus').emit('system:restored', { reason, ...info }); } catch {}
    return { restored: true, reason, ...info, safety_copy: safety, project_folders_recreated: remapped, project_folders_missing: missing,
      note: 'This restore contains SQLite records only (workers, Claude connections, tasks, checkpoints, handoffs, Project registrations and memory metadata). It does NOT contain Project source files, imported big-files/<GH> source, bundles/<GH> metadata/index/chunk progress/findings, or Graphify graph files. Before restoring on a new host, restore the complete AGENT_DATA_DIR filesystem (including bundles/ and managed projects/) and every external registered Project root to its registered path; then restore this database. A database-only backup cannot recover imported source or audit progress.' };
  } finally { busy = false; }
}

// Startup: only restores into an EMPTY database, never over existing data.
function autoRestoreIfEmpty() {
  try {
    const dir = path.dirname(dbm.dbPath());
    const candidate = process.env.AGENT_RESTORE_FILE || path.join(dir, 'restore', 'agent-hub.db');
    if (!fs.existsSync(candidate)) return null;
    const used = ['workers', 'tasks', 'projects'].some(t => dbm.row(`SELECT COUNT(*) n FROM ${t}`).n > 0);
    if (used) return null;
    const r = restoreFrom(candidate, { reason: 'startup' });
    fs.renameSync(candidate, candidate + '.restored');
    console.log(`[Restore] Restored backup at startup: ${r.workers} workers, ${r.tasks} tasks, ${r.projects} projects.`);
    return r;
  } catch (e) { console.error('[Restore] Startup restore skipped:', e.message); return null; }
}

module.exports = { validate, restoreFrom, autoRestoreIfEmpty };
