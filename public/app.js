// Agent Hub Frontend - vanilla JS + React (loaded from CDN at runtime)
// This file bootstraps the CDN React load then mounts the app.
(function() {
  // Load React from CDN
  const scripts = [
    'https://cdnjs.cloudflare.com/ajax/libs/react/18.3.1/umd/react.production.min.js',
    'https://cdnjs.cloudflare.com/ajax/libs/react-dom/18.3.1/umd/react-dom.production.min.js',
  ];
  let loaded = 0;
  function onLoad() { if (++loaded === scripts.length) startApp(); }
  scripts.forEach(src => {
    const s = document.createElement('script');
    s.src = src; s.onload = onLoad; s.onerror = () => { document.getElementById('root').innerHTML = '<p style="padding:32px;font-family:system-ui;color:#111827">Could not load the page libraries (cdnjs.cloudflare.com). Check your internet connection and refresh.</p>'; };
    document.head.appendChild(s);
  });
})();

function startApp() {
const { createElement: h, useState, useEffect, useRef, useCallback, Fragment } = React;
const { createRoot } = ReactDOM;

// ── API ──────────────────────────────────────────────────────────────────────
const API = {
  async req(method, path, body) {
    const opts = { method, headers: { 'Content-Type': 'application/json' } };
    const key = localStorage.getItem('ah_key');
    if (key) opts.headers['X-Admin-Key'] = key;
    if (body) opts.body = JSON.stringify(body);
    let r;
    try { r = await fetch('/api' + path, opts); }
    catch { throw new Error('Cannot reach the server. If it just restarted, wait a few seconds and try again.'); }
    const json = await r.json().catch(() => ({ error: r.statusText }));
    if (r.status === 401) { window.dispatchEvent(new Event('ah-unauthorized')); throw new Error('Please sign in'); }
    if (r.status === 413) throw new Error('The attachments are too large for the server. Remove some files and try again.');
    if (!r.ok) throw new Error(json.error || r.statusText);
    return json;
  },
  get: (p) => API.req('GET', p),
  post: (p, b) => API.req('POST', p, b),
  del: (p) => API.req('DELETE', p),
};

// Download via fetch so the admin key header is sent (a plain link cannot carry it).
async function uploadProjectZip(projectId, file, overwrite) {
  const key = localStorage.getItem('ah_key');
  const url = `/api/projects/${projectId}/import-zip?overwrite=${overwrite ? 'true' : 'false'}&name=${encodeURIComponent(file.name)}`;
  let r;
  try { r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/zip', ...(key ? { 'X-Admin-Key': key } : {}) }, body: file }); }
  catch { throw new Error('Cannot reach the server. Check the connection and try again.'); }
  const json = await r.json().catch(() => ({ error: r.status === 413 ? 'ZIP exceeds the server upload limit.' : r.statusText }));
  if (r.status === 401) { window.dispatchEvent(new Event('ah-unauthorized')); throw new Error('Please sign in'); }
  if (!r.ok) throw new Error(json.error || r.statusText);
  return json;
}

async function downloadFrom(path, fallbackName) {
  const key = localStorage.getItem('ah_key');
  const r = await fetch('/api' + path, { headers: key ? { 'X-Admin-Key': key } : {} });
  if (r.status === 401) { window.dispatchEvent(new Event('ah-unauthorized')); throw new Error('Please sign in'); }
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
  const cd = r.headers.get('Content-Disposition') || '', m = /filename="?([^";]+)"?/.exec(cd);
  const url = URL.createObjectURL(await r.blob()), a = document.createElement('a');
  a.href = url; a.download = m ? m[1] : fallbackName; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 5000);
}
const b64 = file => new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1] || ''); fr.onerror = () => rej(new Error('Could not read ' + file.name)); fr.readAsDataURL(file); });
// Upload picked files in small batches (server body limit ~10 MB). Returns {saved, skipped}.
async function uploadFiles(projectId, fileList, overwrite) {
  const items = [...fileList].map(f => ({ f, path: f.webkitRelativePath ? f.webkitRelativePath.split('/').slice(1).join('/') || f.name : f.name }));
  const saved = [], skipped = []; let batch = [], size = 0;
  const flush = async () => { if (!batch.length) return; const r = await API.post(`/projects/${projectId}/upload`, { files: batch, overwrite }); saved.push(...r.saved); skipped.push(...r.skipped); batch = []; size = 0; };
  for (const it of items) {
    if (it.f.size > 6 * 1024 * 1024) { skipped.push({ path: it.path, reason: 'larger than 6 MB' }); continue; }
    if (size + it.f.size > 4 * 1024 * 1024 || batch.length >= 100) await flush();
    batch.push({ path: it.path, content_base64: await b64(it.f) }); size += it.f.size;
  }
  await flush(); return { saved, skipped };
}

// ── Event source ─────────────────────────────────────────────────────────────
const Bus = {
  es: null, handlers: new Set(), statusSubs: new Set(), connected: false,
  setConnected(v) {
    if (this.connected === v) return;
    this.connected = v;
    this.statusSubs.forEach(fn => { try { fn(v); } catch {} });
  },
  connect() {
    if (this.es) return;
    const key = localStorage.getItem('ah_key');
    this.es = new EventSource('/api/events' + (key ? '?key=' + encodeURIComponent(key) : ''));
    this.es.onopen = () => this.setConnected(true);
    this.es.onerror = () => this.setConnected(false);
    this.es.onmessage = e => {
      this.setConnected(true);
      let d; try { d = JSON.parse(e.data); } catch { return; }
      this.handlers.forEach(fn => { try { fn(d); } catch {} });
    };
  },
  reset() { if (this.es) { this.es.close(); this.es = null; } this.setConnected(false); },
};
function useEvents(handler) {
  const ref = useRef(handler); ref.current = handler; // always call the newest handler
  useEffect(() => {
    const fn = e => ref.current(e);
    Bus.handlers.add(fn); Bus.connect();
    return () => Bus.handlers.delete(fn);
  }, []);
}
function useSseConnected() {
  const [connected, setConnected] = useState(Bus.connected);
  useEffect(() => {
    Bus.statusSubs.add(setConnected);
    Bus.connect();
    return () => Bus.statusSubs.delete(setConnected);
  }, []);
  return connected;
}
function useDebouncedCallback(fn, delay = 250) {
  const fnRef = useRef(fn); fnRef.current = fn;
  const timerRef = useRef(null);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
  return useCallback((...args) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => { timerRef.current = null; fnRef.current(...args); }, delay);
  }, [delay]);
}

class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidCatch(error, info) {
    console.error('Panel error:', error, info);
  }
  render() {
    if (this.state.error) {
      return h('div', { style: { background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 8, padding: 20, color: '#991b1b' } },
        h('div', { style: { fontWeight: 600, marginBottom: 6 } }, 'Something went wrong displaying this view'),
        h('div', { style: { fontSize: 12, fontFamily: 'monospace', marginBottom: 12, overflowWrap: 'anywhere' } }, String(this.state.error?.message || this.state.error)),
        h(Btn, { small: true, onClick: () => this.setState({ error: null }) }, 'Try again'));
    }
    return this.props.children;
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────
const css = (...classes) => classes.filter(Boolean).join(' ');

// The database stores UTC like "2026-11-24 08:13:30". Without the Z, browsers treat it as local time and show the wrong hour.
function utc(s) {
  if (!s) return null;
  if (s instanceof Date) return s;
  return new Date(/Z|[+-]\d\d:?\d\d$/.test(s) ? s : String(s).replace(' ', 'T') + 'Z');
}
function ago(s) {
  const d = utc(s); if (!d || isNaN(d)) return '';
  const sec = Math.max(0, (Date.now() - d.getTime()) / 1000);
  if (sec < 60) return 'just now';
  if (sec < 3600) return Math.floor(sec / 60) + ' min ago';
  if (sec < 86400) return Math.floor(sec / 3600) + ' h ago';
  return d.toLocaleDateString();
}

// Small pop-up messages instead of browser toast() boxes
const Toasts = {
  items: [], subs: new Set(), n: 0,
  push(text, kind) {
    const t = { id: ++this.n, text, kind: kind || 'error' };
    this.items = [...this.items, t]; this.subs.forEach(f => f(this.items));
    setTimeout(() => this.dismiss(t.id), t.kind === 'error' ? 8000 : 4000);
  },
  dismiss(id) { this.items = this.items.filter(t => t.id !== id); this.subs.forEach(f => f(this.items)); },
};
const toast = (text, kind) => Toasts.push(String(text), kind);
function ToastHost() {
  const [items, setItems] = useState(Toasts.items);
  useEffect(() => { Toasts.subs.add(setItems); return () => Toasts.subs.delete(setItems); }, []);
  return h('div', { className: 'toasts', role: 'status', 'aria-live': 'polite' },
    items.map(t => h('div', { key: t.id, onClick: () => Toasts.dismiss(t.id), style: { background: t.kind === 'ok' ? '#f0fdf4' : '#fef2f2', border: '1px solid ' + (t.kind === 'ok' ? '#16a34a' : '#dc2626'), color: t.kind === 'ok' ? '#166534' : '#b91c1c', borderRadius: 8, padding: '9px 13px', fontSize: 13, lineHeight: 1.5, cursor: 'pointer', whiteSpace: 'pre-wrap', boxShadow: '0 4px 14px rgba(0,0,0,.12)' } }, t.text)));
}

function Badge({ color, children }) {
  const colors = { green: '#15803d', yellow: '#b45309', red: '#b91c1c', blue: '#4338ca', gray: '#475569', orange: '#c2410c' };
  const bgs = { green: '#f0fdf4', yellow: '#fffbeb', red: '#fef2f2', blue: '#eef2ff', gray: '#f1f5f9', orange: '#fff7ed' };
  const bds = { green: '#bbf7d0', yellow: '#fde68a', red: '#fecaca', blue: '#c7d2fe', gray: '#e2e8f0', orange: '#fed7aa' };
  return h('span', {
    style: { background: bgs[color] || bgs.gray, color: colors[color] || colors.gray, border: '1px solid ' + (bds[color] || bds.gray), borderRadius: 999, padding: '2px 9px', fontSize: 11, fontWeight: 600, whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', lineHeight: 1.4 }
  }, children);
}

function statusColor(s) {
  if (!s) return 'gray';
  if (['completed','available','connected'].includes(s)) return 'green';
  if (['working','in_progress','assigned'].includes(s)) return 'blue';
  if (['blocked','failed','error','usage_limit','possibly_stopped'].includes(s)) return 'red';
  if (['cooldown','waiting_worker','waiting_resume'].includes(s)) return 'yellow';
  return 'gray';
}

function Btn({ onClick, children, variant = 'default', small, disabled, style }) {
  const styles = {
    default: { background: '#ffffff', border: '1px solid #cbd5e1', color: '#0f172a', boxShadow: '0 1px 2px rgba(15,23,42,.04)' },
    primary: { background: '#4f46e5', border: '1px solid #4338ca', color: '#ffffff', boxShadow: '0 1px 3px rgba(79,70,229,.25)' },
    danger: { background: '#ffffff', border: '1px solid #fecaca', color: '#b91c1c' },
    ghost: { background: 'transparent', border: '1px solid transparent', color: '#475569' },
    success: { background: '#f0fdf4', border: '1px solid #bbf7d0', color: '#15803d' },
  };
  return h('button', {
    onClick, disabled,
    style: { ...styles[variant], borderRadius: 8, padding: small ? '4px 10px' : '7px 14px', fontSize: small ? 12 : 13, fontWeight: 500, cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.5 : 1, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 5, ...style }
  }, children);
}

function PanelHead({ title, subtitle, action }) {
  return h('div', { className: 'panel-head' },
    h('div', null,
      h('div', { className: 'panel-title' }, title),
      subtitle && h('div', { className: 'panel-sub' }, subtitle)),
    action);
}

function Card({ title, children, action, style }) {
  return h('div', { className: 'ah-card', style },
    (title || action) && h('div', { className: 'ah-card-head' },
      title && h('div', { className: 'ah-card-title' }, title),
      action
    ),
    h('div', { className: 'ah-card-body' }, children)
  );
}

function CopyBtn({ text, label = 'Copy' }) {
  const [copied, setCopied] = useState(false);
  return h(Btn, {
    small: true,
    variant: copied ? 'success' : 'default',
    onClick: async () => {
      await navigator.clipboard.writeText(text).catch(() => {
        const ta = document.createElement('textarea'); ta.value = text;
        document.body.appendChild(ta); ta.select(); document.execCommand('copy'); document.body.removeChild(ta);
      });
      setCopied(true); setTimeout(() => setCopied(false), 2000);
    }
  }, copied ? '✓ Copied' : label);
}

// ── Dashboard panel ───────────────────────────────────────────────────────────
function DashboardPanel({ data, onNavigate }) {
  if (!data) return h('div', { style: { color: '#64748b', padding: 32, textAlign: 'center' } }, 'Loading…');
  const { project, workers, tasks, recentEvents, setup } = data;
  const stat = (label, val, color = '#0f172a') =>
    h('div', { className: 'ah-stat' },
      h('div', { style: { fontSize: 24, fontWeight: 700, letterSpacing: '-0.02em', color } }, val ?? '—'),
      h('div', { style: { fontSize: 12, color: '#64748b', marginTop: 3, fontWeight: 500 } }, label)
    );
  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 18 } },
    h(PanelHead, { title: 'Overview', subtitle: 'Live workspace summary across Gemini, Claude workers, and tasks.' }),
    h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(150px,1fr))', gap: 12 } },
      stat('Workers Total', workers?.total, '#4f46e5'),
      stat('Available', workers?.available, '#15803d'),
      stat('Active Tasks', tasks?.active, '#2563eb'),
      stat('Completed', tasks?.completed, '#15803d'),
    ),
    setup && !(setup.gemini_keys > 0 && setup.claude_connected > 0 && setup.workers > 0) && h(Card, { title: 'Getting started' },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        ...[
          [setup.gemini_keys > 0, 'Add a Gemini API key', 'Gemini is the planner you chat with.', 'settings', 'Open Settings'],
          [setup.claude_connected > 0, 'Connect a Claude account', 'In Claude: Settings → Connectors → add the address from the MCP page.', 'mcp', 'Open MCP'],
          [setup.workers > 0, 'Add a worker for each Claude account', 'Workers are how tasks get handed from one account to the next.', 'workers', 'Open Workers'],
        ].map(([done, title, desc, page, label], i) => h('div', { key: i, style: { display: 'flex', alignItems: 'center', gap: 10 } },
          h('span', { style: { width: 22, height: 22, borderRadius: '50%', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, background: done ? '#f0fdf4' : '#f3f4f6', color: done ? '#166534' : '#6b7280', border: '1px solid ' + (done ? '#16a34a' : '#e5e7eb') } }, done ? '✓' : ''),
          h('div', { style: { flex: 1, minWidth: 0 } },
            h('div', { style: { fontSize: 13, fontWeight: 600, color: done ? '#6b7280' : '#111827', textDecoration: done ? 'line-through' : 'none' } }, title),
            h('div', { style: { fontSize: 12, color: '#6b7280' } }, desc)),
          !done && onNavigate && h(Btn, { small: true, onClick: () => onNavigate(page) }, label)
        ))
      )
    ),
    project && h(Card, { title: 'Active project' },
      h('div', { style: { fontSize: 13 } }, project.name),
      h('div', { style: { fontSize: 11, color: '#6b7280', marginTop: 4, fontFamily: 'monospace' } }, project.path)
    ),
    h(Card, { title: 'Recent activity' },
      h('div', { style: { maxHeight: 300, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 } },
        (recentEvents || []).slice(0, 25).map((e, i) =>
          h('div', { key: i, style: { display: 'flex', gap: 8, fontSize: 11, padding: '3px 0', borderBottom: '1px solid #f3f4f6' } },
            h('span', { style: { color: '#2563eb', fontFamily: 'monospace', flexShrink: 0 } }, e.type),
            h('span', { style: { color: '#6b7280', flexShrink: 0 } }, utc(e.created_at).toLocaleTimeString()),
            h('span', { style: { color: '#4b5563', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
              (() => { try { const p = JSON.parse(e.payload); return p.title || p.taskId || p.message || p.tool || ''; } catch { return ''; } })()
            )
          )
        ),
        !(recentEvents?.length) && h('div', { style: { color: '#6b7280', fontSize: 12 } }, 'No activity yet')
      )
    )
  );
}

