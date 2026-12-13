'use strict';
// TEST-ONLY stand-ins used when optional native/npm packages are not installed (never loaded by the app):
//   better-sqlite3 -> node:sqlite,  uuid -> crypto.randomUUID.   Usage: node -r ./scripts/test-support/shims.js scripts/<test>.js
const Module = require('module'), crypto = require('crypto');
const have = n => { try { require.resolve(n); return true; } catch { return false; } };
const shims = {};
if (!have('better-sqlite3')) {
  const { DatabaseSync } = require('node:sqlite');
  shims['better-sqlite3'] = class {
    constructor(p) { this.d = new DatabaseSync(p); this.depth = 0; }
    pragma(s) { this.d.exec('PRAGMA ' + s); } exec(s) { this.d.exec(s); } close() { this.d.close(); }
    prepare(sql) { const st = this.d.prepare(sql); return { get: (...a) => st.get(...a), all: (...a) => st.all(...a), run: (...a) => { const r = st.run(...a); return { changes: Number(r.changes), lastInsertRowid: r.lastInsertRowid }; } }; }
    transaction(fn) { return (...args) => { const n = this.depth++; this.d.exec(n ? `SAVEPOINT s${n}` : 'BEGIN'); try { const r = fn(...args); this.d.exec(n ? `RELEASE s${n}` : 'COMMIT'); return r; } catch (e) { this.d.exec(n ? `ROLLBACK TO s${n}` : 'ROLLBACK'); throw e; } finally { this.depth--; } }; }
  };
}
if (!have('uuid')) shims.uuid = { v4: () => crypto.randomUUID() };
if (!have('express')) {
  shims.express = require('./express-lite');
}
if (Object.keys(shims).length) {
  const load = Module._load;
  Module._load = function (r, ...a) { return Object.prototype.hasOwnProperty.call(shims, r) ? shims[r] : load.call(this, r, ...a); };
  console.log('[test shims active]', Object.keys(shims).join(', '));
}
