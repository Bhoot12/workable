'use strict';
const https = require('https');
const { KeyPool } = require('./pool');
const { rankModels } = require('./models');
const { getJson, get } = require('../db/settings');

const MAX_ATTEMPTS = 6;
const TRANSIENT_WAITS = [3000, 6000, 12000];
const DEADLINE_MS = 75000;            // never keep the user waiting longer than this per request
const DISCOVERY_TTL = 60 * 60 * 1000; // re-check the model list hourly

let _pool = null;
let _models = { at: 0, list: null };

/** Keys saved in Settings plus any in the GEMINI_API_KEYS environment variable (comma/space separated), de-duplicated. */
function loadKeys() {
  const env = String(process.env.GEMINI_API_KEYS || '').split(/[\s,;]+/).filter(Boolean);
  return [...new Set([...(getJson('gemini_keys') || []), ...env])];
}

/** Google's own error text from a failed response body (short), or ''. */
function gmsg(raw) { try { return String(JSON.parse(raw).error?.message || '').replace(/\s+/g, ' ').slice(0, 200); } catch { return ''; } }

/** How long Google says to wait after a per-minute 429 ("retryDelay": "44s"), clamped; 25 s when it does not say. */
function retryMs(raw) {
  const m = /retryDelay"?\s*:\s*"?(\d+(?:\.\d+)?)s|retry in (\d+(?:\.\d+)?)s/i.exec(raw);
  return m ? Math.min(Math.max(Math.ceil(parseFloat(m[1] || m[2]) * 1000) + 500, 2000), 65000) : 25000;
}

function getPool() {
  if (_pool) return _pool;
  const keys = loadKeys();
  if (!keys.length) throw new Error('No Gemini API keys configured. Add one in Settings.');
  _pool = new KeyPool(keys);
  return _pool;
}
/** Key states without creating the pool or touching the network (null until the first chat request). */
function poolStatus() { return _pool ? _pool.status() : null; }
function invalidatePool() { _pool = null; _models = { at: 0, list: null }; }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function httpsRequest(method, url, headers, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const opts = { method, headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } };
    const req = https.request(url, opts, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.setTimeout(60000, () => { req.destroy(); reject(new Error('Request timeout')); });
    if (data) req.write(data);
    req.end();
  });
}

/** Full model objects for a key: [{ name, methods }] */
async function listModelsDetailed(apiKey) {
  const out = [];
  let pageToken = '';
  for (let page = 0; page < 5; page++) {
    const url = 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=200' + (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
    const { status, body } = await httpsRequest('GET', url, { 'x-goog-api-key': apiKey });
    if (status !== 200) throw new Error(`Model list failed (${status}): ${body.slice(0, 200)}`);
    const data = JSON.parse(body);
    for (const m of data.models || []) out.push({ name: String(m.name).replace('models/', ''), methods: m.supportedGenerationMethods || [] });
    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }
  return out;
}
async function listModels(apiKey) { return (await listModelsDetailed(apiKey)).map(m => m.name); }

/** Text models this account can use right now (cached). Throws a clear error if Google can't be asked. */
async function availableModels() {
  if (_models.list && Date.now() - _models.at < DISCOVERY_TTL) return _models.list;
  const keys = loadKeys();
  if (!keys.length) throw new Error('No Gemini API keys configured. Add one in Settings.');
  let lastErr = null;
  for (const k of keys) {
    try {
      const ranked = rankModels(await listModelsDetailed(k));
      if (ranked.length) { _models = { at: Date.now(), list: ranked }; return ranked; }
      lastErr = new Error('This key works but lists no text-generation Gemini models.');
    } catch (e) { lastErr = e; }
  }
  throw new Error(`Could not load the Gemini model list: ${lastErr.message}`);
}

/**
 * Models to try. A chosen model is used ALONE: if it fails the caller gets an error naming it, never a silent
 * switch. There is no automatic model selection: you must pick a model in Settings.
 */
async function modelChain(preferred) {
  let want = preferred || get('gemini_model') || '';
  if (want === 'auto') want = ''; // legacy value from older versions: treated as "nothing selected"
  if (!want) throw new Error('No Gemini model selected. Pick one in Settings (or the model dropdown in Chat).');
  const avail = await availableModels().catch(() => null); // listing failed: still try the chosen model directly
  if (avail && !avail.includes(want)) throw new Error(`The selected Gemini model "${want}" is not available for your API key. Pick another model in Settings.`);
  return [want];
}

function extractText(parsed) {
  const parts = parsed?.candidates?.[0]?.content?.parts || [];
  // Newer models also return "thought" parts; only keep the real answer.
  return parts.filter(p => p.text && !p.thought).map(p => p.text).join('');
}

/**
 * Call Gemini generateContent.
 * @param {string} prompt  the newest user message
 * @param {object} opts    { model, systemPrompt, maxTokens, jsonMode, history: [{role:'user'|'model', text}] }
 * @returns {Promise<string>} the answer text (use lastModel() to see which model answered)
 */
let _lastModel = null;
function lastModel() { return _lastModel; }