// ── Live status popup ─────────────────────────────────────────────────────────
// A small info window: Gemini model + keys, Claude accounts, running tasks and the latest activity, refreshed while open.
function StatusPopup({ align = 'right', onNavigate, dashboard, offline }) {
  const [open, setOpen] = useState(false);
  const [s, setS] = useState(null);
  const [err, setErr] = useState('');
  const box = useRef();
  const load = useCallback(() => { API.get('/status').then(d => { setS(d); setErr(''); }).catch(e => setErr(e.message)); }, []);
  useEffect(() => {
    if (!open) return;
    if (!document.hidden) load();
    const t = setInterval(() => { if (!document.hidden) load(); }, 4000);
    const onVis = () => { if (!document.hidden) load(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', onVis); };
  }, [open, load]);
  useEffect(() => {
    if (!open) return;
    const onDown = e => { if (box.current && !box.current.contains(e.target)) setOpen(false); };
    const onKey = e => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown); document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  const g = s?.gemini, c = s?.claude, t = s?.tasks;
  // Overall light: red = chat cannot work, yellow = needs attention, green = fine
  const problems = [];
  if (g) {
    if (!g.keys) problems.push(['red', 'No Gemini key']);
    else if (!g.model) problems.push(['yellow', 'No model selected']);
    if (g.keys && g.keys_rejected === g.keys) problems.push(['red', 'All Gemini keys rejected']);
    else if (g.keys_out_of_quota && g.keys_out_of_quota === g.keys) problems.push(['red', 'Daily quota used up']);
    else if (g.keys_cooling) problems.push(['yellow', `${g.keys_cooling} key(s) cooling down`]);
  }
  if (c && c.workers.some(w => w.status === 'possibly_stopped')) problems.push(['yellow', 'A Claude account is not responding']);
  const level = (offline || err) ? 'red'
    : s ? (problems.some(p => p[0] === 'red') ? 'red' : problems.length ? 'yellow' : 'green')
    : (dashboard?.setup?.gemini_keys === 0 ? 'red' : (dashboard?.tasks?.stalled || 0) > 0 ? 'yellow' : 'green');
  const dot = { green: '#16a34a', yellow: '#b45309', red: '#dc2626' }[level];

  const ago = ts => { const sec = Math.max(0, Math.round((Date.now() - utc(ts).getTime()) / 1000)); return sec < 60 ? `${sec}s` : sec < 3600 ? `${Math.floor(sec / 60)}m` : sec < 86400 ? `${Math.floor(sec / 3600)}h` : `${Math.floor(sec / 86400)}d`; };
  const evText = e => { try { const p = JSON.parse(e.payload); return p.title || p.taskId || p.message || p.tool || ''; } catch { return ''; } };
  const sec = (title, ...kids) => h('div', { style: { padding: '10px 14px', borderBottom: '1px solid #e5e7eb' } },
    h('div', { style: { fontSize: 11, fontWeight: 700, color: '#6b7280', letterSpacing: 0.6, textTransform: 'uppercase', marginBottom: 6 } }, title), ...kids);
  const row = (label, val, color) => h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 10, fontSize: 12, padding: '1px 0' } },
    h('span', { style: { color: '#4b5563' } }, label), h('span', { style: { color: color || '#111827', textAlign: 'right', overflowWrap: 'anywhere' } }, val));
  const go = page => { setOpen(false); onNavigate && onNavigate(page); };
  const wColor = w => w.working ? '#2563eb' : w.status === 'possibly_stopped' || w.status === 'cooldown' ? '#b45309' : w.connected ? '#16a34a' : '#6b7280';

  return h('div', { ref: box, style: { position: 'relative', display: 'inline-block' } },
    h('button', { onClick: () => setOpen(o => !o), 'aria-expanded': open, 'aria-haspopup': 'dialog', title: 'What is going on right now',
      style: { background: open ? '#eef2ff' : '#ffffff', border: '1px solid ' + (open ? '#c7d2fe' : '#e2e8f0'), color: '#0f172a', borderRadius: 999, padding: '5px 12px', fontSize: 12, fontWeight: 500, display: 'flex', alignItems: 'center', gap: 7, boxShadow: '0 1px 2px rgba(15,23,42,.04)' } },
      h('span', { style: { color: dot, fontSize: 9, lineHeight: 1 }, 'aria-hidden': true }, '●'), 'Live status'),
    open && h('div', { role: 'dialog', 'aria-label': 'Live status',
      style: { position: 'absolute', top: 'calc(100% + 6px)', [align]: 0, width: 340, maxWidth: 'calc(100vw - 24px)', maxHeight: '75dvh', overflowY: 'auto', background: '#ffffff', border: '1px solid #e5e7eb', borderRadius: 10, boxShadow: '0 10px 30px rgba(17,24,39,.14)', zIndex: 40, textAlign: 'left' } },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '10px 14px', borderBottom: '1px solid #e5e7eb' } },
        h('span', { style: { color: dot } }, '●'),
        h('div', { style: { fontSize: 13, fontWeight: 600, flex: 1 } }, err ? 'Cannot reach the server' : problems.length ? problems[0][1] : 'All systems normal'),
        h('button', { onClick: () => setOpen(false), 'aria-label': 'Close', style: { background: 'transparent', color: '#6b7280', fontSize: 16, lineHeight: 1 } }, '✕')),
      !s && !err && h('div', { style: { padding: 16, fontSize: 12, color: '#6b7280' } }, 'Loading…'),
      err && h('div', { style: { padding: '10px 14px', fontSize: 12, color: '#b91c1c' } }, err),
      s && sec('Gemini',
        row('Model', g.model || 'none selected', g.model ? null : '#b45309'),
        g.last_model && row('Last answered by', g.last_model),
        row('API keys', g.keys ? `${g.keys - g.keys_rejected} usable of ${g.keys}` : 'none', g.keys ? null : '#dc2626'),
        g.keys_cooling > 0 && row('Cooling down', g.keys_cooling, '#b45309'),
        g.keys_out_of_quota > 0 && row('Out of daily quota', `${g.keys_out_of_quota} key(s)`, '#dc2626'),
        g.keys_rejected > 0 && row('Rejected by Google', g.keys_rejected, '#dc2626')),
      s && sec(`Claude accounts (${c.workers.length})`,
        c.workers.length === 0 && h('div', { style: { fontSize: 12, color: '#6b7280' } }, 'None connected yet'),
        ...c.workers.map((w, i) => h('div', { key: i, style: { display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, padding: '1px 0' } },
          h('span', { style: { color: wColor(w), fontSize: 10 } }, '●'),
          h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, w.name),
          h('span', { style: { color: '#6b7280' } }, w.status)))),
      s && sec(s.project ? `Tasks · ${s.project.name}` : 'Tasks',
        !t && h('div', { style: { fontSize: 12, color: '#6b7280' } }, 'No project yet (created with your first task)'),
        t && h('div', { style: { display: 'flex', gap: 10, fontSize: 12, flexWrap: 'wrap', marginBottom: t.running.length ? 6 : 0 } },
          h('span', { style: { color: '#1d4ed8' } }, `${t.active} active`), h('span', { style: { color: '#4b5563' } }, `${t.pending} waiting`),
          t.blocked > 0 && h('span', { style: { color: '#c2410c' } }, `${t.blocked} blocked`), h('span', { style: { color: '#16a34a' } }, `${t.completed} done`)),
        ...(t?.running || []).map(r => h('div', { key: r.id, style: { fontSize: 12, padding: '2px 0' } },
          h('div', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, r.title),
          h('div', { style: { color: '#6b7280', fontSize: 11 } }, `${r.status}${r.worker ? ' · ' + r.worker : ''} · ${r.progress || 0}%`)))),
      s && sec('Latest activity',
        s.events.length === 0 && h('div', { style: { fontSize: 12, color: '#6b7280' } }, 'No activity yet'),
        ...s.events.map((e, i) => h('div', { key: i, style: { display: 'flex', gap: 6, fontSize: 11, padding: '2px 0' } },
          h('span', { style: { color: '#2563eb', fontFamily: 'monospace', flexShrink: 0 } }, e.type),
          h('span', { style: { color: '#4b5563', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, evText(e)),
          h('span', { style: { color: '#6b7280', flexShrink: 0 } }, ago(e.created_at))))),
      s && h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '8px 14px', fontSize: 11, color: '#6b7280' } },
        h('span', { style: { flex: 1 } }, `Server up ${Math.floor(s.uptime / 3600)}h ${Math.floor(s.uptime % 3600 / 60)}m · refreshes every 4s`),
        onNavigate && h(Btn, { small: true, onClick: () => go('settings') }, 'Settings'))));
}

// ── Chat panel ────────────────────────────────────────────────────────────────
// One strip above the chat: which Gemini model is used, which Claude accounts are connected, which project is active.
function ChatHeader({ onNavigate, activeProject }) {
  const [m, setM] = useState(null);
  const [ws, setWs] = useState([]);
  const [err, setErr] = useState('');
  const loadWorkers = useCallback(() => {
    API.get('/workers').then(list => { setWs(list); setErr(''); }).catch(e => setErr(e.message));
  }, []);
  const debouncedLoadWorkers = useDebouncedCallback(loadWorkers, 250);
  const loadModels = useCallback(() => { API.get('/gemini/models').then(setM).catch(e => setErr(e.message)); }, []);
  useEffect(() => { loadWorkers(); loadModels(); }, [loadWorkers, loadModels]);
  useEvents(e => {
    if (e.type?.startsWith('worker:') || e.type?.startsWith('task:') || e.type?.startsWith('mcp:')) debouncedLoadWorkers();
  });
  async function pick(model) {
    try { await API.post('/settings', { gemini_model: model }); setErr(''); toast(`Gemini model set to ${model}`, 'ok'); }
    catch (e) { setErr(e.message); }
    loadModels();
  }
  const saved = m?.saved || '';
  // Suppress redundant "No Gemini API keys configured" in the toolbar when ChatPanel already shows the key banner.
  const rawProblem = err || m?.error || '';
  const problem = /No Gemini API keys/i.test(rawProblem) ? '' : rawProblem;
  return h('div', { style: { borderBottom: '1px solid #e2e8f0', padding: '9px 20px', fontSize: 12, background: '#ffffff' } },
    h('div', { style: { maxWidth: 1040, margin: '0 auto', width: '100%', display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' } },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 7 } },
        h('label', { htmlFor: 'chat-model', style: { color: '#64748b', fontWeight: 500 } }, 'Model'),
        h('select', { id: 'chat-model', value: saved, onChange: e => pick(e.target.value), style: { maxWidth: 230, minWidth: 0, padding: '4px 9px', fontSize: 12, borderRadius: 7 } },
          h('option', { value: '', disabled: true }, 'Select a model…'),
          ...((m?.models || []).concat(saved && !(m?.models || []).includes(saved) ? [saved] : [])).map(x => h('option', { key: x, value: x }, x)))),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
        h('span', { style: { color: '#64748b', fontWeight: 500 } }, 'Claude'),
        ws.length === 0 && h('button', { onClick: () => onNavigate('mcp'), style: { background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 999, padding: '2px 9px', color: '#92400e', fontSize: 11.5, fontWeight: 500 } }, 'None connected · Connect'),
        ws.map(w => h('button', { key: w.id, onClick: () => onNavigate('workers'), title: w.current_task ? 'Working on a task' : (w.connected ? 'Connected' : 'Not connected'),
          style: { background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 999, padding: '2px 9px', color: '#0f172a', fontSize: 11.5, fontWeight: 500, display: 'flex', gap: 5, alignItems: 'center' } },
          h('span', { style: { color: { green: '#16a34a', blue: '#4f46e5', red: '#dc2626', yellow: '#b45309', gray: '#64748b' }[statusColor(w.display_status)], fontSize: 9 } }, '●'), w.name, h('span', { style: { color: '#64748b' } }, w.display_status)))),
      h('span', { style: { marginLeft: 'auto', color: '#475569', background: '#f1f5f9', borderRadius: 999, padding: '3px 10px', fontSize: 11.5, fontWeight: 500 } }, activeProject ? `Project: ${activeProject.name}` : 'No active project'),
      problem && h('div', { style: { flexBasis: '100%', color: '#b91c1c', fontSize: 12 } }, problem)));
}

