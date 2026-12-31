/**
 * GrantStore — permissions the owner GRANTED to a subject (central Valkey).
 *
 *   grant:<subjectKind>:<subjectId>   HASH  "<scopeKey>|<permission>" → JSON GrantRecord
 *   grant:idx                         SET   of the subject hash keys above
 *
 * The manifest REQUESTS a privileged permission; a grant here is the owner's
 * answer. `Authorizer` needs both. Grants are explicitly scoped
 * (`GrantScope`), so per-user grants can be added later without re-keying.
 * Today a grant is OS-wide (`{kind:'os'}`), except a Terminal embed grant for
 * ONE session (`{kind:'terminal-session', id}`, D25): the shell records it
 * when an app holding the OS-wide `terminal.embed` grant creates that session,
 * and it counts only while that OS-wide grant does. An app-access grant
 * (D104, `apps.view`, auth/appAccess.ts) is scoped to ONE target app
 * (`{kind:'app', id, installationId}`) and pinned to the consumer's
 * installation (`installationId`): never OS-wide.
 *
 * App grants are pinned to the app's install scope (`appScope`): a clone,
 * scaffold or store install that SHADOWS the app from another scope under the
 * same id does not inherit the grant (it has to be granted again). And they
 * are pinned to the app's installation (`installationId`, S1, 5-main, like
 * `app.use:<installationId>`): a grant counts only while that installation is
 * the app's current one (`appGrantCounts`), so a new app under the same id
 * and scope (`rm app` then `dev new`, a different-origin reinstall after a
 * keep-data uninstall, a reassigned origin) inherits nothing. Grants from
 * before 5-main are pinned once at boot (`attachInstallations`).
 *
 * A `user` subject (I.2, D82) holds only the app permissions
 * `app.use:<installationId>` (open and start the user's own instance) and
 * `app.jump:<installationId>` (jump into it, H/J), OS-wide. The owner or the
 * host operator grants them; nothing grants them implicitly.
 *
 * Subject, scope and installation ids never contain `@`: a qualified
 * (`…@systemId`) subject is a federation change (D85 A3), not a value.
 *
 * `grant:` is not a KvClient namespace, so `/api/kv` can't read or write it.
 * Every change emits `OsEventBus 'permissions:changed'` (content: subject,
 * permission, change — no secrets).
 */
import type { Redis } from '@aura/kv-store';
import { OsEventBus } from '../ipc/OsEventBus.js';
import { describeReadScope, normalizeReadScope, type ReadGrant } from '../notifications/index.js';
import { APP_ACCESS_PERMISSIONS, isAppAccessPermission } from './appAccess.js';
import {
  PRIVILEGED_PERMISSIONS, KV_OS_WRITE_PERMISSION_RE, CREDENTIAL_READ_PERMISSION_RE, HOME_PRIVATE_PERMISSION_RE, CONTEXT_READ_PERMISSION_RE,
  HOME_INHERIT_SIDECAR_PERMISSION_RE, CONTEXT_KEY_GRANT_PERMISSION_RE, INTERFACE_USE_PERMISSION_RE, isPrivilegedPermission,
} from './privileged.js';
import { isProtectedContextKey } from '../security/contracts.js';
import { LEGACY_MANIFEST_PERMISSIONS } from '../types/manifest.js';
import {
  OS_SCOPE, type AppGrantBinding, type ChangeAttribution, type GrantScope, type LegacyAdminAttribution, type GrantSubject, type GrantSubjectKind,
} from './types.js';

export const GRANT_PREFIX = 'grant:';
export const GRANT_INDEX_KEY = 'grant:idx';
export const grantKey = (s: GrantSubject) => `grant:${s.kind}:${s.id}`;

/**
 * HSET `field` to `next` only while it still holds `expected`, in ONE step (Lua): a revoke
 * (HDEL, or DEL of the emptied hash) or a re-grant between read and write is never undone,
 * and an emptied hash is never recreated outside the index. True when written.
 */
const CAS_FIELD = "if redis.call('HGET', KEYS[1], ARGV[1]) == ARGV[2] then redis.call('HSET', KEYS[1], ARGV[1], ARGV[3]) return 1 end return 0";
async function casField(r: Redis, key: string, f: string, expected: string, next: string): Promise<boolean> {
  return (await r.eval(CAS_FIELD, 1, key, f, expected, next)) === 1;
}

// The privileged permissions and their patterns live in the leaf `privileged.ts` (with the
// high-risk approval items, D139): one definition every approval path reads.
export {
  PRIVILEGED_PERMISSIONS, KV_OS_WRITE_PERMISSION_RE, CREDENTIAL_READ_PERMISSION_RE, HOME_PRIVATE_PERMISSION_RE, CONTEXT_READ_PERMISSION_RE,
  HOME_INHERIT_SIDECAR_PERMISSION_RE, CONTEXT_KEY_GRANT_PERMISSION_RE, INTERFACE_USE_PERMISSION_RE, isPrivilegedPermission,
};
/**
 * Deprecated permission names → their current name. Accepted by grant /
 * revoke / get (and the Authorizer for manifest permissions[]) so nothing
 * breaks mid-migration; `migrateLegacy()` rewrites stored grants once.
 * The renamed manifest permissions (`system.overlay` → `shell.flight`, owner
 * 2026-12-23) come from their one table in types/manifest.ts.
 */
export const LEGACY_PERMISSION_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  'notifications.desktopModal': 'notifications.systemModal',
  ...LEGACY_MANIFEST_PERMISSIONS,
});
/**
 * Retired permission names: the feature they granted is gone, so a stored
 * grant of one grants nothing and `migrateLegacy()` removes it once (with an
 * audit entry). The value says why.
 */
export const RETIRED_PERMISSIONS: Readonly<Record<string, string>> = Object.freeze({
  'terminal.agent.transcript.read': 'D96 RC1: the Terminal transcript route is removed',
});
/** The current name of a (possibly deprecated) permission. */
export function canonicalPermission(p: string): string {
  return LEGACY_PERMISSION_ALIASES[p] ?? p;
}
export const NOTIFICATIONS_READ_PERMISSION = 'notifications.read';
export const TERMINAL_EMBED_PERMISSION = 'terminal.embed';
export const TERMINAL_SESSIONS_LIST_PERMISSION = 'terminal.sessions.list';
/** Opening a flight (owner, 2026-12-23): requested in the manifest AND granted by the owner. */
export const FLIGHT_PERMISSION = 'shell.flight';
/** Drawing overlays through the shell (owner, 2026-12-23): requested in the manifest AND granted by the owner. Same name as presentation/overlays.ts OVERLAYS_PERMISSION. */
export const OVERLAYS_GRANT_PERMISSION = 'shell.overlays';
export type PrivilegedPermission = typeof PRIVILEGED_PERMISSIONS[number];
/** What GrantStore accepts. Deliberately not "any permission": no generic bypass. */
export const GRANTABLE_PERMISSIONS: readonly string[] = [...PRIVILEGED_PERMISSIONS, ...APP_ACCESS_PERMISSIONS];

