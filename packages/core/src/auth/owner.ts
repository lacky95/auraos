/**
 * D116 M1 (a contract leaf): who the owner is, for synchronous callers.
 *
 * The owner is the account the sealed owner index (`ident:owner`, `ValkeyUserStore.ensureOwnerId`) names;
 * its privileges come from its own MAC'd record (`role: 'owner'`), never from an id value. `ownerUserId()`
 * places or attributes the owner's state (the user scope, the owner's warm pool, an operator action done as
 * the owner); it is never a privilege decision (those ask `users.isOwner` / `getOwner`).
 *
 * The id lives in the pinned auth services (two copies of core exist: the SSR bundle and dist, see
 * packages/core/AGENTS.md), loaded by `bootSystem()` before anything spawns. Before that (unit tests with no
 * kernel) it is `LEGACY_OWNER_ID`, the id an installation from before M1 has.
 */
import { LEGACY_OWNER_ID } from './identityContracts.js';

/** The globalThis slot the composition root pins the auth services in (auth/services.ts). */
export const AUTH_SERVICES_GLOBAL_KEY = '__auraAuthServices';

interface OwnerIdSource { users?: { knownOwnerId?(): string | null } }

export function ownerUserId(): string {
  const svc = (globalThis as { [AUTH_SERVICES_GLOBAL_KEY]?: OwnerIdSource })[AUTH_SERVICES_GLOBAL_KEY];
  return svc?.users?.knownOwnerId?.() ?? LEGACY_OWNER_ID;
}

/** Whether `userId` is the owner the boot loaded (placement and attribution only; see above). */
export const isOwnerUserId = (userId: string | null | undefined): boolean => !!userId && userId === ownerUserId();