const SUGGESTIONS = ['What can you help me with?', 'Build a simple to-do list app', 'What is the status of my tasks?'];

// ── Chat attachments (limits mirror src/gemini/attachments.js; the server re-validates everything) ──
const ATT_EXTS = ['pdf', 'txt', 'md', 'csv', 'json', 'png', 'jpg', 'jpeg', 'webp', 'zip'];
const ATT_MAX_FILES = 5, ATT_MAX_BYTES = 4 * 1024 * 1024;
const attExt = name => { const i = String(name).lastIndexOf('.'); return i > 0 ? String(name).slice(i + 1).toLowerCase() : ''; };
const attSize = n => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;
const ATT_DEFAULT_TEXT = 'Please analyze the attached file(s).';
const attChipStyle = { display: 'flex', alignItems: 'center', gap: 6, background: '#ffffff', border: '1px solid #d1d5db', borderRadius: 6, padding: '3px 8px', fontSize: 12, color: '#111827', maxWidth: '100%' };

function ChatPanel({ onNavigate, activeProjectObj }) {
  const [messages, setMessages] = useState(null); // null = still loading
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState('');
  const [keyCount, setKeyCount] = useState(null);
  const [files, setFiles] = useState([]);          // selected attachments: { id, file, name, ext, size }
  const [attError, setAttError] = useState('');
  const bottomRef = useRef();
  const fileRef = useRef();
  const busyRef = useRef(false);                     // synchronous guard against double submission

  useEffect(() => {
    API.get('/chat/history')
      .then(hist => setMessages(hist.map(m => ({ role: m.role, text: m.text, attachments: m.meta?.attachments, tasks: m.meta?.tasks, model: m.meta?.model, error: m.meta?.error, continuation: m.meta?.continuation }))))
      .catch(e => { setMessages([]); toast(e.message); });
    API.get('/settings').then(s => setKeyCount(s.gemini_key_count)).catch(() => {});
  }, []);
  useEffect(() => { bottomRef.current?.scrollIntoView({ block: 'end' }); }, [messages, loading]);
  useEvents(e => {
    if (e.type === 'supervisor:thinking') setStatus(e.payload?.message || '');
    if (e.type === 'task:created') setStatus(`Task created: ${e.payload?.title}`);
  });

  function addFiles(list) {
    const next = [...files], errs = [];
    let total = next.reduce((n, f) => n + f.size, 0);
    for (const file of Array.from(list)) {
      const ext = attExt(file.name);
      if (!ATT_EXTS.includes(ext)) { errs.push(`"${file.name}" is not supported. Use ${ATT_EXTS.join(', ').toUpperCase()}.`); continue; }
      if (file.size === 0) { errs.push(`"${file.name}" is empty.`); continue; }
      if (file.size > ATT_MAX_BYTES) { errs.push(`"${file.name}" is ${attSize(file.size)}; the limit is ${attSize(ATT_MAX_BYTES)} per file.`); continue; }
      if (next.length >= ATT_MAX_FILES) { errs.push(`"${file.name}" was not added: at most ${ATT_MAX_FILES} files per message.`); continue; }
      if (total + file.size > ATT_MAX_BYTES) { errs.push(`"${file.name}" was not added: ${attSize(ATT_MAX_BYTES)} total per message.`); continue; }
      total += file.size;
      next.push({ id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, file, name: file.name, ext, size: file.size });
    }
    setFiles(next); setAttError(errs.join(' '));
  }

  async function send(text) {
    if (messages === null) return;
    const fromInput = text === undefined;           // suggestion buttons send plain text only
    const raw = (fromInput ? input : text).trim();
    const sending = fromInput ? files : [];
    if ((!raw && !sending.length) || loading || busyRef.current) return;
    busyRef.current = true; setLoading(true); setAttError('');
    setStatus(sending.length ? `Sending ${sending.length} file${sending.length > 1 ? 's' : ''} to Gemini…` : 'Thinking…');
    let attachments;
    try {
      attachments = await Promise.all(sending.map(async f => ({ name: f.name, mimeType: f.file.type || '', data: await b64(f.file) })));
    } catch (e) { // e.g. the file was moved or deleted after being selected: nothing was sent, keep everything
      setAttError(e.message); setLoading(false); setStatus(''); busyRef.current = false; return;
    }
    const failed = () => { if (fromInput) setInput(cur => cur || raw); }; // keep the draft (and files) for retry
    if (fromInput) setInput('');
    setMessages(m => [...(m || []), { role: 'user', text: raw || ATT_DEFAULT_TEXT, attachments: sending.map(f => ({ name: f.name, size: f.size })) }]);
    try {
      const r = await API.post('/chat', { message: raw, ...(attachments.length ? { attachments } : {}) });
      setMessages(m => [...m, { role: 'assistant', text: r.reply, tasks: r.tasks, model: r.model, error: r.error, continuation: r.continuation }]);
      if (r.error) failed(); else if (sending.length) setFiles([]);
    } catch (e) {
      setMessages(m => [...m, { role: 'assistant', text: `Something went wrong: ${e.message}`, error: true }]);
      failed();
    } finally { setLoading(false); setStatus(''); busyRef.current = false; }
  }
  async function clear() {
    if (!confirm('Clear the whole conversation with Gemini?')) return;
    try { await API.del('/chat/history'); setMessages([]); } catch (e) { toast(e.message); }
  }

  const empty = messages && messages.length === 0;
  return h('div', { style: { display: 'flex', flexDirection: 'column', height: '100%' } },
    keyCount === 0 && h('div', { style: { background: '#fffbeb', borderBottom: '1px solid #fde68a', color: '#92400e', padding: '9px 20px', fontSize: 12.5 } },
      h('div', { style: { maxWidth: 1040, margin: '0 auto', width: '100%', display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' } },
        h('span', { style: { flex: 1, fontWeight: 500 } }, 'Add a Gemini API key in Settings to start chatting.'),
        h(Btn, { small: true, variant: 'primary', onClick: () => onNavigate('settings') }, 'Add a key'))),
    h(ChatHeader, { onNavigate, activeProject: activeProjectObj }),
    h('div', { style: { flex: 1, overflowY: 'auto', padding: '20px 16px' } },
      h('div', { style: { maxWidth: 1040, margin: '0 auto', width: '100%', minHeight: '100%', display: 'flex', flexDirection: 'column', gap: 14 } },
        messages === null && h('div', { style: { color: '#64748b', fontSize: 13, margin: 'auto' } }, 'Loading conversation…'),
        empty && h('div', { style: { margin: 'auto', maxWidth: 480, width: '100%', textAlign: 'center', display: 'flex', flexDirection: 'column', gap: 16, padding: '24px 12px' } },
          h('div', { style: { width: 44, height: 44, margin: '0 auto', borderRadius: 12, background: 'linear-gradient(135deg, #4f46e5 0%, #2563eb 100%)', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 20, fontWeight: 700, boxShadow: '0 6px 18px rgba(79,70,229,.22)' } }, '✦'),
          h('div', null,
            h('div', { style: { fontSize: 21, fontWeight: 700, letterSpacing: '-0.02em', color: '#0f172a' } }, 'Talk to Gemini'),
            h('div', { style: { fontSize: 13.5, color: '#475569', lineHeight: 1.6, marginTop: 6 } }, 'Describe what you want built or ask about your project. Gemini turns coding requests into tasks for your Claude workers.')),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 } },
            SUGGESTIONS.map(q => h('button', { key: q, className: 'ah-sugg', onClick: () => send(q), disabled: messages === null || loading || keyCount === 0 },
              h('span', null, q), h('span', { style: { color: '#94a3b8', fontSize: 14 } }, '→'))))),
        (messages || []).map((m, i) => h('div', { key: i, style: { display: 'flex', flexDirection: 'column', alignItems: m.role === 'user' ? 'flex-end' : 'flex-start' } },
          h('div', { style: { maxWidth: '82%', padding: '11px 15px', borderRadius: m.role === 'user' ? '14px 14px 4px 14px' : '14px 14px 14px 4px', fontSize: 13.5, lineHeight: 1.6, background: m.role === 'user' ? '#4f46e5' : (m.error ? '#fef2f2' : '#ffffff'), border: m.role === 'user' ? 'none' : ('1px solid ' + (m.error ? '#fecaca' : '#e2e8f0')), color: m.error ? '#b91c1c' : (m.role === 'user' ? '#ffffff' : '#0f172a'), boxShadow: m.role === 'user' ? '0 2px 8px rgba(79,70,229,.18)' : '0 1px 2px rgba(15,23,42,.04)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, m.text),
          m.role === 'user' && m.attachments?.length > 0 && h('div', { style: { display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 4, marginTop: 4, maxWidth: '85%' } },
            m.attachments.map((a, j) => h('span', { key: j, style: { ...attChipStyle, fontSize: 11, color: '#475569' }, title: 'Only the file name is kept; Gemini saw the contents with this message only.' },
              h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 220 } }, a.name), h('span', { style: { color: '#64748b' } }, attSize(a.size))))),
          m.role === 'assistant' && m.model && h('div', { style: { fontSize: 10.5, color: '#64748b', marginTop: 4, paddingLeft: 4 } }, `answered by ${m.model}`),
          m.tasks?.length > 0 && h('div', { style: { marginTop: 6, display: 'flex', flexDirection: 'column', gap: 4, maxWidth: '85%' } },
            m.tasks.map((t, j) => h('button', { key: j, onClick: () => onNavigate('tasks'), title: 'Open Tasks', style: { textAlign: 'left', background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: 8, padding: '7px 11px', fontSize: 12, color: '#334155', boxShadow: '0 1px 2px rgba(15,23,42,.04)' } },
              h('span', { style: { color: '#4f46e5', fontWeight: 600, marginRight: 6 } }, 'Task'), t.title))),
          m.continuation?.prompt && h('div', { style: { marginTop: 8, width: 'min(85%, 760px)', background: '#ffffff', border: '1px solid #cbd5e1', borderRadius: 12, padding: 14, boxShadow: '0 1px 3px rgba(15,23,42,.05)' } },
            h('div', { style: { color: '#0f172a', fontSize: 12.5, fontWeight: 700, marginBottom: 5 } }, `Continuation prompt for ${m.continuation.worker?.name || 'the next Claude account'}`),
            h('div', { style: { color: '#475569', fontSize: 12, lineHeight: 1.5, marginBottom: 10 } }, 'Paste this into the other Claude account. It will load the saved task context and inspect the shared project files before continuing.'),
            h(CopyBtn, { text: m.continuation.prompt, label: 'Copy continuation prompt' }),
            h('details', { style: { marginTop: 8 } },
              h('summary', { style: { cursor: 'pointer', color: '#475569', fontSize: 11.5 } }, 'Preview prompt'),
              h('pre', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 220, overflowY: 'auto', fontSize: 11, color: '#334155', background: '#f8fafc', border: '1px solid #e2e8f0', padding: 10, borderRadius: 8, marginTop: 6 } }, m.continuation.prompt)
            ))
        )),
        loading && h('div', { style: { color: '#4f46e5', fontSize: 12.5, fontWeight: 500, padding: '4px 0' } }, `${status || 'Working…'}`),
        h('div', { ref: bottomRef }))),
    h('div', { style: { padding: '10px 16px 16px', background: 'linear-gradient(to top, #f8fafc 75%, rgba(248,250,252,0))' } },
      h('div', { style: { maxWidth: 1040, margin: '0 auto', width: '100%', display: 'flex', flexDirection: 'column', gap: 8 } },
        files.length > 0 && h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, opacity: loading ? 0.6 : 1 }, 'aria-label': 'Selected attachments' },
          files.map(f => h('span', { key: f.id, style: attChipStyle },
            h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 220 }, title: f.name }, f.name),
            h('span', { style: { color: '#64748b', whiteSpace: 'nowrap' } }, `${f.ext.toUpperCase()} · ${attSize(f.size)}`),
            h('button', { type: 'button', 'aria-label': `Remove ${f.name}`, title: 'Remove', disabled: loading, onClick: () => { setFiles(fs => fs.filter(x => x.id !== f.id)); setAttError(''); },
              style: { background: 'transparent', border: 'none', color: '#64748b', cursor: loading ? 'not-allowed' : 'pointer', fontSize: 14, lineHeight: 1, padding: '0 2px' } }, '×'))),
          h('span', { style: { fontSize: 11, color: '#64748b', alignSelf: 'center' } }, 'Sent with this message only')),
        attError && h('div', { role: 'alert', style: { color: '#b91c1c', fontSize: 12 } }, attError),
        h('div', { className: 'ah-composer' },
          h('input', { ref: fileRef, type: 'file', multiple: true, hidden: true, accept: ATT_EXTS.map(e => '.' + e).join(','),
            onChange: e => { addFiles(e.target.files); e.target.value = ''; } }),
          h('button', { type: 'button', onClick: () => fileRef.current?.click(), disabled: loading || files.length >= ATT_MAX_FILES, 'aria-label': 'Attach files', title: `Attach files (PDF, TXT, MD, CSV, JSON, PNG, JPG, WEBP, ZIP; max ${ATT_MAX_FILES}, ${attSize(ATT_MAX_BYTES)} each)`,
            style: { background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 9, width: 38, height: 38, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#475569', cursor: (loading || files.length >= ATT_MAX_FILES) ? 'not-allowed' : 'pointer', opacity: (loading || files.length >= ATT_MAX_FILES) ? 0.5 : 1, flexShrink: 0 } },
            h('svg', { width: 17, height: 17, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
              h('path', { d: 'M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48' }))),
          h('textarea', {
            value: input, onChange: e => setInput(e.target.value), rows: 2, 'aria-label': 'Message to Gemini',
            placeholder: 'Message Gemini…  (Enter to send, Shift+Enter for a new line)',
            onKeyDown: e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } },
            style: { flex: 1, resize: 'none', fontSize: 13.5, minHeight: 38, maxHeight: 140 },
          }),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5 } },
            h(Btn, { variant: 'primary', onClick: () => send(), disabled: messages === null || loading || (!input.trim() && !files.length), style: { height: 38, padding: '0 16px' } }, loading ? (files.length ? 'Sending…' : '…') : 'Send'),
            messages?.length > 0 && h(Btn, { small: true, variant: 'ghost', onClick: clear }, 'Clear'))))));
}

