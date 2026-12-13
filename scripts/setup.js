#!/usr/bin/env node
'use strict';
// First-run setup: initialises the database and prints connection details.
const os   = require('os');
const path = require('path');
const fs   = require('fs');
const { execSync } = require('child_process');

console.log('\n╔══════════════════════════════════════╗');
console.log('║        Agent Hub – Setup             ║');
console.log('╚══════════════════════════════════════╝\n');

// 1. Check Node version
const major = parseInt(process.version.slice(1));
if (major < 18) {
  console.error('✗ Node 18+ required. Got', process.version);
  process.exit(1);
}
console.log('✓ Node', process.version);

// 2. Check dependencies
const nm = path.join(__dirname, '..', 'node_modules');
if (!fs.existsSync(nm)) {
  console.log('  Installing dependencies…');
  execSync('npm install --omit=dev', { cwd: path.join(__dirname, '..'), stdio: 'inherit' });
}
console.log('✓ Dependencies installed');

// 3. Init database + generate token
const dataDir = process.env.AGENT_DATA_DIR || path.join(os.homedir(), '.agent-hub');
fs.mkdirSync(dataDir, { recursive: true });
const { getDb }    = require('../src/db/index');
const { get, set } = require('../src/db/settings');
const { v4: uuid } = require('uuid');
getDb(); // runs migrations
let token = get('mcp_token');
if (!token) {
  token = uuid().replace(/-/g, '');
  set('mcp_token', token);
}
console.log('✓ Database initialised:', path.join(dataDir, 'agent-hub.db'));

// 4. Print next steps
const mcpPort = get('mcp_port') || '3002';
const apiPort = get('api_port') || '3001';
console.log('\n══════════════ Ready ══════════════════');
console.log('Start the server:   npm start');
console.log('Open UI:            http://localhost:' + apiPort);
console.log('MCP endpoint:       http://localhost:' + mcpPort + '/mcp');
console.log('MCP auth token:     ' + token);
console.log('\nTo expose the MCP server to Claude (remote):');
console.log('  cloudflared tunnel --url http://localhost:' + mcpPort);
console.log('  npx localtunnel --port ' + mcpPort);
console.log('\nAdd the tunnel URL in Agent Hub → Settings → Tunnel URL');
console.log('═══════════════════════════════════════\n');
