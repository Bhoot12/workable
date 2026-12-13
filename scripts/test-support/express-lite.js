'use strict';
// Small test-only Express-compatible HTTP adapter. It runs the real Agent Hub route
// handlers over node:http; it is not imported by production code and is not a
// replacement for Express in the shipped application.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function mimeFor(filePath) {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function compileRoute(route) {
  if (route === '*') return { regex: /^.*$/, names: [] };
  const names = [];
  const escaped = route.split('/').map(part => {
    if (part === '*') return '.*';
    if (part.startsWith(':')) { names.push(part.slice(1)); return '([^/]+)'; }
    return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('/');
  return { regex: new RegExp('^' + escaped + '/?$'), names };
}
function matchesPrefix(prefix, pathname) { return prefix === '/' || pathname === prefix || pathname.startsWith(prefix.endsWith('/') ? prefix : prefix + '/'); }
function limitBytes(value) {
  if (typeof value === 'number') return value;
  const m = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i.exec(String(value || '100kb').trim());
  if (!m) return 100 * 1024;
  const n = Number(m[1]), u = (m[2] || 'b').toLowerCase();
  return Math.floor(n * ({ b: 1, kb: 1024, mb: 1048576, gb: 1073741824 }[u] || 1));
}
function contentType(req) { return String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase(); }
function matchesRawType(typeOption, ct, req) {
  if (!typeOption) return true;
  if (typeof typeOption === 'function') return !!typeOption(req);
  if (Array.isArray(typeOption)) return typeOption.some(t => matchesRawType(t, ct, req));
  const t = String(typeOption).split(';')[0].trim().toLowerCase();
  if (t === '*/*' || t === '*') return true;
  if (t.endsWith('/*')) return ct.startsWith(t.slice(0, -1));
  return ct === t;
}
function parser(kind, options = {}) {
  const limit = limitBytes(options.limit);
  return (req, res, next) => {
    if (req._body) return next();
    const ct = contentType(req);
    const accepted = kind === 'raw' ? matchesRawType(options.type, ct, req)
      : kind === 'json' ? (ct === 'application/json' || ct.endsWith('+json'))
      : kind === 'urlencoded' ? ct === 'application/x-www-form-urlencoded' : false;
    if (!accepted) return next();
    const chunks = []; let total = 0, finished = false;
    req.on('data', chunk => {
      if (finished) return;
      total += chunk.length;
      if (total > limit) {
        finished = true;
        res.statusCode = 413;
        res.json({ error: 'request entity too large' });
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('error', err => { if (!finished) { finished = true; next(err); } });
    req.on('end', () => {
      if (finished) return;
      finished = true;
      const body = Buffer.concat(chunks);
      try {
        if (kind === 'raw') req.body = body;
        else if (kind === 'json') req.body = body.length ? JSON.parse(body.toString('utf8')) : {};
        else req.body = Object.fromEntries(new URLSearchParams(body.toString('utf8')));
        req._body = true;
        next();
      } catch (e) { res.status(400).json({ error: 'invalid request body' }); }
    });
  };
}
function expressLite() {
  const layers = [];
  const app = function () {};
  app.use = (prefix, ...fns) => {
    if (typeof prefix === 'function') { fns = [prefix, ...fns]; prefix = '/'; }
    for (const fn of fns) layers.push({ kind: 'use', prefix, fn });
    return app;
  };
  for (const method of ['get', 'post', 'put', 'patch', 'delete', 'options']) {
    app[method] = (route, ...handlers) => {
      layers.push({ kind: 'route', method: method.toUpperCase(), route, ...compileRoute(route), handlers });
      return app;
    };
  }
  app.listen = (port, hostOrCallback, callback) => {
    const cb = typeof hostOrCallback === 'function' ? hostOrCallback : callback;
    const host = typeof hostOrCallback === 'string' ? hostOrCallback : undefined;
    const server = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      req.path = u.pathname;
      req.query = Object.fromEntries(u.searchParams.entries());
      req.params = {};
      req.get = name => req.headers[String(name).toLowerCase()];
      res.status = code => { res.statusCode = code; return res; };
      res.sendStatus = code => {
        res.statusCode = code;
        if (!res.writableEnded) res.end(http.STATUS_CODES[code] || String(code));
        return res;
      };
      res.set = (name, value) => { res.setHeader(name, value); return res; };
      res.json = obj => { if (res.writableEnded) return res; if (!res.hasHeader('Content-Type')) res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.end(JSON.stringify(obj)); return res; };
      res.send = body => { if (res.writableEnded) return res; if (Buffer.isBuffer(body)) res.end(body); else res.end(String(body ?? '')); return res; };
      res.sendFile = filePath => {
        if (res.writableEnded) return res;
        const abs = path.resolve(filePath);
        fs.readFile(abs, (err, data) => {
          if (res.writableEnded || res.destroyed) return;
          if (err) {
            if (!res.headersSent) res.status(err.code === 'ENOENT' ? 404 : 500).json({ error: err.message });
            else res.destroy(err);
            return;
          }
          if (!res.hasHeader('Content-Type')) res.setHeader('Content-Type', mimeFor(abs));
          res.end(data);
        });
        return res;
      };
      res.download = (file, name, done) => {
        res.setHeader('Content-Disposition', `attachment; filename="${String(name).replace(/["\r\n]/g, '')}"`);
        res.setHeader('Content-Type', 'application/octet-stream');
        const stream = fs.createReadStream(file);
        stream.on('error', err => { if (done) done(err); if (!res.headersSent) res.status(500).json({ error: 'download failed' }); else res.destroy(err); });
        stream.on('end', () => { if (done) done(); });
        stream.pipe(res); return res;
      };

      const sendError = err => { if (res.writableEnded) return; if (!res.headersSent) res.status(500).json({ error: err?.message || 'internal error' }); else res.destroy(err); };

      const steps = [];
      for (const layer of layers) {
        if (layer.kind === 'use') {
          if (matchesPrefix(layer.prefix, req.path)) {
            steps.push({ params: {}, fn: layer.fn });
          }
        } else if (layer.method === req.method) {
          const m = layer.regex.exec(req.path);
          if (m) {
            const params = Object.fromEntries(layer.names.map((name, i) => [name, decodeURIComponent(m[i + 1])]));
            for (const fn of layer.handlers) steps.push({ params, fn });
          }
        }
      }

      const dispatch = async i => {
        if (res.writableEnded || res.destroyed) return;
        if (i >= steps.length) { if (!res.writableEnded) res.status(404).json({ error: 'not found' }); return; }
        req.params = steps[i].params;
        const next = err => (err ? sendError(err) : dispatch(i + 1));
        try { await Promise.resolve(steps[i].fn(req, res, next)); }
        catch (err) { sendError(err); }
      };
      await dispatch(0);
    });
    return server.listen(port, host, cb);
  };
  return app;
}
expressLite.raw = options => parser('raw', options);
expressLite.json = options => parser('json', options);
expressLite.urlencoded = options => parser('urlencoded', options);
expressLite.static = dir => {
  const root = path.resolve(dir);
  return (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    let rel = req.path;
    try { rel = decodeURIComponent(rel); } catch { return next(); }
    rel = rel.replace(/^\/+/, '');
    if (!rel) rel = 'index.html';
    const target = path.resolve(root, rel);
    if (target !== root && !target.startsWith(root + path.sep)) return next();
    fs.stat(target, (err, st) => {
      if (err) return next();
      const file = st.isDirectory() ? path.join(target, 'index.html') : target;
      fs.stat(file, (err2, st2) => {
        if (err2 || !st2.isFile()) return next();
        res.sendFile(file);
      });
    });
  };
};
module.exports = expressLite;
