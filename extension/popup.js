'use strict';

const $ = id => document.getElementById(id);
let workersCache = [];

function showMsg(text, kind) {
  const el = $('msg');
  el.className = kind === 'err' ? 'err' : 'ok';
  el.textContent = text || '';
}

function renderWorkers(list, selectedId) {
  const sel = $('workerId');
  sel.innerHTML = '<option value="">Select worker…</option>';
  for (const w of list || []) {
    const opt = document.createElement('option');
    opt.value = w.id;
    opt.textContent = `${w.name} (${w.display_status || w.status})`;
    if (w.id === selectedId) opt.selected = true;
    sel.appendChild(opt);
  }
}

function renderState(cfg, st) {
  const parts = [];
  parts.push(`Worker: ${cfg.workerName || cfg.workerId || 'not selected'}`);
  if (st.lastPageState) parts.push(`Page state: ${st.lastPageState}`);
  if (st.lastHeartbeatAt) parts.push(`Last heartbeat: ${new Date(st.lastHeartbeatAt).toLocaleTimeString()}`);
  if (st.lastClaimedTask) parts.push(`Last claimed: ${st.lastClaimedTask}`);
  if (st.lastError) parts.push(`Error: ${st.lastError}`);
  $('stateBox').textContent = parts.join('\n');
  $('stateBox').style.whiteSpace = 'pre-line';
}

function readForm() {
  const sel = $('workerId');
  const chosen = workersCache.find(w => w.id === sel.value);
  return {
    hubUrl: $('hubUrl').value.trim().replace(/\/+$/, ''),
    adminKey: $('adminKey').value,
    workerId: sel.value,
    workerName: chosen ? chosen.name : (sel.options[sel.selectedIndex]?.textContent.replace(/\s*\([^)]*\)$/, '') || ''),
    cooldownMinutes: Math.max(5, Math.min(1440, Number($('cooldownMinutes').value) || 300)),
    enabled: $('enabled').checked,
    autoSend: $('autoSend').checked,
    autoClaimNew: $('autoClaimNew').checked,
  };
}

async function init() {
  const resp = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
  if (!resp || !resp.ok) return;
  const { config, state } = resp;
  $('hubUrl').value = config.hubUrl || 'https://workable-hub.onrender.com';
  $('adminKey').value = config.adminKey || '';
  $('cooldownMinutes').value = config.cooldownMinutes || 300;
  $('enabled').checked = config.enabled !== false;
  $('autoSend').checked = config.autoSend !== false;
  $('autoClaimNew').checked = !!config.autoClaimNew;
  if (config.workerId) {
    renderWorkers([{ id: config.workerId, name: config.workerName || config.workerId, status: 'saved' }], config.workerId);
  }
  renderState(config, state);
}

$('connectBtn').addEventListener('click', async () => {
  showMsg('');
  $('connectBtn').disabled = true;
  try {
    const cfg = readForm();
    const res = await chrome.runtime.sendMessage({ type: 'TEST_CONNECT', config: cfg });
    if (!res || !res.ok) throw new Error((res && res.error) || 'Connection failed');
    workersCache = res.workers || [];
    renderWorkers(workersCache, cfg.workerId);
    showMsg(`Connected (${workersCache.length} workers loaded).`, 'ok');
  } catch (e) {
    showMsg(e.message, 'err');
  } finally {
    $('connectBtn').disabled = false;
  }
});

$('saveBtn').addEventListener('click', async () => {
  const cfg = readForm();
  await chrome.storage.local.set(cfg);
  const resp = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
  renderState(cfg, (resp && resp.state) || {});
  showMsg('Settings saved.', 'ok');
});

$('checkBtn').addEventListener('click', async () => {
  showMsg('');
  $('checkBtn').disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'CHECK_NOW' });
    if (res && res.error) throw new Error(res.error);
    showMsg(res && res.claimed ? 'Handoff claimed and opened in new tab!' : 'No pending handoff right now.', 'ok');
  } catch (e) {
    showMsg(e.message, 'err');
  } finally {
    $('checkBtn').disabled = false;
  }
});

$('handoffBtn').addEventListener('click', async () => {
  showMsg('');
  $('handoffBtn').disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'TRIGGER_HANDOFF' });
    if (!res || !res.ok) throw new Error((res && res.error) || 'Handoff failed');
    showMsg('Worker put in cooldown and task handed off.', 'ok');
  } catch (e) {
    showMsg(e.message, 'err');
  } finally {
    $('handoffBtn').disabled = false;
  }
});

init().catch(e => showMsg(e.message, 'err'));
