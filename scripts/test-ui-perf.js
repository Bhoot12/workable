#!/usr/bin/env node
'use strict';
// Boots the real Agent Hub server (src/index.js) in NODE_ENV=production under test shims,
// seeds a realistic dataset (25 workers, 50 tasks, 1500 project files, 1 linked bundle),
// and runs headless browser UI/layout + HTTP API + timing/DOM/polling verification via scripts/test-support/ui_perf.py.
// Run: node -r ./scripts/test-support/shims.js scripts/test-ui-perf.js
const os = require('os');
const fs = require('fs');
const path = require('path');
const net = require('net');
const { spawn, spawnSync } = require('child_process');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-ui-perf-'));
process.env.AGENT_DATA_DIR = DATA;
process.env.AUTO_SAVE = 'false';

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

function findPlaywrightPython() {
  const cands = process.platform === 'win32'
    ? [['python', []], ['py', ['-3.14']], ['py', ['-3']], ['python3', []]]
    : [['python3', []], ['python', []]];
  for (const [cmd, pre] of cands) {
    const r = spawnSync(cmd, [...pre, '-c', 'import playwright.sync_api'], { stdio: 'ignore', windowsHide: true });
    if (r.status === 0) return { cmd, pre };
  }
  return null;
}

(async () => {
  const py = findPlaywrightPython();
  if (!py) {
    console.error('Python with playwright.sync_api is required for scripts/test-ui-perf.js');
    process.exit(1);
  }

  // Seed realistic dataset before booting server
  const db = require('../src/db/index');
  const workspace = require('../src/project/workspace');
  const workers = require('../src/workers/registry');
  const tasks = require('../src/tasks/manager');
  const bundles = require('../src/bundles');

  const proj = workspace.createManagedProject('SeededPerfProject');
  const srcDir = path.join(proj.path, 'src');
  fs.mkdirSync(srcDir, { recursive: true });
  for (let i = 0; i < 1500; i++) {
    fs.writeFileSync(path.join(srcDir, `mod_${String(i).padStart(4, '0')}.js`), `// module ${i}\nexports.v = ${i};\n`);
  }
  for (let i = 0; i < 25; i++) {
    const w = workers.create(`SeedWorker-${i}`);
    const cid = `seed-cid-${i}`;
    db.run('INSERT INTO oauth_clients(client_id,redirect_uris,name,worker_id) VALUES(?,?,?,?)', cid, '[]', w.name, w.id);
    db.run('INSERT INTO oauth_tokens(token,refresh,client_id,expires_at) VALUES(?,?,?,?)', `stok-${i}`, `sref-${i}`, cid, Date.now() + 3600000);
  }
  for (let i = 0; i < 50; i++) {
    const t = tasks.create({ projectId: proj.id, title: `Seed Task ${i}`, description: `Description ${i}`, objective: `Obj ${i}`, acceptance: `Acc ${i}` });
    if (i < 10) tasks.updateStatus(t.id, 'completed');
    else if (i < 20) tasks.updateStatus(t.id, 'in_progress', { progress: 40 });
  }
  const zipEntries = {};
  for (let i = 0; i < 20; i++) zipEntries[`pkg/file_${i}.js`] = `function fn_${i}(x) { return x + ${i}; }\n`;
  bundles.create(makeStoredZip(zipEntries), 'seeded.zip', proj);
  db.closeDb();

  const port = await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });

  const serverChild = spawn(
    process.execPath,
    ['-r', path.join(__dirname, 'test-support', 'shims.js'), path.join(__dirname, '..', 'src', 'index.js')],
    {
      env: {
        ...process.env,
        NODE_ENV: 'production',
        AGENT_DATA_DIR: DATA,
        PORT: String(port),
        GRAPHIFY_PREWARM: 'false',
        AUTO_SAVE: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  let serverLogs = '';
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Server boot timeout: ' + serverLogs)), 20000);
      serverChild.stdout.on('data', d => {
        serverLogs += d.toString();
        if (/=== Agent Hub started ===/.test(serverLogs)) {
          clearTimeout(timer);
          resolve();
        }
      });
      serverChild.stderr.on('data', d => { serverLogs += d.toString(); });
      serverChild.on('exit', code => {
        clearTimeout(timer);
        reject(new Error(`Server exited early (${code}): ${serverLogs}`));
      });
    });

    const uiRes = spawnSync(
      py.cmd,
      [...py.pre, path.join(__dirname, 'test-support', 'ui_perf.py'), `http://127.0.0.1:${port}`],
      { encoding: 'utf8', stdio: 'inherit', timeout: 120000 }
    );
    if (uiRes.status !== 0) {
      process.exitCode = uiRes.status || 1;
    }
  } finally {
    serverChild.kill();
    await new Promise(r => serverChild.once('exit', r));
    try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
  }
})().catch(e => {
  console.error('UI/PERF TEST CRASH:', e);
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