// ── Workers panel ─────────────────────────────────────────────────────────────
function WorkersPanel() {
  const [workerList, setWorkerList] = useState([]);
  const [tasks, setTasks] = useState([]);
  const [newName, setNewName] = useState('');
  const [selectedTasks, setSelectedTasks] = useState({});
  const [promptText, setPromptText] = useState({ initial: '', resume: '' });
  const [continuations, setContinuations] = useState({});
  const [showPrompt, setShowPrompt] = useState(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    const [ws, ts] = await Promise.all([API.get('/workers'), API.get('/tasks')]);
    setWorkerList(ws); setTasks(ts);

    // A stalled worker keeps the old task id for display. Agent Hub chooses another
    // available account and prepares a continuation prompt automatically.
    const stopped = ws.filter(w => w.status === 'possibly_stopped' && w.current_task);
    const continuationResults = await Promise.all(stopped.map(async w => {
      try { return [w.id, await API.get(`/tasks/${w.current_task}/continuation`)]; }
      catch (e) { return [w.id, { available: false, reason: e.message }]; }
    }));
    setContinuations(Object.fromEntries(continuationResults));
  }, []);
  const debouncedLoad = useDebouncedCallback(() => { load().catch(() => {}); }, 250);
  useEffect(() => { load().catch(e => toast(e.message)); }, [load]);
  useEvents(e => {
    if (e.type?.startsWith('worker:') || e.type?.startsWith('task:')) debouncedLoad();
  });

  async function addWorker() {
    if (!newName.trim()) return;
    setLoading(true);
    try { await API.post('/workers', { name: newName.trim() }); setNewName(''); await load(); }
    catch (e) { toast(e.message); } finally { setLoading(false); }
  }

  async function setStatus(id, status) {
    try {
      const cooldownMinutes = status === 'cooldown' ? (parseInt(window.prompt('How many minutes should this account rest? (default 60)') || '60', 10) || 60) : undefined;
      await API.post(`/workers/${id}/status`, { status, cooldownMinutes });
      await load();
    } catch (e) { toast(e.message); }
  }

  async function loadPrompts(workerId, taskId) {
    if (!taskId) { toast('Select a task first'); return; }
    try {
      const p = await API.get(`/workers/${workerId}/prompts?taskId=${taskId}`);
      setPromptText(p); setShowPrompt(workerId);
    } catch (e) { toast(e.message); }
  }

  const statusOptions = ['available','cooldown','disconnected','usage_limit'];

  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 18 } },
    h(PanelHead, { title: 'Workers', subtitle: 'Manage Claude accounts, inspect active tasks, and copy handoff prompts.' }),
    h(Card, { title: 'Add Worker' },
      h('div', { style: { display: 'flex', gap: 8 } },
        h('input', { value: newName, onChange: e => setNewName(e.target.value), placeholder: 'Worker name (e.g. Claude-1)', style: { flex: 1, minWidth: 0 }, onKeyDown: e => e.key === 'Enter' && addWorker() }),
        h(Btn, { variant: 'primary', onClick: addWorker, disabled: loading }, '+ Add')
      )
    ),
    workerList.length === 0 && h('div', { style: { color: '#6b7280', textAlign: 'center', padding: 32 } }, 'No workers yet. Add a worker for each Claude account.'),
    ...workerList.map(w => {
      const continuation = continuations[w.id];
      const currentTask = tasks.find(t => t.id === w.current_task);
      const selectedTask = selectedTasks[w.id] || '';
      return h(Card, { key: w.id, title: null, style: {} },
        h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' } },
          h('div', { style: { flex: 1, minWidth: 200 } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6, flexWrap: 'wrap' } },
              h('span', { style: { fontWeight: 600 } }, w.name),
              h(Badge, { color: w.status === 'possibly_stopped' ? 'red' : statusColor(w.display_status || w.status) }, w.status === 'possibly_stopped' ? 'not responding' : (w.display_status || w.status || 'unknown')),
              w.connected && h(Badge, { color: 'green' }, 'MCP connected'),
            ),
            w.current_task && h('div', { style: { fontSize: 12, color: '#4b5563', marginBottom: 4 } },
              'Task: ', currentTask?.title || w.current_task.slice(0, 20) + '…'
            ),
            w.status === 'possibly_stopped' && h('div', { style: { background: '#fffbeb', border: '1px solid #fcd34d', color: '#92400e', borderRadius: 7, padding: 10, marginTop: 10, fontSize: 12, lineHeight: 1.55 } },
              h('div', { style: { fontWeight: 700, marginBottom: 3 } }, 'Claude may have stopped responding'),
              `Agent Hub has received no MCP commands from this account for about ${Math.max(1, Math.round((Number(continuation?.timeoutMs) || 180000) / 60000))} minutes. The task was released so another account can continue. This is a timeout warning, not proof that Claude has crashed.`
            ),
            w.cooldown_until && utc(w.cooldown_until) > new Date() && h('div', { style: { fontSize: 11, color: '#b45309' } },
              `⏳ Cooldown until ${utc(w.cooldown_until).toLocaleTimeString()}`
            ),
            w.last_seen && h('div', { style: { fontSize: 11, color: '#6b7280' } }, `Last MCP activity: ${ago(w.last_seen)}${w.last_tool ? ` · ${w.last_tool}` : ''}`),
            w.stalled_at && h('div', { style: { fontSize: 11, color: '#b91c1c' } }, `Flagged as possibly stopped: ${ago(w.stalled_at)}`),
          ),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
            h('select', {
              value: '', onChange: e => { if (e.target.value) setStatus(w.id, e.target.value); },
              style: { fontSize: 12, padding: '4px 8px' }
            }, h('option', { value: '' }, 'Set status…'), ...statusOptions.map(s => h('option', { key: s, value: s }, s))),
            h('div', { style: { display: 'flex', gap: 4 } },
              h('select', { value: selectedTask, onChange: e => { const val = e.target.value; setSelectedTasks(s => ({ ...s, [w.id]: val })); }, style: { fontSize: 11, padding: '3px 6px', flex: 1, minWidth: 0 } },
                h('option', { value: '' }, 'Select task…'),
                ...tasks.filter(t => !['completed','cancelled'].includes(t.status)).map(t => h('option', { key: t.id, value: t.id }, t.title.slice(0, 30)))
              ),
              h(Btn, { small: true, onClick: () => loadPrompts(w.id, selectedTask) }, 'Prompts'),
            ),
            h(Btn, { small: true, variant: 'danger', onClick: async () => { if (confirm('Remove worker?')) { try { await API.del(`/workers/${w.id}`); await load(); } catch (e) { toast(e.message); } } } }, 'Remove')
          )
        ),
        w.status === 'possibly_stopped' && h('div', { style: { marginTop: 12, borderTop: '1px solid #e5e7eb', paddingTop: 12 } },
          continuation?.available
            ? h('div', null,
                h('div', { style: { fontSize: 13, fontWeight: 700, color: '#111827', marginBottom: 5 } }, `Continue with ${continuation.worker.name}`),
                h('div', { style: { fontSize: 12, color: '#4b5563', marginBottom: 8, lineHeight: 1.5 } }, 'Open that Claude account, make sure its Agent Hub MCP connection is enabled, and paste this prompt. It will load the saved handoff, checkpoints and actual shared project files before continuing.'),
                h(CopyBtn, { text: continuation.prompt, label: `Copy continuation prompt for ${continuation.worker.name}` }),
                h('div', { style: { background: '#f3f4f6', border: '1px solid #e5e7eb', borderRadius: 6, padding: 10, fontSize: 11, fontFamily: 'monospace', whiteSpace: 'pre-wrap', maxHeight: 220, overflowY: 'auto', color: '#4b5563', marginTop: 8 } }, continuation.prompt)
              )
            : h('div', { style: { color: '#b45309', fontSize: 12, lineHeight: 1.5 } }, continuation?.reason || 'Preparing a continuation prompt… Add or mark another Claude worker as Available to continue this task.')
        ),
        showPrompt === w.id && h('div', { style: { marginTop: 12, borderTop: '1px solid #e5e7eb', paddingTop: 12 } },
          h('div', { style: { display: 'flex', gap: 8, marginBottom: 8, flexWrap: 'wrap' } },
            h('span', { style: { fontSize: 12, color: '#4b5563', alignSelf: 'center' } }, 'Prompts for this task:'),
            h(CopyBtn, { text: promptText.initial, label: 'Copy first prompt' }),
            h(CopyBtn, { text: promptText.resume, label: 'Copy resume prompt' }),
            h(Btn, { small: true, variant: 'ghost', onClick: () => setShowPrompt(null) }, '✕')
          ),
          h('div', { style: { background: '#f3f4f6', border: '1px solid #e5e7eb', borderRadius: 6, padding: 10, fontSize: 11, fontFamily: 'monospace', whiteSpace: 'pre-wrap', maxHeight: 200, overflowY: 'auto', color: '#4b5563' } }, promptText.initial),
          h('div', { style: { marginTop: 8, fontSize: 12, color: '#6b7280', fontWeight: 600 } }, 'Resume prompt (for the next account):'),
          h('div', { style: { background: '#f3f4f6', border: '1px solid #e5e7eb', borderRadius: 6, padding: 10, fontSize: 11, fontFamily: 'monospace', whiteSpace: 'pre-wrap', maxHeight: 200, overflowY: 'auto', color: '#4b5563', marginTop: 4 } }, promptText.resume),
        )
      );
    })
  );
}