/**
 * A user's app permissions (I.2, C7): `app.use:<installationId>` and
 * `app.jump:<installationId>`, granted to a `user` subject only. Same pattern
 * as `credential.read:<NAME>`: one grant per installation.
 */
export const USER_APP_PERMISSION_RE = /^app\.(use|jump):[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const appUsePermission = (installationId: string): string => `app.use:${installationId}`;
export const appJumpPermission = (installationId: string): string => `app.jump:${installationId}`;

/**
 * Reading the raw value of a credential in a user's vault (D56): one grant
 * per app, credential and user (scope `{kind: 'user', id}`), given on the
 * owner's `fresh` approval and revocable. Never OS-wide. A handle alone
 * never reads a value.
 */
export const credentialReadPermission = (name: string): string => `credential.read:${name}`;
/** The grant scope of one user's vault. */
export const userScope = (userId: string): GrantScope => ({ kind: 'user', id: userId });

/**
 * A user's Private Home for an app (D107-a, D108 P9): `home.private` (the app
 * process runs as that user with that user's Private Home) and
 * `home.private.sidecar:<name>` (one `owner-environment` sidecar of such an
 * instance gets the same). Same pattern as `credential.read:<NAME>`: an app
 * subject, scope `{kind: 'user', id}` (the home's own user), pinned to the
 * installation, never OS-wide. Given only on that user's forced + fresh
 * `app.setup.apply` approval (core setup/homeEnvironment.ts
 * `grantHomePrivate`), never by an install or update approval. The names are
 * setup/contracts.ts `HOME_PRIVATE_PERMISSION` / `homePrivateSidecarPermission`
 * (sidecar names: sidecar-spec.ts `SIDECAR_NAME_RE`). The pattern:
 * privileged.ts `HOME_PRIVATE_PERMISSION_RE`.
 */

/**
 * A key of the system Context reaching an app (stream C, Q7): one grant per
 * app and key, OS-wide, pinned to the app's install scope. It counts only
 * while the app also declares the key in its manifest `context[]`; given by
 * the owner's install or update approval, by the owner directly, or by the
 * Phase 5 migration.
 */
export const contextReadPermission = (key: string): string => `context.read:${key}`;

/**
 * B12b (owner decision 7): a root installation's sidecar template `<name>`
 * (manifest `services[].name`, `inheritHome`) gets the app's home. One grant
 * per app and template, OS-wide, pinned to the installation like every app
 * grant (a reinstall inherits nothing); given by the owner (`admin.grant`)
 * only, never implicitly. The sidecar must also be verifiably non-root and
 * unable to escalate (runtimes/spawn/identityArgs.ts `SidecarHomeError`).
 */
export const homeInheritSidecarPermission = (template: string): string => `home.inherit.sidecar:${template}`;

/**
 * A Context key grant for one app installation and one user (D120): the
 * owner authorizes a key, every key of a prefix (`PREFIX_*`) or all (`*`), for that
 * installation acting for that user (scope `{kind: 'user', id}`), with no
 * manifest declaration. The key is taken from that user's vault, else from
 * the System Context (its `env` inject target). A wildcard grant says which
 * keys (`GrantRecord.context.mode`): `existing`, the keys that matched at the
 * approval (listed in `context.keys`), or `future`, also keys created later.
 * Protected keys (security registry `inv.context-protected-keys`) are never
 * matched and never named. Given only on the owner's `fresh` approval;
 * revocable; never inherited by another installation, user or sidecar.
 */
export const CONTEXT_KEY_GRANT_PREFIX = 'context.key:';
/** The bare wildcard (owner, 2026-12-31): every key handed out as env, see `isAllKeysSelector`. */
export const ALL_CONTEXT_KEYS_SELECTOR = '*';
/** An exact key, a prefix ending in `_` plus `*` (2+ characters before the `_`), or a bare `*`. */
export const CONTEXT_KEY_SELECTOR_RE = /^(?:[A-Z_][A-Z0-9_]{0,127}|[A-Z][A-Z0-9_]{1,62}_\*|\*)$/;
export const contextKeyGrantPermission = (selector: string): string => `${CONTEXT_KEY_GRANT_PREFIX}${selector}`;
export type ContextKeyGrantMode = 'exact' | 'existing' | 'future';
export interface ContextKeyGrant {
  mode: ContextKeyGrantMode;
  /** `existing` only: the keys that matched at the approval (sorted). */
  keys?: string[];
}
/**
 * `*`: the user's vault keys and the System Context keys with the `env` inject
 * target. A system key injected nowhere (an `INFRA_*` credential) or only as a
 * file is not covered; a grant that names it (exact or by prefix) still is.
 */
export const isAllKeysSelector = (selector: string): boolean => selector === ALL_CONTEXT_KEYS_SELECTOR;
export const isWildcardSelector = (selector: string): boolean => isAllKeysSelector(selector) || selector.endsWith('_*');
/** Whether `key` matches `selector` (exact, or the wildcard's prefix). Protected keys never match. */
export function selectorMatches(selector: string, key: string): boolean {
  if (isProtectedContextKey(key)) return false;
  return isWildcardSelector(selector) ? key.startsWith(selector.slice(0, -1)) && key.length > selector.length - 1 : key === selector;
}
/** Whether a grant record of `context.key:<selector>` covers `key` now. */
export function contextKeyGrantCovers(record: Pick<GrantRecord, 'permission' | 'context'>, key: string): boolean {
  const selector = record.permission.slice(CONTEXT_KEY_GRANT_PREFIX.length);
  if (!selectorMatches(selector, key)) return false;
  if (!isWildcardSelector(selector)) return true;
  if (record.context?.mode === 'future') return true;
  return record.context?.mode === 'existing' && (record.context.keys ?? []).includes(key);
}

/**
 * D112: an app's use of one protected interface of another app
 * (`interface.use:<providerAppId>/<interfaceName>`, e.g.
 * `interface.use:com.aura.aurashelld/shell`). One grant per consumer app,
 * provider interface and user (scope `{kind: 'user', id}`), given only on the
 * owner's `fresh` `interface.grant` approval. The record also carries the
 * provider binding (`interface`), the approved tools and an expiry; whether it
 * counts is `interfaceGrantCounts()` (auth/interfaceGrants.ts).
 */
export const interfaceUsePermission = (providerAppId: string, interfaceName: string): string =>
  `interface.use:${providerAppId}/${interfaceName}`;
/** The provider and interface an `interface.use:` permission names, or null. */
export function parseInterfaceUsePermission(p: string): { provider: string; name: string } | null {
  const m = INTERFACE_USE_PERMISSION_RE.exec(p);
  return m ? { provider: m[1]!, name: m[2]! } : null;
}
/** An MCP tool name as a grant lists it (MCP spec: 1–128 of letters, digits, `_`, `-`, `.`). */
export const INTERFACE_TOOL_RE = /^[A-Za-z0-9_.-]{1,128}$/;

/**
 * Which grants may carry an expiry (D112 Q1): a reusable extension of the
 * grant store, opted into per permission family. Everything else keeps its
 * "until revoked" semantics and refuses an `expiresAt`.
 */
export function supportsExpiry(permission: string): boolean {
  return INTERFACE_USE_PERMISSION_RE.test(permission);
}

/** Whether a record's expiry has passed at `now` (absent or null: Never). */
export function isGrantExpired(rec: Pick<GrantRecord, 'expiresAt'>, now: number): boolean {
  return typeof rec.expiresAt === 'number' && rec.expiresAt <= now;
}

const SUBJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
/** A Terminal session id, `<instanceId>#<label>` (com.aura.terminal pty-server). */
const TERMINAL_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}#[A-Za-z0-9._-]{1,64}$/;
const SUBJECT_KINDS: readonly GrantSubjectKind[] = ['app', 'apiKey', 'user'];
const USER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** A local user id as a grant subject: the form `user:<id>` records hold (lowercase, C10). */
const USER_SUBJECT_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Who grants: the owner, the host operator or AuraOS itself (D50). */
export type GrantedBy = ChangeAttribution | { kind: 'system' };

