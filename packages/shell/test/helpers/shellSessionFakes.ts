// D163 test fakes: an in-memory KV with the real namespace and key checks
// (each call yields, so concurrent requests really interleave), a shell
// session store with the kernel's ownership rule (a user sees only its own
// records; core test/shell-sessions.test.mjs pins the real store), and the
// event recorder.
import assert from 'node:assert/strict';
import * as core from '@aura/core';
import { isValidKey, isValidNamespace, type KvValue } from '@aura/kv-store';
import { createShellWorkspaces } from '../../src/lib/shellWorkspaces.ts';

const tick = () => new Promise<void>((r) => setImmediate(r));

export function memoryKv() {
  const m = new Map<string, KvValue>();
  let t = 1_000;
  const kv = {
    async get<T = unknown>(ns: string, key: string): Promise<KvValue<T> | null> {
      await tick();
      return (m.get(`${ns}:${key}`) as KvValue<T> | undefined) ?? null;
    },
    async set<T = unknown>(ns: string, key: string, value: T): Promise<KvValue<T>> {
      assert.ok(isValidNamespace(ns), `namespace ${ns}`);
      assert.ok(isValidKey(key), `key ${key}`);
      await tick();
      const e = { value: JSON.parse(JSON.stringify(value)) as T, updatedAt: ++t };
      m.set(`${ns}:${key}`, e);
      return e;
    },
    async del(ns: string, key: string): Promise<boolean> {
      await tick();
      return m.delete(`${ns}:${key}`);
    },
  };
  return { m, kv };
}

export function fakeShells() {
  const recs = new Map<string, core.ShellSessionRecord>();
  let n = 0;
  const k = (u: string, id: string) => `${u}|${id}`;
  const store = {
    recs,
    async list(userId: string) {
      const own = [...recs.values()].filter((r) => r.userId === userId && r.id !== 'default');
      return [recs.get(k(userId, 'default')) ?? { id: 'default', userId, osSessionId: 'default', createdAt: 0, lastAttachedAt: 0 }, ...own];
    },
    async get(userId: string, id: string) {
      if (id === 'default') return (await store.list(userId))[0]!;
      return recs.get(k(userId, id)) ?? null;
    },
    async create(userId: string, opts: { name?: string | null } = {}) {
      const id = `sh-${String(++n).padStart(16, 'A')}`;
      const rec: core.ShellSessionRecord = { id, userId, osSessionId: 'default', createdAt: n, lastAttachedAt: n, ...(opts.name ? { name: opts.name.trim() } : {}) };
      recs.set(k(userId, id), rec);
      return rec;
    },
    async rename(userId: string, id: string, name: string | null) {
      const norm = core.normalizeShellSessionName(name);
      if (norm === undefined) throw Object.assign(new Error('invalid shell name'), { code: 'SHELL_SESSION_INVALID_NAME', status: 400 });
      const rec = await store.get(userId, id);
      if (!rec) return null;
      const { name: _old, ...rest } = rec;
      const next = { ...rest, ...(norm ? { name: norm } : {}) };
      recs.set(k(userId, id), next);
      return next;
    },
    async delete(userId: string, id: string) {
      if (id === 'default') throw Object.assign(new Error('protected'), { code: 'SHELL_SESSION_DEFAULT_PROTECTED', status: 409 });
      return recs.delete(k(userId, id));
    },
  };
  return store;
}

export function setup() {
  const mem = memoryKv();
  const shells = fakeShells();
  const ws = createShellWorkspaces({ kv: () => mem.kv, shells: () => shells });
  return { mem, shells, ws };
}

/** Record OsEventBus emits of the given types until `stop()`. */
export function recordEvents(types: string[]) {
  const seen: Array<{ type: string; ev: Record<string, unknown> }> = [];
  const bus = core.OsEventBus as unknown as { on(t: string, f: (e: unknown) => void): void; off(t: string, f: (e: unknown) => void): void };
  const fns = types.map((type) => {
    const f = (ev: unknown) => seen.push({ type, ev: ev as Record<string, unknown> });
    bus.on(type, f);
    return [type, f] as const;
  });
  return { seen, stop: () => { for (const [t, f] of fns) bus.off(t, f); } };
}

export const doc = (members: string[][], active = 'ws-1') => ({
  workspaces: members.map((m, i) => ({ id: `ws-${i + 1}`, name: `WS ${i + 1}`, layoutId: 'tiling', members: m })),
  activeWorkspaceId: active,
});
