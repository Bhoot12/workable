#!/usr/bin/env node
'use strict';

// Read-only health check for the local Agent Hub database and Gemini model discovery.
// Does not print API keys, OAuth tokens, or the MCP approval PIN.

const { getDb, row, rows } = require('../src/db/index');
const { get, getJson } = require('../src/db/settings');
const workers = require('../src/workers/registry');
const { availableModels } = require('../src/gemini/client');

function print(label, value) {
  console.log(`${label}: ${value}`);
}

(async () => {
  getDb();
  console.log('Agent Hub diagnostics (read-only)');
  console.log('----------------------------------');

  const activeProjectId = get('active_project') || '';
  const activeProject = activeProjectId
    ? row('SELECT id,name FROM projects WHERE id=? AND active=1', activeProjectId)
    : null;
  print('Active project', activeProject ? `${activeProject.name} (project_id=${activeProject.id})` : 'none selected');
  if (!activeProject) {
    console.log('  MCP file, graph, and project-task tools need a project_id. Create/select a project in Agent Hub first.');
  } else {
    console.log(`  Use project_id="${activeProject.id}" when a Claude MCP tool asks for one.`);
  }

  const keys = getJson('gemini_keys') || [];
  print('Gemini API keys configured', keys.length);
  print('Saved Gemini model', get('gemini_model') || '(none selected)');
  if (keys.length) {
    try {
      const models = await availableModels();
      print('Models available to configured key(s)', models.length ? models.join(', ') : 'none discovered');
      const selected = get('gemini_model');
      if (selected && !models.includes(selected)) {
        console.log(`  WARNING: the saved model ${selected} is not in the discovered list; Agent Hub will use a fallback.`);
      }
    } catch (error) {
      console.log(`  Model discovery failed: ${error.message}`);
    }
  } else {
    console.log('  Add a Gemini API key in Settings before Gemini features can run.');
  }

  const allWorkers = workers.listAll();
  print('Workers configured', allWorkers.length);
  if (!allWorkers.length) console.log('  Add one worker per Claude account in the Workers section.');
  for (const worker of allWorkers) {
    print(`  ${worker.name}`, `${worker.status}; MCP ${worker.mcp_status || 'not connected'}; last activity ${worker.last_seen || 'never'}`);
  }

  const clients = rows(`
    SELECT c.client_id, c.name, c.worker_id,
      MAX(CASE WHEN t.expires_at > ? THEN 1 ELSE 0 END) AS connected
    FROM oauth_clients c
    LEFT JOIN oauth_tokens t ON t.client_id = c.client_id
    GROUP BY c.client_id, c.name, c.worker_id
    ORDER BY c.created_at
  `, Date.now());
  print('Claude MCP accounts registered', clients.length);
  for (const client of clients) {
    print(`  ${client.name || `Claude account ${client.client_id.slice(0, 8)}`}`,
      `${client.connected ? 'connected' : 'not connected'}; worker ${client.worker_id || 'not linked (call register_worker from that account)'}`);
  }
  if (!clients.length) console.log('  No OAuth connector registrations found in this Agent Hub database.');

  console.log('\nThis script only reports configuration. It does not change settings or reconnect accounts.');
})().catch(error => {
  console.error(`Diagnostics failed: ${error.message}`);
  process.exitCode = 1;
});