export interface GrantRecord {
  subject: GrantSubject;
  permission: string;
  scope: GrantScope;
  /** App subjects: the install scope the grant was given for (system|global|user). */
  appScope?: string;
  /**
   * App subjects (S1): the installation the grant was given to; it counts only
   * while that installation is the app's current one. `null`: pinned to none
   * (the 5-main migration found no installation for it): it never counts and
   * is never attached later. Absent: a record from before 5-main, not
   * migrated yet: it does not count either. App-access grants (D104) always
   * carry it (`appAccessCounts`).
   */
  installationId?: string | null;
  grantedAt: number;
  /** A record from before D50 may name the retired shared admin credential. */
  grantedBy: GrantedBy | LegacyAdminAttribution;
  /** `notifications.read` only: what the grant lets the subject read. */
  read?: ReadGrant;
  /**
   * A Terminal session grant only: the life of the Terminal instance the
   * session was created in (`InstanceTokens.lifetimeId`). Session names are
   * reused, so the grant counts only while that same life runs.
   */
  binding?: string;
  /** A Context key grant only (D120): which keys a wildcard covers. */
  context?: ContextKeyGrant;
  /**
   * D112, `interface.use` only: the provider side of the binding. The
   * consumer side is `installationId` (S1).
   */
  interface?: InterfaceGrantBinding;
  /** D112, `interface.use` only: the tools the owner approved (sorted, explicit, never a wildcard). */
  tools?: string[];
  /**
   * When the grant stops counting (ms since the epoch); absent or null: Never
   * (revocable). Only where `supportsExpiry(permission)`. Enforced on every
   * read, so it holds across restarts.
   */
  expiresAt?: number | null;
  /** The approval that created this record (audit, Settings). */
  approval?: string;
  /** D112: the first and the latest successful use (`touch`). */
  firstUsedAt?: number;
  lastUsedAt?: number;
  /** Set once `expireDue()` announced the expiry (event + audit), so it is announced once. */
  expiredNotified?: boolean;
}

/** D112: the provider an `interface.use` grant is bound to. */
export interface InterfaceGrantBinding {
  /** The provider app id and interface name (as in the permission). */
  provider: string;
  name: string;
  /** Only MCP interfaces carry tool allowlists (D112 Q4). */
  kind: 'http/mcp';
  /** The provider installation the owner approved; another installation under the same id gets nothing. */
  providerInstallationId: string;
}

/**
 * Which Context keys one start of an instance got through Context key grants
 * (D120), names only: `KEY → selector`. Kept so a revoke can name the running
 * instances that still hold a value ("credentials revoked: restart required").
 */
export interface ContextKeyUse {
  instanceId: string;
  appId: string;
  installationId: string;
  userId: string;
  at: number;
  keys: Record<string, string>;
}
export const CONTEXT_KEY_USE_KEY = 'grant:context-key-use';
/** HASH: one-time grant migrations that ran (`grantOnce`), marker → JSON `{ at, granted }`. */
export const GRANT_MIGRATIONS_KEY = 'grant:migrations';

export interface PermissionsChangedEvent {
  subjectKind: GrantSubjectKind;
  subjectId: string;
  permission: string;
  /** `expired`: an expiring grant passed its `expiresAt` (D112), announced once by `expireDue()`. */
  change: 'granted' | 'revoked' | 'expired';
}

/** Options of the list reads. */
export interface GrantListOptions {
  /** Include records past their `expiresAt` (the owner's view). Default: they are left out, as for authorization. */
  includeExpired?: boolean;
}

export class GrantError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'GrantError';
  }
}

/**
 * Whether an app grant counts (S1): it exists, was given for the install scope
 * the app resolves to now (a shadowing copy from another scope has to be
 * granted again), and to the installation the app is now. The one rule for
 * every app grant: the Authorizer's privileged permissions, Context keys and
 * vault reads.
 */
export function appGrantCounts(record: Pick<GrantRecord, 'appScope' | 'installationId'> | null, current: AppGrantBinding): boolean {
  if (!record) return false;
  if (record.appScope && current.scope && record.appScope !== current.scope) return false;
  return typeof record.installationId === 'string' && record.installationId === current.installationId;
}

