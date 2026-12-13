'use strict';
// HTTP side of project bundles. Mounted under /api, after the admin-password check, so uploads are protected the same way.
const B = require('./index');
const workspace = require('../project/workspace');

function mount(app, express) {
  let activeUploads = 0;
  const uploadGate = (req, res, next) => {
    if (activeUploads >= 1) { req.resume?.(); return res.status(429).json({ error: 'Another ZIP import is in progress. Retry after it finishes.' }); }
    activeUploads++; let released = false;
    const release = () => { if (!released) { released = true; activeUploads = Math.max(0, activeUploads - 1); } };
    res.once?.('finish', release); res.once?.('close', release); req.once?.('aborted', release);
    next();
  };
  const guard = fn => async (req, res) => { try { await fn(req, res); } catch (e) { if (!res.headersSent) res.status(e.statusCode || 400).json({ error: e.message }); else res.destroy?.(e); } };
  const text = (res, body, type, name) => { res.setHeader('Content-Type', type + '; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="${name}"`); res.send(body); };

  // Raw ZIP bytes: larger than the JSON request limit, but still bounded at the HTTP boundary.
  app.post('/api/bundles', uploadGate, express.raw({ type: 'application/zip', limit: '26mb' }), guard((req, res) => {
    const projectId = String(req.query.project_id || '').trim();
    if (!projectId) throw new Error('Select a Project before uploading a ZIP.');
    // Resolve the selected active Project from the registry; never trust a client filesystem path.
    const project = workspace.resolveProject(projectId, { create: false });
    res.json(B.create(req.body, String(req.query.name || 'project.zip'), project));
  }));
  app.get('/api/bundles', guard((req, res) => res.json({ bundles: B.list() })));
  app.get('/api/bundles/:code', guard((req, res) => res.json({ ...B.summary(req.params.code), claude_prompt: B.claudePrompt(req.params.code) })));
  app.get('/api/bundles/:code/readme', guard((req, res) => text(res, B.readmeFor(req.params.code), 'text/markdown', `${req.params.code}-README-for-Gemini.md`)));
  app.get('/api/bundles/:code/findings', guard((req, res) => text(res, B.findingsMarkdown(req.params.code), 'text/markdown', `${req.params.code}-findings.md`)));
  app.delete('/api/bundles/:code', guard((req, res) => res.json(B.remove(req.params.code))));
}
module.exports = { mount };
