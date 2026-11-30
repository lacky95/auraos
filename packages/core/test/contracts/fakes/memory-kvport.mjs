// An in-memory `KvPort` (core/src/types/kvPort.ts): the storage port a key owner gets from the
// composition root (A3 part 2). `writes` records every write as { op, ns, key } (state ownership).
export function memoryKvPort() {
  const data = new Map();
  const writes = [];
  const id = (ns, key) => `${ns}\u0000${key}`;
  const tick = () => new Promise((r) => setImmediate(r));
  return {
    data, writes,
    async get(ns, key) { await tick(); const r = data.get(id(ns, key)); return r ? structuredClone(r) : null; },
    async getValue(ns, key) { await tick(); const r = data.get(id(ns, key)); return r ? structuredClone(r.value) : null; },
    async set(ns, key, value) { await tick(); const r = { value: structuredClone(value), updatedAt: Date.now() }; data.set(id(ns, key), r); writes.push({ op: 'set', ns, key }); return structuredClone(r); },
    async del(ns, key) { await tick(); writes.push({ op: 'del', ns, key }); return data.delete(id(ns, key)); },
    async exists(ns, key) { await tick(); return data.has(id(ns, key)); },
    async list(ns, { limit } = {}) { await tick(); const keys = [...data.keys()].filter((k) => k.startsWith(`${ns}\u0000`)).map((k) => k.slice(ns.length + 1)); return limit ? keys.slice(0, limit) : keys; },
  };
}
