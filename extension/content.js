'use strict';

const LIMIT_PATTERNS = [
  /5-hour limit/i,
  /usage limit/i,
  /message limit/i,
  /reached your limit/i,
  /limit reached/i,
  /out of free messages/i,
  /try again later/i,
  /rate limit exceeded/i,
  /upgrade to pro to continue/i,
  /limit will reset/i,
];

const CAPTCHA_PATTERNS = [
  /verify you are human/i,
  /checking your browser/i,
  /cloudflare/i,
  /turnstile/i,
];

let consecutiveExhausted = 0;
let lastExhaustedMatchAt = 0;

function isVisible(el) {
  if (!el || !el.getBoundingClientRect) return false;
  const r = el.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return false;
  const st = window.getComputedStyle(el);
  return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) !== 0;
}

function detectBlocked() {
  if (/\/login\b|\/oauth\b/i.test(location.pathname)) {
    return 'Claude account is signed out (login page)';
  }
  const bodyText = (document.body?.innerText || '').slice(0, 4000);
  if (document.querySelector('iframe[src*="turnstile"], iframe[src*="captcha"], [data-sitekey]')) {
    return 'Human verification / CAPTCHA detected — complete it manually';
  }
  if (/verify you are human/i.test(bodyText) && !findComposer()) {
    return 'Human verification / CAPTCHA detected — complete it manually';
  }
  for (const re of CAPTCHA_PATTERNS) {
    if (re.test(document.title || '')) {
      return 'Human verification check detected — complete it manually';
    }
  }
  return null;
}

function isGenerating() {
  const selectors = [
    'button[aria-label*="Stop" i]',
    'button[data-testid*="stop" i]',
    '[data-is-streaming="true"]',
  ];
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (el && isVisible(el)) return true;
  }
  return false;
}

function insideConversationBody(el) {
  return !!el.closest('.font-claude-message, [data-testid="user-message"], [data-testid="assistant-message"], article');
}

function detectConfirmedLimit() {
  // Inspect only alert/banner/status/dialog/composer regions so normal chat messages
  // discussing limits never trigger a false exhaustion handoff.
  const selectors = [
    '[role="alert"]',
    '[role="status"]',
    '[role="dialog"]',
    '[data-testid*="limit" i]',
    '[data-testid*="error" i]',
    '[data-testid*="banner" i]',
    'form',
    'fieldset',
    'footer',
  ];
  const seen = new Set();
  for (const sel of selectors) {
    for (const el of document.querySelectorAll(sel)) {
      if (seen.has(el) || !isVisible(el)) continue;
      seen.add(el);
      if (sel === 'form' || sel === 'fieldset' || sel === 'footer') {
        // Skip composer itself if it just contains user-typed text
        if (el.querySelector('[contenteditable="true"]')) {
          const clone = el.cloneNode(true);
          clone.querySelectorAll('[contenteditable="true"], textarea').forEach(n => n.remove());
          const txt = (clone.innerText || '').trim();
          const hit = LIMIT_PATTERNS.find(re => re.test(txt));
          if (hit) return txt.slice(0, 180);
          continue;
        }
      }
      if (insideConversationBody(el)) continue;
      const txt = (el.innerText || '').trim();
      if (!txt || txt.length > 600) continue;
      if (LIMIT_PATTERNS.some(re => re.test(txt))) {
        return txt.replace(/\s+/g, ' ').slice(0, 180);
      }
    }
  }
  return null;
}

function findComposer() {
  const candidates = [
    'div.ProseMirror[contenteditable="true"]',
    'div[contenteditable="true"][role="textbox"]',
    'fieldset div[contenteditable="true"]',
    'div[contenteditable="true"]',
    'textarea',
  ];
  for (const sel of candidates) {
    const el = document.querySelector(sel);
    if (el && isVisible(el)) return el;
  }
  return null;
}

function findSendButton() {
  const candidates = [
    'button[aria-label*="Send" i]',
    'button[data-testid="send-button"]',
    'form button[type="submit"]',
    'fieldset button[type="submit"]',
  ];
  for (const sel of candidates) {
    for (const btn of document.querySelectorAll(sel)) {
      if (isVisible(btn) && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
        return btn;
      }
    }
  }
  return null;
}

function setComposerText(el, text) {
  el.focus();
  if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
    const proto = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
    if (proto && proto.set) proto.set.call(el, text);
    else el.value = text;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }

  // Rich-text / ProseMirror editor
  const sel = window.getSelection();
  const range = document.createRange();
  range.selectNodeContents(el);
  sel.removeAllRanges();
  sel.addRange(range);

  let inserted = false;
  try {
    inserted = document.execCommand('insertText', false, text);
  } catch {}

  if (!inserted || !el.innerText.includes(text.slice(0, 24))) {
    el.textContent = '';
    for (const line of String(text).split('\n')) {
      const p = document.createElement('p');
      if (line) p.textContent = line;
      else p.appendChild(document.createElement('br'));
      el.appendChild(p);
    }
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
  }
}

async function pollPage() {
  const blocked = detectBlocked();
  if (blocked) {
    consecutiveExhausted = 0;
    chrome.runtime.sendMessage({ type: 'PAGE_STATUS', state: 'blocked', reason: blocked }).catch(() => {});
    return;
  }

  if (isGenerating()) {
    consecutiveExhausted = 0;
    chrome.runtime.sendMessage({ type: 'PAGE_STATUS', state: 'generating' }).catch(() => {});
    return;
  }

  const limitReason = detectConfirmedLimit();
  if (limitReason) {
    const now = Date.now();
    if (now - lastExhaustedMatchAt >= 4000) {
      consecutiveExhausted += 1;
      lastExhaustedMatchAt = now;
    }
    if (consecutiveExhausted >= 2) {
      consecutiveExhausted = 0;
      chrome.runtime.sendMessage({ type: 'PAGE_STATUS', state: 'exhausted', reason: limitReason }).catch(() => {});
    }
    return;
  }

  consecutiveExhausted = 0;
  chrome.runtime.sendMessage({ type: 'PAGE_STATUS', state: 'idle' }).catch(() => {});
}

setInterval(() => {
  pollPage().catch(() => {});
}, 10000);
setTimeout(() => { pollPage().catch(() => {}); }, 2500);

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.type !== 'INJECT_PROMPT') return false;
  (async () => {
    const blocked = detectBlocked();
    if (blocked) return { ok: false, blocked: true, error: blocked };

    const composer = findComposer();
    if (!composer) return { ok: false, error: 'Claude chat input not ready' };

    setComposerText(composer, msg.prompt);
    if (!msg.autoSend) return { ok: true, sent: false };

    await new Promise(r => setTimeout(r, 450));
    const sendBtn = findSendButton();
    if (sendBtn) {
      sendBtn.click();
      return { ok: true, sent: true };
    }

    composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
    return { ok: true, sent: true };
  })()
    .then(sendResponse)
    .catch(err => sendResponse({ ok: false, error: err.message }));
  return true;
});