// ── Tasks panel ───────────────────────────────────────────────────────────────
function TasksPanel({ activeProject }) {
  const [taskList, setTaskList] = useState([]);
  const [workers, setWorkers] = useState([]);
  const [expanded, setExpanded] = useState(null);
  const [checkpoints, setCheckpoints] = useState({});
  const [handoff, setHandoff] = useState({});
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({ title: '', description: '', objective: '', acceptance: '', priority: 5 });

  const load = useCallback(async () => {
    const [ts, ws] = await Promise.all([API.get('/tasks'), API.get('/workers')]);
    setTaskList(ts); setWorkers(ws);
  }, []);
  const debouncedLoad = useDebouncedCallback(() => { load().catch(e => toast(e.message)); }, 250);
  useEffect(() => { load().catch(e => toast(e.message)); }, [activeProject, load]);
  useEvents(e => { if (e.type?.startsWith('task:') || e.type?.startsWith('checkpoint:')) debouncedLoad(); });

  async function expand(taskId) {
    if (expanded === taskId) { setExpanded(null); return; }
    setExpanded(taskId);
    try {
      const [cp, hf] = await Promise.all([API.get(`/tasks/${taskId}/checkpoints`), API.get(`/tasks/${taskId}/handoff`)]);
      setCheckpoints(c => ({ ...c, [taskId]: cp }));
      setHandoff(h => ({ ...h, [taskId]: hf }));
    } catch (e) { toast(e.message); }
  }

  async function createTask() {
    if (!activeProject) { toast('Create a workspace first on the Projects page.'); return; }
    if (!form.title || !form.description) { toast('Title and description required'); return; }
    try {
      await API.post('/tasks', { ...form, projectId: activeProject });
      setCreating(false); setForm({ title: '', description: '', objective: '', acceptance: '', priority: 5 });
      await load();
    } catch (e) { toast(e.message); }
  }

  async function assign(taskId, workerId) {
    try {
      await API.post(`/tasks/${taskId}/assign`, { workerId });
      await load();
    } catch (e) { toast(e.message); }
  }

  async function verify(taskId) {
    try {
      const r = await API.post(`/tasks/${taskId}/verify`, {});
      toast(r.passed ? `✓ Verified: ${r.notes}` : `✗ Not verified: ${r.notes}`, r.passed ? 'ok' : 'error');
      await load();
    } catch (e) { toast(e.message); }
  }

  const statusColors = { created:'gray', ready:'gray', assigned:'blue', in_progress:'blue', checkpointed:'blue', waiting_worker:'yellow', waiting_resume:'yellow', blocked:'red', verification:'yellow', completed:'green', failed:'red', cancelled:'gray' };

  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } },
    h(PanelHead, { title: 'Tasks', subtitle: 'Track task progress, handoffs, and checkpoints.',
      action: h('div', { style: { display: 'flex', gap: 8 } },
        h(Btn, { variant: 'primary', onClick: () => setCreating(!creating) }, creating ? 'Cancel' : '+ New Task'),
        h(Btn, { onClick: () => load().catch(e => toast(e.message)) }, '↺ Refresh')) }),
    creating && h(Card, { title: 'Create Task' },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        ...[['title','Title *'],['description','Description *'],['objective','Objective'],['acceptance','Acceptance Criteria']].map(([k,p]) =>
          h(k === 'description' || k === 'acceptance' ? 'textarea' : 'input', {
            key: k, placeholder: p, value: form[k],
            onChange: e => setForm(f => ({ ...f, [k]: e.target.value })),
            style: { width: '100%', ...(k === 'description' || k === 'acceptance' ? { height: 72, resize: 'vertical' } : {}) }
          })
        ),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          h('label', { style: { fontSize: 12, color: '#4b5563' } }, 'Priority:'),
          h('input', { type: 'number', min: 1, max: 10, value: form.priority, onChange: e => setForm(f => ({ ...f, priority: +e.target.value })), style: { width: 60 } })
        ),
        h(Btn, { variant: 'primary', onClick: createTask }, 'Create Task')
      )
    ),
    taskList.length === 0 && !creating && h('div', { style: { color: '#6b7280', textAlign: 'center', padding: 32 } }, 'No tasks yet. Chat with Gemini or create one manually.'),
    ...taskList.map(t => h('div', { key: t.id, style: { background: '#ffffff', border: '1px solid #e5e7eb', borderRadius: 10, overflow: 'hidden' } },
      h('div', {
        role: 'button', tabIndex: 0, 'aria-expanded': expanded === t.id,
        style: { padding: '12px 16px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
        onClick: () => expand(t.id),
        onKeyDown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); expand(t.id); } },
      },
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 4, flexWrap: 'wrap' } },
            h('span', { style: { fontWeight: 600, fontSize: 14, overflowWrap: 'anywhere' } }, t.title),
            h(Badge, { color: statusColors[t.status] || 'gray' }, t.status),
            t.priority <= 2 && h(Badge, { color: 'red' }, 'P' + t.priority),
          ),
          h('div', { style: { display: 'flex', gap: 16, fontSize: 11, color: '#6b7280', flexWrap: 'wrap' } },
            h('span', null, `Progress: ${t.progress}%`),
            t.worker_id && h('span', null, `Worker: ${workers.find(w => w.id === t.worker_id)?.name || t.worker_id.slice(0, 8)}`),
            h('span', null, 'Updated ' + ago(t.updated_at)),
          )
        ),
        h('span', { style: { color: '#6b7280', flexShrink: 0 } }, expanded === t.id ? 'Hide' : 'Details')
      ),
      t.progress > 0 && h('div', { style: { height: 2, background: '#f3f4f6' } },
        h('div', { style: { height: '100%', width: t.progress + '%', background: '#2563eb', transition: 'width 0.3s' } })
      ),
      expanded === t.id && h('div', { style: { padding: '0 16px 16px', borderTop: '1px solid #e5e7eb' } },
        h('div', { style: { paddingTop: 12, display: 'flex', flexDirection: 'column', gap: 10 } },
          h('div', { style: { fontSize: 13, color: '#4b5563' } }, t.description),
          t.objective && h('div', { style: { fontSize: 12 } }, h('span', { style: { color: '#2563eb' } }, 'Goal: '), t.objective),
          t.acceptance && h('div', { style: { fontSize: 12 } }, h('span', { style: { color: '#16a34a' } }, '✓ Done when: '), t.acceptance),
          t.blocked_reason && h('div', { style: { background: '#fef2f2', border: '1px solid #dc262633', borderRadius: 6, padding: 8, fontSize: 12, color: '#b91c1c' } }, 'Blocked: ', t.blocked_reason),
          h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
            !['completed','cancelled'].includes(t.status) && h('select', {
              onChange: e => { if (e.target.value) assign(t.id, e.target.value); },
              style: { fontSize: 12, padding: '4px 8px' }, value: ''
            }, h('option', { value: '' }, 'Assign to…'), ...workers.filter(w => ['available','connected'].includes(w.display_status || w.status)).map(w => h('option', { key: w.id, value: w.id }, w.name))),
            t.status === 'verification' && h(Btn, { small: true, variant: 'success', onClick: () => verify(t.id) }, 'Verify'),
            t.status !== 'cancelled' && t.status !== 'completed' && h(Btn, { small: true, onClick: () => API.post(`/tasks/${t.id}/status`, { status: 'cancelled' }).then(load).catch(e => toast(e.message)) }, 'Cancel'),
            h(Btn, { small: true, variant: 'danger', onClick: () => { if (confirm(`Delete task "${t.title}"?`)) API.del(`/tasks/${t.id}`).then(load).catch(e => toast(e.message)); } }, 'Delete'),
          ),
          handoff[t.id] && Object.keys(handoff[t.id]).length > 0 && h('div', { style: { background: '#f3f4f6', borderRadius: 6, padding: 10, fontSize: 12 } },
            h('div', { style: { fontWeight: 600, marginBottom: 6, color: '#2563eb' } }, 'Handoff'),
            h('div', null, handoff[t.id].summary),
            handoff[t.id].pending_steps?.length > 0 && h('div', { style: { marginTop: 6 } },
              h('div', { style: { color: '#b45309', fontSize: 11, marginBottom: 2 } }, 'Pending:'),
              ...handoff[t.id].pending_steps.map((s, i) => h('div', { key: i, style: { color: '#4b5563', paddingLeft: 8 } }, '• ' + s))
            )
          ),
          checkpoints[t.id]?.length > 0 && h('div', null,
            h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 6, color: '#6b7280' } }, `Checkpoints (${checkpoints[t.id].length})`),
            ...checkpoints[t.id].slice(0, 3).map((cp, i) => h('div', { key: i, style: { background: '#f3f4f6', borderRadius: 4, padding: '6px 8px', fontSize: 11, color: '#6b7280', marginBottom: 4 } },
              h('span', { style: { color: '#4b5563', marginRight: 6 } }, cp.label),
              utc(cp.created_at).toLocaleString()
            ))
          )
        )
      )
    ))
  );
}

// ── MCP panel ─────────────────────────────────────────────────────────────────
function McpPanel() {
  const [status, setStatus] = useState(null);
  const load = useCallback(async () => {
    try { const s = await API.get('/mcp/status'); setStatus(s); }
    catch (e) { toast(e.message); }
  }, []);
  useEvents(e => { if (e.type === 'mcp:token_issued') load(); });
  useEffect(() => { load(); }, [load]);

  if (!status) return h('div', { style: { padding: 32, color: '#6b7280', textAlign: 'center' } }, 'Loading…');

  const mcpUrl = status.url || status.tunnel_url || `http://localhost:${status.port}`;
  const isLocal = /^https?:\/\/(localhost|127\.)/.test(mcpUrl);

  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 18 } },
    h(PanelHead, { title: 'Connect Claude', subtitle: 'Link one or more Claude accounts to your shared Agent Hub MCP server.' }),

    h(Card, { title: 'MCP Server', action: h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } }, h(Badge, { color: 'green' }, 'Running'), isLocal && h(Badge, { color: 'gray' }, `Port ${status.port}`), h(Badge, { color: 'blue' }, 'OAuth')) },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
        h('div', null,
          h('div', { style: { fontSize: 12, fontWeight: 500, color: '#475569', marginBottom: 6 } },
            'MCP Endpoint URL (Claude.ai → Settings → Integrations → Add custom connector):'
          ),
          h('div', { className: 'ah-codebox', style: { color: '#4338ca' } },
            h('span', { style: { overflowWrap: 'anywhere' } }, mcpUrl + '/mcp'),
            h(CopyBtn, { text: mcpUrl + '/mcp' })
          )
        ),

        status.token && h('div', null,
          h('div', { style: { fontSize: 12, fontWeight: 500, color: '#475569', marginBottom: 6 } }, 'Approval PIN (enter on the Approve page when connecting Claude):'),
          h('div', { className: 'ah-codebox', style: { color: '#15803d', wordBreak: 'break-all' } },
            h('span', null, status.token),
            h(CopyBtn, { text: status.token })
          )
        ),

        h('div', { style: { fontSize: 12.5, color: '#64748b', overflowWrap: 'anywhere' } }, `${status.tools} tools available · ${status.active_tokens ?? 0} Claude account${(status.active_tokens ?? 0) === 1 ? '' : 's'} connected`)
      )
    ),

    h(Card, { title: 'Step-by-step: Connect each Claude account' },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        ...[
          ...(isLocal ? [
            ['1', 'Run the tunnel', `cloudflared tunnel --url http://localhost:${status.port}  (keep this running)`],
            ['2', 'Set Tunnel URL', 'Paste your fixed HTTPS URL in Settings → Advanced → Public address, then save.'],
          ] : []),
          ['3', 'Add connector in Claude.ai', 'Settings → Integrations → Add custom connector → paste the MCP Endpoint URL above'],
          ['4', 'Click Connect → Approve', 'Claude opens the Approve page automatically. Enter the Approval PIN above and click Approve.'],
          ['5', 'Repeat for each account', 'Each Claude account connects separately and gets its own saved token.'],
          ['6', 'Create workers & run tasks', 'Add a worker per account in Workers, describe work in Chat, and hand off seamlessly when an account hits its limit.'],
        ].map(([n, title, desc], idx) =>
          h('div', { key: n, style: { display: 'flex', gap: 12, alignItems: 'flex-start' } },
            h('div', { style: { width: 24, height: 24, background: '#eef2ff', border: '1px solid #c7d2fe', borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 11, fontWeight: 700, color: '#4338ca', flexShrink: 0 } }, idx + 1),
            h('div', null,
              h('div', { style: { fontSize: 13, fontWeight: 600, color: '#0f172a' } }, title),
              h('div', { style: { fontSize: 12, color: '#64748b', marginTop: 2, lineHeight: 1.5 } }, desc)
            )
          )
        )
      )
    )
  );
}

