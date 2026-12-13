'use strict';
const { run } = require('../db/index');

const listeners = new Map(); // type -> Set<fn>
const sseClients = new Set();

function on(type, fn) {
  if (!listeners.has(type)) listeners.set(type, new Set());
  listeners.get(type).add(fn);
  return () => listeners.get(type)?.delete(fn);
}

function emit(type, payload = {}) {
  // Persist to events table (non-critical, ignore errors)
  try { run('INSERT INTO events(type,payload) VALUES(?,?)', type, JSON.stringify(payload)); } catch {}
  // Notify in-process listeners
  for (const fn of listeners.get(type) || []) { try { fn(payload); } catch {} }
  for (const fn of listeners.get('*') || []) { try { fn({ type, payload }); } catch {} }
  // Push to SSE clients
  const msg = `data: ${JSON.stringify({ type, payload, ts: Date.now() })}\n\n`;
  for (const res of sseClients) {
    try { res.write(msg); } catch { sseClients.delete(res); }
  }
}

function addSseClient(res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  sseClients.add(res);
  res.write('data: {"type":"connected"}\n\n');
  res.on('close', () => sseClients.delete(res));
}

module.exports = { on, emit, addSseClient };
