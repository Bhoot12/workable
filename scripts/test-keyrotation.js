'use strict';
// Key-rotation tests against a mocked Google API (no network, no database needed).
//   node scripts/test-keyrotation.js
const path = require('path'), Module = require('module'), https = require('https'), { EventEmitter } = require('events');
const SRC = path.join(__dirname, '..', 'src');

// stub the settings module so client.js loads without better-sqlite3
let store = {};
const settingsPath = path.join(SRC, 'db', 'settings.js');
const fake = new Module(settingsPath); fake.filename = settingsPath; fake.loaded = true;
fake.exports = { get: k => store[k] ?? null, getJson: k => { try { return JSON.parse(store[k] || 'null'); } catch { return null; } }, set() {}, setJson() {} };
require.cache[settingsPath] = fake;

// shrink waits so the suite runs in seconds (cooldown bookkeeping still uses real Date.now)
const realSetTimeout = global.setTimeout;
global.setTimeout = (f, ms, ...a) => realSetTimeout(f, Math.min(ms, 15), ...a);

let handler = () => ({ status: 200, body: '{}' }), calls = [];
https.request = (url, opts, cb) => {
  const req = new EventEmitter(); let data = '';
  req.write = d => { data += d; }; req.setTimeout = () => {}; req.destroy = () => {};
  req.end = () => realSetTimeout(() => {
    const url_ = String(url);
    if (url_.includes('/models?')) { const res = new EventEmitter(); cb(res); res.emit('data', Buffer.from(JSON.stringify({ models: [{ name: 'models/gemini-3.5-flash', supportedGenerationMethods: ['generateContent'] }] }))); res.emit('end'); return; }
    const key = opts.headers['x-goog-api-key']; calls.push(key);
    const r = handler({ key, data, n: calls.length }); const res = Object.assign(new EventEmitter(), { statusCode: r.status }); cb(res); res.emit('data', Buffer.from(r.body)); res.emit('end');
  }, 0);
  return req;
};
const OK = { status: 200, body: JSON.stringify({ candidates: [{ content: { parts: [{ text: 'hello' }] } }] }) };
const E429 = (id, extra = '') => ({ status: 429, body: JSON.stringify({ error: { code: 429, message: 'quota ' + extra, details: [{ violations: [{ quotaId: id }] }] } }) });
const MIN = E429('GenerateRequestsPerMinutePerProjectPerModel-FreeTier'), DAY = E429('GenerateRequestsPerDayPerProjectPerModel-FreeTier');
const TOK = E429('GenerateContentInputTokensPerModelPerMinute-FreeTier');

let pass = 0, fail = 0;
const ok = (name, c) => { c ? pass++ : fail++; console.log((c ? '  ok   ' : '  FAIL ') + name); };
const fresh = keys => { Object.keys(require.cache).filter(k => k.includes(path.join('gemini', 'client.js')) || k.includes(path.join('gemini', 'pool.js'))).forEach(k => delete require.cache[k]);
  store = { gemini_keys: JSON.stringify(keys), gemini_model: 'gemini-3.5-flash' }; calls = []; return require(path.join(SRC, 'gemini', 'client.js')); };
const run = async (client, p = 'hi') => { try { return { text: (await client.generate(p)) }; } catch (e) { return { err: e.message }; } };
const K = ['k1', 'k2', 'k3', 'k4', 'k5'];

(async () => {
  console.log('1. first 3 keys per-minute limited, 4th works');
  let c = fresh(K); handler = ({ key }) => ['k1', 'k2', 'k3'].includes(key) ? MIN : OK;
  let r = await run(c); ok('answers', r.text === 'hello'); ok('used k1..k4 in order', calls.join() === 'k1,k2,k3,k4');

  console.log('2. ALL five keys limited at first, quota frees up after 7 calls (must wait, not give up)');
  c = fresh(K); handler = ({ n }) => n <= 7 ? MIN : OK;
  r = await run(c); ok('eventually answers instead of "rate limited"', r.text === 'hello'); if (r.err) console.log('       got:', r.err);

  console.log('3. key 1 gets 404 for the model (project without access), other keys fine');
  c = fresh(K); handler = ({ key }) => key === 'k1' ? { status: 404, body: '{"error":{"message":"models/gemini-3.5-flash is not found for this project"}}' } : OK;
  r = await run(c); ok('rotates to the next key on 404', r.text === 'hello'); if (r.err) console.log('       got:', r.err);

  console.log('4. 404 on every key -> clear error that includes Google\'s own words');
  c = fresh(K); handler = () => ({ status: 404, body: '{"error":{"message":"models/gemini-3.5-flash is no longer available"}}' });
  r = await run(c); ok('fails', !!r.err); ok('tries each key once at most', calls.length <= 5); ok('shows Google\'s reason', /no longer available/.test(r.err || ''));

  console.log('5. request too big for the per-minute INPUT TOKEN limit (same on every key)');
  c = fresh(K); handler = () => TOK; r = await run(c, 'x'.repeat(2_000_000));
  ok('fails fast (<= 3 calls, not 30)', calls.length <= 3); ok('says the request is too big and rotation cannot help', /too (big|large)|tokens/i.test(r.err || '')); if (r.err) console.log('       got:', r.err.slice(0, 160));
  calls = []; handler = () => OK; r = await run(c);
  ok('a small request right after still works at once on the first key', r.text === 'hello' && calls.length === 1);

  console.log('6. daily quota gone on k1,k2 -> go to k3; they stay skipped on the next request');
  c = fresh(K); handler = ({ key }) => ['k1', 'k2'].includes(key) ? DAY : OK;
  r = await run(c); ok('answers via k3', r.text === 'hello' && calls.join() === 'k1,k2,k3'); calls = []; await run(c); ok('next request goes straight to k3', calls.join() === 'k3');
  const { KeyPool } = require(path.join(SRC, 'gemini', 'pool.js')); const kp = new KeyPool(['a']); kp.markDailyExhausted(kp.slots[0], 'm'); const hrs = (kp.slots[0].daily_exhausted.m - Date.now()) / 3.6e6; ok('daily reset is between now and 24h away (midnight Pacific)', hrs > 0 && hrs <= 24);

  console.log('7. all keys rejected (401) -> clear message');
  c = fresh(K); handler = () => ({ status: 403, body: '{}' }); r = await run(c); ok('tells the user keys are rejected', /reject|invalid|key/i.test(r.err || ''));

  console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
})();