/** Like generate(), but returns { text, model } where model is the one that really answered. */
async function generateWithModel(prompt, opts = {}) {
  const pool = getPool();
  const chain = await modelChain(opts.model);
  const strict = true; // a chosen model is never replaced
  const deadline = Date.now() + DEADLINE_MS;
  const contents = [
    ...(opts.history || []).map(h => ({ role: h.role === 'user' ? 'user' : 'model', parts: [{ text: String(h.text) }] })),
    // `prompt` is a string (the usual case) or an array of Gemini parts (text + inlineData attachments).
    { role: 'user', parts: Array.isArray(prompt) ? prompt : [{ text: prompt }] },
  ];
  let lastErr = null;
  const estTokens = Math.round(JSON.stringify(contents).length / 4); // rough, only used in the "too big" message

  for (const model of chain) {
    const notFound = new Set(); // keys that answered 404 for this model during this request
    let tokenHits = 0;          // keys that refused this request for being over the per-minute input-token limit
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      if (Date.now() > deadline) throw new Error(lastErr ? `Gemini (${model}) is busy: ${lastErr}` : 'Gemini took too long. Try again in a minute.');
      const slot = pool.acquire(model, notFound);
      if (!slot) throw new Error('All Gemini keys are rejected. Check your keys in Settings.');
      // Every key is cooling down: wait for the first one to come back (bounded by the deadline) instead of hammering or giving up.
      if (!pool.free(model, notFound)) await sleep(Math.min(pool.waitMs(model), 10000, Math.max(0, deadline - Date.now())));
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      const body = {
        contents,
        ...(opts.systemPrompt ? { systemInstruction: { parts: [{ text: opts.systemPrompt }] } } : {}),
        generationConfig: {
          maxOutputTokens: opts.maxTokens || 8192,
          ...(opts.jsonMode ? { responseMimeType: 'application/json' } : {}),
        },
      };
      try {
        // Key goes in a header, not the URL, so it can't leak into error messages or logs.
        const { status, body: raw } = await httpsRequest('POST', url, { 'x-goog-api-key': slot.key }, body);
        if (status === 200) {
          const text = extractText(JSON.parse(raw));
          if (!text) { lastErr = 'empty response'; break; } // the chosen model is not retried with another one
          _lastModel = model;
          return { text, model };
        }
        if (status === 429) {
          const why = gmsg(raw);
          lastErr = 'rate limited' + (why ? ` (${why})` : '');
          if (/PerDay|per day|daily/i.test(raw)) {
            pool.markDailyExhausted(slot, model);
            if (pool.free(model)) { attempt--; continue; } // another key still has quota today: switch
            lastErr = 'daily quota used up on every key'; break;
          }
          if (/InputToken|input_token|TokensPerMinute/i.test(raw)) {
            // The request itself is too big for the per-minute token limit. Keys that share a limit (same Google project) all refuse it.
            pool.markCooldown(slot, 2000); // not this key's fault: do not lock it out for 25 s
            if (++tokenHits >= 2) {
              const err = new Error(`This request is about ${estTokens.toLocaleString('en-US')} tokens, more than the per-minute input limit your key(s) have for "${model}". More keys do not help when they share one limit (keys from the same Google project do). Send fewer or smaller files, wait a minute, or use a key with a higher tier.${why ? ` Google said: ${why}` : ''}`);
              err.fatal = true; throw err;
            }
            continue;
          }
          pool.markCooldown(slot, retryMs(raw)); // this key is limited per minute: switch to the next key
          attempt--; // waiting out a rate limit is not a failed attempt; the deadline bounds it
          continue;
        }
        if (status === 400 && /API_KEY_INVALID|API key not valid/i.test(raw)) { pool.markRejected(slot); lastErr = 'invalid key'; continue; }
        if (status === 401 || status === 403) { pool.markRejected(slot); lastErr = 'key rejected'; continue; }
        if (status === 404) {
          // One key/project may lack access to the model while the others have it: try the other keys before giving up.
          notFound.add(slot.index);
          const why = gmsg(raw);
          lastErr = `model ${model} is unavailable${why ? ` (Google said: ${why})` : ''}`;
          if (pool.slots.some(s => !notFound.has(s.index) && s.rejected_until <= Date.now())) continue;
          break;
        }
        if (status >= 500) { lastErr = `Google error ${status}`; await sleep(TRANSIENT_WAITS[Math.min(attempt, TRANSIENT_WAITS.length - 1)]); continue; }
        const err = new Error(`Gemini API error ${status}: ${raw.slice(0, 300)}`);
        err.fatal = true;
        throw err;
      } catch (e) {
        if (e.fatal) throw e;
        lastErr = e.message;
        if (attempt >= MAX_ATTEMPTS - 1) break;
        await sleep(2000);
      }
    }
  }
  throw new Error(strict ? `Gemini model "${chain[0]}" failed${lastErr ? `: ${lastErr}` : ''}. It was not replaced with another model.` : `All Gemini models and keys failed${lastErr ? ` (last problem: ${lastErr})` : ''}.`);
}
async function generate(prompt, opts) { return (await generateWithModel(prompt, opts)).text; }

/** Quick health check for one key: can it list models and answer a tiny prompt? */
async function testKey(apiKey) {
  const details = await listModelsDetailed(apiKey);
  const ranked = rankModels(details);
  if (!ranked.length) throw new Error('This key works but no usable Gemini chat models were found.');
  return { models: ranked };
}

module.exports = { generate, generateWithModel, lastModel, listModels, listModelsDetailed, availableModels, modelChain, poolStatus, testKey, invalidatePool, extractText };
