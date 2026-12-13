'use strict';
// Move files between the user's device and a project folder on the server: upload files/folders, list, download one file or the whole
// project as a .zip (built here with zlib; no extra dependency). All paths are project-relative and go through workspace.resolveSafe.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const workspace = require('./workspace');
const graphify = require('../graphify/index');
const { readZipDirectory, crc32: zipCrc32 } = require('../gemini/attachments');

const SKIP_DIRS = new Set(['.git', 'node_modules', '.agent', '__pycache__', '.venv', '.venv-graphify', '.DS_Store']);
const MAX_FILES = 20000, MAX_ZIP_BYTES = 300 * 1024 * 1024, MAX_UPLOAD_FILE = 6 * 1024 * 1024, MAX_UPLOAD_FILES = 500;
const MAX_PROJECT_ZIP_BYTES = 25 * 1024 * 1024, MAX_PROJECT_ZIP_FILES = 1000;
const MAX_PROJECT_ZIP_EXPANDED = 150 * 1024 * 1024, MAX_PROJECT_ZIP_FILE = 25 * 1024 * 1024;
const ZIP_SKIP_NAMES = new Set(['.env', '.env.local', '.env.production', '.env.development', '.ds_store']);
const ZIP_SKIP_DIRS = new Set([...SKIP_DIRS, 'dist', 'build', '.next', 'coverage']);
const RESERVED_WIN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function* walk(root, dir = root) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    if (SKIP_DIRS.has(e.name) || e.name.startsWith('.venv')) continue;
    const abs = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;                       // never follow links out of the project
    if (e.isDirectory()) yield* walk(root, abs);
    else if (e.isFile()) yield { abs, rel: path.relative(root, abs).split(path.sep).join('/') };
  }
}