/** `touch()` writes `lastUsedAt` at most this often. */
export const TOUCH_INTERVAL_MS = 60_000;

/** A valid `context` of a `context.key:<selector>` grant, or a GrantError (D120). */
function normalizeContextKeyGrant(selector: string, raw: ContextKeyGrant | undefined): ContextKeyGrant {
  if (!isWildcardSelector(selector)) {
    if (raw && raw.mode !== 'exact') throw new GrantError(400, `an exact Context key grant (${selector}) has no wildcard mode`);
    return { mode: 'exact' };
  }
  if (!raw || (raw.mode !== 'existing' && raw.mode !== 'future')) {
    throw new GrantError(400, `a wildcard Context key grant (${selector}) needs an explicit mode: existing (the keys matching now) or future (also keys created later)`);
  }
  if (raw.mode === 'future') return { mode: 'future' };
  const keys = [...new Set(Array.isArray(raw.keys) ? raw.keys : [])];
  if (keys.length === 0) throw new GrantError(400, `no existing key matches ${selector}: nothing to grant (or choose future)`);
  for (const k of keys) {
    if (typeof k !== 'string' || !selectorMatches(selector, k)) throw new GrantError(400, `'${String(k)}' is not a grantable key of ${selector}`);
  }
  return { mode: 'existing', keys: keys.sort() };
}

function scopeKey(scope: GrantScope): string {
  return scope.kind === 'os' ? scope.kind : `${scope.kind}:${scope.id}`;
}

/** The grant of `permission` for one Terminal session. */
export const terminalSessionScope = (sessionId: string): GrantScope => ({ kind: 'terminal-session', id: sessionId });

function field(permission: string, scope: GrantScope): string {
  return `${scopeKey(scope)}|${permission}`;
}

/**
 * D116 M2 (the owner's `default` → UUIDv7): the grant hashes that name `fromId` as a user (the subject
 * `grant:user:<fromId>`, or a `{kind:'user'}` scope of any subject), rewritten for `toId`, plus the
 * index. Data in, data out: the user-id migration writes the result in its one transaction
 * (system/userIdMigration.ts), so a grant never exists under both ids. Attributions are history: kept.
 */
export function rekeyUserGrants(
  hashes: ReadonlyArray<{ key: string; fields: Readonly<Record<string, string>> }>, fromId: string, toId: string,
): Array<{ from: string; key: string; fields: Record<string, string> }> {
  const fromKey = grantKey({ kind: 'user', id: fromId });
  const out: Array<{ from: string; key: string; fields: Record<string, string> }> = [];
  for (const h of hashes) {
    if (h.key === GRANT_INDEX_KEY || !h.key.startsWith(GRANT_PREFIX)) continue;
    let changed = h.key === fromKey;
    const fields: Record<string, string> = {};
    for (const [f, raw] of Object.entries(h.fields)) {
      let rec: GrantRecord;
      try { rec = JSON.parse(raw) as GrantRecord; } catch { fields[f] = raw; continue; }
      const subject = rec.subject?.kind === 'user' && rec.subject.id === fromId ? { ...rec.subject, id: toId } : rec.subject;
      const scope = rec.scope?.kind === 'user' && rec.scope.id === fromId ? { ...rec.scope, id: toId } : rec.scope;
      if (subject === rec.subject && scope === rec.scope) { fields[f] = raw; continue; }
      changed = true;
      fields[scope === rec.scope ? f : field(rec.permission, scope)] = JSON.stringify({ ...rec, subject, scope });
    }
    if (changed) out.push({ from: h.key, key: h.key === fromKey ? grantKey({ kind: 'user', id: toId }) : h.key, fields });
  }
  return out;
}

export class GrantStore {
  constructor(private readonly redis: () => Redis, private readonly now: () => number = Date.now) {}

  /** `forRevoke`: an app-access permission may name every target (OS scope) or one target without its installation. */
  private validate(subject: GrantSubject, permission: string, scope: GrantScope = OS_SCOPE, forRevoke = false): void {
    permission = canonicalPermission(permission);
    if (!SUBJECT_KINDS.includes(subject.kind)) throw new GrantError(400, `subject kind must be one of ${SUBJECT_KINDS.join(', ')}`);
    if (typeof subject.id !== 'string' || !SUBJECT_ID.test(subject.id)) throw new GrantError(400, 'invalid subject id');
    // I.2: a user holds its app permissions and nothing else; nobody else holds them.
    const userApp = USER_APP_PERMISSION_RE.test(permission);
    if (subject.kind === 'user' || userApp) {
      if (subject.kind !== 'user' || !userApp || !USER_SUBJECT_ID.test(subject.id) || scope.kind !== 'os') {
        throw new GrantError(400, 'app.use:<installationId> and app.jump:<installationId> are a user\'s, OS-wide, and a user holds nothing else');
      }
      return;
    }
    if (!isPrivilegedPermission(permission)) {
      throw new GrantError(400, `'${permission}' cannot be granted here — grantable: ${GRANTABLE_PERMISSIONS.join(', ')}, system.kv.os.<topic>.write, credential.read:<NAME>, context.read:<KEY>, home.private[.sidecar:<name>], home.inherit.sidecar:<template>, interface.use:<provider>/<interface>`);
    }
    if (CONTEXT_READ_PERMISSION_RE.test(permission) && (subject.kind !== 'app' || scope.kind !== 'os')) {
      throw new GrantError(400, 'a context.read:<KEY> grant is an app\'s, OS-wide');
    }
    if (HOME_INHERIT_SIDECAR_PERMISSION_RE.test(permission) && (subject.kind !== 'app' || scope.kind !== 'os')) {
      throw new GrantError(400, 'a home.inherit.sidecar:<template> grant is an app\'s, OS-wide');
    }
    if (isAppAccessPermission(permission) || scope.kind === 'app') {
      if (!isAppAccessPermission(permission) || subject.kind !== 'app') {
        throw new GrantError(400, `only an app's ${APP_ACCESS_PERMISSIONS.join('/')} grant is scoped to a target app`);
      }
      if (forRevoke && scope.kind === 'os') return;
      if (scope.kind !== 'app' || typeof scope.id !== 'string' || !SUBJECT_ID.test(scope.id)) {
        throw new GrantError(400, `'${permission}' is granted for one target app: give --target <app id>`);
      }
      if (!forRevoke && (typeof scope.installationId !== 'string' || !SUBJECT_ID.test(scope.installationId))) {
        throw new GrantError(409, `'${permission}' for ${scope.id} needs the target's installation, and ${scope.id} has none`);
      }
      return;
    }
    if (CONTEXT_KEY_GRANT_PERMISSION_RE.test(permission)) {
      // @security-control inv.context-protected-keys
      const selector = permission.slice(CONTEXT_KEY_GRANT_PREFIX.length);
      if (isProtectedContextKey(isWildcardSelector(selector) ? selector.slice(0, -1) : selector)) {
        throw new GrantError(400, `'${selector}' names protected Context keys (inv.context-protected-keys): never granted`);
      }
      if (subject.kind !== 'app' || scope.kind !== 'user' || typeof scope.id !== 'string' || !USER_ID.test(scope.id)) {
        throw new GrantError(400, 'a context.key:<KEY|PREFIX_*|*> grant is an app installation\'s, for one user');
      }
      return;
    }
    const credential = CREDENTIAL_READ_PERMISSION_RE.test(permission);
    const home = HOME_PRIVATE_PERMISSION_RE.test(permission);
    const iface = INTERFACE_USE_PERMISSION_RE.test(permission);
    if (credential || home || iface || scope.kind === 'user') {
      if (!(credential || home || iface) || scope.kind !== 'user' || subject.kind !== 'app' || typeof scope.id !== 'string' || !USER_ID.test(scope.id)) {
        throw new GrantError(400, home
          ? 'a home.private grant is an app\'s, for one user\'s own Private Home'
          : iface
          ? 'an interface.use:<provider>/<interface> grant is an app\'s, for one user'
          : 'a credential.read:<NAME> grant is an app\'s, for one user\'s vault');
      }
      return;
    }
    if (scope.kind === 'os') return;
    if (scope.kind !== 'terminal-session' || permission !== TERMINAL_EMBED_PERMISSION || subject.kind !== 'app'
      || typeof scope.id !== 'string' || !TERMINAL_SESSION_ID.test(scope.id)) {
      throw new GrantError(400, 'only an app\'s terminal.embed grant can be scoped to one Terminal session');
    }
  }

