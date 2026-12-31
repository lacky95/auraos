/**
 * Which Context keys reach an app (Phase 5 stream C, Q7, D56): the one rule
 * for the spawn env and for `osClient.context.get` (D48).
 *
 * A key reaches an app only when the app DECLARES it (manifest `context[]`)
 * and it is GRANTED. For an instance that acts for a user, the key resolves
 * from that user's vault first (`context:user:<userId>`, the app's raw-read
 * grant `credential.read:<KEY>` in that vault, D56: personal keys belong to
 * the user), then from the system Context (the app's `context.read:<KEY>`,
 * OS-wide). Nothing else: no broadcast env, no `/run/context` mount.
 *
 * For the env a system key must also be injected as `env` (its owner's
 * choice in Settings → Context); `file` keys are materialised for the AuraOS
 * shells only (ContextStore). A vault key has no inject set: its raw-read
 * grant is the owner's audited answer, and every read of it is audited.
 *
 * Context key grants (D120, `context.key:<KEY|PREFIX_*|*>`): the owner can
 * authorize a key, the keys of a prefix or all, for one installation acting for
 * one user, without a manifest declaration. Such a key resolves from that
 * user's vault, else from the System Context (its `env` target, as above);
 * protected keys (`inv.context-protected-keys`) never match. It reaches the
 * instance's own start and `context.get` only: never a sidecar's
 * `envInherit`, another user's instance or another installation. Each start
 * that got keys this way is audited (`context.grant-use`, names only) and
 * recorded, so a revoke can name the instances that still hold a value.
 *
 * Grants are pinned to the app's install scope, like every app grant: a
 * clone or scaffold that shadows the app under the same id does not inherit
 * them. Values never appear in a log, an error or the audit trail.
 */
import type { ContextKeyUse, GrantRecord, GrantStore } from '../auth/index.js';
import {
  CONTEXT_KEY_GRANT_PERMISSION_RE, CONTEXT_KEY_GRANT_PREFIX, appGrantCounts, contextKeyGrantCovers, contextReadPermission, isAllKeysSelector,
  credentialReadPermission, userScope,
} from '../auth/index.js';
import { OS_SCOPE, type AppGrantBinding, type GrantScope } from '../auth/types.js';
import type { AuditInput } from '../auth/AdminAudit.js';
import type { ContextStore } from './ContextStore.js';
import type { CredentialVault } from './CredentialVault.js';

/** Where a granted key's value came from. */
export type ContextSource = 'vault' | 'system';

export interface GrantedContextRequest {
  appId: string;
  /** The app's manifest `context[]`. */
  declared: readonly string[] | undefined;
  /** The user the instance acts for (its owner); absent: the system Context only. */
  userId?: string;
  /** The instance, for the audit row of a vault read. */
  instanceId?: string;
  /** D120: false for a sidecar (its `envInherit` or its own token): Context key grants never reach one. */
  keyGrants?: boolean;
}

export interface GrantedContextDeps {
  /** Whether the app holds `context.read:<key>` (OS-wide, pinned to its install scope). */
  systemGranted(appId: string, key: string): Promise<boolean>;
  /** Whether the app holds `credential.read:<key>` in `userId`'s vault (pinned likewise). */
  vaultGranted(appId: string, userId: string, key: string): Promise<boolean>;
  /** The system values of `keys` whose inject set has `env` (ContextStore.resolveEnv). */
  systemEnv(keys: readonly string[]): Promise<Record<string, string>>;
  /** One system value, whatever its inject set; null when unset. */
  systemValue(key: string): Promise<string | null>;
  /** One vault value, recorded as used and audited; null when the user has none. */
  vaultValue(userId: string, key: string, read: { appId: string; instanceId?: string; via: string }): Promise<string | null>;
  /**
   * D120: the app's Context key grants for `userId` that count now (current
   * installation and install scope). Absent: none (a fake without D120).
   */
  keyGrants?(appId: string, userId: string): Promise<Array<Pick<GrantRecord, 'permission' | 'context'>>>;
  /** D120: the key names a grant may match: `userId`'s vault and the System Context. */
  keyNames?(userId: string): Promise<{ vault: string[]; system: string[] }>;
  /** D120: a start got keys through Context key grants (audit + the revoke record; names only). */
  keyGrantUse?(use: Omit<ContextKeyUse, 'installationId' | 'at'> & { via: string }): Promise<void>;
}

/** The first grant (by permission, a bare `*` last) that covers `key`, as its selector; null when none. */
function coveringSelector(grants: ReadonlyArray<Pick<GrantRecord, 'permission' | 'context'>>, key: string): string | null {
  const selectorOf = (g: Pick<GrantRecord, 'permission'>) => g.permission.slice(CONTEXT_KEY_GRANT_PREFIX.length);
  const all = (g: Pick<GrantRecord, 'permission'>) => Number(isAllKeysSelector(selectorOf(g)));
  const g = [...grants].sort((a, b) => all(a) - all(b) || a.permission.localeCompare(b.permission)).find((x) => contextKeyGrantCovers(x, key));
  return g ? selectorOf(g) : null;
}

