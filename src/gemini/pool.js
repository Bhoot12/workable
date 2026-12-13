'use strict';
// Key rotation pool — ported from gateway/keygateway/pool.py
// Keys are addressed by slot index. Acquire prefers the first free slot.
// 429/min → cooldown; 429/day → exhausted until midnight; 401/403 → rejected 6 h.

const DAY_MS = 86400 * 1000;
const REJECT_MS = 6 * 3600 * 1000;
const COOLDOWN_MS = 25 * 1000;

class KeyPool {
  constructor(keys) {
    this.slots = keys.map((k, i) => ({
      index: i,
      key: k,
      cooldown_until: 0,  // epoch ms
      daily_exhausted: {}, // model -> epoch ms
      rejected_until: 0,
    }));
  }

  /** `avoid`: slot indexes already tried (and failed) in this request; they are skipped while another key is usable. */
  acquire(model, avoid) {
    const now = Date.now();
    for (const slot of this.slots) {
      if (avoid && avoid.has(slot.index)) continue;
      if (slot.rejected_until > now) continue;
      if (slot.cooldown_until > now) continue;
      const ex = slot.daily_exhausted[model] || 0;
      if (ex > now) continue;
      return slot;
    }
    // Nothing free: return the key that frees up soonest (callers wait for it, see waitMs)
    const available = this.slots
      .filter(s => s.rejected_until <= now && !(avoid && avoid.has(s.index)))
      .sort((a, b) => {
        const wa = Math.max(a.cooldown_until, a.daily_exhausted[model] || 0);
        const wb = Math.max(b.cooldown_until, b.daily_exhausted[model] || 0);
        return wa - wb;
      });
    return available[0] || null;
  }

  /** A key usable for this model right now, or null (acquire() would return the soonest even if not free). */
  free(model, avoid) {
    const now = Date.now();
    return this.slots.find(s => !(avoid && avoid.has(s.index)) && s.rejected_until <= now && s.cooldown_until <= now && (s.daily_exhausted[model] || 0) <= now) || null;
  }

  markDailyExhausted(slot, model) {
    // Gemini daily quotas reset at midnight Pacific Time.
    const t = Date.now();
    const f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hourCycle: 'h23', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(t);
    const v = type => Number(f.find(x => x.type === type).value);
    slot.daily_exhausted[model] = t + (86400 - (v('hour') * 3600 + v('minute') * 60 + v('second'))) * 1000;
  }

  /** ms until some usable key is free for this model (0 if one already is). Used to wait instead of giving up. */
  waitMs(model) {
    const now = Date.now();
    const times = this.slots.filter(s => s.rejected_until <= now).map(s => Math.max(s.cooldown_until, s.daily_exhausted[model] || 0));
    return times.length ? Math.max(0, Math.min(...times) - now) : 0;
  }

  markCooldown(slot, ms = COOLDOWN_MS) { slot.cooldown_until = Math.max(slot.cooldown_until, Date.now() + ms); }
  markRejected(slot) { slot.rejected_until = Date.now() + REJECT_MS; }

  status() {
    const now = Date.now();
    return this.slots.map(s => ({
      slot: s.index + 1,
      key_hint: s.key.slice(0, 8) + '…',
      cooling: s.cooldown_until > now,
      rejected: s.rejected_until > now,
      exhausted_models: Object.keys(s.daily_exhausted).filter(m => s.daily_exhausted[m] > now),
    }));
  }
}

module.exports = { KeyPool };
