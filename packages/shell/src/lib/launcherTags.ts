/**
 * Launcher tags (owner decision D1):
 *
 *   • Built-in tags come from the manifest `category`, shown with a readable
 *     name. Read-only: they can't be renamed, deleted or assigned. Their
 *     place in the strip can change like any tag's (owner 2026-12-30).
 *   • User tags are the per-user pref `launcher-tags` (D4), shape and pure
 *     operations in lib/launcherTagOps.ts: rename (onto an existing tag only
 *     after the user's yes: a merge), delete, per-app checkboxes, and the
 *     strip order (drag, Move left / right) of every tag.
 *
 * Boot data is the launcher's SSR blob `#launcher-tags-state`
 * ({ value, userId, updatedAt }); writes are conditional on the version
 * (lib/userPrefStore.ts), other tabs follow through `kv:changed`.
 */
import { watchUserPref } from './userPrefSync.ts';
import { createUserPrefStore, type UserPrefStore } from './userPrefStore.ts';
import { normalizeUserTags, type UserTags } from './launcherTagOps.ts';

export * from './launcherTagOps.ts';

export const LAUNCHER_TAGS_PREF = 'launcher-tags';

type Listener = (s: UserTags) => void;
let store: UserPrefStore<UserTags> | null = null;

function start(): UserPrefStore<UserTags> {
  if (store) return store;
  let boot: { value?: unknown; userId?: unknown; updatedAt?: unknown } = {};
  const el = document.getElementById('launcher-tags-state');
  if (el?.textContent) {
    try { boot = JSON.parse(el.textContent) as typeof boot; } catch { /* empty tags */ }
  }
  const s = createUserPrefStore<UserTags>({
    key: LAUNCHER_TAGS_PREF,
    value: boot.value,
    updatedAt: typeof boot.updatedAt === 'number' ? boot.updatedAt : null,
    normalize: normalizeUserTags,
  });
  store = s;
  watchUserPref(LAUNCHER_TAGS_PREF, typeof boot.userId === 'string' ? boot.userId : null, (value) => s.receive(value));
  return s;
}

export function getUserTags(): UserTags {
  return start().get();
}

/** Applies an operation, stores the result and tells the listeners. */
export function updateUserTags(op: (s: UserTags) => UserTags): UserTags {
  return start().update(op);
}

export function onUserTags(fn: Listener): () => void {
  return start().subscribe(fn);
}
