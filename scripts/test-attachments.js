#!/usr/bin/env node
'use strict';
// Focused tests for Gemini chat attachments. Gemini is MOCKED (https.request replaced): these verify
// validation and the exact request Gemini would receive, NOT real Gemini analysis.
// Run: node -r ./scripts/test-support/shims.js scripts/test-attachments.js
const os = require('os'), fs = require('fs'), path = require('path');
const DATA = path.join(os.tmpdir(), 'agent-hub-att-' + Date.now());
process.env.AGENT_DATA_DIR = DATA; fs.mkdirSync(DATA, { recursive: true });

const https = require('https'), { EventEmitter } = require('events');
const sent = []; let failNext = 0;
https.request = (url, opts, cb) => {
  const req = new EventEmitter(); let body = '';
  req.write = d => { body += d; }; req.setTimeout = () => {}; req.destroy = () => {};
  req.end = () => {
    const u = new URL(url); let status = 200, out;
    if (opts.method === 'GET') out = { models: [{ name: 'models/gemini-test-flash', supportedGenerationMethods: ['generateContent'] }] };
    else {
      const b = JSON.parse(body); sent.push({ body: b, headers: opts.headers });
      if (failNext) { failNext--; status = 400; out = { error: { message: 'bad request' } }; }
      else out = { candidates: [{ content: { parts: [{ text: JSON.stringify({ intent: 'chat', reply: 'I read your files.', tasks: [] }) }] } }] };
    }
    const res = new EventEmitter(); res.statusCode = status; cb(res);
    res.emit('data', Buffer.from(JSON.stringify(out))); res.emit('end');
  };
  return req;
};

