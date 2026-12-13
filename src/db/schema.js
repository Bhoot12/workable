
'use strict';

// All schema migrations in order.
// Each migration runs once, tracked in schema_version.
const MIGRATIONS = [
  // v1 – core tables
  `CREATE TABLE IF NOT EXISTS schema_version (
     version INTEGER PRIMARY KEY
   );
   INSERT OR IGNORE INTO schema_version VALUES (1);

   CREATE TABLE IF NOT EXISTS settings (
     key   TEXT PRIMARY KEY,
     value TEXT NOT NULL
   );

   CREATE TABLE IF NOT EXISTS projects (
     id          TEXT PRIMARY KEY,
     name        TEXT NOT NULL,
     path        TEXT NOT NULL UNIQUE,
     git_enabled INTEGER NOT NULL DEFAULT 1,
     created_at  TEXT NOT NULL DEFAULT (datetime('now')),
     active      INTEGER NOT NULL DEFAULT 1
   );

   CREATE TABLE IF NOT EXISTS workers (
     id             TEXT PRIMARY KEY,
     name           TEXT NOT NULL,
     status         TEXT NOT NULL DEFAULT 'disconnected',
     mcp_status     TEXT NOT NULL DEFAULT 'disconnected',
     current_task   TEXT,
     last_seen      TEXT,
     cooldown_until TEXT,
     notes          TEXT,
     created_at     TEXT NOT NULL DEFAULT (datetime('now'))
   );

   CREATE TABLE IF NOT EXISTS tasks (
     id             TEXT PRIMARY KEY,
     parent_id      TEXT,
     title          TEXT NOT NULL,
     description    TEXT NOT NULL,
     objective      TEXT NOT NULL,
     acceptance     TEXT NOT NULL,
     status         TEXT NOT NULL DEFAULT 'created',
     priority       INTEGER NOT NULL DEFAULT 5,
     worker_id      TEXT,
     project_id     TEXT NOT NULL,
     progress       INTEGER NOT NULL DEFAULT 0,
     blocked_reason TEXT,
     created_at     TEXT NOT NULL DEFAULT (datetime('now')),
     updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
     completed_at   TEXT,
     FOREIGN KEY (project_id) REFERENCES projects(id),
     FOREIGN KEY (worker_id) REFERENCES workers(id)
   );

   CREATE TABLE IF NOT EXISTS task_deps (
     task_id TEXT NOT NULL,
     dep_id  TEXT NOT NULL,
     PRIMARY KEY (task_id, dep_id)
   );

   CREATE TABLE IF NOT EXISTS checkpoints (
     id         TEXT PRIMARY KEY,
     task_id    TEXT NOT NULL,
     worker_id  TEXT,
     label      TEXT NOT NULL,
     data       TEXT NOT NULL,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     FOREIGN KEY (task_id) REFERENCES tasks(id)
   );

   CREATE TABLE IF NOT EXISTS handoffs (
     id              TEXT PRIMARY KEY,
     task_id         TEXT NOT NULL UNIQUE,
     from_worker     TEXT,
     to_worker       TEXT,
     summary         TEXT NOT NULL,
     completed_steps TEXT NOT NULL DEFAULT '[]',
     pending_steps   TEXT NOT NULL DEFAULT '[]',
     files_created   TEXT NOT NULL DEFAULT '[]',
     files_modified  TEXT NOT NULL DEFAULT '[]',
     decisions       TEXT NOT NULL DEFAULT '[]',
     errors          TEXT NOT NULL DEFAULT '[]',
     next_actions    TEXT NOT NULL DEFAULT '[]',
     git_ref         TEXT,
     updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
     FOREIGN KEY (task_id) REFERENCES tasks(id)
   );

   CREATE TABLE IF NOT EXISTS file_locks (
     path      TEXT PRIMARY KEY,
     task_id   TEXT NOT NULL,
     worker_id TEXT,
     locked_at TEXT NOT NULL DEFAULT (datetime('now'))
   );

   CREATE TABLE IF NOT EXISTS events (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     type       TEXT NOT NULL,
     payload    TEXT NOT NULL DEFAULT '{}',
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   );

   CREATE TABLE IF NOT EXISTS mcp_clients (
     id         TEXT PRIMARY KEY,
     worker_id  TEXT,
     token      TEXT NOT NULL UNIQUE,
     connected  INTEGER NOT NULL DEFAULT 0,
     last_seen  TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   );

   CREATE INDEX IF NOT EXISTS idx_tasks_status
     ON tasks(status);
   CREATE INDEX IF NOT EXISTS idx_tasks_worker
     ON tasks(worker_id);
   CREATE INDEX IF NOT EXISTS idx_checkpoints_task
     ON checkpoints(task_id);
   CREATE INDEX IF NOT EXISTS idx_events_type
     ON events(type);
   CREATE INDEX IF NOT EXISTS idx_events_time
     ON events(created_at);`,

  // v2 – persistent OAuth clients and tokens
  `CREATE TABLE IF NOT EXISTS oauth_clients (
     client_id     TEXT PRIMARY KEY,
     redirect_uris TEXT NOT NULL,
     name          TEXT,
     created_at    TEXT NOT NULL DEFAULT (datetime('now'))
   );

   CREATE TABLE IF NOT EXISTS oauth_tokens (
     token      TEXT PRIMARY KEY,
     refresh    TEXT NOT NULL,
     client_id  TEXT NOT NULL,
     expires_at INTEGER NOT NULL,
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   );

   CREATE INDEX IF NOT EXISTS idx_oauth_refresh
     ON oauth_tokens(refresh);`,

  // v3 – persistent temporary OAuth authorization codes
  `CREATE TABLE IF NOT EXISTS oauth_auth_codes (
     code_hash    TEXT PRIMARY KEY,
     client_id    TEXT NOT NULL,
     redirect_uri TEXT NOT NULL,
     challenge    TEXT NOT NULL,
     state        TEXT,
     approved     INTEGER NOT NULL DEFAULT 0,
     tries        INTEGER NOT NULL DEFAULT 0,
     expires_at   INTEGER NOT NULL
   );

   CREATE INDEX IF NOT EXISTS idx_oauth_auth_codes_expiry
     ON oauth_auth_codes(expires_at);`,

  // v4 – Gemini chat memory (the supervisor remembers the conversation; it survives page refresh)
  `CREATE TABLE IF NOT EXISTS chat_messages (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     role       TEXT NOT NULL,
     text       TEXT NOT NULL,
     meta       TEXT NOT NULL DEFAULT '{}',
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   );`,

  // v5 – MCP activity monitoring, account-to-worker mapping and durable file-change history
  `ALTER TABLE workers ADD COLUMN last_tool TEXT;
   ALTER TABLE workers ADD COLUMN stalled_at TEXT;
   ALTER TABLE oauth_clients ADD COLUMN worker_id TEXT;

   CREATE TABLE IF NOT EXISTS file_changes (
     id         TEXT PRIMARY KEY,
     project_id TEXT NOT NULL,
     task_id    TEXT,
     worker_id  TEXT,
     file_path  TEXT NOT NULL,
     action     TEXT NOT NULL,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     FOREIGN KEY (project_id) REFERENCES projects(id),
     FOREIGN KEY (task_id) REFERENCES tasks(id)
   );
   CREATE INDEX IF NOT EXISTS idx_file_changes_task_time
     ON file_changes(task_id, created_at);
   CREATE INDEX IF NOT EXISTS idx_file_changes_project_time
     ON file_changes(project_id, created_at);`,

  // v6 – drop OAuth-client -> worker links that point at deleted workers; indexes for the lookups the MCP server does per call
  `UPDATE oauth_clients SET worker_id=NULL WHERE worker_id IS NOT NULL AND worker_id NOT IN (SELECT id FROM workers);
   CREATE INDEX IF NOT EXISTS idx_oauth_clients_worker ON oauth_clients(worker_id);
   CREATE INDEX IF NOT EXISTS idx_oauth_tokens_client ON oauth_tokens(client_id);
   CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id);`,
  // v7 – Graphify-8 persistent implementation memory (additive only; nothing is dropped or rewritten)
  `CREATE TABLE IF NOT EXISTS file_memory (
     id           TEXT PRIMARY KEY,
     project_id   TEXT NOT NULL,
     file_path    TEXT NOT NULL,
     file_hash    TEXT NOT NULL,               -- full SHA-256 of the raw file bytes the summary describes
     state        TEXT NOT NULL DEFAULT 'current', -- current | stale | deleted | history
     purpose      TEXT NOT NULL,
     details      TEXT NOT NULL DEFAULT '',
     symbols      TEXT NOT NULL DEFAULT '[]',   -- worker-supplied [{name,purpose}]
     dependencies TEXT NOT NULL DEFAULT '[]',
     related      TEXT NOT NULL DEFAULT '[]',
     decisions    TEXT NOT NULL DEFAULT '[]',
     limitations  TEXT NOT NULL DEFAULT '[]',
     task_ids     TEXT NOT NULL DEFAULT '[]',
     structure    TEXT NOT NULL DEFAULT '{}',   -- deterministic Graphify-8 snapshot (symbols/deps) at save time
     graph_version TEXT,
     worker_id    TEXT,
     renamed_from TEXT,
     saved_at     TEXT NOT NULL DEFAULT (datetime('now')),
     verified_at  TEXT NOT NULL DEFAULT (datetime('now')),
     FOREIGN KEY (project_id) REFERENCES projects(id)
   );
   CREATE INDEX IF NOT EXISTS idx_file_memory_path ON file_memory(project_id, file_path, state);

   CREATE TABLE IF NOT EXISTS task_memory (
     id            TEXT PRIMARY KEY,
     task_id       TEXT NOT NULL,
     project_id    TEXT NOT NULL,
     worker_id     TEXT,
     kind          TEXT NOT NULL,               -- checkpoint | handoff
     checkpoint_id TEXT,
     graph_version TEXT,
     digest        TEXT,
     data          TEXT NOT NULL,               -- compact JSON snapshot (manifest, hashes, steps, decisions, errors)
     created_at    TEXT NOT NULL DEFAULT (datetime('now')),
     FOREIGN KEY (task_id) REFERENCES tasks(id)
   );
   CREATE INDEX IF NOT EXISTS idx_task_memory_task ON task_memory(task_id, kind, created_at);

   CREATE TABLE IF NOT EXISTS memory_events (
     id         TEXT PRIMARY KEY,
     task_id    TEXT NOT NULL,
     worker_id  TEXT,
     kind       TEXT NOT NULL,                 -- resume | read | context | refresh_stale
     file_path  TEXT,
     tokens_est INTEGER NOT NULL DEFAULT 0,    -- ESTIMATE (chars/4), not billing
     data       TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   );
   CREATE INDEX IF NOT EXISTS idx_memory_events_task ON memory_events(task_id, created_at);`,

  // v8 – performance indexes for task counts, OAuth token expiry, and file change lookups
  `CREATE INDEX IF NOT EXISTS idx_tasks_project_status ON tasks(project_id, status);
   CREATE INDEX IF NOT EXISTS idx_oauth_tokens_expires ON oauth_tokens(expires_at);
   CREATE INDEX IF NOT EXISTS idx_file_changes_task_path ON file_changes(task_id, file_path);`
];

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY
    )
  `);

  const current =
    db.prepare('SELECT MAX(version) as v FROM schema_version').get().v || 0;

  for (let i = current; i < MIGRATIONS.length; i++) {
    // One transaction per migration: a failure part-way (e.g. after an ALTER TABLE) is rolled back instead of
    // leaving a half-migrated database that can never be re-run.
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[i]);
      db.prepare('INSERT OR REPLACE INTO schema_version VALUES (?)').run(i + 1);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
}

module.exports = { migrate, LATEST_VERSION: MIGRATIONS.length };
