'use strict';
const os = require('os'), fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const tmpDir = path.join(os.tmpdir(), 'tt-' + Date.now());
process.env.AGENT_DATA_DIR = tmpDir;
fs.mkdirSync(tmpDir, { recursive: true });
const P = path.join(tmpDir, 'proj');
fs.mkdirSync(P, { recursive: true });
const R = path.join(__dirname, '..', 'src') + path.sep;
const zf = path.join(tmpDir, 't.zip');

let bad = 0;
try {
  const db = require(R + 'db' + path.sep + 'index');
  db.run('INSERT INTO projects(id,name,path) VALUES(?,?,?)', 'p', 'Demo', P);
  const t = require(R + 'project' + path.sep + 'transfer');
  const proj = { id: 'p', name: 'Demo', path: P };
  const b = s => Buffer.from(s).toString('base64');
  const ok = (l, c) => { console.log(c ? '  ✓' : '  ✗', l); if (!c) bad++; };
  const r = t.upload(proj, [
    { path: 'index.html', content_base64: b('<h1>hi</h1>') },
    { path: 'src/a/b.js', content_base64: b('x'.repeat(5000)) },
    { path: '../evil.txt', content_base64: b('x') },
    { path: '.git/config', content_base64: b('x') },
    { path: '/abs.txt', content_base64: b('x') }
  ]);
  ok('uploads 2 files incl. nested dir', r.saved.length === 3 && fs.existsSync(path.join(P, 'src/a/b.js')));
  ok('rejects traversal, .git and absolute paths', r.skipped.length === 2 && !fs.existsSync('/abs.txt') && !fs.existsSync(path.join(P, '..', 'evil.txt')));
  ok('does not overwrite by default', t.upload(proj, [{ path: 'index.html', content_base64: b('NEW') }]).skipped[0].reason === 'already exists' && fs.readFileSync(path.join(P, 'index.html'), 'utf8') === '<h1>hi</h1>');
  ok('overwrite when asked', t.upload(proj, [{ path: 'index.html', content_base64: b('NEW') }], { overwrite: true }).saved.length === 1);
  fs.mkdirSync(path.join(P, 'node_modules/x'), { recursive: true });
  fs.writeFileSync(path.join(P, 'node_modules/x/i.js'), 'z');
  fs.mkdirSync(path.join(P, '.agent'), { recursive: true });
  fs.writeFileSync(path.join(P, '.agent/s'), 'z');
  try {
    fs.symlinkSync('/etc/passwd', path.join(P, 'link'));
  } catch (e) {
    if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
  }
  const zip = t.zipProject(proj);
  fs.writeFileSync(zf, zip);
  const pyCmd = [['python3', []], ['python', []], ['py', ['-3']]].find(([cmd, args]) => {
    try { execFileSync(cmd, [...args, '-c', 'import zipfile'], { stdio: 'ignore' }); return true; } catch { return false; }
  });
  if (!pyCmd) throw new Error('Python not found to verify zip');
  const names = execFileSync(pyCmd[0], [...pyCmd[1], '-c', 'import sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);print(z.testzip());print(sorted(z.namelist()));print(z.read("index.html").decode())', zf]).toString();
  console.log(names.trim().split(/\r?\n/).join(' | '));
  ok('zip valid, excludes node_modules/.agent/symlink, content intact', /^None/.test(names) && names.includes("['abs.txt', 'index.html', 'src/a/b.js']") && names.includes('NEW'));
  ok('single file download path ok', t.readOne(proj, 'src/a/b.js').size === 5000);
  ok('download traversal / skipped dirs blocked', (() => { for (const p of ['../x', '.agent/s', 'node_modules/x/i.js', '/etc/passwd']) { try { t.readOne(proj, p); return false; } catch {} } return true; })());
  ok('listFiles', t.listFiles(proj).length === 3);
} finally {
  try { require(R + 'db' + path.sep + 'index').closeDb(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}
process.exit(bad ? 1 : 0);