  /**
   * Grant (idempotent; re-granting refreshes appScope, the installation and
   * the attribution, and for `notifications.read` replaces the read scope).
   * An app grant needs `opts.installationId`: the installation it is given to
   * (S1). `notifications.read` needs `opts.read` with an explicit scope.
   */
  async grant(
    subject: GrantSubject, permission: string,
    opts: {
      by: GrantedBy; appScope?: string; installationId?: string; scope?: GrantScope;
      read?: { scope: unknown; includeSecret?: boolean }; binding?: string;
      /** D112 `interface.use`: required; must name the permission's provider and interface. */
      interface?: InterfaceGrantBinding;
      /** D112 `interface.use`: required, non-empty, explicit tool names. */
      tools?: readonly string[];
      /** Only where `supportsExpiry(permission)`: a future time, or null/absent for Never. */
      expiresAt?: number | null;
      approval?: string;
      context?: ContextKeyGrant;
    },
  ): Promise<{ record: GrantRecord; changed: boolean }> {
    permission = canonicalPermission(permission);
    const scope = opts.scope ?? OS_SCOPE;
    this.validate(subject, permission, scope);
    // App-access grants (D104): an app's, given to one installation of it.
    if (isAppAccessPermission(permission)
      && (subject.kind !== 'app' || typeof opts.installationId !== 'string' || !SUBJECT_ID.test(opts.installationId))) {
      throw new GrantError(409, `'${permission}' is given to one installation of ${subject.id}, and it has none`);
    }
    if (subject.kind !== 'app' && opts.installationId !== undefined) throw new GrantError(400, 'only an app grant is pinned to an installation');
    if (subject.kind === 'app' && (typeof opts.installationId !== 'string' || !SUBJECT_ID.test(opts.installationId))) {
      throw new GrantError(409, `an app grant is given to one installation of the app, and ${subject.id} has none`);
    }
    if (opts.binding !== undefined
      && (scope.kind !== 'terminal-session' || typeof opts.binding !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(opts.binding))) {
      throw new GrantError(400, 'only a Terminal session grant can be bound to an instance life');
    }
    const ext = this.interfaceFields(permission, opts);
    let read: ReadGrant | undefined;
    if (permission === NOTIFICATIONS_READ_PERMISSION) {
      if (!opts.read) throw new GrantError(400, `'${permission}' needs a read scope: apps, senders or all (e.g. --scope app:com.example.x)`);
      try { read = { scope: normalizeReadScope(opts.read.scope), includeSecret: opts.read.includeSecret === true }; }
      catch (err) { throw new GrantError(400, (err as Error).message); }
    }
    const context = CONTEXT_KEY_GRANT_PERMISSION_RE.test(permission)
      ? normalizeContextKeyGrant(permission.slice(CONTEXT_KEY_GRANT_PREFIX.length), opts.context)
      : undefined;
    if (!context && opts.context !== undefined) throw new GrantError(400, 'only a context.key grant has a context mode');
    const record: GrantRecord = {
      subject: { kind: subject.kind, id: subject.id },
      permission,
      scope: { ...scope },
      ...(opts.appScope ? { appScope: opts.appScope } : {}),
      ...(subject.kind === 'app' ? { installationId: opts.installationId! } : {}),
      grantedAt: this.now(),
      grantedBy: opts.by,
      ...(read ? { read } : {}),
      ...(opts.binding ? { binding: opts.binding } : {}),
      ...ext,
      ...(context ? { context } : {}),
    };
    const r = this.redis();
    const key = grantKey(subject);
    const prev = await r.hget(key, field(permission, scope));
    await r.multi().hset(key, field(permission, scope), JSON.stringify(record)).sadd(GRANT_INDEX_KEY, key).exec();
    const prevRec = prev ? (JSON.parse(prev) as GrantRecord) : null;
    // An app-access grant changes with every approval: the credentials of the old one end (they name its time).
    // D112: a re-grant (renewal, expansion, narrowing) is always a change: it replaces tools,
    // expiry and approval, and an open stream on the old record must re-check.
    const changed = !prevRec || prevRec.appScope !== record.appScope || prevRec.installationId !== record.installationId || prevRec.binding !== record.binding
      || isAppAccessPermission(permission)
      || JSON.stringify(prevRec.scope) !== JSON.stringify(record.scope)
      || JSON.stringify(prevRec.read ?? null) !== JSON.stringify(record.read ?? null)
      || !!ext.interface
      || JSON.stringify(prevRec.context ?? null) !== JSON.stringify(record.context ?? null);
    if (changed) this.emit({ subjectKind: subject.kind, subjectId: subject.id, permission, change: 'granted' });
    return { record, changed };
  }

