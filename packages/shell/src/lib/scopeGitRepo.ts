import { defaultKv } from '@aura/kv-store';
import { ownerUserId } from '@aura/core';

/**
 * The optional remote git URL of a writable scope (D9 S2: the one owner of the `os:scopes/<scope>`
 * record; the scope routes go through it, never through the KV directly). `global` and the owner's
 * `user` scope (D116 M1: keyed by the owner's id) only; `system` is immutable.
 */
export type ScopeKv = Pick<ReturnType<typeof defaultKv>, 'getValue' | 'set' | 'close'>;

const KV_KEYS: Readonly<Record<string, () => string>> = Object.freeze({
  global: () => 'scopes/global',
  user: () => `scopes/users/${ownerUserId()}`,
});

/** The `os` key of a writable scope's record; null for any other id. */
export function scopeRecordKey(id: string): string | null {
  return Object.prototype.hasOwnProperty.call(KV_KEYS, id) ? KV_KEYS[id]!() : null;
}

/** The scope's git URL, or null (unknown scope, none set, or an unreadable record). */
export async function getScopeGitRepo(id: string, kv: () => ScopeKv = defaultKv): Promise<string | null> {
  const key = scopeRecordKey(id);
  if (!key) return null;
  const c = kv();
  try {
    const val = await c.getValue<{ gitRepo?: unknown }>('os', key);
    return typeof val?.gitRepo === 'string' ? val.gitRepo : null;
  } catch {
    return null;
  } finally {
    await c.close().catch(() => undefined);
  }
}

/** Set (a URL) or clear (null) a writable scope's git URL, keeping the record's other fields. Throws for any other scope. */
export async function setScopeGitRepo(id: string, url: string | null, kv: () => ScopeKv = defaultKv): Promise<void> {
  const key = scopeRecordKey(id);
  if (!key) throw new Error(`scope ${id} has no writable record`);
  const c = kv();
  try {
    const current = (await c.getValue<Record<string, unknown>>('os', key)) ?? {};
    if (url === null) {
      const { gitRepo: _removed, ...rest } = current;
      await c.set('os', key, rest);
    } else {
      await c.set('os', key, { ...current, gitRepo: url });
    }
  } finally {
    await c.close().catch(() => undefined);
  }
}
