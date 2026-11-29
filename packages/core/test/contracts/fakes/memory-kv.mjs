// An in-memory key-value fake: the stand-in for the A3 storage port (`KvPort`,
// plan §4) until Stage 0 freezes it. It speaks the subset of the `Redis`
// client the existing owners use today (strings with PX expiry, hashes, sets,
// sorted sets, SCAN, MULTI, EVAL), in one process, with no socket.
//
//   memoryKv({ now, scripts })
//     now       the fake clock (ms); expiry is read against it
//     scripts   EVAL emulations by the script's sha256 (fakes/lua.mjs)
//
// `writes` records every write as { op, key } (state ownership: a suite
// checks a module writes only its own keys). Every async method yields once
// before it acts, like a network client, so two concurrent callers really
// interleave (compare-and-set cases). A script runs synchronously: atomic,
// as on Valkey.
//
// EVAL is the seam gap this fake makes visible: a module that keeps its
// atomicity in Lua can only run on a port that executes that Lua. Unknown
// scripts throw `kv-unknown-script` (a changed script fails loudly instead of
// passing against a stale emulation).

import { createHash } from 'node:crypto';

const tick = () => new Promise((r) => setImmediate(r));
const str = (v) => (typeof v === 'string' ? v : String(v));

export function memoryKv({ now = Date.now, scripts = {} } = {}) {
  /** key → { type, value, expiresAt? } */
  const data = new Map();
  const writes = [];

  const live = (key) => {
    const e = data.get(key);
    if (!e) return undefined;
    if (e.expiresAt !== undefined && now() >= e.expiresAt) { data.delete(key); return undefined; }
    return e;
  };
  const typed = (key, type, create) => {
    const e = live(key);
    if (e) {
      if (e.type !== type) throw new Error(`WRONGTYPE ${key} holds a ${e.type}`);
      return e;
    }
    if (!create) return undefined;
    const fresh = { type, value: type === 'hash' ? new Map() : type === 'set' ? new Set() : type === 'zset' ? new Map() : '' };
    data.set(key, fresh);
    return fresh;
  };
  const wrote = (op, key) => writes.push({ op, key });
  const dropIfEmpty = (key, e) => { if (e && e.type !== 'string' && e.value.size === 0) data.delete(key); };

  // ── synchronous primitives (scripts use these) ─────────────────────────────
  const s = {
    get: (key) => { const e = typed(key, 'string'); return e ? e.value : null; },
    set: (key, value, ...opts) => {
      let px;
      let nx = false;
      for (let i = 0; i < opts.length; i++) {
        const o = String(opts[i]).toUpperCase();
        if (o === 'PX') px = Number(opts[++i]);
        else if (o === 'EX') px = Number(opts[++i]) * 1000;
        else if (o === 'NX') nx = true;
      }
      if (nx && live(key)) return null;
      data.set(key, { type: 'string', value: str(value), ...(px !== undefined ? { expiresAt: now() + px } : {}) });
      wrote('set', key);
      return 'OK';
    },
    del: (...keys) => { let n = 0; for (const k of keys) if (live(k)) { data.delete(k); n++; wrote('del', k); } return n; },
    exists: (...keys) => keys.filter((k) => live(k)).length,
    incr: (key) => {
      const e = typed(key, 'string');
      const n = (e ? Number(e.value) : 0) + 1;
      data.set(key, { type: 'string', value: String(n), ...(e?.expiresAt !== undefined ? { expiresAt: e.expiresAt } : {}) });
      wrote('incr', key);
      return n;
    },
    pexpire: (key, ms) => { const e = live(key); if (!e) return 0; e.expiresAt = now() + Number(ms); wrote('pexpire', key); return 1; },
    pttl: (key) => { const e = live(key); if (!e) return -2; return e.expiresAt === undefined ? -1 : e.expiresAt - now(); },
    hget: (key, f) => typed(key, 'hash')?.value.get(f) ?? null,
    hset: (key, ...rest) => {
      const pairs = rest.length === 1 && typeof rest[0] === 'object' ? Object.entries(rest[0]) : chunk(rest);
      const e = typed(key, 'hash', true);
      let added = 0;
      for (const [f, v] of pairs) { if (!e.value.has(f)) added++; e.value.set(f, str(v)); }
      wrote('hset', key);
      return added;
    },
    hdel: (key, ...fs) => {
      const e = typed(key, 'hash');
      if (!e) return 0;
      let n = 0;
      for (const f of fs) if (e.value.delete(f)) n++;
      if (n) wrote('hdel', key);
      dropIfEmpty(key, e);
      return n;
    },
    hgetall: (key) => Object.fromEntries(typed(key, 'hash')?.value ?? []),
    hexists: (key, f) => (typed(key, 'hash')?.value.has(f) ? 1 : 0),
    hlen: (key) => typed(key, 'hash')?.value.size ?? 0,
    sadd: (key, ...ms) => { const e = typed(key, 'set', true); let n = 0; for (const m of ms) if (!e.value.has(m)) { e.value.add(str(m)); n++; } wrote('sadd', key); return n; },
    srem: (key, ...ms) => {
      const e = typed(key, 'set');
      if (!e) return 0;
      let n = 0;
      for (const m of ms) if (e.value.delete(m)) n++;
      if (n) wrote('srem', key);
      dropIfEmpty(key, e);
      return n;
    },
    smembers: (key) => [...(typed(key, 'set')?.value ?? [])],
    sismember: (key, m) => (typed(key, 'set')?.value.has(m) ? 1 : 0),
    zadd: (key, ...rest) => {
      const e = typed(key, 'zset', true);
      let n = 0;
      for (const [score, m] of chunk(rest)) { if (!e.value.has(m)) n++; e.value.set(str(m), Number(score)); }
      wrote('zadd', key);
      return n;
    },
    zrem: (key, ...ms) => {
      const e = typed(key, 'zset');
      if (!e) return 0;
      let n = 0;
      for (const m of ms) if (e.value.delete(m)) n++;
      if (n) wrote('zrem', key);
      dropIfEmpty(key, e);
      return n;
    },
    zrange: (key, start, stop) => {
      const all = [...(typed(key, 'zset')?.value ?? [])].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1)).map(([m]) => m);
      const len = all.length;
      const from = Number(start) < 0 ? len + Number(start) : Number(start);
      const to = Number(stop) < 0 ? len + Number(stop) : Number(stop);
      return all.slice(Math.max(0, from), to + 1);
    },
    keys: (pattern = '*') => [...data.keys()].filter((k) => live(k) && glob(pattern).test(k)).sort(),
  };

  const evalScript = (script, numKeys, ...rest) => {
    const sha = createHash('sha256').update(script).digest('hex');
    const fn = scripts[sha];
    if (!fn) {
      const err = new Error(`memory-kv: unknown script ${sha.slice(0, 12)} (${script.trim().split('\n')[0].slice(0, 60)}): the fake has no emulation of it; add one in fakes/lua.mjs`);
      err.code = 'kv-unknown-script';
      throw err;
    }
    const n = Number(numKeys);
    return fn(s, rest.slice(0, n).map(str), rest.slice(n).map(str));
  };

  const client = {
    writes,
    /** The fake's own view, for assertions (not a module port). */
    peek: { get: (k) => s.get(k), keys: (p) => s.keys(p), hgetall: (k) => s.hgetall(k), smembers: (k) => s.smembers(k), pttl: (k) => s.pttl(k) },
    /** Test setup that is not the module writing: excluded from `writes`. */
    seed(fn) { const mark = writes.length; fn(s); writes.splice(mark); },
    async flushall() { data.clear(); return 'OK'; },
    async eval(script, numKeys, ...rest) { await tick(); return evalScript(script, numKeys, ...rest); },
    async scan(cursor, ...opts) {
      await tick();
      let pattern = '*';
      for (let i = 0; i < opts.length; i++) if (String(opts[i]).toUpperCase() === 'MATCH') pattern = opts[++i];
      return ['0', s.keys(pattern)];
    },
    multi() {
      const ops = [];
      const chain = new Proxy({}, {
        get(_t, name) {
          if (name === 'exec') return async () => { await tick(); return ops.map(([op, args]) => [null, s[op](...args)]); };
          if (!(name in s)) throw new Error(`memory-kv: multi().${String(name)} is not supported`);
          return (...args) => { ops.push([name, args]); return chain; };
        },
      });
      return chain;
    },
    disconnect() {},
    async quit() { return 'OK'; },
  };
  for (const [name, fn] of Object.entries(s)) client[name] = async (...args) => { await tick(); return fn(...args); };
  return client;
}

function chunk(list) {
  const out = [];
  for (let i = 0; i + 1 < list.length; i += 2) out.push([list[i], list[i + 1]]);
  return out;
}

function glob(pattern) {
  return new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
}