let pass = 0, fail = 0;
const ok = (l, c, d = '') => { if (c) { console.log('  ✓', l); pass++; } else { console.error('  ✗', l, d); fail++; } };
const b64 = b => Buffer.from(b).toString('base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest')]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([1, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
const att = (name, buf, mimeType = '') => ({ name, mimeType, data: b64(buf) });

(async () => {
  const { processAttachments, AttachmentError } = require('../src/gemini/attachments');
  const rejects = (l, a, re) => { try { processAttachments(a); ok(l, false, 'accepted'); } catch (e) { ok(l, e instanceof AttachmentError && re.test(e.message), e.message); } };

  console.log('── validation (unit)');
  ok('no attachments -> null', processAttachments(undefined) === null && processAttachments([]) === null);
  const g1 = processAttachments([att('a.pdf', PDF, 'application/pdf'), att('b.png', PNG, 'image/png'), att('c.JPG', JPG), att('d.webp', WEBP), att('e.txt', 'hello world')]);
  const g2 = processAttachments([att('f.md', '# Title'), att('g.csv', 'a,b\n1,2', 'application/vnd.ms-excel'), att('h.json', '{"x":1}')]);
  const good = { meta: [...g1.meta, ...g2.meta], parts: [...g1.parts, ...g2.parts] };
  ok('all 8 supported types accepted by validator', good.meta.length === 8);
  rejects('more than 5 files rejected', Array.from({ length: 6 }, (_, i) => att(`f${i}.txt`, 'x')), /Too many/);
  const five = processAttachments(Array.from({ length: 5 }, (_, i) => att(`f${i}.txt`, 'x')));
  ok('5 files accepted', five.meta.length === 5);
  rejects('.exe rejected', [att('a.exe', 'MZ')], /not a supported file type/);
  rejects('.docx rejected', [att('a.docx', 'PK')], /not a supported file type/);
  rejects('no extension rejected', [att('README', 'x')], /not a supported/);
  rejects('bad declared MIME rejected', [att('a.txt', 'x', 'application/x-msdownload')], /unsupported content type/);
  rejects('empty file rejected', [{ name: 'a.txt', mimeType: '', data: '' }], /empty/);
  rejects('invalid base64 rejected', [{ name: 'a.txt', mimeType: '', data: 'not base64!!' }], /invalid Base64/);
  rejects('missing data rejected', [{ name: 'a.txt' }], /no file data/);
  rejects('malformed entry rejected', ['nope'], /malformed/);
  rejects('non-array rejected', { a: 1 }, /must be a list/);
  rejects('fake PDF (wrong signature) rejected', [att('a.pdf', 'just text')], /does not look like a real PDF/);
  rejects('PNG named .jpg rejected', [att('a.jpg', PNG)], /does not look like a real JPG/);
  rejects('binary named .txt rejected', [att('a.txt', Buffer.from([1, 0, 2, 3]))], /binary/);
  rejects('invalid UTF-8 rejected', [att('a.txt', Buffer.from([0xff, 0xfe, 0xfd, 0xfc]))], /UTF-8/);
  rejects('invalid JSON rejected', [att('a.json', '{oops')], /not valid JSON/);
  rejects('whitespace-only text rejected', [att('a.txt', '   \n')], /empty/);
  rejects('file over 4 MB rejected', [att('big.txt', Buffer.alloc(4 * 1024 * 1024 + 1, 97))], /too large/);
  ok('file exactly 4 MB accepted', !!processAttachments([att('max.txt', Buffer.alloc(4 * 1024 * 1024, 97))]));
  rejects('combined over 4 MB rejected', [att('a.txt', Buffer.alloc(2.5 * 1024 * 1024, 97)), att('b.txt', Buffer.alloc(2.5 * 1024 * 1024, 97))], /together/);
  ok('path traversal stripped from names', processAttachments([att('../../etc/pw.txt', 'x')]).meta[0].name === 'pw.txt');

  console.log('── parts sent to Gemini (unit)');
  const gp = good.parts;
  ok('PDF -> inlineData with real bytes + application/pdf', gp.some(p => p.inlineData?.mimeType === 'application/pdf' && Buffer.from(p.inlineData.data, 'base64').equals(PDF)));
  ok('PNG/JPEG/WEBP -> inlineData with correct MIME', ['image/png', 'image/jpeg', 'image/webp'].every(m => gp.some(p => p.inlineData?.mimeType === m)));
  ok('TXT contents included as labeled text', gp.some(p => p.text?.includes('e.txt') && p.text.includes('hello world')));
  ok('CSV contents included', gp.some(p => p.text?.includes('g.csv') && p.text.includes('a,b\n1,2')));
  ok('JSON + MD contents included', gp.some(p => p.text?.includes('{"x":1}')) && gp.some(p => p.text?.includes('# Title')));
  ok('every file labeled with its filename before its data', ['a.pdf', 'b.png', 'c.JPG', 'd.webp'].every(n => gp.some(p => p.text?.includes(n) && p.text.includes('file follows'))));
  ok('meta holds only name/mime/size (no data)', good.meta.every(m => Object.keys(m).sort().join() === 'mimeType,name,size'));

  console.log('── ZIP unpacking (unit)');
  const { execFileSync } = require('child_process');
  const mkzip = (files, opts = {}) => { // build real zips with python's zipfile (deflate or store)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'z-')), out = path.join(dir, 'o.zip');
    fs.writeFileSync(path.join(dir, 'spec.json'), JSON.stringify({ files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, Buffer.from(v).toString('base64')])), store: !!opts.store }));
    execFileSync('python3', ['-I', '-c', `import zipfile,json,base64,sys
d=json.load(open(sys.argv[1]));z=zipfile.ZipFile(sys.argv[2],'w',zipfile.ZIP_STORED if d['store'] else zipfile.ZIP_DEFLATED)
for k,v in d['files'].items(): z.writestr(k,base64.b64decode(v))
z.close()`, path.join(dir, 'spec.json'), out]);
    return fs.readFileSync(out);
  };
  const zbuf = mkzip({ 'proj/README.md': '# Proj', 'proj/src/app.js': 'console.log("hi")', 'proj/src/util.py': 'def f(): pass', 'proj/data/x.csv': 'a,b\n1,2',
    'proj/logo.png': PNG, 'proj/doc.pdf': PDF, 'proj/node_modules/lib/i.js': 'x', 'proj/.env': 'SECRET=1', 'proj/bin.exe': 'MZ', 'proj/package-lock.json': '{}', 'proj/Dockerfile': 'FROM node' });
  const z = processAttachments([att('proj.zip', zbuf, 'application/x-zip-compressed')]);
  const zt = z.parts.map(p => p.text || '').join('\n');
  ok('zip accepted and counts as ONE attachment in metadata', z.meta.length === 1 && z.meta[0].name === 'proj.zip' && z.meta[0].mimeType === 'application/zip');
  ok('text/code files unpacked with their paths and real contents', zt.includes('proj.zip:proj/src/app.js') && zt.includes('console.log("hi")') && zt.includes('def f(): pass') && zt.includes('a,b\n1,2') && zt.includes('FROM node'));
  ok('PDF and PNG inside zip sent as inlineData bytes', z.parts.some(p => p.inlineData?.mimeType === 'application/pdf' && Buffer.from(p.inlineData.data, 'base64').equals(PDF)) && z.parts.some(p => p.inlineData?.mimeType === 'image/png'));
  ok('manifest lists included files', /Files included below \(\d+\)/.test(zt) && zt.includes('proj/README.md'));
  ok('node_modules, .env, lock files skipped and not sent', !zt.includes('SECRET=1') && !/BEGIN FILE proj\.zip:proj\/node_modules/.test(zt) && /node_modules\/lib\/i\.js: ignored/.test(zt) && /\.env: ignored/.test(zt));
  ok('unsupported .exe reported as skipped', /bin\.exe: unsupported file type/.test(zt));
  ok('stored (uncompressed) zip also works', processAttachments([att('s.zip', mkzip({ 'a.txt': 'stored text' }, { store: true }))]).parts.some(p => p.text?.includes('stored text')));
  rejects('zip with nothing readable rejected', [att('e.zip', mkzip({ 'a.exe': 'MZ', 'b.bin': 'zz' }))], /no readable supported files/);
  rejects('corrupt zip rejected', [att('c.zip', Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(50, 1)]))], /not a valid ZIP/);
  rejects('non-zip named .zip rejected', [att('n.zip', 'hello not a zip')], /does not look like a real ZIP/);
  const evil = processAttachments([att('t.zip', mkzip({ '../../etc/passwd.txt': 'root', '/abs.txt': 'abs', 'ok.txt': 'fine' }))]);
  const et = evil.parts.map(p => p.text || '').join('\n');
  ok('path-traversal / absolute entries skipped, safe ones kept', !/BEGIN FILE[^\n]*passwd/.test(et) && !/BEGIN FILE[^\n]*abs\.txt/.test(et) && /unsafe path/.test(et) && et.includes('fine'));
  // zip bomb: 8 x 1.5 MB (12 MB unpacked) compresses to a few KB but would unpack to > limits
  const bomb = mkzip(Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`f${i}.txt`, Buffer.alloc(1.5 * 1024 * 1024, 48 + i)])));
  ok('bomb zip is tiny on the wire', bomb.length < 100 * 1024, bomb.length);
  const bt = processAttachments([att('bomb.zip', bomb)]);
  ok('a single over-limit file inside a zip is skipped, not fatal', processAttachments([att('o.zip', mkzip({ 'big.txt': Buffer.alloc(4.5 * 1024 * 1024, 48), 'small.txt': 'ok' }))]).parts.some(p => p.text?.includes('too large')));
  const bsent = bt.parts.reduce((n, p) => n + (p.text ? p.text.length : 0), 0);
  ok('unpacked text capped at 2 MB; the rest skipped with a reason', bsent < 2.2 * 1024 * 1024 && /text-size limit reached|unpacked-size limit reached/.test(bt.parts.map(p => p.text || '').join('')));
  // header lies about size: patch usize in the central directory to a small value; inflate must be bounded
  const lie = Buffer.from(mkzip({ 'a.txt': Buffer.alloc(1024 * 1024, 48) }));
  const cd = lie.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); lie.writeUInt32LE(10, cd + 24);
  rejects('zip whose local and central size headers disagree is rejected before inflation', [att('lie.zip', lie)], /inconsistent local and central headers/);
  ok('zip + other attachment in the same message works', processAttachments([att('p.zip', zbuf), att('x.txt', 'extra')]).meta.length === 2);

  console.log('── generateWithModel (mocked HTTP)');
  const { set, setJson } = require('../src/db/settings');
  setJson('gemini_keys', ['AIzaSECRETKEY']); set('gemini_model', 'gemini-test-flash');
  const client = require('../src/gemini/client');
  await client.generateWithModel('plain prompt', { systemPrompt: 'SYS', jsonMode: true, history: [{ role: 'user', text: 'earlier' }] });
  let s = sent.at(-1);
  ok('string prompt unchanged', s.body.contents.at(-1).parts.length === 1 && s.body.contents.at(-1).parts[0].text === 'plain prompt');
  ok('system instruction, JSON mode, history preserved', s.body.systemInstruction.parts[0].text === 'SYS' && s.body.generationConfig.responseMimeType === 'application/json' && s.body.contents[0].parts[0].text === 'earlier');
  ok('API key sent in header only', s.headers['x-goog-api-key'] === 'AIzaSECRETKEY' && !JSON.stringify(s.body).includes('AIzaSECRETKEY'));
  await client.generateWithModel([{ text: 'hi' }, ...good.parts]);
  ok('array of parts passed through to the same user turn', sent.at(-1).body.contents.at(-1).parts.length === 1 + good.parts.length && !!sent.at(-1).body.contents.at(-1).parts.find(p => p.inlineData));

  console.log('── HTTP route + supervisor (mocked Gemini)');
  const express = require('express');
  const app = express(); app.use(express.json({ limit: '10mb' })); require('../src/api/routes').setup(app);
  const srv = await new Promise(r => { const x = app.listen(0, () => r(x)); });
  const post = async body => { const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, json: await r.json() }; };
  const hist = async () => (await (await fetch(`http://127.0.0.1:${srv.address().port}/api/chat/history`)).json());

  let n = sent.length;
  let r = await post({ message: 'hello' });
  ok('text-only message still works', r.status === 200 && r.json.reply.includes('I read your files') && sent.length === n + 1);
  let last = sent.at(-1).body.contents.at(-1).parts;
  ok('text-only request has a single text part (exactly as before)', last.length === 1 && /USER MESSAGE: hello$/.test(last[0].text));

  n = sent.length;
  r = await post({ message: 'summarize these', attachments: [att('doc.pdf', PDF, 'application/pdf'), att('pic.png', PNG, 'image/png'), att('data.csv', 'col\n42'), att('n.txt', 'note text')] });
  ok('message with 4 attachments succeeds', r.status === 200 && !r.json.error, JSON.stringify(r.json).slice(0, 200));
  ok('exactly ONE Gemini request carried message + files', sent.length === n + 1);
  last = sent.at(-1).body.contents.at(-1).parts;
  ok('request has message text, PDF bytes, PNG bytes, CSV and TXT text', /USER MESSAGE: summarize these/.test(last[0].text) && last.some(p => p.inlineData?.mimeType === 'application/pdf') && last.some(p => p.inlineData?.mimeType === 'image/png') && last.some(p => p.text?.includes('col\n42')) && last.some(p => p.text?.includes('note text')));
  const h1 = await hist();
  const um = h1.filter(m => m.role === 'user').at(-1);
  ok('user message history stores attachment metadata', um.meta.attachments?.length === 4 && um.meta.attachments[0].name === 'doc.pdf' && um.meta.attachments[0].size === PDF.length);
  ok('no Base64/file contents stored in SQLite meta', !JSON.stringify(um.meta).includes(b64(PDF)) && !JSON.stringify(um).includes('note text'));
  ok('history still loads (80-item endpoint)', Array.isArray(h1) && h1.length >= 4);

  r = await post({ message: 'follow up' });
  const prior = sent.at(-1).body.contents;
  ok('follow-up history notes earlier files are no longer available (no re-send)', prior.some(c => /Attached earlier: doc\.pdf/.test(c.parts[0].text)) && !prior.some(c => c.parts.some(p => p.inlineData)));

  r = await post({ message: '', attachments: [att('only.txt', 'just a file')] });
  ok('attachments with empty message are accepted', r.status === 200 && !r.json.error);

  const before = (await hist()).length; n = sent.length;
  r = await post({ message: 'x', attachments: [att('evil.exe', 'MZ')] });
  ok('unsupported file -> 400 with clear error', r.status === 400 && /not a supported file type/.test(r.json.error));
  r = await post({ message: 'x', attachments: [att('big.pdf', Buffer.concat([PDF, Buffer.alloc(4 * 1024 * 1024)]))] });
  ok('oversized file -> 400', r.status === 400 && /too large/.test(r.json.error));
  r = await post({ message: 'x', attachments: [{ name: 'a.txt', data: '%%%' }] });
  ok('bad base64 -> 400', r.status === 400 && /Base64/.test(r.json.error));
  ok('rejected requests saved nothing and never reached Gemini', (await hist()).length === before && sent.length === n);
  ok('error responses contain no file data', !JSON.stringify(r.json).includes('%%%'));

  failNext = 1; n = sent.length;
  r = await post({ message: 'fail please', attachments: [att('k.txt', 'keep me')] });
  ok('Gemini API error is reported as error:true (UI keeps draft + files for retry)', r.status === 200 && r.json.error === true && /couldn't reach Gemini/.test(r.json.reply));
  ok('Gemini error text does not leak file contents or API key', !r.json.reply.includes('keep me') && !r.json.reply.includes('AIzaSECRETKEY') && !r.json.reply.includes(b64('keep me')));
  r = await post({ message: 'fail please', attachments: [att('k.txt', 'keep me')] });
  ok('retry after failure succeeds', r.status === 200 && !r.json.error);

  console.log('── task creation still works with attachments');
  const nodeHttps = https.request; // swap mock reply to a plan
  https.request = (url, opts, cb) => { const q = new EventEmitter(); let b = ''; q.write = d => { b += d; }; q.setTimeout = () => {}; q.destroy = () => {};
    q.end = () => { sent.push({ body: JSON.parse(b), headers: opts.headers }); const res = new EventEmitter(); res.statusCode = 200; cb(res);
      res.emit('data', Buffer.from(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ intent: 'plan', reply: 'Planned.', project_name: 'AttDemo', tasks: [{ title: 'Implement spec', description: 'Implement the feature described in the attached spec file fully.', objective: 'Feature done', acceptance: 'Works', priority: 3 }] }) }] } }] }))); res.emit('end'); }; return q; };
  r = await post({ message: 'build what the spec says', attachments: [att('spec.md', '# Spec\nBuild X')] });
  ok('plan from an attachment-aware message creates a task', r.status === 200 && r.json.tasksCreated === 1 && r.json.tasks[0].title === 'Implement spec', JSON.stringify(r.json).slice(0, 200));
  https.request = nodeHttps;

  srv.close();
  try { require('../src/db/index').closeDb(); } catch {}
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error(e);
  try { require('../src/db/index').closeDb(); } catch {}
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
  process.exit(1);
});
