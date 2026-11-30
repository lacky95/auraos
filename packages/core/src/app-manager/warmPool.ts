/**
 * Warm-pool identity and refill rules (hotfix 2026-11-30, forward-port of
 * f9d73ca6): pure helpers of AppManager's pool claim, spawn context and
 * refill. A leaf module (D97): it imports no AppManager code.
 */
import type { AppInstance } from '../types/instance.js';
import { ROOT_SPAWN_IDENTITY, type SpawnIdentity } from '../identity/types.js';
import { isNonRootIdentity, isSessionIdentity } from '../runtimes/spawn/identityArgs.js';

/**
 * Stream T: the identity a System Terminal actually runs as for a user, given
 * the user's session identity and whether the owner's Private Home it gets
 * still awaits ownership (AppManager ownerHomeAwaitsOwnership). The session
 * identity, except while the owner's Private Home is still root's: root inside
 * the deploy migration window (`windowOpen`), else null (not started). One
 * rule for a fresh start (spawnContext) and a warm-pool claim (Finding A).
 */
export function sessionHostEffectiveIdentity(
  identity: SpawnIdentity, homeAwaitsOwnership: boolean, windowOpen: () => boolean,
): SpawnIdentity | null {
  if (!isNonRootIdentity(identity) || !homeAwaitsOwnership) return identity;
  return windowOpen() ? { ...ROOT_SPAWN_IDENTITY, userId: identity.userId! } : null;
}

/**
 * Finding A: whether a warm-pool member's latched identity (its spawn's, or
 * read back from its container on adoption) is exactly `want`. A member
 * warmed under another identity (e.g. root, inside the deploy window) is never
 * handed out.
 */
export function poolMemberIdentityMatches(inst: Pick<AppInstance, 'runAs' | 'uid' | 'gid'>, want: SpawnIdentity | null): boolean {
  if (!want) return false;
  const runAs = isSessionIdentity(want) ? 'user' : isNonRootIdentity(want) ? 'app' : 'root';
  return (inst.runAs ?? 'root') === runAs && (inst.uid ?? 0) === want.uid && (inst.gid ?? 0) === want.gid;
}

/**
 * Warm-pool refill backoff: after `failures` consecutive failed refill spawns
 * of an app, the delay before the next one: 5 s doubling to at most 10 min;
 * from REFILL_MAX_FAILURES on, null: refills pause until a spawn of that app
 * succeeds (a user's start, or the next shell start). A spawn that fails every
 * time no longer runs every reconcile tick.
 */
export const REFILL_BACKOFF_BASE_MS = 5_000;
export const REFILL_BACKOFF_MAX_MS = 10 * 60_000;
export const REFILL_MAX_FAILURES = 10;
export function refillBackoffDelay(failures: number): number | null {
  if (failures <= 0) return 0;
  if (failures >= REFILL_MAX_FAILURES) return null;
  return Math.min(REFILL_BACKOFF_BASE_MS * 2 ** (failures - 1), REFILL_BACKOFF_MAX_MS);
}
