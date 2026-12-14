'use strict';
// Lightweight PostgreSQL snapshot persistence for ephemeral container hosts (e.g. Render Free tier).
// Keeps SQLite (better-sqlite3) local for instant reads/writes while automatically restoring on
// startup and syncing compressed snapshots + managed project source to DATABASE_URL.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const MAX_PROJECTS_RAW_BYTES = 12 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', '.venv-graphify', 'dist', 'build']);

let _pool = null;
let _schemaReady = false;
let _timer = null;
let _maxTimer = null;
let _pendingProjects = false;
let _inflight = null;
let _lastDbHash = '';
let _lastProjHash = '';

function connectionString() {
  return String(process.env.DATABASE_URL || '').trim();
}

function isEnabled() {
  return !!connectionString();
}

function sslConfigFor(url) {
  if (/sslmode=disable/i.test(url)) return false;
  try {
    const u = new URL(url);
    // Render internal hostnames (e.g. dpg-xxxx-a) have no dots and don't use TLS.
    if (u.hostname && !u.hostname.includes('.') && !/sslmode=require/i.test(url)) return false;
  } catch {}
  return { rejectUnauthorized: false };
}

function getPool() {
  if (!isEnabled()) return null;
  if (_pool) return _pool;
  const { Pool } = require('pg');
  const url = connectionString();
  _pool = new Pool({
    connectionString: url,
    ssl: sslConfigFor(url),
    max: 3,
    idleTimeoutMillis: 15000,
    connectionTimeoutMillis: 10000,
  });
  _pool.on('error', err => console.error('[pgSync] pool error:', err.message));
  return _pool;
}

async function ensureTable(pool) {
  if (_schemaReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS agent_hub_snapshots (
      id TEXT PRIMARY KEY,
      data BYTEA NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  _schemaReady = true;
}

function managedProjectsDir() {
  const homeDir = process.env.USERPROFILE || process.env.HOME || require('os').homedir();
  const dataDir = process.env.AGENT_DATA_DIR || path.join(homeDir, '.agent-hub');
  return path.join(dataDir, 'projects');
}

function packManagedProjects() {
  const root = managedProjectsDir();
  if (!fs.existsSync(root)) return null;
  const files = {};
  let total = 0;

  function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (SKIP_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (e.isDirectory()) {
        // Preserve empty managed project folders, skip .agent/graphify8 cache
        if (rel.endsWith('.agent/graphify8') || rel.includes('/.agent/graphify8')) continue;
        walk(full);
      } else if (e.isFile()) {
        if (rel.includes('/.agent/graphify8/')) continue;
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        if (st.size > MAX_SINGLE_FILE_BYTES) continue;
        if (total + st.size > MAX_PROJECTS_RAW_BYTES) continue;
        try {
          const buf = fs.readFileSync(full);
          files[rel] = buf.toString('base64');
          total += st.size;
        } catch {}
      }
    }
  }

  walk(root);
  return zlib.gzipSync(Buffer.from(JSON.stringify({ v: 1, files })));
}

function unpackManagedProjects(buf) {
  if (!buf || !buf.length) return 0;
  const raw = buf[0] === 0x1f && buf[1] === 0x8b ? zlib.gunzipSync(buf) : buf;
  const parsed = JSON.parse(raw.toString('utf8'));
  const files = parsed && parsed.files;
  if (!files || typeof files !== 'object') return 0;
  const root = path.resolve(managedProjectsDir());
  fs.mkdirSync(root, { recursive: true });
  let count = 0;
  for (const [rel, b64] of Object.entries(files)) {
    if (!rel || typeof b64 !== 'string') continue;
    const dest = path.resolve(root, rel);
    if (dest !== root && !dest.startsWith(root + path.sep)) continue;
    if (fs.existsSync(dest)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.from(b64, 'base64'));
    count++;
  }
  return count;
}

async function restoreIfEmpty() {
  if (!isEnabled()) return { restored: false, reason: 'disabled' };
  const dbm = require('./index');
  const dest = dbm.dbPath();
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
    return { restored: false, reason: 'local database already exists' };
  }

  let pool;
  try {
    pool = getPool();
    await ensureTable(pool);
    const res = await pool.query("SELECT id, data FROM agent_hub_snapshots WHERE id IN ('main', 'projects')");
    const byId = new Map(res.rows.map(r => [r.id, r.data]));
    const dbRow = byId.get('main');
    if (!dbRow || !dbRow.length) return { restored: false, reason: 'no remote snapshot yet' };

    const rawDb = dbRow[0] === 0x1f && dbRow[1] === 0x8b ? zlib.gunzipSync(dbRow) : dbRow;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = dest + '.pgrestore.' + process.pid + '.' + crypto.randomBytes(4).toString('hex');
    fs.writeFileSync(tmp, rawDb);
    try {
      require('./restore').validate(tmp);
      for (const ext of ['-wal', '-shm']) fs.rmSync(dest + ext, { force: true });
      fs.renameSync(tmp, dest);
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }

    let restoredFiles = 0;
    const projRow = byId.get('projects');
    if (projRow && projRow.length) {
      try { restoredFiles = unpackManagedProjects(projRow); } catch (e) { console.error('[pgSync] project restore warning:', e.message); }
    }
    _lastDbHash = crypto.createHash('sha256').update(rawDb).digest('hex');
    console.log(`[pgSync] Restored SQLite snapshot (${rawDb.length} bytes) and ${restoredFiles} project file(s) from Postgres.`);
    return { restored: true, bytes: rawDb.length, files: restoredFiles };
  } catch (err) {
    console.error('[pgSync] Restore failed (continuing with local DB):', err.message);
    return { restored: false, error: err.message };
  }
}