/** Why `context.get` gets no value. */
export type ContextRefusal = 'undeclared' | 'not-granted' | 'not-set';

const KEY_RE = /^[A-Z_][A-Z0-9_]*$/;

function declaredKeys(declared: readonly string[] | undefined): string[] {
  return [...new Set((declared ?? []).filter((k) => typeof k === 'string' && KEY_RE.test(k)))].sort();
}

/**
 * The env an app instance starts with: its declared and granted keys, the
 * user's vault first. `sources` names where each key came from (no values).
 */
export async function grantedContextEnv(
  req: GrantedContextRequest, deps: GrantedContextDeps, via = 'spawn-env',
): Promise<{ env: Record<string, string>; sources: Record<string, ContextSource>; granted: Record<string, string> }> {
  const env: Record<string, string> = {};
  const sources: Record<string, ContextSource> = {};
  const system: string[] = [];
  for (const key of declaredKeys(req.declared)) {
    if (req.userId && await deps.vaultGranted(req.appId, req.userId, key)) {
      const value = await deps.vaultValue(req.userId, key, { appId: req.appId, ...(req.instanceId ? { instanceId: req.instanceId } : {}), via });
      if (value !== null) { env[key] = value; sources[key] = 'vault'; continue; }
    }
    if (await deps.systemGranted(req.appId, key)) system.push(key);
  }
  if (system.length) {
    const values = await deps.systemEnv(system);
    for (const key of system) {
      if (values[key] !== undefined) { env[key] = values[key]; sources[key] = 'system'; }
    }
  }
  // D120: the keys the owner granted this installation for this user. Only the
  // instance's own start (a sidecar's envInherit asks with keyGrants: false).
  const granted: Record<string, string> = {};
  if (req.userId && req.keyGrants !== false && deps?.keyGrants && deps.keyNames) {
    const grants = await deps.keyGrants(req.appId, req.userId);
    if (grants.length) {
      const names = await deps.keyNames(req.userId);
      const inVault = new Set(names.vault);
      const systemWanted: Array<[string, string]> = [];
      for (const key of [...new Set([...names.vault, ...names.system])].sort()) {
        if (key in env || !KEY_RE.test(key)) continue;
        const selector = coveringSelector(grants, key);
        if (!selector) continue;
        if (inVault.has(key)) {
          const value = await deps.vaultValue(req.userId, key, { appId: req.appId, ...(req.instanceId ? { instanceId: req.instanceId } : {}), via });
          if (value !== null) { env[key] = value; sources[key] = 'vault'; granted[key] = selector; continue; }
        }
        systemWanted.push([key, selector]);
      }
      if (systemWanted.length) {
        const values = await deps.systemEnv(systemWanted.map(([k]) => k));
        for (const [key, selector] of systemWanted) {
          if (values[key] !== undefined) { env[key] = values[key]; sources[key] = 'system'; granted[key] = selector; }
        }
      }
    }
    // Recorded on every start of a user's instance (an empty record clears the previous one).
    if (req.instanceId && deps.keyGrantUse) {
      await deps.keyGrantUse({ instanceId: req.instanceId, appId: req.appId, userId: req.userId, keys: granted, via });
    }
  }
  return { env, sources, granted };
}

/** `osClient.context.get(key)`: the same rule for one key (any inject target of a system key). */
export async function grantedContextValue(
  req: GrantedContextRequest & { key: string }, deps: GrantedContextDeps,
): Promise<{ value: string; source: ContextSource } | { refused: ContextRefusal }> {
  const declared = await declaredContextValue(req, deps);
  if ('value' in declared) return declared;
  // D120: a key the owner granted this installation for this user, declared or not.
  const grants = req.userId && req.keyGrants !== false && deps.keyGrants && KEY_RE.test(req.key) ? await deps.keyGrants(req.appId, req.userId) : [];
  const selector = coveringSelector(grants, req.key);
  if (!selector) return declared;
  const inVault = deps.keyNames ? (await deps.keyNames(req.userId!)).vault.includes(req.key) : true;
  const fromVault = !inVault ? null : await deps.vaultValue(req.userId!, req.key, { appId: req.appId, ...(req.instanceId ? { instanceId: req.instanceId } : {}), via: 'context.get' });
  if (fromVault !== null) return { value: fromVault, source: 'vault' };
  // A bare `*` covers what is handed out as env, never a system key injected nowhere or only as a file.
  const value = isAllKeysSelector(selector) ? (await deps.systemEnv([req.key]))[req.key] ?? null : await deps.systemValue(req.key);
  if (value === null) return isAllKeysSelector(selector) ? declared : { refused: 'not-set' };
  return { value, source: 'system' };
}

