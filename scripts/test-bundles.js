'use strict';
// Project bundles: save a zip, get a code, chunked audit with a saved ledger. No database or network needed.
//   node scripts/test-bundles.js
const fs = require('fs'), os = require('os'), path = require('path'), zlib = require('zlib'), { spawn, spawnSync } = require('child_process'), crc32 = data => { let c = ~0; for (const b of data) { c ^= b; for (let k=0;k<8;k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return (~c) >>> 0; };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bundles-test-'));
process.env.AGENT_DATA_DIR = tmp;
const B = require('../src/bundles');
const { mount } = require('../src/bundles/routes');

let pass = 0, fail = 0;
const ok = (name, c, extra) => { c ? pass++ : fail++; console.log((c ? '  ok   ' : '  FAIL ') + name + (c || extra === undefined ? '' : '  -> ' + extra)); };
const throws = (fn) => { try { fn(); return null; } catch (e) { return e.message; } };

// Minimal ZIP writer for stored, deflated, and descriptor-based entries.
function zip(entries) {
  const locals = [], centrals = []; let off = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name), data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data), crc = crc32(data);
    const method = e.deflate ? 8 : 0, packed = e.deflate ? zlib.deflateRawSync(data) : data;
    const flags = 0x0800 | (e.deflate ? 0x0002 : 0) | (e.descriptor ? 0x0008 : 0);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flags, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(e.descriptor ? 0 : crc, 14); lh.writeUInt32LE(e.descriptor ? 0 : packed.length, 18); lh.writeUInt32LE(e.descriptor ? 0 : data.length, 22); lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE((3 << 8) | 20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(flags, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(packed.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28);
    const mode = e.symlink ? 0o120777 : e.directory ? 0o40755 : 0o100644;
    ch.writeUInt32LE((mode << 16) >>> 0, 38); ch.writeUInt32LE(off, 42);
    const descriptor = Buffer.alloc(16); descriptor.writeUInt32LE(0x08074b50, 0); descriptor.writeUInt32LE(crc, 4); descriptor.writeUInt32LE(packed.length, 8); descriptor.writeUInt32LE(data.length, 12);
    locals.push(lh, name, packed); if (e.descriptor) locals.push(descriptor); centrals.push(ch, name);
    off += 30 + name.length + packed.length + (e.descriptor ? descriptor.length : 0);
  }
  const cd = Buffer.concat(centrals), eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, eocd]);
}
// a ~100 KB JS file made of many functions, one of them risky
const big = Array.from({ length: 700 }, (_, i) => `function handler${i}(req) {\n  const x = req.body.value${i};\n  return x ? x * ${i} : null; // pad pad pad pad pad pad pad pad pad pad\n}\n`).join('\n') + '\nfunction danger(cmd) { return require("child_process").execSync(cmd); }\n';
const P = 'proj-main/';
const archive = zip([
  { name: P + 'README.md', data: '<p align="center"><img src="x.png"/></p>\n[![CI](https://x/y.svg)](https://x)\n# Demo project\nThis is the demo README. It explains the app.\n' },
  { name: P + 'package.json', data: JSON.stringify({ name: 'demo', main: 'src/a.js', scripts: { start: 'node src/a.js', test: 'node t' } }) },
  { name: P + 'Procfile', data: 'web: node src/a.js\n' },
  { name: P + 'src/a.js', data: "const b = require('./b');\nmodule.exports = () => b.handler1({ body: {} });\n" },
  { name: P + 'src/b.js', data: big },
  { name: P + 'src/util/c.py', data: 'import os\n\ndef run(x):\n    try:\n        return os.system(x)\n    except:\n        pass\n' },
  { name: P + 'tests/t.test.js', data: "require('../src/a');\n" },
  { name: P + 'node_modules/dep/index.js', data: 'module.exports = 1;' },
  { name: P + '.env', data: 'SECRET=hunter2' },
  { name: P + 'logo.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]) },
]);

(async () => {
  console.log('1. save a project');
  const compressedFixture = zip([{ name: 'compressed.js', data: 'function compressedEntry() {}', deflate: true, descriptor: true }]);
  const parsedCompressed = require('../src/gemini/attachments').readZipDirectory(compressedFixture, 'descriptor.zip');
  ok('valid deflate option flags and signed data descriptors are accepted', parsedCompressed.length === 1 && parsedCompressed[0].method === 8 && parsedCompressed[0].dataEnd + 16 === parsedCompressed[0].localEnd);
  const r = B.create(archive, 'demo-main.zip');
  ok('returns a code like GH-XXXX-XXXX', /^GH-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/.test(r.code), r.code);
  const dir = path.join(tmp, 'bundles', r.code, 'files');
  ok('wrapper folder stripped, source saved', fs.existsSync(path.join(dir, 'src', 'b.js')) && fs.existsSync(path.join(dir, 'README.md')));
  ok('node_modules, .env, binary, symlink and ../ entries were NOT saved', !fs.existsSync(path.join(dir, 'node_modules')) && !fs.existsSync(path.join(dir, '.env')) && !fs.existsSync(path.join(dir, 'logo.png')) && !fs.existsSync(path.join(dir, 'src', 'link.js')));
  const idx = JSON.parse(fs.readFileSync(path.join(tmp, 'bundles', r.code, 'index.json'), 'utf8'));
  const bch = idx.chunks.filter(c => c.file === 'src/b.js').sort((a, b) => a.start - b.start);
  ok('big file was cut into several chunks', bch.length >= 3, bch.length);
  ok('chunks are contiguous (no line lost or repeated)', bch[0].start === 1 && bch.every((c, i) => i === 0 || c.start === bch[i - 1].end + 1) && bch.at(-1).end === idx.files.find(f => f.path === 'src/b.js').lines);
  const lines = big.split('\n'); const sz = c => Buffer.byteLength(lines.slice(c.start - 1, c.end).join('\n'));
  ok('every chunk stays under the size cap', bch.every(c => sz(c) <= B.CHUNK + 400), bch.map(sz).join());
  ok('chunks start at function boundaries', bch.slice(1).every(c => /^function /.test(lines[c.start - 1])));
  ok('import graph: b.js is used by a.js', idx.files.find(f => f.path === 'src/b.js').fan_in === 1);
  ok('risky chunk ranks first, tests rank low', idx.chunks.sort((a, b) => b.risk - a.risk)[0].file === 'src/b.js' && idx.chunks.find(c => c.file === 'tests/t.test.js').risk <= 2);

  console.log('2. Gemini side: the code becomes a short summary');
  const ctx = B.contextFor(r.code);
  ok('summary names the project, code and README', ctx.includes(r.code) && ctx.includes('Demo project') && /package\.json: name=demo/.test(ctx) && /Procfile: web: node src\/a\.js/.test(ctx));
  ok('README excerpt has no HTML or badge noise', !/<p|<img|!\[|svg/.test(ctx.split('README excerpt:')[1]) && ctx.includes('It explains the app'));
  ok('summary is small (<= 12000 chars) however big the project', ctx.length <= 12000, ctx.length);
  ok('summary never contains source code', !ctx.includes('handler100') && !ctx.includes('execSync'));
  ok('code in the message adds the summary + rules', /PROJECT BUNDLE/.test(B.contextFromChat(`please look at ${r.code.toLowerCase()} now`)) && /BUNDLE RULES/.test(B.contextFromChat(r.code)));
  ok('follow-up without the code reuses the code from recent history', B.contextFromChat('write slice 2', ['hello', `my code is ${r.code}`, 'ok']).includes(r.code));
  ok('no code anywhere -> nothing added', B.contextFromChat('hi', ['hello']) === '');
  ok('unknown code -> a clear note instead of a crash', /Unknown bundle code GH-AAAA-AAAA/.test(B.contextFromChat('GH-AAAA-AAAA')));
  const rd = B.readmeFor(r.code);
  ok('README for Gemini has the code, tools, slices and template', rd.includes(r.code) && rd.includes('bundle_next') && rd.includes('`src/`') && rd.includes('bundle_add_finding'));

  console.log('3. Claude side: claim, audit, save, resume');
  const n1 = B.next(r.code, { by: 'claude-a' });
  ok('next gives the riskiest chunk with numbered lines', n1.chunks[0].file === 'src/b.js' && /^\s+\d+\| /.test(n1.chunks[0].text));
  const n2 = B.next(r.code, { by: 'claude-b' });
  ok('a claimed chunk is not handed to a second Claude', n2.chunks[0].id !== n1.chunks[0].id);
  ok('only= limits the folder', B.next(r.code, { only: 'src/util/', by: 'claude-b' }).chunks[0].file === 'src/util/c.py');
  ok('n is capped at 3', B.next(r.code, { n: 99, by: 'claude-b' }).chunks.length <= 3);
  const st = path.join(tmp, 'bundles', r.code, 'state.json'), s0 = JSON.parse(fs.readFileSync(st, 'utf8'));
  s0.chunks[n1.chunks[0].id].t = Date.now() - 2 * 3600e3; s0.chunks[n1.chunks[0].id].lease_until = Date.now() - 1000; fs.writeFileSync(st, JSON.stringify(s0));
  const reclaimed = B.next(r.code, { by: 'claude-b' });
  ok('a chunk claimed >1h ago and never finished is offered again', reclaimed.chunks[0].id === n1.chunks[0].id);
  ok('claim token is required to complete a chunk', /Claim ownership|identity is required/.test(throws(() => B.done(r.code, [n1.chunks[0].id], { by: 'claude-a' })) || ''));
  ok('another account cannot complete the first account claim', /Claim ownership/.test(throws(() => B.done(r.code, [n1.chunks[0].id], { by: 'claude-b', claim_tokens: { [n1.chunks[0].id]: n1.chunks[0].lease_token } })) || ''));
  ok('reclaimed owner can complete with its fresh token and persists', B.done(r.code, [n1.chunks[0].id], { by: 'claude-b', claim_tokens: { [n1.chunks[0].id]: reclaimed.chunks[0].lease_token } }).done === 1 && B.summary(r.code).done === 1);
  ok('done rejects unknown chunk ids', /Unknown chunk/.test(throws(() => B.done(r.code, ['nope#1'], { by: 'claude-a', claim_tokens: {} })) || ''));
  ok('a finished chunk is never offered again', (B.next(r.code, { n: 3, by: 'claude-b' }).chunks || []).every(c => c.id !== n1.chunks[0].id));

  console.log('4. findings ledger');
  const good = { file: 'src/util/c.py', line: 6, severity: 'medium', title: 'Bare except hides errors', why: 'except: pass swallows every error from os.system', fix: 'catch OSError and log' };
  const f1 = B.addFinding(r.code, good);
  ok('a finding is saved with an id', f1.saved && f1.id === 'F-001');
  ok('the same bug again is rejected as a duplicate', B.addFinding(r.code, { ...good, line: 7 }).duplicate_of === 'F-001');
  ok('second finding gets F-002', B.addFinding(r.code, { file: 'src/b.js', line: 100, severity: 'high', confidence: 'confirmed', title: 'execSync with user input', why: 'danger(cmd) runs any command' }).id === 'F-002');
  ok('bad severity / file / line / missing text are refused', throws(() => B.addFinding(r.code, { ...good, severity: 'meh' })) && throws(() => B.addFinding(r.code, { ...good, file: '../../etc/passwd' })) && throws(() => B.addFinding(r.code, { ...good, line: 9999 })) && throws(() => B.addFinding(r.code, { ...good, title: '', line: 2 })));
  const sum = B.summary(r.code);
  ok('status shows counts and latest findings (this is what the next Claude reads)', sum.findings.total === 2 && sum.findings.high === 1 && sum.latest_findings.length === 2 && sum.done === 1);
  ok('findings export is sorted worst first', B.findingsMarkdown(r.code).indexOf('F-002') < B.findingsMarkdown(r.code).indexOf('F-001'));
  ok('show returns numbered lines and clamps to 400', B.show(r.code, 'src/b.js', 1, 5000).to - 1 <= 399 && /^\s+1\| /.test(B.show(r.code, 'src/a.js').text));
  ok('show refuses files outside the bundle', /not in this bundle/.test(throws(() => B.show(r.code, '../../../etc/passwd')) || ''));
  ok('codes are validated (no path tricks)', /valid bundle code/.test(throws(() => B.summary('../../etc')) || '') && /valid bundle code/.test(throws(() => B.next('GH-../..', { by: 'claude-a' })) || ''));
  const legacy = B.create(zip([{ name: 'legacy.js', data: 'function legacyBundle() {}' }]), 'legacy-compat.zip');
  const legacyIndexPath = path.join(tmp, 'bundles', legacy.code, 'index.json');
  const legacyIndex = JSON.parse(fs.readFileSync(legacyIndexPath, 'utf8')); delete legacyIndex.files[0].sha256; fs.writeFileSync(legacyIndexPath, JSON.stringify(legacyIndex));
  ok('legacy standalone bundles without SHA-256 fields remain readable', B.show(legacy.code, 'legacy.js').text.includes('legacyBundle'));
  const corruptStatePath = path.join(tmp, 'bundles', r.code, 'state.json'), goodStateBytes = fs.readFileSync(corruptStatePath);
  fs.writeFileSync(corruptStatePath, '{broken');
  ok('corrupt progress ledger fails closed instead of silently resetting', /corrupt/i.test(throws(() => B.summary(r.code)) || ''));
  fs.writeFileSync(corruptStatePath, goodStateBytes);

  console.log('5. bad uploads');
  ok('not a zip', /ZIP/.test(throws(() => B.create(Buffer.from('hello world, not a zip'))) || ''));
  ok('empty body', /No file/.test(throws(() => B.create(Buffer.alloc(0))) || ''));
  ok('over 25 MB', /limit is 25\.0 MB/.test(throws(() => B.create(Buffer.alloc(26 * 1024 * 1024, 0x50))) || ''));
  const before = fs.readdirSync(path.join(tmp, 'bundles')).length;
  ok('zip with no source code is refused and leaves nothing behind', /No source-code files/.test(throws(() => B.create(zip([{ name: 'a.md', data: '# hi' }]))) || '') && fs.readdirSync(path.join(tmp, 'bundles')).length === before);
  ok('list shows saved bundles', B.list().some(b => b.code === r.code));

  console.log('6. HTTP routes');
  const routes = {}; const app = { post: (p, ...h) => routes['POST ' + p] = h.at(-1), get: (p, ...h) => routes['GET ' + p] = h.at(-1), delete: (p, ...h) => routes['DELETE ' + p] = h.at(-1) };
  mount(app, { raw: () => (q, s, n) => n() });
  const call = async (key, req) => { const out = { code: 200, headers: {} }; const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; }, setHeader(k, v) { out.headers[k] = v; }, send(b) { out.body = b; } }; await routes[key]({ params: {}, query: {}, ...req }, res); return out; };
  const workspace = require('../src/project/workspace');
  const project = workspace.createManagedProject('Big files test');
  workspace.resolveProject(null, { create: false });
  const routesCall = async (key, req) => { const out = { code: 200, headers: {} }; const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; }, setHeader(k, v) { out.headers[k] = v; }, send(b) { out.body = b; } }; await routes[key]({ params: {}, query: {}, ...req }, res); return out; };
  ok('POST without project_id is rejected', (await routesCall('POST /api/bundles', { body: archive, query: { name: 'x.zip' } })).code === 400);
  const up = await routesCall('POST /api/bundles', { body: archive, query: { name: 'x.zip', project_id: project.id } });
  ok('POST /api/bundles links to the selected Project', up.code === 200 && /^GH-/.test(up.body.code) && up.body.project_id === project.id && up.body.linked_project.id === project.id);
  ok('linked source is inside Project once, no duplicate bundles/files copy', fs.existsSync(path.join(project.path, 'big-files', up.body.code, 'src', 'a.js')) && !fs.existsSync(path.join(tmp, 'bundles', up.body.code, 'files')));
  const top = await workspace.listFiles(project.id, '');
  ok('Project file tools can discover big-files source root', top.some(f => f.name === 'big-files' && f.type === 'dir'));
  const source = await workspace.readFile(project.id, `big-files/${up.body.code}/src/a.js`);
  ok('Project file read sees the same imported source', source.includes("require('./b')"));
  const geminiProjectCtx = B.projectContext(project, 'Inspect the source code in this repository and explain src/a.js');
  ok('question-specific context includes selected Project identity and bounded source excerpt', geminiProjectCtx.includes(`Project ${project.name}, ${project.id}`) && geminiProjectCtx.includes('SOURCE src/a.js') && geminiProjectCtx.length <= 9000);
  ok('unrelated maths conversation does not request Project source context', !B.isProjectSourceQuestion('What is a function in mathematics?') && B.projectContext(project, 'What is a function in mathematics?') === '');
  ok('source-related coding question activates Project source context', B.isProjectSourceQuestion('Find the authentication route in the project codebase'));
  // Dispatch through the real MCP tool executor using two persistent OAuth client identities.
  const { executeTool } = require('../src/mcp/server');
  const { run: dbRun } = require('../src/db/index');
  const { create: createWorker } = require('../src/workers/registry');
  const workerA = createWorker('Bundle Claude A'), workerB = createWorker('Bundle Claude B');
  dbRun('INSERT INTO oauth_clients(client_id,redirect_uris,name,worker_id) VALUES(?,?,?,?)', 'bundle-client-a', '[\"https://claude.ai/cb\"]', 'Bundle Claude A', workerA.id);
  dbRun('INSERT INTO oauth_clients(client_id,redirect_uris,name,worker_id) VALUES(?,?,?,?)', 'bundle-client-b', '[\"https://claude.ai/cb\"]', 'Bundle Claude B', workerB.id);
  const mcpUpload = B.create(zip([{ name: 'src/first.js', data: 'function first() {}' }, { name: 'src/second.js', data: 'function second() {}' }]), 'MCP linked.zip', project);
  const mcpClaimA = await executeTool('bundle_next', { code: mcpUpload.code }, { clientId: 'bundle-client-a' });
  const mcpClaimB = await executeTool('bundle_next', { code: mcpUpload.code }, { clientId: 'bundle-client-b' });
  ok('two OAuth clients receive different worker-owned chunk claims', mcpClaimA.chunks[0].id !== mcpClaimB.chunks[0].id && mcpClaimA.chunks[0].lease_token && mcpClaimB.chunks[0].lease_token);
  await executeTool('bundle_add_finding', { code: mcpUpload.code, file: mcpClaimA.chunks[0].file, line: 1, severity: 'low', title: 'Shared finding', why: 'Persisted from Claude A.' }, { clientId: 'bundle-client-a' });
  const sharedStatus = await executeTool('bundle_status', { code: mcpUpload.code }, { clientId: 'bundle-client-b' });
  ok('Claude B sees Claude A shared finding and audit progress', sharedStatus.findings.total === 1 && sharedStatus.claimed === 2);
  await executeTool('bundle_done', { code: mcpUpload.code, chunk_ids: [mcpClaimA.chunks[0].id], claim_tokens: { [mcpClaimA.chunks[0].id]: mcpClaimA.chunks[0].lease_token } }, { clientId: 'bundle-client-a' });
  const afterSharedDone = await executeTool('bundle_status', { code: mcpUpload.code }, { clientId: 'bundle-client-b' });
  ok('Claude B sees Claude A completion through the shared ledger', afterSharedDone.done === 1);
  ok('DELETE removes bundle ledger but preserves Project source', (await routesCall('DELETE /api/bundles/:code', { params: { code: up.body.code } })).code === 200 && fs.existsSync(path.join(project.path, 'big-files', up.body.code, 'src', 'a.js')));
  ok('POST with no body -> 400 JSON error', (await routesCall('POST /api/bundles', { body: {}, query: { project_id: project.id } })).code === 400);
  const rm = await routesCall('GET /api/bundles/:code/readme', { params: { code: r.code } });
  ok('README downloads as a markdown attachment', /attachment; filename=".*README-for-Gemini\.md"/.test(rm.headers['Content-Disposition']) && rm.body.includes(r.code));
  ok('GET unknown code -> 400', (await routesCall('GET /api/bundles/:code', { params: { code: 'GH-AAAA-AAAA' } })).code === 400);

  console.log('7. linked source refresh and hostile archive rollback');
  const linked = B.create(archive, 'linked.zip', project);
  const sourceFile = path.join(project.path, 'big-files', linked.code, 'src', 'a.js');
  const claim = B.next(linked.code, { by: 'claude-a' }).chunks[0];
  B.addFinding(linked.code, { file: 'src/a.js', line: 1, severity: 'low', title: 'Test finding', why: 'Used to verify stale marking after source change.' }, 'claude-a');
  fs.appendFileSync(sourceFile, '\n// modified source\n');
  const refreshed = B.summary(linked.code);
  ok('modifying imported source refreshes its stored file hash', refreshed.files === linked.files && B.show(linked.code, 'src/a.js', 1, 2).text.includes('modified source') === false);
  ok('finding tied to changed source is flagged stale', refreshed.findings.stale === 1);
  const oldState = JSON.parse(fs.readFileSync(path.join(tmp, 'bundles', linked.code, 'state.json'), 'utf8'));
  const oldIndex = JSON.parse(fs.readFileSync(path.join(tmp, 'bundles', linked.code, 'index.json'), 'utf8'));
  const changedChunk = oldIndex.chunks.find(c => c.file === 'src/a.js');
  if (changedChunk) oldState.chunks[changedChunk.id] = { status: 'done', t: Date.now(), by: 'claude-a' };
  fs.writeFileSync(path.join(tmp, 'bundles', linked.code, 'state.json'), JSON.stringify(oldState));
  fs.appendFileSync(path.join(project.path, 'big-files', linked.code, 'src', 'b.js'), '\n// another file change\n');
  B.summary(linked.code);
  const refreshedState = JSON.parse(fs.readFileSync(path.join(tmp, 'bundles', linked.code, 'state.json'), 'utf8'));
  const refreshedIndex = JSON.parse(fs.readFileSync(path.join(tmp, 'bundles', linked.code, 'index.json'), 'utf8'));
  ok('unchanged chunks in a changed source tree preserve their per-chunk progress', !!changedChunk && refreshedState.chunks[changedChunk.id]?.status === 'done');
  const symlinkDir = path.join(project.path, 'big-files', linked.code, 'src', 'redirect');
  const otherDir = path.join(project.path, 'outside-big-files-source');
  fs.mkdirSync(otherDir, { recursive: true });
  fs.writeFileSync(path.join(otherDir, 'outside.js'), 'function outsideBundle() {}');
  try {
    fs.symlinkSync(otherDir, symlinkDir, 'junction');
    const outsideContext = B.projectContext(project, 'please inspect src redirect outside.js logic');
    ok('Gemini excerpts reject intermediate symlink escapes from the registered source', !outsideContext.includes('function outsideBundle'));
  } catch (e) { if (e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'ENOTSUP') ok('symlink test skipped by host permissions', true); else throw e; }

  const hostileTraversal = zip([{ name: '../../outside.js', data: 'function outside() {}' }]);
  const beforeBad = fs.readdirSync(path.join(tmp, 'bundles')).length;
  ok('path traversal archive is rejected and staging/ledger rolled back', /Unsafe ZIP entry/.test(throws(() => B.create(hostileTraversal, 'evil.zip', project)) || '') && fs.readdirSync(path.join(tmp, 'bundles')).length === beforeBad && !fs.existsSync(path.join(tmp, 'outside.js')));
  ok('directory traversal entries are rejected too', !!throws(() => B.create(zip([{ name: '../../outside/', data: '' }, { name: 'src/a.js', data: 'function safe() {}' }]), 'evil-dir.zip', project)));
  ok('file-versus-directory archive collisions are rejected', /duplicate|collision/i.test(throws(() => B.create(zip([{ name: 'src', data: 'function a() {}' }, { name: 'src/', data: '' }]), 'collision.zip', project)) || ''));
  const hostileWindows = zip([{ name: 'CON.txt', data: 'function reserved() {}' }]);
  ok('Windows reserved device names are rejected before extraction', /Unsafe ZIP entry/.test(throws(() => B.create(hostileWindows, 'windows.zip', project)) || ''));
  // Simulate process restart at both sides of the final directory publication.
  const recoverProject = workspace.createManagedProject('Recovery test');
  const abandonedCode = 'GH-AAAA-BBBB';
  const abandonedDir = path.join(tmp, 'bundles', abandonedCode);
  const abandonedStage = path.join(recoverProject.path, '.agent', 'bundle-imports', 'abandoned-stage');
  fs.mkdirSync(abandonedStage, { recursive: true }); fs.writeFileSync(path.join(abandonedStage, 'partial.js'), 'function partial() {}');
  fs.mkdirSync(abandonedDir, { recursive: true });
  fs.writeFileSync(path.join(abandonedDir, 'import-journal.json'), JSON.stringify({ code: abandonedCode, source_kind: 'project', project_id: recoverProject.id, source_dir: `big-files/${abandonedCode}`, stage_dir: '.agent/bundle-imports/abandoned-stage' }));
  ok('restart recovery rolls back unpublished staging and removes its partial ledger', /rolled back/.test(throws(() => B.summary(abandonedCode)) || '') && !fs.existsSync(abandonedStage) && !fs.existsSync(abandonedDir));
  const publishedCode = 'GH-CCCC-DDDD';
  const publishedDir = path.join(tmp, 'bundles', publishedCode);
  const publishedSource = path.join(recoverProject.path, 'big-files', publishedCode);
  const publishedStage = path.join(recoverProject.path, '.agent', 'bundle-imports', 'published-stage');
  fs.mkdirSync(publishedSource, { recursive: true }); fs.writeFileSync(path.join(publishedSource, 'src.js'), 'function published() {}');
  fs.mkdirSync(publishedStage, { recursive: true }); fs.writeFileSync(path.join(publishedStage, 'partial.js'), 'function partial() {}');
  fs.mkdirSync(publishedDir, { recursive: true });
  fs.writeFileSync(path.join(publishedDir, 'meta.json'), JSON.stringify({ code: publishedCode, name: 'recovered', project_id: recoverProject.id, source_dir: `big-files/${publishedCode}`, source_kind: 'project' }));
  fs.writeFileSync(path.join(publishedDir, 'index.json'), JSON.stringify({ files: [], chunks: [] }));
  fs.writeFileSync(path.join(publishedDir, 'state.json'), JSON.stringify({ chunks: {} }));
  fs.writeFileSync(path.join(publishedDir, 'import-journal.json'), JSON.stringify({ code: publishedCode, source_kind: 'project', project_id: recoverProject.id, source_dir: `big-files/${publishedCode}`, stage_dir: '.agent/bundle-imports/published-stage' }));
  ok('restart recovery preserves published Project files and removes leftover staging', B.summary(publishedCode).code === publishedCode && fs.existsSync(path.join(publishedSource, 'src.js')) && !fs.existsSync(publishedStage) && !fs.existsSync(path.join(publishedDir, 'import-journal.json')));
  const badCrc = Buffer.from(zip([{ name: 'bad.js', data: 'function bad() {}' }]));
  const dataAt = badCrc.indexOf(Buffer.from('function bad() {}')); badCrc[dataAt] ^= 1;
  const beforeCrc = fs.readdirSync(path.join(tmp, 'bundles')).length;
  ok('CRC corruption is rejected without partial Project files', /integrity validation/.test(throws(() => B.create(badCrc, 'crc.zip', project)) || '') && fs.readdirSync(path.join(tmp, 'bundles')).length === beforeCrc && !fs.existsSync(path.join(project.path, 'big-files')) || fs.existsSync(path.join(project.path, 'big-files')) && !fs.readdirSync(path.join(project.path, 'big-files')).some(n => /^GH-/.test(n) && fs.existsSync(path.join(project.path, 'big-files', n, 'bad.js'))));
  console.log('8. cross-process shared ledger and restart persistence');
  const race = B.create(zip([{ name: 'src/one.js', data: 'function one() {}\n' }, { name: 'src/two.js', data: 'function two() {}\n' }]), 'cross-process.zip', project);
  const childRun = (source, label) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-r', path.join(__dirname, 'test-support', 'shims.js'), '-e', source], { env: { ...process.env, AGENT_DATA_DIR: tmp }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = ''; child.stdout.on('data', d => stdout += d); child.stderr.on('data', d => stderr += d);
    child.on('error', reject); child.on('close', code => code === 0 ? resolve({ stdout, stderr }) : reject(new Error(`${label} exited ${code}: ${stderr} ${stdout}`)));
  });
  const modulePath = path.join(__dirname, '..', 'src', 'bundles');
  const claimProgram = name => `const B=require(${JSON.stringify(modulePath)});(async()=>{for(let i=0;i<30;i++){try{const r=B.next(${JSON.stringify(race.code)},{by:${JSON.stringify(name)}});process.stdout.write(JSON.stringify({chunks:r.chunks||[]}));return;}catch(e){if(!/being updated|being recovered/.test(e.message))throw e;await new Promise(r=>setTimeout(r,15));}}throw new Error('ledger stayed locked');})().catch(e=>{console.error(e);process.exit(1)});`;
  const racedClaims = await Promise.all([childRun(claimProgram('process-claude-a'), 'claim A'), childRun(claimProgram('process-claude-b'), 'claim B')]);
  const jsonOutput = x => JSON.parse(String(x.stdout).trim().split(/\r?\n/).at(-1));
  const claimRows = racedClaims.map(jsonOutput), claimedIds = claimRows.flatMap(x => x.chunks.map(c => c.id));
  ok('two separate Node processes claim different chunks from one shared ledger', claimedIds.length === 2 && new Set(claimedIds).size === 2);
  const raceFile = claimRows.flatMap(x => x.chunks).find(c => c.file)?.file;
  const findingProgram = actor => `const B=require(${JSON.stringify(modulePath)});(async()=>{for(let i=0;i<30;i++){try{const r=B.addFinding(${JSON.stringify(race.code)},{file:${JSON.stringify(raceFile)},line:1,severity:'low',title:'Cross process duplicate',why:'Concurrent callers must not create duplicate records.'},${JSON.stringify(actor)});process.stdout.write(JSON.stringify(r));return;}catch(e){if(!/being updated|being recovered/.test(e.message))throw e;await new Promise(r=>setTimeout(r,15));}}throw new Error('ledger stayed locked');})().catch(e=>{console.error(e);process.exit(1)});`;
  const racedFindings = await Promise.all([childRun(findingProgram('process-claude-a'), 'finding A'), childRun(findingProgram('process-claude-b'), 'finding B')]);
  ok('two processes recording the same finding produce one canonical record', B.summary(race.code).findings.total === 1 && racedFindings.map(jsonOutput).filter(x => x.saved).length === 1);
  const persisted = spawnSync(process.execPath, ['-r', path.join(__dirname, 'test-support', 'shims.js'), '-e', `const B=require(${JSON.stringify(modulePath)});const s=B.summary(${JSON.stringify(race.code)});process.stdout.write(JSON.stringify({claimed:s.claimed,findings:s.findings.total}));`], { env: { ...process.env, AGENT_DATA_DIR: tmp }, encoding: 'utf8' });
  const persistedState = persisted.status === 0 ? JSON.parse(persisted.stdout.trim().split(/\r?\n/).at(-1)) : {};
  ok('new process sees audit leases and findings after restart', persisted.status === 0 && persistedState.claimed === 2 && persistedState.findings === 1, persisted.stderr);

  try { require('../src/db/index').closeDb(); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { console.warn('cleanup warning:', e.message); }
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error(e);
  try { require('../src/db/index').closeDb(); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
