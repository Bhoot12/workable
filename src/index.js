
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');

// --- ensure data dir ---
const homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir();
const dataDir = process.env.AGENT_DATA_DIR || path.join(homeDir, '.agent-hub');
fs.mkdirSync(dataDir, { recursive: true });

const express = require('express');
const { getDb } = require('./db/index');
const { get } = require('./db/settings');
const { startMcpServer, createServer: createMcpHandler } = require('./mcp/server');
const { setup: setupRoutes } = require('./api/routes');
const { emit } = require('./events/bus');
const pgSync = require('./db/pgSync');

async function start() {
  // Restore persisted SQLite + project files from Postgres (if DATABASE_URL is set and local DB is empty)
  await pgSync.restoreIfEmpty();

  // Initialize database
  getDb();
  require('./db/restore').autoRestoreIfEmpty();

  // Detect a Claude account that has stopped making MCP calls while holding a task.
  // This is intentionally a heuristic, not a claim that Claude itself has crashed.
  const workerRegistry = require('./workers/registry');
  const monitorIntervalMs = Math.max(5000, Number(get('worker_monitor_interval_ms')) || 15000);
  const monitorWorkers = () => {
    try {
      workerRegistry.checkForStalledWorkers(Math.max(60000, Number(get('worker_stall_timeout_ms')) || 180000));
    } catch (error) {
      console.error('[Worker monitor] Could not check for stalled workers:', error.message);
    }
  };
  const workerMonitor = setInterval(monitorWorkers, monitorIntervalMs);
  if (typeof workerMonitor.unref === 'function') workerMonitor.unref();
  monitorWorkers();

const app = express();

// On Koyeb (production), allow external access.
// Locally, keep the localhost-only restriction.
const IS_PRODUCTION = process.env.NODE_ENV === 'production' || process.env.KOYEB === 'true';

if (!IS_PRODUCTION) {
  // Local-only guard (original behaviour)
  app.use((req, res, next) => {
    const hostOk = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host || '');
    const origin = req.headers.origin;
    let originOk = !origin;
    if (origin) { try { originOk = new URL(origin).host === req.headers.host; } catch { originOk = false; } }
    if (!hostOk || !originOk) return res.status(403).json({ error: 'Forbidden: Agent Hub UI/API is local-only' });
    next();
  });
} else {
  // Production: allow all origins (Koyeb reverse-proxy handles TLS)
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Admin-Key');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
}

app.use(express.json({ limit: '10mb' }));

// Serve frontend
const frontendDist = path.join(__dirname, '..', 'frontend', 'dist');
const frontendDev  = path.join(__dirname, '..', 'public');
const staticDir = fs.existsSync(frontendDist) ? frontendDist : fs.existsSync(frontendDev) ? frontendDev : null;

if (staticDir) {
  app.use(express.static(staticDir));
  app.get('*', (req, res, next) => {
    if (
      req.path.startsWith('/api') ||
      req.path.startsWith('/mcp') ||
      req.path.startsWith('/oauth/') ||
      req.path.startsWith('/.well-known/')
    ) {
      return next();
    }

    const index = path.join(staticDir, 'index.html');
    if (fs.existsSync(index)) res.sendFile(index);
    else next();
  });
}

setupRoutes(app);

// In production (Render/cloud) mount MCP on the same Express port —
// Render only exposes one port per service.
// Locally, MCP runs on its own port so the dev workflow is unchanged.
if (IS_PRODUCTION) {
  const mcpHandler = createMcpHandler();
  // Mount all MCP-related paths on Express
  const MCP_PATHS = ['/mcp', '/oauth/', '/.well-known/'];
  app.use((req, res, next) => {
    const matched = MCP_PATHS.some(p => req.path === p || req.path.startsWith(p));
    if (matched) return mcpHandler(req, res);
    next();
  });
}

// Use PORT env var (Render/cloud sets this automatically) or fallback to settings
const apiPort = parseInt(process.env.PORT || get('api_port') || '3001');
const httpServer = app.listen(apiPort, '0.0.0.0', () => {
  console.log(`[API] Listening on http://0.0.0.0:${apiPort}`);
  emit('api:started', { port: apiPort });
  try { require('./project/autosave').enableWatching(); } catch (e) { console.warn('[autosave] folder watching not started:', e.message); } // only the real server watches project folders
  if (process.env.GRAPHIFY_PREWARM !== 'false' && process.env.NODE_ENV !== 'test') {
    const t = setTimeout(() => { require('./graphify/index').warmup(); }, 3000);
    if (t.unref) t.unref();
  }
});

// Local: MCP on its own port (unchanged dev workflow)
if (!IS_PRODUCTION) {
  const mcpPort = parseInt(get('mcp_port') || '3002');
  startMcpServer(mcpPort);
}

// Generate or sync MCP token on first run (honors MCP_TOKEN env var so PIN stays constant across restarts)
const { get: getSetting, set: setSetting } = require('./db/settings');
const { v4: uuid } = require('uuid');

if (process.env.MCP_TOKEN && process.env.MCP_TOKEN.trim()) {
  const envTok = process.env.MCP_TOKEN.trim();
  if (getSetting('mcp_token') !== envTok) setSetting('mcp_token', envTok);
} else if (!getSetting('mcp_token')) {
  const token = uuid().replace(/-/g, '');
  setSetting('mcp_token', token);
  console.log(`[MCP] Generated token: ${token}`);
  console.log(`[MCP] Add this to Claude: Authorization: Bearer ${token}`);
}

if (IS_PRODUCTION && !process.env.ADMIN_PASSWORD) {
  console.warn('\n[SECURITY] ADMIN_PASSWORD is not set. Anyone who knows this URL can open the dashboard,');
  console.warn('[SECURITY] read your approval PIN and change settings. Set ADMIN_PASSWORD in your Render environment.\n');
}
console.log('\n=== Agent Hub started ===');
console.log(`API: http://0.0.0.0:${apiPort}`);
console.log(`Data: ${dataDir}\n`);
{ const per = require('./db/index').persistence();
  if (per.backing === 'postgres') {
    console.log('[Persistence] PostgreSQL snapshot sync enabled (DATABASE_URL). Workers, OAuth tokens, keys, and tasks survive restarts.\n');
  } else if (per.ephemeral) {
    console.warn('\n[DATA LOSS RISK] ' + per.reason + '.');
    console.warn('[DATA LOSS RISK] Tasks, checkpoints, handoffs, worker accounts and graph memory WILL BE LOST on the next restart.');
    console.warn('[DATA LOSS RISK] Point AGENT_DATA_DIR at a persistent disk/volume, or set DATABASE_URL for automatic Postgres persistence.\n');
  } }

// Close the Graphify-8 Python sidecar and flush Postgres snapshot on shutdown.
let shuttingDown = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    if (shuttingDown) return; shuttingDown = true;
    try { const a = require('./project/autosave'); await Promise.race([a.flushAll(), new Promise(r => setTimeout(r, 8000))]); a.stop(); } catch {}
    try { await Promise.race([pgSync.flushNow(), new Promise(r => setTimeout(r, 8000))]); await pgSync.close(); } catch {}
    try { await require('./graphify/index').shutdown(); } catch {}
    try { httpServer.close(); } catch {}
    process.exit(0);
  });
}
}

start().catch(err => {
  console.error('[Agent Hub] Fatal startup error:', err);
  process.exit(1);
});