/** The manifest-declared rule (Q7) for one key. */
async function declaredContextValue(
  req: GrantedContextRequest & { key: string }, deps: GrantedContextDeps,
): Promise<{ value: string; source: ContextSource } | { refused: ContextRefusal }> {
  if (!declaredKeys(req.declared).includes(req.key)) return { refused: 'undeclared' };
  const vault = !!req.userId && await deps.vaultGranted(req.appId, req.userId, req.key);
  if (vault) {
    const value = await deps.vaultValue(req.userId!, req.key, { appId: req.appId, ...(req.instanceId ? { instanceId: req.instanceId } : {}), via: 'context.get' });
    if (value !== null) return { value, source: 'vault' };
  }
  const system = await deps.systemGranted(req.appId, req.key);
  if (!system) return { refused: vault ? 'not-set' : 'not-granted' };
  const value = await deps.systemValue(req.key);
  return value === null ? { refused: 'not-set' } : { value, source: 'system' };
}

export interface LiveGrantedContextOptions {
  /** `listFor`/`recordContextKeyUse`: D120 (absent: no Context key grants count). */
  grants: Pick<GrantStore, 'get'> & Partial<Pick<GrantStore, 'listFor' | 'recordContextKeyUse'>>;
  /** The install scope an app id resolves to now and its installation there (S1). */
  appBinding(appId: string): Promise<AppGrantBinding>;
  store: Pick<ContextStore, 'resolveEnv' | 'get'> & Partial<Pick<ContextStore, 'list'>>;
  vault: Pick<CredentialVault, 'reveal'> & Partial<Pick<CredentialVault, 'list'>>;
  audit(entry: AuditInput): Promise<unknown>;
}

/** The live deps: GrantStore, the system Context, the vault, the admin audit. */
export function liveGrantedContextDeps(o: LiveGrantedContextOptions): GrantedContextDeps {
  const held = async (appId: string, permission: string, scope: GrantScope) =>
    appGrantCounts(await o.grants.get({ kind: 'app', id: appId }, permission, scope), await o.appBinding(appId));
  return {
    systemGranted: (appId, key) => held(appId, contextReadPermission(key), OS_SCOPE),
    vaultGranted: (appId, userId, key) => held(appId, credentialReadPermission(key), userScope(userId)),
    systemEnv: (keys) => o.store.resolveEnv(keys),
    systemValue: (key) => o.store.get(key),
    vaultValue: async (userId, key, read) => {
      const value = await o.vault.reveal(userId, key, read.appId);
      try {
        await o.audit({
          by: { kind: 'system' }, action: 'vault.read', target: `vault:${key}`, outcome: value === null ? 'failed' : 'ok',
          detail: { name: key, app: read.appId, ...(read.instanceId ? { instance: read.instanceId } : {}), user: userId, via: read.via },
        });
      } catch { /* the audit trail must not fail the read */ }
      return value;
    },
    ...(o.grants.listFor ? {
      keyGrants: async (appId: string, userId: string) => {
        try {
          const current = await o.appBinding(appId);
          return (await o.grants.listFor!({ kind: 'app', id: appId })).filter((g) => CONTEXT_KEY_GRANT_PERMISSION_RE.test(g.permission)
            && g.scope?.kind === 'user' && g.scope.id === userId && appGrantCounts(g, current));
        } catch (err) {
          // Fail closed: grants that can't be read grant nothing (no key, never a broader one).
          console.warn(`[context] ${appId}: Context key grants unreadable, none applied (${(err as Error).message})`);
          return [];
        }
      },
      keyNames: async (userId: string) => {
        const vault: string[] = [];
        try { if (o.vault.list) vault.push(...(await o.vault.list(userId)).map((c) => c.name)); } catch { /* no vault: system keys only */ }
        const system = o.store.list ? (await o.store.list()).map((e) => e.key) : [];
        return { vault, system };
      },
      keyGrantUse: async (use: Omit<ContextKeyUse, 'installationId' | 'at'> & { via: string }) => {
        const { via, ...rest } = use;
        let installationId: string | null = null;
        try {
          installationId = (await o.appBinding(use.appId)).installationId;
          if (installationId && o.grants.recordContextKeyUse) await o.grants.recordContextKeyUse({ ...rest, installationId, at: Date.now() });
        } catch (err) {
          if (Object.keys(use.keys).length) console.warn(`[context] ${use.instanceId}: its Context key use could not be recorded (${(err as Error).message})`);
        }
        if (!Object.keys(use.keys).length) return;
        try {
          await o.audit({
            by: { kind: 'system' }, action: 'context.grant-use', target: `app:${use.appId}`, outcome: 'ok',
            detail: { app: use.appId, instance: use.instanceId, user: use.userId, installationId, keys: Object.keys(use.keys), selectors: [...new Set(Object.values(use.keys))], via },
          });
        } catch { /* the audit trail must not fail the start */ }
      },
    } : {}),
  };
}
