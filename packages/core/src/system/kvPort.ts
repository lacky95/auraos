/**
 * The live storage port (D97 A3 part 2, `types/kvPort.ts`): what the composition root hands a key owner
 * instead of the owner calling `defaultKv()` itself (Phase 8 8.B). Each call opens a client and closes it
 * after the call, exactly as the owners did inline, so connection behaviour is unchanged.
 */
import { defaultKv } from '@aura/kv-store';
import type { KvPort } from '../types/kvPort.js';

export function perCallKvPort(open: () => ReturnType<typeof defaultKv> = defaultKv): KvPort {
  const call = async <R>(fn: (kv: ReturnType<typeof defaultKv>) => Promise<R>): Promise<R> => {
    const kv = open();
    try { return await fn(kv); } finally { await kv.close().catch(() => undefined); }
  };
  return {
    get<T = unknown>(ns: string, key: string) { return call((kv) => kv.get<T>(ns, key)); },
    getValue<T = unknown>(ns: string, key: string) { return call((kv) => kv.getValue<T>(ns, key)); },
    set<T = unknown>(ns: string, key: string, value: T) { return call((kv) => kv.set<T>(ns, key, value)); },
    del(ns: string, key: string) { return call((kv) => kv.del(ns, key)); },
    exists(ns: string, key: string) { return call((kv) => kv.exists(ns, key)); },
    list(ns: string, opts?: { limit?: number }) { return call((kv) => kv.list(ns, opts)); },
  };
}