  /**
   * Revoke. Returns the removed record, or null when there was none. Revoking
   * an OS-wide grant also drops the subject's narrower grants of it (the
   * per-session Terminal embed grants, and every target of an app-access
   * grant), so nothing outlives the owner's answer.
   */
  async revoke(subject: GrantSubject, permission: string, scope: GrantScope = OS_SCOPE): Promise<GrantRecord | null> {
    permission = canonicalPermission(permission);
    this.validate(subject, permission, scope, true);
    const r = this.redis();
    const key = grantKey(subject);
    const prev = await r.hget(key, field(permission, scope));
    const narrower = scope.kind === 'os'
      ? Object.keys(await r.hgetall(key)).filter((f) => f.endsWith(`|${permission}`) && f !== field(permission, scope))
      : [];
    if (narrower.length) await r.hdel(key, ...narrower);
    if (!prev) {
      if (narrower.length && (await r.hlen(key)) === 0) await r.multi().del(key).srem(GRANT_INDEX_KEY, key).exec();
      // Narrower grants were dropped without an OS-wide one: the change is announced all the same
      // (watchers such as the setup engine's BlockingWatcher re-check now).
      if (narrower.length) this.emit({ subjectKind: subject.kind, subjectId: subject.id, permission, change: 'revoked' });
      return null;
    }
    await r.hdel(key, field(permission, scope));
    if ((await r.hlen(key)) === 0) await r.multi().del(key).srem(GRANT_INDEX_KEY, key).exec();
    this.emit({ subjectKind: subject.kind, subjectId: subject.id, permission, change: 'revoked' });
    return JSON.parse(prev) as GrantRecord;
  }

  /**
   * Drop every subject's grant of `permission` in the narrower scopes `match`
   * selects (a Terminal session ended, or its whole instance). Returns how many.
   */
  async revokeScopes(permission: string, match: (scope: GrantScope) => boolean): Promise<number> {
    permission = canonicalPermission(permission);
    const r = this.redis();
    let n = 0;
    for (const key of await r.smembers(GRANT_INDEX_KEY)) {
      let dropped = 0;
      for (const [f, raw] of Object.entries(await r.hgetall(key))) {
        let rec: GrantRecord;
        try { rec = JSON.parse(raw) as GrantRecord; } catch { continue; }
        if (rec.permission !== permission || !rec.scope || rec.scope.kind === 'os' || !match(rec.scope)) continue;
        await r.hdel(key, f);
        dropped++;
        this.emit({ subjectKind: rec.subject.kind, subjectId: rec.subject.id, permission, change: 'revoked' });
      }
      n += dropped;
      if (dropped && (await r.hlen(key)) === 0) await r.multi().del(key).srem(GRANT_INDEX_KEY, key).exec();
    }
    return n;
  }

  /**
   * The grant record of one permission, or null. Read live on every check (no
   * cache). A record past its `expiresAt` reads as null (D112): expiry is
   * enforced here, on the stored time, so it holds across restarts with no timer.
   */
  async get(subject: GrantSubject, permission: string, scope: GrantScope = OS_SCOPE, opts: GrantListOptions = {}): Promise<GrantRecord | null> {
    permission = canonicalPermission(permission);
    const raw = await this.redis().hget(grantKey(subject), field(permission, scope));
    if (!raw) return null;
    const rec = JSON.parse(raw) as GrantRecord;
    return !opts.includeExpired && isGrantExpired(rec, this.now()) ? null : rec;
  }

  /** Every grant of one subject (unexpired, unless `includeExpired`). */
  async listFor(subject: GrantSubject, opts: GrantListOptions = {}): Promise<GrantRecord[]> {
    const all = await this.redis().hgetall(grantKey(subject));
    const now = this.now();
    return Object.values(all).map((v) => JSON.parse(v) as GrantRecord)
      .filter((g) => opts.includeExpired || !isGrantExpired(g, now))
      .sort((a, b) => a.permission.localeCompare(b.permission));
  }

  /** Every grant in the OS (unexpired, unless `includeExpired`). */
  async listAll(opts: GrantListOptions = {}): Promise<GrantRecord[]> {
    const r = this.redis();
    const keys = (await r.smembers(GRANT_INDEX_KEY)).sort();
    const now = this.now();
    const out: GrantRecord[] = [];
    for (const k of keys) {
      for (const v of Object.values(await r.hgetall(k))) {
        const g = JSON.parse(v) as GrantRecord;
        if (opts.includeExpired || !isGrantExpired(g, now)) out.push(g);
      }
    }
    return out;
  }

  /**
   * D112: record a successful use of a grant. Sets `firstUsedAt` once and
   * `lastUsedAt` at most once a minute (no Valkey write per call). Returns
   * `first: true` exactly once per record (the first-use notification), or
   * null when there is no live record. Emits no event: rights don't change.
   */
  async touch(
    subject: GrantSubject, permission: string, scope: GrantScope, at: number = this.now(),
  ): Promise<{ first: boolean; record: GrantRecord } | null> {
    permission = canonicalPermission(permission);
    const r = this.redis();
    const key = grantKey(subject);
    const f = field(permission, scope);
    const raw = await r.hget(key, f);
    if (!raw) return null;
    const rec = JSON.parse(raw) as GrantRecord;
    if (isGrantExpired(rec, at)) return null;
    const first = rec.firstUsedAt === undefined;
    if (!first && rec.lastUsedAt !== undefined && at - rec.lastUsedAt < TOUCH_INTERVAL_MS) return { first, record: rec };
    const next: GrantRecord = { ...rec, ...(first ? { firstUsedAt: at } : {}), lastUsedAt: at };
    // Compare-and-set by value, atomically: a re-grant or revoke meanwhile wins (its record is newer, or gone).
    if (!(await casField(r, key, f, raw, JSON.stringify(next)))) return first ? null : { first: false, record: rec };
    return { first, record: next };
  }

