/**
 * The storage port (D97 A3 part 2, Phase 8 Stage 0; frozen for stream B).
 * Foundation leaf: no import at all (rule `contract-data-only`).
 *
 * Each key owner (a module with a `keys.ts`) receives a `KvPort` from the
 * composition root (`bootSystem()`) instead of calling `defaultKv()`; after
 * stream B, `defaultKv()` appears only inside `system/` and `@aura/kv-store`.
 * The shapes are those of `@aura/kv-store`'s `KvClient` (the live
 * implementation satisfies this interface structurally, no adapter), and the
 * in-memory fake of the module contract suites implements the same
 * methods. Owners that need Valkey scripting (the approvals compare-and-set)
 * keep their dedicated Redis port; this port is plain key/value.
 *
 * dep-check:ports KvPort
 */

/** A stored value with its wall-clock write time (ms), as `KvClient` stores it. */
export interface KvRecord<T = unknown> {
  value: T;
  updatedAt: number;
}

/** A namespace: `os`, `app/<appId>`, `context:<scope>`, `user/<id>` (validated by `@aura/kv-store`). */
export type KvNamespaceName = string;

export interface KvPort {
  get<T = unknown>(ns: KvNamespaceName, key: string): Promise<KvRecord<T> | null>;
  getValue<T = unknown>(ns: KvNamespaceName, key: string): Promise<T | null>;
  set<T = unknown>(ns: KvNamespaceName, key: string, value: T): Promise<KvRecord<T>>;
  del(ns: KvNamespaceName, key: string): Promise<boolean>;
  exists(ns: KvNamespaceName, key: string): Promise<boolean>;
  list(ns: KvNamespaceName, opts?: { limit?: number }): Promise<string[]>;
}

