'use strict';
const { get } = require('../db/settings');

/** The public https address of this server, as Claude sees it. Never "localhost" on Render. */
function publicUrl() {
  const tunnel = get('tunnel_url');
  if (tunnel) return tunnel.replace(/\/$/, '');
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  if (process.env.RENDER_EXTERNAL_URL) return process.env.RENDER_EXTERNAL_URL.replace(/\/$/, ''); // set automatically by Render
  return `http://localhost:${get('mcp_port') || '3002'}`;
}

/** Same, but prefer what the browser actually used (handles custom domains behind a proxy). */
function publicUrlFromRequest(req) {
  const tunnel = get('tunnel_url');
  if (tunnel) return tunnel.replace(/\/$/, '');
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  const rawHost = req.headers['x-forwarded-host'] || req.headers.host;
  const host = rawHost ? String(rawHost).split(',')[0].trim() : '';
  if (!host) return publicUrl();
  const proto = String(req.headers['x-forwarded-proto'] || (req.socket?.encrypted ? 'https' : 'http')).split(',')[0].trim().toLowerCase() || 'http';
  return `${proto}://${host}`;
}

module.exports = { publicUrl, publicUrlFromRequest };