  /**
   * D112: announce every grant that passed its `expiresAt` and was not
   * announced yet: marks it `expiredNotified`, emits `permissions:changed`
   * `{change: 'expired'}` (open streams end) and returns it (for the audit).
   * The record stays (Settings shows "expired") until revoked or re-granted.
   * Idempotent; run by the shell's sweeper and at boot.
   */
  async expireDue(): Promise<GrantRecord[]> {
    const r = this.redis();
    const now = this.now();
    const out: GrantRecord[] = [];
    for (const key of await r.smembers(GRANT_INDEX_KEY)) {
      for (const [f, raw] of Object.entries(await r.hgetall(key))) {
        let rec: GrantRecord;
        try { rec = JSON.parse(raw) as GrantRecord; } catch { continue; }
        if (!isGrantExpired(rec, now) || rec.expiredNotified) continue;
        const next: GrantRecord = { ...rec, expiredNotified: true };
        if (!(await casField(r, key, f, raw, JSON.stringify(next)))) continue;
        out.push(next);
        this.emit({ subjectKind: rec.subject.kind, subjectId: rec.subject.id, permission: rec.permission, change: 'expired' });
      }
    }
    return out;
  }

  /**
   * Revoke every grant (any subject, scope, expired or not) that `pred`
   * selects, e.g. every `interface.use:<provider>/…` when the provider is
   * deleted (D112). Each emits `permissions:changed`. Returns what was removed.
   */
  async revokeMatching(pred: (rec: GrantRecord) => boolean): Promise<GrantRecord[]> {
    const r = this.redis();
    const out: GrantRecord[] = [];
    for (const key of await r.smembers(GRANT_INDEX_KEY)) {
      for (const raw of Object.values(await r.hgetall(key))) {
        let rec: GrantRecord;
        try { rec = JSON.parse(raw) as GrantRecord; } catch { continue; }
        if (!pred(rec)) continue;
        const removed = await this.revoke(rec.subject, rec.permission, rec.scope ?? OS_SCOPE);
        if (removed) out.push(removed);
      }
    }
    return out;
  }

  /** The D112 fields of a grant, validated; `{}` for every other permission (which refuses them). */
  private interfaceFields(
    permission: string,
    opts: { interface?: InterfaceGrantBinding; tools?: readonly string[]; expiresAt?: number | null; approval?: string },
  ): Pick<GrantRecord, 'interface' | 'tools' | 'expiresAt' | 'approval'> {
    if (opts.expiresAt !== undefined && opts.expiresAt !== null) {
      if (!supportsExpiry(permission)) throw new GrantError(400, `'${permission}' does not expire: it lasts until revoked`);
      if (typeof opts.expiresAt !== 'number' || !Number.isFinite(opts.expiresAt) || opts.expiresAt <= this.now()) {
        throw new GrantError(400, 'expiresAt must be a time in the future (ms since the epoch), or null for Never');
      }
    }
    if (opts.approval !== undefined && (typeof opts.approval !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(opts.approval))) {
      throw new GrantError(400, 'invalid approval id');
    }
    const target = parseInterfaceUsePermission(permission);
    if (!target) {
      if (opts.interface !== undefined || opts.tools !== undefined) {
        throw new GrantError(400, 'only an interface.use grant carries an interface binding and tools');
      }
      return opts.approval ? { approval: opts.approval } : {};
    }
    const b = opts.interface;
    if (!b || b.provider !== target.provider || b.name !== target.name || b.kind !== 'http/mcp'
      || typeof b.providerInstallationId !== 'string' || !SUBJECT_ID.test(b.providerInstallationId)) {
      throw new GrantError(400, `an ${permission} grant names its provider ${target.provider}, interface ${target.name}, kind http/mcp and the provider installation`);
    }
    const tools = [...new Set(opts.tools ?? [])].sort();
    if (tools.length === 0 || tools.length !== (opts.tools ?? []).length || !tools.every((t) => typeof t === 'string' && INTERFACE_TOOL_RE.test(t))) {
      throw new GrantError(400, 'an interface grant lists at least one tool, each by its exact name, once');
    }
    return {
      interface: { provider: b.provider, name: b.name, kind: 'http/mcp', providerInstallationId: b.providerInstallationId },
      tools,
      expiresAt: opts.expiresAt ?? null,
      ...(opts.approval ? { approval: opts.approval } : {}),
    };
  }

  /** Drop every grant of a subject (e.g. its API key was revoked). */
  async revokeAll(subject: GrantSubject): Promise<number> {
    const recs = await this.listFor(subject, { includeExpired: true });
    for (const rec of recs) await this.revoke(subject, rec.permission, rec.scope);
    return recs.length;
  }

  /**
   * Drop an app's grants for one install scope: those pinned to `appScope`,
   * and unpinned ones (they would count in any scope). The app under that id
   * and scope was deleted or replaced by another app, so nothing the owner
   * granted to the previous one may pass to it (Hotfix 2, S1; temporary until
   * grants are bound to the installation). Each revoke emits
   * `permissions:changed`, so caches keyed on it (system modals) follow.
   */
  async revokeAppScope(appId: string, appScope: string): Promise<GrantRecord[]> {
    const subject: GrantSubject = { kind: 'app', id: appId };
    const drop = (await this.listFor(subject, { includeExpired: true })).filter((g) => !g.appScope || g.appScope === appScope);
    for (const g of drop) await this.revoke(subject, g.permission, g.scope ?? OS_SCOPE);
    return drop;
  }

  /**
   * Record which keys one start got through Context key grants (D120), names
   * only; replaces that instance's previous record. Nothing is recorded when
   * no key came from such a grant.
   */
  async recordContextKeyUse(use: ContextKeyUse): Promise<void> {
    const r = this.redis();
    if (Object.keys(use.keys).length === 0) { await r.hdel(CONTEXT_KEY_USE_KEY, use.instanceId); return; }
    await r.hset(CONTEXT_KEY_USE_KEY, use.instanceId, JSON.stringify(use));
  }

  /** Every recorded start (D120); `keep` drops the records of instances that no longer run. */
  async contextKeyUses(keep?: (instanceId: string) => boolean): Promise<ContextKeyUse[]> {
    const r = this.redis();
    const out: ContextKeyUse[] = [];
    const gone: string[] = [];
    for (const [id, raw] of Object.entries(await r.hgetall(CONTEXT_KEY_USE_KEY))) {
      if (keep && !keep(id)) { gone.push(id); continue; }
      try { out.push(JSON.parse(raw) as ContextKeyUse); } catch { gone.push(id); }
    }
    if (gone.length) await r.hdel(CONTEXT_KEY_USE_KEY, ...gone);
    return out.sort((a, b) => a.instanceId.localeCompare(b.instanceId));
  }

