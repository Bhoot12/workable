'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const Module = require('module');
const attachments = require('../src/gemini/attachments');
const originalLoad = Module._load;
const invalidations = [];
const workspace = {
  resolveSafe(root, rel) {
    const base = path.resolve(root), abs = path.resolve(base, rel);
    if (abs !== base && !abs.startsWith(base + path.sep)) throw new Error('Path traversal blocked');
    return abs;
  }
};
Module._load = function(request, parent, isMain) {
  if (request === './workspace' && /[\\/]src[\\/]project[\\/]transfer\.js$/.test(parent?.filename || '')) return workspace;
  if (request === '../graphify/index' && /[\\/]src[\\/]project[\\/]transfer\.js$/.test(parent?.filename || '')) return { invalidateIndex: root => invalidations.push(root) };
  if (request === '../graphify/memory' && /[\\/]src[\\/]project[\\/]transfer\.js$/.test(parent?.filename || '')) return { markChanged: () => {} };
  return originalLoad.call(this, request, parent, isMain);
};
const transfer = require('../src/project/transfer');
Module._load = originalLoad;

function makeStoredZip(files) {
  const locals = [], centrals = []; let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBytes = Buffer.from(name), data = Buffer.from(text), crc = attachments.crc32(data);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(0, 8); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, data);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(0, 10); central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes); offset += local.length + nameBytes.length + data.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-project-import-'));
  const project = { path: root };
  try {
    fs.writeFileSync(path.join(root, 'existing.txt'), 'old');
    const zip = makeStoredZip({
      'src/index.js': 'console.log("hello")',
      'README.md': '# Imported project',
      'existing.txt': 'new',
      '.env': 'SECRET=do-not-import',
      'node_modules/pkg/index.js': 'dependency',
      '../outside.txt': 'escape'
    });
    const first = transfer.importProjectZip(project, zip, { overwrite: false, name: 'fixture.zip' });
    assert.strictEqual(first.files, 2);
    assert.strictEqual(fs.readFileSync(path.join(root, 'src/index.js'), 'utf8'), 'console.log("hello")');
    assert.strictEqual(fs.readFileSync(path.join(root, 'existing.txt'), 'utf8'), 'old');
    assert.ok(!fs.existsSync(path.join(root, '.env')));
    assert.ok(!fs.existsSync(path.join(path.dirname(root), 'outside.txt')));
    assert.strictEqual(first.skipped.length, 4);
    const second = transfer.importProjectZip(project, zip, { overwrite: true, name: 'fixture.zip' });
    assert.strictEqual(fs.readFileSync(path.join(root, 'existing.txt'), 'utf8'), 'new');
    assert.ok(invalidations.length >= 2);
    console.log('Project ZIP import tests passed: nested paths, default no-overwrite, overwrite, secret/dependency skips, traversal rejection, Graphify invalidation.');
  } finally {
    try { require('../src/db/index').closeDb(); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