async function runBackupNow({ includeProjects = false } = {}) {
  if (!isEnabled()) return { ok: false, reason: 'disabled' };
  if (_inflight) return _inflight;

  _inflight = (async () => {
    const dbm = require('./index');
    const tmp = dbm.dbPath() + '.pgsnap.' + process.pid + '.' + crypto.randomBytes(4).toString('hex');
    try {
      const pool = getPool();
      await ensureTable(pool);
      dbm.snapshotTo(tmp);
      const rawDb = fs.readFileSync(tmp);
      const dbHash = crypto.createHash('sha256').update(rawDb).digest('hex');
      if (dbHash !== _lastDbHash) {
        const gz = zlib.gzipSync(rawDb);
        await pool.query(
          `INSERT INTO agent_hub_snapshots(id, data, updated_at) VALUES('main', $1, NOW())
           ON CONFLICT(id) DO UPDATE SET data=EXCLUDED.data, updated_at=NOW()`,
          [gz]
        );
        _lastDbHash = dbHash;
      }
      if (includeProjects) {
        const projGz = packManagedProjects();
        if (projGz) {
          const pHash = crypto.createHash('sha256').update(projGz).digest('hex');
          if (pHash !== _lastProjHash) {
            await pool.query(
              `INSERT INTO agent_hub_snapshots(id, data, updated_at) VALUES('projects', $1, NOW())
               ON CONFLICT(id) DO UPDATE SET data=EXCLUDED.data, updated_at=NOW()`,
              [projGz]
            );
            _lastProjHash = pHash;
          }
        }
      }
      return { ok: true };
    } catch (err) {
      console.error('[pgSync] Backup failed:', err.message);
      return { ok: false, error: err.message };
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch {}
      _inflight = null;
    }
  })();

  return _inflight;
}

function scheduleBackup({ includeProjects = false } = {}) {
  if (!isEnabled()) return;
  if (includeProjects) _pendingProjects = true;
  const trigger = () => {
    clearTimeout(_timer); _timer = null;
    clearTimeout(_maxTimer); _maxTimer = null;
    const proj = _pendingProjects;
    _pendingProjects = false;
    runBackupNow({ includeProjects: proj }).catch(() => {});
  };
  if (_timer) clearTimeout(_timer);
  _timer = setTimeout(trigger, 1500);
  if (typeof _timer.unref === 'function') _timer.unref();
  if (!_maxTimer) {
    _maxTimer = setTimeout(trigger, 8000);
    if (typeof _maxTimer.unref === 'function') _maxTimer.unref();
  }
}

async function flushNow() {
  if (!isEnabled()) return;
  if (_timer) { clearTimeout(_timer); _timer = null; }
  if (_maxTimer) { clearTimeout(_maxTimer); _maxTimer = null; }
  const proj = _pendingProjects;
  _pendingProjects = false;
  if (_inflight) await _inflight.catch(() => {});
  await runBackupNow({ includeProjects: proj || true });
}

async function close() {
  if (_pool) {
    const p = _pool; _pool = null;
    try { await p.end(); } catch {}
  }
}

module.exports = {
  isEnabled,
  restoreIfEmpty,
  scheduleBackup,
  runBackupNow,
  flushNow,
  close,
  _internal: { packManagedProjects, unpackManagedProjects, sslConfigFor },
};
