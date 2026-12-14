'use strict';

const DEFAULT_CONFIG = {
  hubUrl: 'https://workable-hub.onrender.com',
  adminKey: '',
  workerId: '',
  workerName: '',
  enabled: true,
  autoClaimNew: false,
  autoSend: true,
  cooldownMinutes: 300,
};

const ALARM_NAME = 'ah-poll';
const CLAIM_DEDUP_MS = 180000;
const CHECK_THROTTLE_MS = 15000;
let delivering = false;
let lastCheckAt = 0;
let lastGenHeartbeatAt = 0;
let lastIdleHeartbeatAt = 0;
let lastExhaustedAt = 0;

async function isRecentlyDelivered(claimKey) {
  const { ahRecentClaims = {} } = await chrome.storage.local.get(['ahRecentClaims']);
  const ts = ahRecentClaims[claimKey];
  return !!(ts && Date.now() - ts < CLAIM_DEDUP_MS);
}

async function markDelivered(claimKey) {
  const now = Date.now();
  const { ahRecentClaims = {} } = await chrome.storage.local.get(['ahRecentClaims']);
  const next = {};
  for (const [k, ts] of Object.entries(ahRecentClaims)) {
    if (now - ts < CLAIM_DEDUP_MS) next[k] = ts;
  }
  next[claimKey] = now;
  await chrome.storage.local.set({ ahRecentClaims: next });
}

async function getConfig() {
  const data = await chrome.storage.local.get(DEFAULT_CONFIG);
  return { ...DEFAULT_CONFIG, ...data };
}

async function setStatusState(patch) {
  const cur = await chrome.storage.local.get(['ahState']);
  const next = { ...(cur.ahState || {}), ...patch, updatedAt: Date.now() };
  await chrome.storage.local.set({ ahState: next });
  return next;
}

function normalizeUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

async function hubFetch(cfg, path, opts = {}) {
  const base = normalizeUrl(cfg.hubUrl);
  if (!base) throw new Error('Agent Hub URL is not configured');
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (cfg.adminKey) headers['X-Admin-Key'] = cfg.adminKey;
  const res = await fetch(base + path, { ...opts, headers });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  if (!res.ok) {
    throw new Error((json && json.error) || `HTTP ${res.status}`);
  }
  return json;
}

function notify(title, message) {
  try {
    chrome.notifications.create({
      type: 'basic',
      iconUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      title,
      message: String(message || '').slice(0, 220),
    });
  } catch {}
}

function waitForTabComplete(tabId, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let done = false;
    const cleanup = () => {
      chrome.tabs.onUpdated.removeListener(onUpd);
      clearInterval(timer);
    };
    const finish = (ok, err) => {
      if (done) return;
      done = true;
      cleanup();
      ok ? resolve() : reject(err);
    };
    const onUpd = (id, info) => {
      if (id === tabId && info.status === 'complete') finish(true);
    };
    chrome.tabs.onUpdated.addListener(onUpd);
    const timer = setInterval(async () => {
      try {
        const t = await chrome.tabs.get(tabId);
        if (t && t.status === 'complete') return finish(true);
      } catch {
        return finish(false, new Error('Target tab closed before loading'));
      }
      if (Date.now() - started > timeoutMs) {
        finish(false, new Error('Timed out waiting for claude.ai/new to load'));
      }
    }, 500);
  });
}

async function sendInjectWithRetry(tabId, payload, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const resp = await chrome.tabs.sendMessage(tabId, payload);
      if (resp && resp.ok) return resp;
      if (resp && resp.blocked) throw new Error(resp.error || 'Claude page requires sign-in or human verification');
      lastErr = new Error((resp && resp.error) || 'Editor not ready yet');
    } catch (e) {
      if (/requires sign-in|verification/i.test(e.message || '')) throw e;
      lastErr = e;
    }
    await new Promise(r => setTimeout(r, 700));
  }
  throw lastErr || new Error('Could not inject prompt into claude.ai');
}