// ── Settings panel ────────────────────────────────────────────────────────────
function SettingsPanel({ auth, onLogout }) {
  const [cfg, setCfg] = useState(null);
  const [form, setForm] = useState({});
  const [newKey, setNewKey] = useState('');
  const [saved, setSaved] = useState(false);
  const [token, setToken] = useState('');
  const [models, setModels] = useState(null);
  const [modelErr, setModelErr] = useState('');
  const [testing, setTesting] = useState(null);

  async function loadModels() {
    try { setModels(await API.get('/gemini/models')); setModelErr(''); }
    catch (e) { setModels(null); setModelErr(e.message); }
  }
  async function load() {
    try {
      const [s, t] = await Promise.all([API.get('/settings'), API.get('/settings/token')]);
      setCfg(s); setForm({ gemini_model: s.gemini_model, tunnel_url: s.tunnel_url, mcp_port: s.mcp_port, api_port: s.api_port, worker_stall_timeout_ms: s.worker_stall_timeout_ms || '180000', graphify_enabled: s.graphify_enabled !== 'false' ? 'true' : 'false' });
      setToken(t.token);
      if (s.gemini_key_count > 0) loadModels(); else { setModels(null); setModelErr(''); }
    } catch (e) { toast(e.message); }
  }
  useEffect(() => { load(); }, []);

  async function save() {
    try { await API.post('/settings', form); setSaved(true); setTimeout(() => setSaved(false), 2000); loadModels(); }
    catch (e) { toast(e.message); }
  }
  async function addKey() {
    const key = newKey.trim();
    if (!key) return;
    try {
      try { const r = await API.post('/gemini/test', { key }); toast(`Key works. ${r.count} models available.`, 'ok'); }
      catch (e) { if (!confirm(`This key did not pass the test:\n${e.message}\n\nAdd it anyway?`)) return; }
      await API.post('/settings', { add_gemini_key: key });
      setNewKey(''); await load();
    } catch (e) { toast(e.message); }
  }
  async function testKey(i) {
    setTesting(i);
    try { const r = await API.post('/gemini/test', { index: i }); toast(`Key ${i + 1} works. ${r.count} models available.`, 'ok'); }
    catch (e) { toast(`Key ${i + 1} failed: ${e.message}`); }
    finally { setTesting(null); }
  }
  async function removeKey(i) {
    if (!confirm('Remove this key?')) return;
    try { await API.post('/settings', { remove_gemini_key_index: i }); await load(); } catch (e) { toast(e.message); }
  }

  if (!cfg) return h('div', { style: { padding: 32, color: '#6b7280', textAlign: 'center' } }, 'Loading…');
  const savedGone = models && form.gemini_model && !models.models.includes(form.gemini_model);
  const isLocalHost = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(location.hostname);

  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 18 } },
    h(PanelHead, { title: 'Settings', subtitle: 'Configure Gemini API keys, security, code graph indexing, and server options.' }),
    !auth.required && (isLocalHost
      ? h('div', { style: { background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 10, padding: '11px 16px', fontSize: 12.5, color: '#475569' } },
          'Running locally without ADMIN_PASSWORD. Set ADMIN_PASSWORD in your environment before exposing this app publicly.')
      : h('div', { style: { background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 12, padding: '14px 18px', fontSize: 13, lineHeight: 1.6, color: '#b91c1c' } },
          h('div', { style: { fontWeight: 700, marginBottom: 4 } }, 'Protect this public page with a password'),
          'There is no password yet, so anyone with the link could view your Approval PIN or change settings. Add ADMIN_PASSWORD in Render → Environment → Save.')),
    auth.required && h(Card, { title: 'Password protection' },
      h('div', { style: { display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' } },
        h(Badge, { color: 'green' }, 'On'), h('span', { style: { fontSize: 13, color: '#4b5563', flex: 1 } }, 'This page asks for your admin password.'),
        h(Btn, { small: true, onClick: onLogout }, 'Sign out'))),
    h(Card, { title: 'Gemini API keys' },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        h('div', { style: { fontSize: 12, color: '#6b7280' } }, cfg.gemini_key_count ? `${cfg.gemini_key_count} key(s). If one hits its limit, the next is used automatically.` : 'No keys yet. Get a free key at aistudio.google.com/apikey and paste it below.'),
        (cfg.gemini_keys || []).map((k, i) => h('div', { key: i, style: { display: 'flex', gap: 8, alignItems: 'center' } },
          h('span', { style: { fontFamily: 'monospace', fontSize: 12, flex: 1, color: '#4b5563' } }, k),
          h(Btn, { small: true, onClick: () => testKey(i), disabled: testing === i }, testing === i ? 'Testing…' : 'Test'),
          h(Btn, { small: true, variant: 'danger', onClick: () => removeKey(i), 'aria-label': `Remove key ${i + 1}` }, '✕'))),
        h('div', { style: { display: 'flex', gap: 8 } },
          h('input', { type: 'password', value: newKey, onChange: e => setNewKey(e.target.value), placeholder: 'Paste a Gemini API key (starts with AIza…)', 'aria-label': 'New Gemini API key', style: { flex: 1, minWidth: 0 }, onKeyDown: e => e.key === 'Enter' && addKey() }),
          h(Btn, { variant: 'primary', onClick: addKey }, 'Add key')),
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('label', { htmlFor: 'model', style: { fontSize: 12, color: '#4b5563', flexShrink: 0 } }, 'Model:'),
          h('select', { id: 'model', value: form.gemini_model && form.gemini_model !== 'auto' ? form.gemini_model : '', onChange: e => setForm(f => ({ ...f, gemini_model: e.target.value })), style: { flex: 1, minWidth: 180 } },
            h('option', { value: '', disabled: true }, 'Select a model…'),
            ...(models?.models || []).map(m => h('option', { key: m, value: m }, m))),
          h(Btn, { small: true, onClick: loadModels, disabled: !cfg.gemini_key_count }, 'Refresh list')),
        h('div', { style: { fontSize: 12, color: '#6b7280' } }, form.gemini_model && form.gemini_model !== 'auto' ? `Using only: ${form.gemini_model}. If it fails you will see an error; no other model is substituted.` : 'No model selected yet. Pick one and click Save.'),
        savedGone && h('div', { style: { fontSize: 12, color: '#b91c1c' } }, `“${form.gemini_model}” is not offered for your keys, so chat will fail until you pick another model and save.`),
        (modelErr || models?.error) && h('div', { style: { fontSize: 12, color: '#b91c1c' } }, `Model list problem: ${modelErr || models.error}`))),
    h(Card, { title: 'Approval PIN' },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
        h('div', { style: { fontSize: 12.5, color: '#64748b' } }, 'Enter this on the approval page when connecting a Claude account:'),
        h('div', { className: 'ah-codebox', style: { color: '#15803d', wordBreak: 'break-all' } },
          h('span', null, token || '(not set)'), h(CopyBtn, { text: token })))),
    h(Card, { title: 'Code Graph (Graphify)' },
      h('label', { htmlFor: 'graphify_enabled', style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: '#111827', cursor: 'pointer' } },
        h('input', {
          id: 'graphify_enabled', type: 'checkbox',
          checked: form.graphify_enabled !== 'false',
          onChange: e => setForm(f => ({ ...f, graphify_enabled: e.target.checked ? 'true' : 'false' })),
        }),
        'Enable Graphify code graph indexing and queries (graphify_enabled)')),
    h(Card, { title: 'Advanced' },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        h('div', null,
          h('label', { htmlFor: 'tunnel', style: { fontSize: 12, color: '#6b7280', display: 'block', marginBottom: 4 } }, 'Public address override. Leave empty on Render: it is detected automatically.'),
          h('input', { id: 'tunnel', value: form.tunnel_url || '', onChange: e => setForm(f => ({ ...f, tunnel_url: e.target.value })), placeholder: 'https://…', style: { width: '100%' } })),
        h('div', null,
          h('label', { htmlFor: 'worker_stall_timeout_ms', style: { fontSize: 12, color: '#6b7280', display: 'block', marginBottom: 4 } }, 'Claude inactivity warning (minutes without MCP commands)'),
          h('input', { id: 'worker_stall_timeout_ms', type: 'number', min: 1, max: 120, step: 1,
            value: Math.max(1, Math.round((Number(form.worker_stall_timeout_ms) || 180000) / 60000)),
            onChange: e => setForm(f => ({ ...f, worker_stall_timeout_ms: String(Math.max(1, Number(e.target.value) || 3) * 60000) })),
            style: { width: '100%' } }),
          h('div', { style: { fontSize: 11, color: '#6b7280', marginTop: 4, lineHeight: 1.5 } }, 'Default: 3 minutes. This is an inactivity heuristic, not proof that Claude has crashed.')),
        h('details', null,
          h('summary', { style: { cursor: 'pointer', fontSize: 12, color: '#4b5563', fontWeight: 500 } }, 'Local ports (localhost only)'),
          h('div', { className: 'twocol', style: { marginTop: 8 } },
            ...['mcp_port', 'api_port'].map(k => h('div', { key: k },
              h('label', { htmlFor: k, style: { fontSize: 12, color: '#6b7280', display: 'block', marginBottom: 4 } }, k === 'mcp_port' ? 'MCP port' : 'API port'),
              h('input', { id: k, value: form[k] || '', onChange: e => setForm(f => ({ ...f, [k]: e.target.value })), style: { width: '100%' } }))))))),
    h('div', null, h(Btn, { variant: saved ? 'success' : 'primary', onClick: save }, saved ? '✓ Saved' : 'Save settings')));
}

// ── Graphify panel ────────────────────────────────────────────────────────────
function GraphifyPanel({ activeProject }) {
  const [info, setInfo] = useState(null);
  const [loading, setLoading] = useState(false);
  const [indexing, setIndexing] = useState(false);
  const [indexingMsg, setIndexingMsg] = useState('');

  const load = useCallback(async () => {
    if (!activeProject) return;
    try {
      const r = await API.get(`/projects/${activeProject}/graphify`);
      setInfo(r);
      if (r && r.indexingForMs > 0) {
        setIndexing(true);
      } else {
        setIndexing(false);
        setIndexingMsg('');
      }
    } catch (e) { toast(e.message); }
  }, [activeProject]);
  const debouncedLoad = useDebouncedCallback(load, 250);
  useEffect(() => { setInfo(null); setIndexing(false); setIndexingMsg(''); load(); }, [activeProject, load]);
  useEvents(e => {
    if (!activeProject) return;
    const p = e.payload || e;
    if (e.type === 'graphify:indexing' && (!p.projectId || p.projectId === activeProject)) {
      setIndexing(true);
    }
    if (e.type === 'graphify:indexed' && (!p.projectId || p.projectId === activeProject)) {
      setIndexing(false); setIndexingMsg('');
      debouncedLoad();
    }
  });
  useEffect(() => {
    if (!indexing || !activeProject) return;
    const t = setInterval(() => { if (!document.hidden) load(); }, 2500);
    const onVis = () => { if (!document.hidden) load(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', onVis); };
  }, [indexing, activeProject, load]);

  async function reindex() {
    setLoading(true);
    try {
      const r = await API.post(`/projects/${activeProject}/graphify`, {});
      if (r && r.status === 'indexing' && r.indexed === false) {
        setIndexing(true);
        setIndexingMsg(r.message || 'Indexing in background…');
      }
      await load();
    }
    catch (e) { toast(e.message); } finally { setLoading(false); }
  }

  if (!activeProject) return h('div', { style: { padding: 32, color: '#6b7280', textAlign: 'center' } }, 'Select a project first');

  const stat = (label, v) => h('div', { style: { minWidth: 90 } }, h('div', { style: { fontSize: 20, fontWeight: 600 } }, v ?? '–'), h('div', { style: { fontSize: 11, color: '#6b7280' } }, label));
  const when = t => t ? new Date(t).toLocaleString() : 'never';
  const isBgIndexing = indexing || (info?.indexingForMs > 0);
  const btn = h(Btn, { small: true, variant: 'primary', onClick: reindex, disabled: loading || isBgIndexing || info?.enabled === false }, (loading || isBgIndexing) ? '⟳ Indexing…' : '↺ Refresh');
  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 18 } },
    h(PanelHead, { title: 'Code map', subtitle: 'Inspect Graphify-8 symbol and dependency graph health for the active project.' }),
    h(Card, { title: 'Code Graph · Graphify-8', action: btn },
      isBgIndexing && h('div', { style: { background: '#eff6ff', border: '1px solid #bfdbfe', color: '#1d4ed8', borderRadius: 6, padding: '8px 12px', fontSize: 12, marginBottom: 10 } },
        indexingMsg || `Indexing in background…${info?.indexingForMs ? ` (${Math.max(1, Math.round(info.indexingForMs / 1000))}s)` : ''}`),
      info?.enabled === false
        ? h('div', { style: { padding: 24, color: '#6b7280', textAlign: 'center' } }, 'Graphify is disabled in Settings (graphify_enabled). Nothing is indexed or queried; existing graph data is kept.')
        : info?.indexed
          ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              h('div', { style: { display: 'flex', gap: 24, flexWrap: 'wrap' } },
                stat('nodes', info.stats?.nodes), stat('edges', info.stats?.edges), stat('communities', info.stats?.communities),
                stat('extracted edges %', info.stats?.extractedPct), stat('inferred edges %', info.stats?.inferredPct)),
              h('div', { style: { fontSize: 12, color: info.dirty ? '#b45309' : '#16a34a' } }, info.dirty ? '● Files changed since last index - refreshed automatically on next graph use' : '✓ Graph up to date'),
              h('div', { style: { fontSize: 11, color: '#6b7280' } }, `Last indexed: ${when(info.lastIndexedAt || info.graphUpdatedAt)} · Storage: ${info.storage}`),
              info.available === false && h('div', { style: { fontSize: 12, color: '#b91c1c' } }, `Graph engine unavailable: ${info.error}`),
              info.lastError && h('div', { style: { fontSize: 12, color: '#b91c1c' } }, `Last index error: ${info.lastError}`),
              h('pre', { style: { fontFamily: 'monospace', fontSize: 11, color: '#4b5563', whiteSpace: 'pre-wrap', background: '#f3f4f6', borderRadius: 6, padding: 10, maxHeight: 300, overflowY: 'auto', marginTop: 8 } }, info.statsText || ''))
          : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, alignItems: 'center', padding: 24, color: '#6b7280' } },
              h('div', null, isBgIndexing ? 'Indexing in background…' : 'Not indexed yet (indexes lazily on first query, or build now)'),
              info?.lastError && h('div', { style: { fontSize: 12, color: '#b91c1c' } }, info.lastError),
              h(Btn, { variant: 'primary', onClick: reindex, disabled: loading || isBgIndexing }, (loading || isBgIndexing) ? '⟳ Indexing…' : 'Build Index'))
    )
  );
}