function listFiles(project) {
  const root = path.resolve(project.path), out = [];
  for (const f of walk(root)) { out.push({ path: f.rel, size: fs.statSync(f.abs).size }); if (out.length >= 2000) break; }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = buf => zlib.crc32 ? zlib.crc32(buf) : (() => { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; })();

function zipProject(project) {
  const root = path.resolve(project.path);
  const parts = [], central = []; let offset = 0, total = 0, n = 0;
  const now = new Date(); const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const f of walk(root)) {
    if (++n > MAX_FILES) throw new Error(`Too many files to zip (limit ${MAX_FILES}).`);
    const data = fs.readFileSync(f.abs); total += data.length;
    if (total > MAX_ZIP_BYTES) throw new Error('Project is too large to download as one zip (limit 300 MB). Download single files instead.');
    const comp = zlib.deflateRawSync(data), useDeflate = comp.length < data.length, body = useDeflate ? comp : data;
    const name = Buffer.from(f.rel, 'utf8'), crc = crc32(data);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(useDeflate ? 8 : 0, 8);
    local.writeUInt16LE(dosTime, 10); local.writeUInt16LE(dosDate, 12); local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26);
    parts.push(local, name, body);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(useDeflate ? 8 : 0, 10);
    c.writeUInt16LE(dosTime, 12); c.writeUInt16LE(dosDate, 14); c.writeUInt32LE(crc, 16); c.writeUInt32LE(body.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(name.length, 28); c.writeUInt32LE(offset, 42);
    central.push(c, name);
    offset += local.length + name.length + body.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

function readOne(project, rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || path.isAbsolute(rel)) throw new Error('A project-relative file path is required');
  const abs = workspace.resolveSafe(project.path, rel);
  const parts = path.relative(path.resolve(project.path), abs).split(path.sep);
  if (parts.some(p => SKIP_DIRS.has(p))) throw new Error('That location is not available for download');
  const st = fs.lstatSync(abs);
  if (!st.isFile()) throw new Error('Not a file');
  return { abs, name: path.basename(abs), size: st.size };
}


/** Import a user's local project ZIP into the registered Project root.
 *  Extraction is bounded, path-safe, symlink-safe, CRC-checked and atomic per file.
 *  Secrets and generated/dependency folders are deliberately not imported.
 */
function importProjectZip(project, zip, { overwrite = false, name = 'project.zip' } = {}) {
  if (!Buffer.isBuffer(zip) || zip.length < 22) throw new Error('Choose a valid .zip project archive.');
  if (zip.length > MAX_PROJECT_ZIP_BYTES) throw new Error(`ZIP is too large (${(zip.length / 1048576).toFixed(1)} MB). Limit: ${MAX_PROJECT_ZIP_BYTES / 1048576} MB.`);
  const entries = readZipDirectory(zip, name, 2000);
  const root = path.resolve(project.path), saved = [], skipped = [];
  let expanded = 0;
  const skip = (entry, reason) => skipped.push({ path: entry.path, reason });
  for (const entry of entries) {
    const rel = String(entry.path || '').replace(/\\/g, '/');
    if (entry.directory || rel.endsWith('/')) continue;
    if (entry.symlink) { skip(entry, 'symbolic links are not imported'); continue; }
    if (!rel || rel.startsWith('/') || /^[a-zA-Z]:/.test(rel) || rel.split('/').some(x => !x || x === '.' || x === '..')) {
      skip(entry, 'unsafe archive path'); continue;
    }
    const parts = rel.split('/');
    if (parts.some(x => !x || x === '.' || x === '..' || /[<>:"|?*]/.test(x) || /[ .]$/.test(x) || RESERVED_WIN.test(x)) || /[\u0000-\u001f\u007f]/.test(rel)) {
      skip(entry, 'unsafe archive path'); continue;
    }
    if (parts.some(x => ZIP_SKIP_DIRS.has(x) || x.startsWith('.venv'))) { skip(entry, 'dependency, generated or internal folder'); continue; }
    const base = parts[parts.length - 1].toLowerCase();
    if (ZIP_SKIP_NAMES.has(base) || (base.startsWith('.env.') && !['.env.example', '.env.sample'].includes(base)) || /(^|\/)(id_rsa|id_ed25519|[^/]+\.(pem|key|p12|pfx))$/i.test(rel)) {
      skip(entry, 'possible secret or private key'); continue;
    }
    if (saved.length >= MAX_PROJECT_ZIP_FILES) { skip(entry, `file-count limit (${MAX_PROJECT_ZIP_FILES}) reached`); continue; }
    if (entry.usize > MAX_PROJECT_ZIP_FILE) { skip(entry, `file exceeds ${MAX_PROJECT_ZIP_FILE / 1048576} MB`); continue; }
    if (expanded + entry.usize > MAX_PROJECT_ZIP_EXPANDED) { skip(entry, 'expanded project size limit reached'); continue; }
    let data;
    try {
      const compressed = zip.subarray(entry.dataStart, entry.dataEnd);
      data = entry.method === 0 ? Buffer.from(compressed) : zlib.inflateRawSync(compressed, { maxOutputLength: MAX_PROJECT_ZIP_FILE });
    } catch (e) { skip(entry, `could not decompress: ${e.message}`); continue; }
    if (data.length !== entry.usize || zipCrc32(data) !== entry.crc) { skip(entry, 'ZIP integrity check failed'); continue; }
    let abs;
    try { abs = workspace.resolveSafe(root, rel); }
    catch (e) { skip(entry, e.message); continue; }
    let existingStat = null;
    try { existingStat = fs.lstatSync(abs); } catch {}
    if (existingStat) {
      if (!overwrite) { skip(entry, 'already exists (enable replace existing files to overwrite)'); continue; }
      if (existingStat.isSymbolicLink() || existingStat.isDirectory()) { skip(entry, 'cannot overwrite symlink or directory'); continue; }
    }
    try {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      const tmp = abs + '.import-' + process.pid + '-' + crypto.randomBytes(5).toString('hex') + '.tmp';
      try { fs.writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 }); fs.renameSync(tmp, abs); }
      finally { try { fs.rmSync(tmp, { force: true }); } catch {} }
      saved.push({ path: rel, size: data.length }); expanded += data.length;
    } catch (e) { skip(entry, `write failed: ${e.message}`); }
  }
  if (!saved.length && skipped.length) throw new Error(`No files were imported. First skipped item: ${skipped[0].path} — ${skipped[0].reason}`);
  if (saved.length) {
    const memory = require('../graphify/memory');
    for (const f of saved) { try { memory.markChanged(project, f.path, 'imported'); } catch {} }
    graphify.invalidateIndex(root);
  }
  return { saved, skipped, files: saved.length, bytes: saved.reduce((n, f) => n + f.size, 0), expandedBytes: expanded, graphify: saved.length ? 'index marked stale; refresh on next Graphify query' : 'unchanged' };
}

function upload(project, files, { overwrite = false } = {}) {
  if (!Array.isArray(files) || !files.length) throw new Error('files must be a non-empty array');
  if (files.length > MAX_UPLOAD_FILES) throw new Error(`At most ${MAX_UPLOAD_FILES} files per request`);
  const root = path.resolve(project.path), saved = [], skipped = [];
  let memory = null; try { memory = require('../graphify/memory'); } catch {}
  for (const f of files) {
    try {
      const rel = String(f && f.path || '').replace(/\\/g, '/').replace(/^\/+/, '');
      if (!rel || rel.includes('\0') || /^[a-zA-Z]:/.test(rel)) throw new Error('invalid path');
      if (rel.split('/').some(p => p === '..' || SKIP_DIRS.has(p))) throw new Error('location not allowed (.. / .git / .agent / node_modules)');
      if (typeof f.content_base64 !== 'string') throw new Error('content_base64 required');
      const data = Buffer.from(f.content_base64, 'base64');
      if (data.length > MAX_UPLOAD_FILE) throw new Error(`larger than ${MAX_UPLOAD_FILE / 1048576} MB`);
      const abs = workspace.resolveSafe(project.path, rel);
      let existingStat = null;
      try { existingStat = fs.lstatSync(abs); } catch {}
      if (existingStat) {
        if (!overwrite) { skipped.push({ path: rel, reason: 'already exists' }); continue; }
        if (existingStat.isSymbolicLink() || existingStat.isDirectory()) { skipped.push({ path: rel, reason: 'cannot overwrite symlink or directory' }); continue; }
      }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      const tmp = abs + '.upload-' + process.pid + '-' + crypto.randomBytes(5).toString('hex') + '.tmp';
      try { fs.writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 }); fs.renameSync(tmp, abs); }
      finally { try { fs.rmSync(tmp, { force: true }); } catch {} }
      if (memory) memory.markChanged(project, rel, 'updated');
      saved.push({ path: rel, size: data.length });
    } catch (e) { skipped.push({ path: f && f.path, reason: e.message }); }
  }
  if (saved.length) graphify.invalidateIndex(root);
  return { saved, skipped };
}

module.exports = { listFiles, zipProject, readOne, upload, importProjectZip, MAX_UPLOAD_FILE, MAX_PROJECT_ZIP_BYTES };
