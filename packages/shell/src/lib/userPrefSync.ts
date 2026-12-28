/**
 * Browser side of a per-user preference (core USER_PREF_KEYS, D46): the
 * caller's own value at `/api/kv/os/<key>`. Writes PUT `{ value }`; the
 * server stores it under `user/<userId>/prefs` and emits `kv:changed` with
 * that `userId`, which other tabs and devices of the same user follow.
 */
import { osEvents } from './osEvents.ts';

/** Writes the caller's own value. Best effort: a failure is logged, the local state stays. */
export async function putUserPref(key: string, value: unknown): Promise<boolean> {
  try {
    const res = await fetch(`/api/kv/os/${encodeURIComponent(key)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value }),
      keepalive: true,
    });
    if (!res.ok) console.warn(`[userPref] PUT ${key} failed: ${res.status}`);
    return res.ok;
  } catch (err) {
    console.warn(`[userPref] PUT ${key} errored: ${(err as Error).message}`);
    return false;
  }
}

/**
 * Calls `fn` with each new value of `key` (null when deleted). `userId` is the
 * page's user: an event that names another user is not ours.
 */
export function watchUserPref(key: string, userId: string | null, fn: (value: unknown) => void): () => void {
  return osEvents?.subscribe('kv:changed', (ev) => {
    const e = ev as { namespace?: unknown; key?: unknown; value?: unknown; userId?: unknown };
    if (e.namespace !== 'os' || e.key !== key) return;
    if (userId && typeof e.userId === 'string' && e.userId !== userId) return;
    fn(e.value ?? null);
  }) ?? (() => undefined);
}