  /**
   * The keys a recorded start still holds although no current grant of its
   * installation and user covers them any more (revoked, narrowed, or the
   * installation changed): "credentials revoked — restart required".
   */
  async revokedContextKeys(use: ContextKeyUse, current: AppGrantBinding): Promise<string[]> {
    const grants = (await this.listFor({ kind: 'app', id: use.appId }))
      .filter((g) => CONTEXT_KEY_GRANT_PERMISSION_RE.test(g.permission) && g.scope?.kind === 'user' && g.scope.id === use.userId
        && g.installationId === use.installationId && appGrantCounts(g, current));
    return Object.keys(use.keys).filter((k) => !grants.some((g) => contextKeyGrantCovers(g, k))).sort();
  }

  /**
   * One-time migration (idempotent): stored grants of a deprecated permission
   * name (`notifications.desktopModal`, `system.overlay`) become the current
   * name (`notifications.systemModal`, `shell.flight`): same subject, scope, appScope pinning,
   * attribution and grant time; stored grants of a retired permission
   * (`RETIRED_PERMISSIONS`) are removed (`to: null`). Returns what was
   * migrated (for the audit). No `permissions:changed` event: the effective
   * rights do not change (a retired permission grants nothing).
   */
  async migrateLegacy(): Promise<Array<{ subject: GrantSubject; from: string; to: string | null }>> {
    const r = this.redis();
    const out: Array<{ subject: GrantSubject; from: string; to: string | null }> = [];
    for (const key of await r.smembers(GRANT_INDEX_KEY)) {
      const all = await r.hgetall(key);
      for (const [f, raw] of Object.entries(all)) {
        let rec: GrantRecord;
        try { rec = JSON.parse(raw) as GrantRecord; } catch { continue; }
        if (Object.prototype.hasOwnProperty.call(RETIRED_PERMISSIONS, rec.permission)) {
          await r.hdel(key, f);
          out.push({ subject: rec.subject, from: rec.permission, to: null });
          continue;
        }
        const to = LEGACY_PERMISSION_ALIASES[rec.permission];
        if (!to) continue;
        const next: GrantRecord = { ...rec, permission: to };
        const nf = field(to, rec.scope ?? OS_SCOPE);
        const m = r.multi();
        if (!all[nf]) m.hset(key, nf, JSON.stringify(next));
        m.hdel(key, f);
        await m.exec();
        out.push({ subject: rec.subject, from: rec.permission, to });
      }
    }
    return out;
  }

  /**
   * One-time continuity grant (idempotent): `permission` for each listed app
   * installation, once per `marker` (`grant:migrations`). Used when a
   * permission that apps only declared becomes one the owner grants (owner,
   * 2026-12-23: `shell.flight`): the installations that declared it at that
   * moment keep it, any later one asks the owner. An app grant that already
   * exists is left as it is. The marker is written after the grants, so a
   * failed run is retried at the next boot. Returns whether it ran and what
   * it granted (for the audit).
   */
  async grantOnce(
    marker: string, permission: string,
    apps: ReadonlyArray<{ appId: string; appScope: string; installationId: string }>,
    opts: { scope?: GrantScope; context?: ContextKeyGrant } = {},
  ): Promise<{ ran: boolean; granted: Array<{ appId: string; appScope: string; installationId: string }> }> {
    const r = this.redis();
    if (await r.hexists(GRANT_MIGRATIONS_KEY, marker)) return { ran: false, granted: [] };
    const granted: Array<{ appId: string; appScope: string; installationId: string }> = [];
    for (const a of apps) {
      if (await this.get({ kind: 'app', id: a.appId }, permission, opts.scope)) continue;
      await this.grant({ kind: 'app', id: a.appId }, permission, {
        by: { kind: 'system' }, appScope: a.appScope, installationId: a.installationId, ...opts,
      });
      granted.push({ ...a });
    }
    await r.hset(GRANT_MIGRATIONS_KEY, marker, JSON.stringify({ at: this.now(), permission, granted: granted.map((g) => g.appId) }));
    return { ran: true, granted };
  }

  /**
   * S1 one-time migration (idempotent): every app grant from before 5-main
   * (no `installationId`) is pinned to the installation it was given to,
   * `installationOf(appId, appScope)`, or to none (`null`: it never counts and
   * is never attached later, so no future installation under that id
   * inherits it). `installationOf` throws on a read error: nothing is pinned
   * to none by a Valkey hiccup, the next boot retries. Returns what was
   * pinned (for the audit). No `permissions:changed` event: an unpinned
   * grant already does not count.
   */
  async attachInstallations(
    installationOf: (appId: string, appScope: string | undefined) => Promise<string | null>,
  ): Promise<Array<{ subject: GrantSubject; permission: string; scope: GrantScope; appScope?: string; installationId: string | null }>> {
    const r = this.redis();
    const out: Array<{ subject: GrantSubject; permission: string; scope: GrantScope; appScope?: string; installationId: string | null }> = [];
    for (const key of await r.smembers(GRANT_INDEX_KEY)) {
      if (!key.startsWith('grant:app:')) continue;
      for (const [f, raw] of Object.entries(await r.hgetall(key))) {
        let rec: GrantRecord;
        try { rec = JSON.parse(raw) as GrantRecord; } catch { continue; }
        if (rec.subject?.kind !== 'app' || rec.installationId !== undefined) continue;
        const installationId = await installationOf(rec.subject.id, rec.appScope);
        // A grant changed meanwhile (re-granted with its installation) keeps the newer record.
        if ((await r.hget(key, f)) !== raw) continue;
        await r.hset(key, f, JSON.stringify({ ...rec, installationId } satisfies GrantRecord));
        out.push({
          subject: rec.subject, permission: rec.permission, scope: rec.scope ?? OS_SCOPE,
          ...(rec.appScope ? { appScope: rec.appScope } : {}), installationId,
        });
      }
    }
    return out;
  }

  /** Human form of a grant's read scope (`all`, `app:x,sender:y`), for lists and the CLI. */
  static describeRead(rec: GrantRecord): string | undefined {
    return rec.read ? `${describeReadScope(rec.read.scope)}${rec.read.includeSecret ? ' +secret' : ''}` : undefined;
  }

  private emit(ev: PermissionsChangedEvent): void {
    try { OsEventBus.emit('permissions:changed', ev); } catch { /* the bus must never break a grant */ }
  }
}