async function checkForHandoff(force = false) {
  if (delivering) return { skipped: true, reason: 'already delivering' };
  const now = Date.now();
  if (!force && now - lastCheckAt < CHECK_THROTTLE_MS) return { skipped: true, reason: 'throttled' };
  lastCheckAt = now;

  const cfg = await getConfig();
  if (!cfg.enabled || !cfg.workerId || !cfg.hubUrl) return { skipped: true, reason: 'not configured' };

  delivering = true;
  try {
    const claim = await hubFetch(cfg, `/api/workers/${encodeURIComponent(cfg.workerId)}/claim-handoff`, {
      method: 'POST',
      body: JSON.stringify({ includeNew: !!cfg.autoClaimNew }),
    });
    if (!claim || !claim.claimed) return { claimed: false };
    if (Number(claim.task?.progress) >= 100) return { claimed: false, reason: 'task already 100%' };

    const freshCfg = await getConfig();
    if (!freshCfg.enabled) return { claimed: false, reason: 'disabled' };

    const claimKey = `${claim.task?.id || ''}:${claim.task?.updated_at || ''}:${claim.isResume ? 'r' : 'n'}`;
    if (await isRecentlyDelivered(claimKey)) {
      return { skipped: true, reason: 'already delivered recently' };
    }
    await markDelivered(claimKey);

    const tab = await chrome.tabs.create({ url: 'https://claude.ai/new', active: true });
    try {
      await waitForTabComplete(tab.id, 25000);
      const res = await sendInjectWithRetry(tab.id, {
        type: 'INJECT_PROMPT',
        prompt: claim.prompt,
        autoSend: !!cfg.autoSend,
        taskTitle: claim.task?.title || '',
      }, 15000);

      await setStatusState({
        lastPageState: 'claimed',
        lastError: '',
        lastClaimedTask: claim.task?.title || claim.task?.id || '',
        lastClaimedAt: Date.now(),
      });
      notify(
        'Agent Hub Handoff Started',
        `${cfg.workerName || 'Worker'} ${res.sent ? 'started' : 'pasted'} "${claim.task?.title || 'task'}".`
      );
      return { claimed: true, sent: !!res.sent, taskId: claim.task?.id };
    } catch (err) {
      // Release the worker back to available (which strands the task to waiting_resume)
      // so another open Chrome profile can take it instead of leaving it stuck.
      await hubFetch(cfg, `/api/workers/${encodeURIComponent(cfg.workerId)}/status`, {
        method: 'POST',
        body: JSON.stringify({ status: 'available' }),
      }).catch(() => {});
      await setStatusState({ lastError: `Handoff failed: ${err.message}` });
      notify('Agent Hub Handoff Failed', err.message);
      return { claimed: false, error: err.message };
    }
  } catch (err) {
    await setStatusState({ lastError: err.message });
    return { claimed: false, error: err.message };
  } finally {
    delivering = false;
  }
}

async function handlePageStatus(msg) {
  const cfg = await getConfig();
  if (!cfg.enabled || !cfg.workerId || !cfg.hubUrl) return { ok: false, reason: 'not configured' };
  const now = Date.now();
  const state = msg.state;

  if (state === 'generating') {
    if (now - lastGenHeartbeatAt >= 30000) {
      lastGenHeartbeatAt = now;
      await hubFetch(cfg, `/api/workers/${encodeURIComponent(cfg.workerId)}/heartbeat`, {
        method: 'POST',
        body: JSON.stringify({ state: 'generating' }),
      });
      await setStatusState({ lastHeartbeatAt: now, lastPageState: 'generating', lastError: '' });
    }
    return { ok: true };
  }

  if (state === 'exhausted') {
    if (now - lastExhaustedAt < 60000) return { ok: true, deduped: true };
    lastExhaustedAt = now;
    const res = await hubFetch(cfg, `/api/workers/${encodeURIComponent(cfg.workerId)}/handoff`, {
      method: 'POST',
      body: JSON.stringify({
        reason: msg.reason || 'Claude usage limit confirmed by extension',
        cooldownMinutes: Number(cfg.cooldownMinutes) || 300,
      }),
    });
    await setStatusState({ lastPageState: 'exhausted', lastError: '', lastHandoffAt: now });
    notify(
      'Claude Limit Confirmed',
      `${cfg.workerName || 'Worker'} placed on cooldown. Task handed off for the next profile.`
    );
    return { ok: true, res };
  }

  if (state === 'blocked') {
    await setStatusState({ lastPageState: 'blocked', lastError: msg.reason || 'Sign-in or verification required' });
    return { ok: true };
  }

  if (state === 'idle') {
    if (now - lastIdleHeartbeatAt >= 45000) {
      lastIdleHeartbeatAt = now;
      await hubFetch(cfg, `/api/workers/${encodeURIComponent(cfg.workerId)}/heartbeat`, {
        method: 'POST',
        body: JSON.stringify({ state: 'idle' }),
      }).catch(() => {});
      await setStatusState({ lastHeartbeatAt: now, lastPageState: 'idle', lastError: '' });
    }
    await checkForHandoff();
    return { ok: true };
  }

  return { ok: true };
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
});

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm && alarm.name === ALARM_NAME) {
    checkForHandoff().catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (!msg || !msg.type) return { ok: false };
    if (msg.type === 'PAGE_STATUS') return await handlePageStatus(msg);
    if (msg.type === 'GET_STATE') {
      const cfg = await getConfig();
      const { ahState } = await chrome.storage.local.get(['ahState']);
      return { ok: true, config: cfg, state: ahState || {} };
    }
    if (msg.type === 'TEST_CONNECT') {
      const cfg = { ...(await getConfig()), ...(msg.config || {}) };
      const workers = await hubFetch(cfg, '/api/workers', { method: 'GET' });
      return { ok: true, workers };
    }
    if (msg.type === 'CHECK_NOW') {
      return await checkForHandoff(true);
    }
    if (msg.type === 'TRIGGER_HANDOFF') {
      const cfg = await getConfig();
      if (!cfg.workerId) throw new Error('Select a worker first');
      const res = await hubFetch(cfg, `/api/workers/${encodeURIComponent(cfg.workerId)}/handoff`, {
        method: 'POST',
        body: JSON.stringify({
          reason: 'Manual handoff triggered from extension popup',
          cooldownMinutes: Number(cfg.cooldownMinutes) || 300,
        }),
      });
      await setStatusState({ lastPageState: 'exhausted', lastHandoffAt: Date.now() });
      return { ok: true, res };
    }
    return { ok: false, error: 'Unknown message type' };
  })()
    .then(sendResponse)
    .catch(err => sendResponse({ ok: false, error: err.message }));
  return true;
});
