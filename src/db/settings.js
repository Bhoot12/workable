'use strict';
const { row, run } = require('./index');

const DEFAULTS = {
  mcp_port: '3002',
  api_port: '3001',
  mcp_token: '',
  gemini_keys: '[]',
  gemini_model: '', // chosen manually in Settings; there is no automatic mode
  active_project: '',
  tunnel_url: '',
  max_workers: '4',
  checkpoint_interval_ms: '30000',
  worker_stall_timeout_ms: '180000', // no MCP commands for 3 minutes while marked working
  worker_monitor_interval_ms: '15000',
  graphify_enabled: 'true',
  graphify_context_tokens: '2500', // approx token budget of graph context returned on resume / task context (env GRAPHIFY_CONTEXT_TOKENS)
  graphify_resume_max_files: '25', // max files listed individually in a resume response (env GRAPHIFY_RESUME_MAX_FILES)
  log_level: 'info',
};

function get(key) {
  const r = row('SELECT value FROM settings WHERE key=?', key);
  if (r) return r.value;
  return DEFAULTS[key] ?? null;
}
function set(key, value) { run('INSERT OR REPLACE INTO settings VALUES (?,?)', key, String(value)); }
function getAll() {
  const all = {};
  for (const k of Object.keys(DEFAULTS)) all[k] = get(k);
  return all;
}
function getJson(key) {
  try { return JSON.parse(get(key) || 'null'); } catch { return null; }
}
function setJson(key, val) { set(key, JSON.stringify(val)); }

module.exports = { get, set, getAll, getJson, setJson };