// ── Projects panel ────────────────────────────────────────────────────────────
function ProjectsPanel({ onActivate, activeProject }) {
  const [projects, setProjects] = useState(null);
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const [adv, setAdv] = useState(false);
  const [busy, setBusy] = useState(false);

  async function load() { try { setProjects(await API.get('/projects')); } catch (e) { setProjects([]); toast(e.message); } }
  useEffect(() => { load(); }, []);

  async function create() {
    if (!name.trim()) { toast('Give the project a name.'); return; }
    setBusy(true);
    try {
      const p = await API.post('/projects', { name: name.trim(), path: adv ? path.trim() : undefined });
      await API.post(`/projects/${p.id}/activate`, {});
      setName(''); setPath(''); toast(`“${p.name}” is ready and selected.`, 'ok');
      onActivate(p.id); await load();
    } catch (e) { toast(e.message); } finally { setBusy(false); }
  }
  async function activate(id) {
    try { await API.post(`/projects/${id}/activate`, {}); onActivate(id); await load(); } catch (e) { toast(e.message); }
  }
  const [files, setFiles] = useState({});          // projectId -> file list (when expanded)
  const [fileFilter, setFileFilter] = useState({});
  const [fileLimit, setFileLimit] = useState({});
  const [overwrite, setOverwrite] = useState(false);
  async function pick(p, folder) {
    const inp = document.createElement('input'); inp.type = 'file'; inp.multiple = true; if (folder) inp.webkitdirectory = true;
    inp.onchange = async () => {
      if (!inp.files.length) return;
      setBusy(true);
      try {
        const r = await uploadFiles(p.id, inp.files, overwrite);
        toast(`Uploaded ${r.saved.length} file(s)` + (r.skipped.length ? `, skipped ${r.skipped.length} (${r.skipped.slice(0, 2).map(x => x.path + ': ' + x.reason).join('; ')})` : ''), r.saved.length ? 'ok' : undefined);
        if (files[p.id]) showFiles(p, true);
      } catch (e) { toast(e.message); } finally { setBusy(false); }
    };
    inp.click();
  }
  async function importZip(p) {
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.zip,application/zip';
    inp.onchange = async () => {
      const file = inp.files && inp.files[0]; if (!file) return;
      if (file.size > 25 * 1024 * 1024) return toast('ZIP is larger than 25 MB. Please upload a smaller archive.');
      setBusy(true);
      try {
        const r = await uploadProjectZip(p.id, file, overwrite);
        toast(`Imported ${r.files} file(s) (${(r.bytes / 1048576).toFixed(2)} MB)` + (r.skipped.length ? `; skipped ${r.skipped.length}. First: ${r.skipped[0].path} — ${r.skipped[0].reason}` : ''), r.files ? 'ok' : undefined);
        if (files[p.id]) showFiles(p, true);
      } catch (e) { toast(e.message); } finally { setBusy(false); }
    };
    inp.click();
  }
  async function showFiles(p, force) {
    if (files[p.id] && !force) { setFiles(f => ({ ...f, [p.id]: null })); return; }
    try {
      const list = (await API.get(`/projects/${p.id}/files`)).files;
      setFiles(f => ({ ...f, [p.id]: list }));
      setFileLimit(l => ({ ...l, [p.id]: 200 }));
    } catch (e) { toast(e.message); }
  }
  const dl = (path, name) => downloadFrom(path, name).catch(e => toast(e.message));
  async function remove(p) {
    if (!confirm(`Remove “${p.name}” from Agent Hub? The files stay on the server.`)) return;
    try {
      await API.del(`/projects/${p.id}`);
      if (p.id === activeProject && onActivate) onActivate(null);
      await load();
    } catch (e) { toast(e.message); }
  }

  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 16 } },
    h(PanelHead, { title: 'Projects', subtitle: 'Create or select shared server-side project folders for Gemini and Claude.' }),
    h(Card, { title: 'New project' },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        h('div', { style: { fontSize: 12, color: '#4b5563', lineHeight: 1.6 } }, 'Agent Hub creates a shared folder for each Project. Upload an entire local folder or a ZIP of your partially completed project; authorized Claude accounts and Gemini can then work from the same server-side files through Project context and MCP.'),
        h('input', { placeholder: 'Project name, e.g. My Website', 'aria-label': 'Project name', value: name, onChange: e => setName(e.target.value), onKeyDown: e => e.key === 'Enter' && create(), style: { width: '100%' } }),
        adv && h('input', { placeholder: 'Full path of an existing folder on the server', 'aria-label': 'Folder path', value: path, onChange: e => setPath(e.target.value), style: { width: '100%' } }),
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h(Btn, { variant: 'primary', onClick: create, disabled: busy }, busy ? 'Creating…' : 'Create project'),
          h(Btn, { small: true, variant: 'ghost', onClick: () => setAdv(!adv) }, adv ? 'Let Agent Hub create the folder' : 'Use an existing server folder (advanced)')))),
    projects === null && h('div', { style: { color: '#6b7280', fontSize: 13 } }, 'Loading…'),
    projects && projects.length === 0 && h('div', { style: { color: '#6b7280', textAlign: 'center', padding: 24, fontSize: 13 } }, 'No projects yet. Create one above, or just ask Gemini to build something.'),
    ...(projects || []).map(p => h(Card, { key: p.id, title: null },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
        h('div', { style: { flex: 1, minWidth: 180 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h('span', { style: { fontWeight: 600, fontSize: 14 } }, p.name),
            p.id === activeProject && h(Badge, { color: 'green' }, 'selected')),
          h('div', { style: { fontSize: 11, fontFamily: 'monospace', color: '#6b7280', marginTop: 2, overflowWrap: 'anywhere' } }, p.path)),
        p.id !== activeProject && h(Btn, { variant: 'primary', small: true, onClick: () => activate(p.id) }, 'Select'),
        h(Btn, { small: true, variant: 'danger', onClick: () => remove(p) }, 'Remove')),
      h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10, alignItems: 'center' } },
        h(Btn, { small: true, onClick: () => pick(p, false), disabled: busy }, '⬆ Upload files'),
        h(Btn, { small: true, onClick: () => pick(p, true), disabled: busy }, '⬆ Upload folder'),
        h(Btn, { small: true, onClick: () => importZip(p), disabled: busy }, '⬆ Import project ZIP'),
        h(Btn, { small: true, onClick: () => dl(`/projects/${p.id}/download`, p.name + '.zip') }, '⬇ Download project (.zip)'),
        h(Btn, { small: true, variant: 'ghost', onClick: () => showFiles(p) }, files[p.id] ? 'Hide files' : 'Show files'),
        h('label', { style: { fontSize: 11, color: '#6b7280' } }, h('input', { type: 'checkbox', checked: overwrite, onChange: e => setOverwrite(e.target.checked) }), ' replace existing files on upload')),
      files[p.id] && (() => {
        const allFiles = files[p.id];
        const q = (fileFilter[p.id] || '').trim().toLowerCase();
        const filtered = q ? allFiles.filter(f => f.path.toLowerCase().includes(q)) : allFiles;
        const limit = fileLimit[p.id] || 200;
        const visible = filtered.slice(0, limit);
        return h('div', { style: { marginTop: 8, border: '1px solid #e5e7eb', borderRadius: 6, overflow: 'hidden' } },
          allFiles.length > 0 && h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', padding: '6px 10px', borderBottom: '1px solid #e5e7eb', background: '#fafafa', flexWrap: 'wrap' } },
            h('input', {
              placeholder: 'Filter files…', 'aria-label': `Filter files in ${p.name}`,
              value: fileFilter[p.id] || '',
              onChange: e => { const val = e.target.value; setFileFilter(ff => ({ ...ff, [p.id]: val })); setFileLimit(l => ({ ...l, [p.id]: 200 })); },
              style: { flex: 1, minWidth: 140, fontSize: 12, padding: '4px 8px' },
            }),
            h('span', { style: { fontSize: 11, color: '#6b7280', whiteSpace: 'nowrap' } }, `Showing ${visible.length} of ${filtered.length}${q ? ` (${allFiles.length} total)` : ''}`)),
          h('div', { style: { maxHeight: 260, overflowY: 'auto', fontSize: 12, fontFamily: 'monospace' } },
            allFiles.length === 0 ? h('div', { style: { padding: 10, color: '#6b7280' } }, 'No files yet.') :
            filtered.length === 0 ? h('div', { style: { padding: 10, color: '#6b7280' } }, 'No matching files.') :
            visible.map(f => h('div', { key: f.path, style: { display: 'flex', justifyContent: 'space-between', gap: 8, padding: '4px 10px', borderBottom: '1px solid #f3f4f6' } },
              h('span', { style: { overflowWrap: 'anywhere' } }, f.path),
              h('a', { href: '#', onClick: e => { e.preventDefault(); dl(`/projects/${p.id}/download?path=${encodeURIComponent(f.path)}`, f.path.split('/').pop()); } }, `⬇ ${f.size} B`)))),
          filtered.length > limit && h('div', { style: { padding: '6px 10px', borderTop: '1px solid #e5e7eb', background: '#fafafa', textAlign: 'center' } },
            h(Btn, { small: true, onClick: () => setFileLimit(l => ({ ...l, [p.id]: (l[p.id] || 200) + 200 })) }, `Show more (${filtered.length - limit} remaining)`))
        );
      })())),
    h(Card, { title: 'Restore' },
      h('div', { style: { fontSize: 12, color: '#4b5563', marginBottom: 8, lineHeight: 1.6 } }, 'Lost your accounts or tasks after a restart? Upload a database backup you downloaded earlier. Workers, Claude connections, tasks, checkpoints, handoffs and memory come back; project files do not (re-upload them or use Git). Your current data is copied aside first.'),
      h(Btn, { small: true, disabled: busy, onClick: () => {
        const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.db,application/octet-stream';
        inp.onchange = async () => {
          const f = inp.files[0]; if (!f) return;
          const key = localStorage.getItem('ah_key'), hd = { 'Content-Type': 'application/octet-stream', ...(key ? { 'X-Admin-Key': key } : {}) };
          setBusy(true);
          try {
            let r = await fetch('/api/restore?check=1', { method: 'POST', headers: hd, body: f }); let j = await r.json();
            if (!r.ok) throw new Error(j.error || r.statusText);
            if (!confirm(`Restore this backup?\n${j.workers} workers, ${j.tasks} tasks, ${j.projects} projects, ${j.checkpoints} checkpoints.\nCurrent data is saved aside first.`)) return;
            r = await fetch('/api/restore', { method: 'POST', headers: hd, body: f }); j = await r.json();
            if (!r.ok) throw new Error(j.error || r.statusText);
            toast(`Restored ${j.workers} workers and ${j.tasks} tasks. Reloading…`, 'ok'); setTimeout(() => location.reload(), 1200);
          } catch (e) { toast(e.message); } finally { setBusy(false); }
        };
        inp.click();
      } }, '⬆ Restore from backup file')),
    h(Card, { title: 'Backup' },
      h('div', { style: { fontSize: 12, color: '#4b5563', marginBottom: 8, lineHeight: 1.6 } }, 'Download a SQLite-only database backup (tasks, checkpoints, handoffs, accounts and Project registrations). It does NOT include Project source files, Big files imports, audit chunks/findings or Graphify files. Back up the full AGENT_DATA_DIR folder and every registered external Project folder separately.'),
      h(Btn, { small: true, onClick: () => dl('/backup', 'agent-hub.db') }, '⬇ Download database backup')));
}

// ── Sign-in (only shown when ADMIN_PASSWORD is set on the server) ─────────────
// ── Big files: save a project once, give Gemini a short code instead of the file ──
function BundlesPanel({ activeProject }) {
  const [list, setList] = useState([]);
  const [projects, setProjects] = useState([]);
  const [graphStatus, setGraphStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState(null); // the bundle that was just saved
  const fileRef = useRef(null);
  const load = useCallback(async () => { try { const [b, p] = await Promise.all([API.get('/bundles'), API.get('/projects')]); setList(b.bundles || []); setProjects(p || []); } catch (e) { toast(e.message); } }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { let live = true; setGraphStatus(null); if (activeProject) API.get(`/projects/${activeProject}/graphify`).then(s => { if (live) setGraphStatus(s); }).catch(() => { if (live) setGraphStatus({ available: false }); }); return () => { live = false; }; }, [activeProject]);
  const selectedProject = projects.find(p => p.id === activeProject) || null;

  async function upload(file) {
    if (!file) return;
    if (!activeProject) return toast('Select or create a Project before uploading a ZIP.');
    if (!/\.zip$/i.test(file.name)) return toast('Choose a .zip file.');
    if (file.size > 25 * 1024 * 1024) return toast(`That zip is ${(file.size / 1048576).toFixed(1)} MB. The limit is 25 MB: zip only the folders you need.`);
    setBusy(true);
    try {
      const key = localStorage.getItem('ah_key');
      let r;
      try { r = await fetch('/api/bundles?project_id=' + encodeURIComponent(activeProject) + '&name=' + encodeURIComponent(file.name), { method: 'POST', headers: { 'Content-Type': 'application/zip', ...(key ? { 'X-Admin-Key': key } : {}) }, body: file }); }
      catch { throw new Error('Cannot reach the server. If it just restarted, wait a few seconds and try again.'); }
      const j = await r.json().catch(() => ({ error: r.status === 413 ? 'The server refused a file this large.' : r.statusText }));
      if (r.status === 401) { window.dispatchEvent(new Event('ah-unauthorized')); throw new Error('Please sign in'); }
      if (!r.ok) throw new Error(j.error || r.statusText);
      setFresh(j); await load();
      if (j.linked_project?.id) API.get(`/projects/${j.linked_project.id}/graphify`).then(setGraphStatus).catch(() => setGraphStatus({ available: false }));
      toast(`Imported ${j.files} files into ${j.linked_project?.name || 'the selected Project'}.`, 'ok');
    } catch (e) { toast(e.message); }
    finally { setBusy(false); if (fileRef.current) fileRef.current.value = ''; }
  }
  async function remove(code) {
    if (!confirm(`Delete bundle ${code} metadata, audit progress and findings? Imported Project source files will be kept.`)) return;
    try { await API.del('/bundles/' + code); if (fresh?.code === code) setFresh(null); await load(); } catch (e) { toast(e.message); }
  }
  const dl = (code, what, name) => downloadFrom(`/bundles/${code}/${what}`, name).catch(e => toast(e.message));

  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 18 } },
    h(PanelHead, { title: 'Big files', subtitle: 'Import large ZIP archives into your active Project for chunked Claude audits.' }),
    h(Card, { title: 'Import a large ZIP into your Project' },
      h('div', { style: { fontSize: 13, color: '#4b5563', lineHeight: 1.6, marginBottom: 12 } },
        'The ZIP is imported once into the selected Project. Gemini can use Project context automatically for relevant source questions, while Claude accounts share the same audit chunks and findings through Agent Hub MCP.'),
      h('div', { style: { border: '1px solid #e5e7eb', borderRadius: 8, padding: 10, marginBottom: 12, fontSize: 13 } },
        h('div', { style: { fontWeight: 600, marginBottom: 4 } }, 'Selected Project'),
        selectedProject ? h('div', null, selectedProject.name) : h('div', { style: { color: '#b45309' } }, 'No Project selected. Select one on the Projects page before uploading.'),
        graphStatus && h('div', { style: { marginTop: 6, color: graphStatus.enabled === false || graphStatus.available === false ? '#b91c1c' : graphStatus.dirty ? '#b45309' : '#047857', fontSize: 12 } }, graphStatus.enabled === false ? 'Graphify is disabled.' : graphStatus.available === false ? 'Graphify runtime is unavailable.' : graphStatus.indexed ? (graphStatus.dirty ? 'Graphify refresh is pending; it runs on the next graph query.' : 'Graphify index is available.') : 'Graphify will index lazily on the next graph query.' )),
      h('input', { ref: fileRef, type: 'file', accept: '.zip,application/zip', style: { display: 'none' }, onChange: e => upload(e.target.files[0]) }),
      h(Btn, { variant: 'primary', disabled: busy || !activeProject, onClick: () => fileRef.current?.click() }, busy ? '⟳ Importing ZIP…' : '⬆ Choose ZIP (max 25 MB)')),
    fresh && h(Card, { title: 'Import complete' },
      h('div', { style: { fontSize: 13, color: '#374151', marginBottom: 8 } }, `Imported into ${fresh.linked_project?.name || selectedProject?.name || 'Project'}. Gemini uses Project context automatically; connected Claude accounts share chunks and findings via MCP.`),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 12 } },
        h('code', { style: { fontSize: 26, fontWeight: 700, letterSpacing: 2, background: '#eef2ff', padding: '6px 14px', borderRadius: 8 } }, fresh.code),
        h(CopyBtn, { text: fresh.code, label: 'Copy code' }),
        h(Btn, { small: true, onClick: () => dl(fresh.code, 'readme', fresh.code + '-README-for-Gemini.md') }, '⬇ README for Gemini'),
        h(CopyBtn, { text: fresh.claude_prompt, label: 'Copy ready Claude prompt' })),
      h('div', { style: { fontSize: 12, color: '#6b7280' } }, `${fresh.files} files, ${fresh.size}, ${fresh.chunks} chunks. Riskiest first: ${(fresh.next_ids || []).slice(0, 3).join(', ')}`)),
    h(Card, { title: `Saved projects (${list.length})` },
      !list.length ? h('div', { style: { color: '#6b7280', fontSize: 13 } }, 'Nothing saved yet.')
        : list.map(b => {
            const projName = projects.find(p => p.id === b.project_id)?.name;
            return h('div', { key: b.code, style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '10px 0', borderTop: '1px solid #e5e7eb' } },
              h('div', { style: { flex: '1 1 220px', minWidth: 0 } },
                h('div', { style: { fontWeight: 600 } }, b.name, ' ', h('code', { style: { fontSize: 12, color: '#4338ca' } }, b.code)),
                (projName || b.source_dir) && h('div', { style: { fontSize: 11, color: '#6b7280', overflowWrap: 'anywhere' } }, `${projName ? `Project: ${projName}` : ''}${projName && b.source_dir ? ' · ' : ''}${b.source_dir || ''}`),
                h('div', { style: { fontSize: 12, color: '#6b7280' } }, `${b.files} files · ${b.size} · ${b.done}/${b.chunks} chunks audited · ${b.findings.total} finding${b.findings.total === 1 ? '' : 's'}${b.findings.critical + b.findings.high ? ` (${b.findings.critical + b.findings.high} serious)` : ''}`)),
              h(CopyBtn, { text: b.code, label: 'Copy code' }),
              h(Btn, { small: true, onClick: () => dl(b.code, 'readme', b.code + '-README-for-Gemini.md') }, 'README'),
              h(Btn, { small: true, onClick: () => dl(b.code, 'findings', b.code + '-findings.md') }, 'Findings'),
              h(Btn, { small: true, variant: 'danger', onClick: () => remove(b.code) }, 'Delete'));
          })));
}

function Login({ onDone, hadKey }) {
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(hadKey ? 'That password was not accepted. Try again.' : '');
  async function submit(e) {
    e.preventDefault();
    if (!pw) return;
    setBusy(true); setErr('');
    localStorage.setItem('ah_key', pw);
    try { await API.get('/dashboard'); Bus.reset(); onDone(); }
    catch (ex) { localStorage.removeItem('ah_key'); setErr(ex.message === 'Please sign in' ? 'Wrong password.' : ex.message); }
    finally { setBusy(false); }
  }
  return h('div', { style: { height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16, background: '#f8fafc' } },
    h('form', { onSubmit: submit, style: { background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: 14, padding: '32px 28px', width: '100%', maxWidth: 380, display: 'flex', flexDirection: 'column', gap: 14, boxShadow: '0 10px 30px rgba(15,23,42,.08)' } },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 9 } },
        h('span', { className: 'brand-mark' }, 'A'),
        h('div', { style: { fontSize: 20, fontWeight: 700, letterSpacing: '-0.02em' } }, 'Agent Hub')),
      h('div', { style: { fontSize: 13, color: '#475569' } }, 'Enter the admin password you set on Render.'),
      h('input', { type: 'password', value: pw, onChange: e => setPw(e.target.value), placeholder: 'Admin password', 'aria-label': 'Admin password', autoFocus: true, style: { padding: 10 } }),
      err && h('div', { style: { color: '#b91c1c', fontSize: 13 } }, err),
      h(Btn, { variant: 'primary', disabled: busy || !pw, onClick: submit }, busy ? 'Checking…' : 'Sign in')));
}

// ── Shell / layout ────────────────────────────────────────────────────────────
function MoreMenu({ page, onPick }) {
  const [open, setOpen] = useState(false);
  const box = useRef();
  useEffect(() => {
    if (!open) return;
    const d = e => { if (box.current && !box.current.contains(e.target)) setOpen(false); };
    const k = e => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', d); document.addEventListener('keydown', k);
    return () => { document.removeEventListener('mousedown', d); document.removeEventListener('keydown', k); };
  }, [open]);
  const active = MORE.some(m => m.id === page);
  return h('div', { ref: box, className: 'more-wrap' },
    h('button', { className: active ? 'on' : '', onClick: () => setOpen(o => !o), 'aria-expanded': open, 'aria-haspopup': 'menu' }, active ? MORE.find(m => m.id === page).label : 'More', h('span', { className: 'caret', 'aria-hidden': true }, '▾')),
    open && h('div', { className: 'menu', role: 'menu' },
      MORE.map(m => h('button', { key: m.id, role: 'menuitem', className: page === m.id ? 'on' : '', onClick: () => { setOpen(false); onPick(m.id); } }, m.label))));
}

const NAV = [
  { id: 'chat', label: 'Chat' },
  { id: 'workers', label: 'Workers' },
  { id: 'tasks', label: 'Tasks' },
  { id: 'projects', label: 'Projects' },
  { id: 'bundles', label: 'Big files' },
  { id: 'mcp', label: 'Connect' },
  { id: 'settings', label: 'Settings' },
];
// Rarely-used pages live under a small "More" menu instead of taking tab space
const MORE = [
  { id: 'dashboard', label: 'Overview' },
  { id: 'graphify', label: 'Code map' },
];
const ALL_PAGES = NAV.concat(MORE);
const pageFromHash = () => { const p = location.hash.slice(1); return ALL_PAGES.some(n => n.id === p) ? p : 'chat'; };

function App() {
  const [auth, setAuth] = useState({ checked: false, required: false, ok: false, hadKey: false });
  const [page, setPageState] = useState(pageFromHash);
  const [dashboard, setDashboard] = useState(null);
  const [activeProject, setActiveProject] = useState(null);
  const [offline, setOffline] = useState(false);

  function setPage(p) { setPageState(p); history.replaceState(null, '', '#' + p); }

  async function checkAuth() {
    try {
      const st = await fetch('/api/auth/status').then(r => r.json());
      if (!st.required) return setAuth({ checked: true, required: false, ok: true });
      const hadKey = !!localStorage.getItem('ah_key');
      try { await API.get('/dashboard'); setAuth({ checked: true, required: true, ok: true }); }
      catch { setAuth({ checked: true, required: true, ok: false, hadKey }); }
    } catch { setAuth({ checked: true, required: false, ok: true }); }
  }
  useEffect(() => {
    checkAuth();
    const onUnauth = () => setAuth(a => ({ ...a, checked: true, ok: false }));
    window.addEventListener('ah-unauthorized', onUnauth);
    return () => window.removeEventListener('ah-unauthorized', onUnauth);
  }, []);

  useEffect(() => { // browser back/forward or a typed #page address switches the page
    const f = () => setPageState(pageFromHash());
    window.addEventListener('hashchange', f);
    return () => window.removeEventListener('hashchange', f);
  }, []);

  const sseConnected = useSseConnected();
  const loadDashboard = useCallback(async () => {
    try {
      const d = await API.get('/dashboard');
      setDashboard(d); setOffline(false);
      setActiveProject(d.project ? d.project.id : null);
    } catch { setOffline(true); }
  }, []);
  const debouncedDashboard = useDebouncedCallback(loadDashboard, 250);
  useEffect(() => {
    if (!auth.ok) return;
    loadDashboard();
  }, [auth.ok, loadDashboard]);
  useEffect(() => {
    if (!auth.ok) return;
    const intervalMs = sseConnected ? 15000 : 5000;
    const t = setInterval(() => { if (!document.hidden) loadDashboard(); }, intervalMs);
    const onVis = () => { if (!document.hidden) loadDashboard(); };
    document.addEventListener('visibilitychange', onVis);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', onVis); };
  }, [auth.ok, sseConnected, loadDashboard]);
  useEvents(e => {
    if (auth.ok && (e.type?.startsWith('task:') || e.type?.startsWith('worker:') || e.type?.startsWith('project:'))) debouncedDashboard();
    const p = e.payload || e;
    if (auth.ok && e.type === 'worker:stalled') {
      toast(`${p.workerName || 'A Claude account'} is not responding to MCP commands. Task "${p.taskTitle || p.taskId || ''}" was released for another account. This is a heuristic inactivity warning, not confirmation that Claude has crashed.`, 'error');
    }
    if (auth.ok && e.type === 'worker:recovered') {
      toast(`${p.workerName || p.workerId || 'Claude account'} sent a new MCP command. The app checked whether its task could safely be reclaimed.`, 'ok');
    }
  });

  function logout() { localStorage.removeItem('ah_key'); Bus.reset(); setAuth({ checked: true, required: true, ok: false, hadKey: false }); }

  if (!auth.checked) return h('div', { style: { padding: 32, color: '#6b7280' } }, 'Loading…');
  if (!auth.ok) return h(Fragment, null, h(Login, { onDone: () => { setAuth({ checked: true, required: true, ok: true }); }, hadKey: auth.hadKey }), h(ToastHost));

  const proj = dashboard?.project;
  const stalled = dashboard?.tasks?.stalled || 0;
  return h('div', { className: 'shell' },
    h('header', { className: 'bar' },
      h('div', { className: 'brand' }, h('span', { className: 'brand-mark', 'aria-hidden': true }, 'A'), 'Agent Hub'),
      h('nav', { className: 'tabs', 'aria-label': 'Main' },
        NAV.map(n => h('button', { key: n.id, className: page === n.id ? 'on' : '', onClick: () => setPage(n.id), 'aria-current': page === n.id ? 'page' : undefined }, n.label))),
      h(MoreMenu, { page, onPick: setPage }),
      h('div', { className: 'bar-right' },
        offline && h(Badge, { color: 'red' }, 'Server not reachable'),
        stalled > 0 && h('button', { className: 'warn', onClick: () => setPage('workers') },
          h('span', { className: 'warn-full' }, `${stalled} account${stalled === 1 ? '' : 's'} not responding`),
          h('span', { className: 'warn-short' }, `${stalled} stalled`)),
        proj && h('span', { className: 'extra proj', title: proj.path }, proj.name),
        h(StatusPopup, { align: 'right', onNavigate: setPage, dashboard, offline }))),
    h('main', { className: 'main' },
      h('div', { className: page === 'chat' ? '' : 'pad', style: { flex: 1, minHeight: 0, overflowY: page === 'chat' ? 'hidden' : 'auto', padding: page === 'chat' ? 0 : 16 } },
        h(ErrorBoundary, { key: page },
          page === 'dashboard' && h(DashboardPanel, { data: dashboard, onNavigate: setPage }),
          page === 'chat' && h(ChatPanel, { onNavigate: setPage, activeProjectObj: proj }),
          page === 'workers' && h(WorkersPanel, null),
          page === 'tasks' && h(TasksPanel, { activeProject }),
          page === 'mcp' && h(McpPanel, null),
          page === 'graphify' && h(GraphifyPanel, { activeProject }),
          page === 'bundles' && h(BundlesPanel, { activeProject }),
          page === 'projects' && h(ProjectsPanel, { activeProject, onActivate: id => { setActiveProject(id); loadDashboard(); } }),
          page === 'settings' && h(SettingsPanel, { auth, onLogout: logout })))),
    h(ToastHost));
}

createRoot(document.getElementById('root')).render(h(App));
} // end startApp
