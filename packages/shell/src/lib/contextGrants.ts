/**
 * Context key grants (D120) through the owner's grants route
 * (`/api/admin/grants`, permission `context.key:<KEY|PREFIX_*>`): the owner
 * authorizes a key, or the keys of a prefix, for ONE installation of an app
 * acting for ONE user, without a manifest declaration (core GrantStore,
 * scope `{kind: 'user', id}`; the rule is core context/grantedContext.ts).
 *
 *   POST   {subjectId, permission: 'context.key:<sel>', userId?, mode?}
 *          A wildcard needs an explicit `mode`: `existing` (the keys that
 *          match now, listed in the approval and stored) or `future` (also
 *          keys created later). The approval (`fresh`, the password) lists the
 *          matching keys, where each comes from and the mode. `userId`
 *          defaults to the owner.
 *   DELETE {subjectId, permission, userId?}: revoke. Stops the next start's
 *          injection and `context.get` at once; the answer names the running
 *          instances that still hold a value (`restartRequired`).
 *   GET    ?view=context: metadata only (never a value): the grants, the
 *          running instances that got keys this way (and which of those keys
 *          are no longer granted: "credentials revoked — restart required"),
 *          and `suggestions`: keys an installation holds a declared-key grant
 *          for that its manifest no longer declares (the D120 migration: the
 *          owner turns each into an explicit grant, nothing is granted here).
 *
 * Who may call: ownerAction (D50/D102) — the owner, Settings or the System
 * Terminal with the owner's approval, the host operator. An app never grants
 * itself anything: its request waits for the owner's password.
 */
import * as core from '@aura/core';
import { errorResponse, jsonResponse } from './appResponse.js';
import { auditOwner, ownerAction, type OwnerActor } from './approvals/admin.ts';

type Ctx = Parameters<typeof ownerAction>[0];

export interface MatchingKey {
  key: string;
  source: 'vault' | 'system';
  /** A System Context key reaches an env only with its `env` inject target. */
  injected: boolean;
}

export interface ContextGrantsDeps {
  ownerAction(ctx: Ctx, req: Parameters<typeof ownerAction>[1]): Promise<OwnerActor | Response>;
  audit(actor: OwnerActor, action: string, opts: Parameters<typeof auditOwner>[2]): Promise<void>;
  grants: Pick<core.GrantStore, 'grant' | 'revoke' | 'listFor' | 'listAll' | 'contextKeyUses' | 'revokedContextKeys'>;
  /** The app's manifest `context[]` and install scope; null when unknown. */
  app(appId: string): { declared: readonly string[]; scope: string | undefined } | null;
  installation(appId: string): Promise<{ installationId: string } | { error: string; status: number }>;
  binding(appId: string): Promise<core.AppGrantBinding>;
  userExists(userId: string): Promise<boolean>;
  vaultNames(userId: string): Promise<string[]>;
  systemKeys(): Promise<Array<{ key: string; inject: readonly string[] }>>;
  /** Running instances (not stopped or crashed). */
  running(instanceId: string): boolean;
  appIds(): string[];
}

export function liveContextGrantsDeps(): ContextGrantsDeps {
  const mgr = () => core.getAppManager();
  return {
    ownerAction: (ctx, req) => ownerAction(ctx, req),
    audit: (actor, action, opts) => auditOwner(actor, action, opts),
    grants: core.getAuthServices().grants,
    app: (appId) => {
      const m = mgr().registry.getById(appId) as ({ context?: string[] } | undefined);
      return m ? { declared: m.context ?? [], scope: mgr().registry.getScopeId(appId) ?? undefined } : null;
    },
    installation: async (appId) => {
      try {
        const ensured = await mgr().ensureInstallation(appId);
        return ensured.installation ? { installationId: ensured.installation.installationId } : { error: ensured.error ?? 'no installation', status: 409 };
      } catch (err) {
        console.warn(`[context-grants] ${appId}: installation record unreadable:`, err);
        return { error: `${appId}: its installation record can't be read (see the shell log)`, status: 503 };
      }
    },
    binding: (appId) => mgr().appGrantBinding(appId),
    userExists: async (userId) => !!(await core.getAuthServices().users.getUser(userId)),
    vaultNames: async (userId) => (await new core.CredentialVault().list(userId)).map((c) => c.name),
    systemKeys: async () => (await new core.ContextStore().list()).map((e) => ({ key: e.key, inject: e.inject })),
    running: (instanceId) => {
      const i = mgr().getInstance(instanceId);
      return !!i && !['installed', 'stopped', 'destroying', 'destroyed', 'error'].includes(String(i.state));
    },
    appIds: () => mgr().registry.getAll().map((m: { id: string }) => m.id),
  };
}

const selectorOf = (permission: string) => permission.slice(core.CONTEXT_KEY_GRANT_PREFIX.length);

/** The keys `selector` matches for `userId` now (vault first), and how many protected names it skipped. */
export async function matchingKeys(deps: ContextGrantsDeps, selector: string, userId: string): Promise<{ keys: MatchingKey[]; protectedSkipped: number }> {
  const out = new Map<string, MatchingKey>();
  let protectedSkipped = 0;
  const prefix = core.isWildcardSelector(selector) ? selector.slice(0, -1) : null;
  const consider = (key: string, m: MatchingKey) => {
    if (out.has(key)) return;
    if (prefix !== null ? !key.startsWith(prefix) || key === prefix : key !== selector) return;
    if (!core.selectorMatches(selector, key)) { protectedSkipped++; return; }
    out.set(key, m);
  };
  for (const key of await deps.vaultNames(userId).catch(() => [] as string[])) consider(key, { key, source: 'vault', injected: true });
  // A bare `*` covers a system key only with its `env` target (core `isAllKeysSelector`).
  for (const e of await deps.systemKeys()) if (!core.isAllKeysSelector(selector) || e.inject.includes('env')) consider(e.key, { key: e.key, source: 'system', injected: e.inject.includes('env') });
  return { keys: [...out.values()].sort((a, b) => a.key.localeCompare(b.key)), protectedSkipped };
}

const describeKey = (k: MatchingKey) => `${k.key}: ${k.source === 'vault' ? 'the user\'s vault' : k.injected ? 'System Context' : 'System Context, NOT injected (no env target; only context.get reads it)'}`;

/**
 * A refused or failed grant change, structured (D105): a GrantError is the
 * store's own validation answer (no host data) and keeps its status and
 * words; anything else is logged here and answered without its text.
 */
function fail(err: unknown): Response {
  const refusal = err as { name?: unknown; status?: unknown; message?: unknown };
  if (refusal.name === 'GrantError' && typeof refusal.status === 'number' && typeof refusal.message === 'string') {
    const words = refusal.message;
    return errorResponse(refusal.status, { error: 'grant-refused', message: words });
  }
  console.warn('[context-grants] the grant store failed:', err);
  return errorResponse(500, { error: 'grant-store-failed', message: 'The grant store could not complete the change; see the shell log.' });
}

/** POST: grant (the owner's `fresh` approval). */
export async function postContextKeyGrant(
  ctx: Ctx, a: { id: string; permission: string; src: Record<string, unknown> }, deps: ContextGrantsDeps = liveContextGrantsDeps(),
): Promise<Response> {
  const selector = selectorOf(a.permission);
  const userId = String(a.src['userId'] ?? a.src['user'] ?? core.ownerUserId());
  const wildcard = core.isWildcardSelector(selector);
  const rawMode = a.src['mode'] === undefined ? (wildcard ? undefined : 'exact') : String(a.src['mode']);
  if (wildcard && rawMode !== 'existing' && rawMode !== 'future') {
    return errorResponse(400, { error: 'mode-required', message: `${selector} is a wildcard: choose mode existing (the keys matching now) or future (also keys created later)` });
  }
  if (!wildcard && rawMode !== 'exact') return errorResponse(400, { error: 'invalid-mode', message: `${selector} is one key: no wildcard mode` });
  if (core.isProtectedContextKey(wildcard ? selector.slice(0, -1) : selector)) {
    return errorResponse(400, { error: 'protected-key', message: `'${selector}' names protected Context keys (${core.CONTEXT_PROTECTED_KEYS_INVARIANT}): never granted` });
  }
  const app = deps.app(a.id);
  if (!app) return errorResponse(404, { error: 'unknown-app', message: `No app ${a.id} is installed.` });
  if (!(await deps.userExists(userId))) return errorResponse(404, { error: 'unknown-user', message: `No user ${userId} exists.` });
  const inst = await deps.installation(a.id);
  if ('error' in inst) return errorResponse(inst.status, { error: 'no-installation', message: inst.error });
  const mode = rawMode as core.ContextKeyGrantMode;
  const { keys, protectedSkipped } = await matchingKeys(deps, selector, userId);
  if (mode === 'existing' && keys.length === 0) {
    return errorResponse(409, { error: 'no-matching-keys', message: `no key of ${userId}'s vault or the System Context matches ${selector} now (choose future to include keys created later)` });
  }
  const context: core.ContextKeyGrant = mode === 'existing' ? { mode, keys: keys.map((k) => k.key) } : { mode };
  const declaredToo = keys.filter((k) => app.declared.includes(k.key)).map((k) => k.key);
  const actor = await deps.ownerAction(ctx, {
    action: 'admin.grant', level: 'fresh',
    payload: { subjectKind: 'app', subjectId: a.id, permission: a.permission, installationId: inst.installationId, userId, context },
    title: core.isAllKeysSelector(selector) ? `Grant ${a.id} ALL Context keys (*) for ${userId}` : `Grant ${a.id} the Context key${wildcard ? 's' : ''} ${selector} for ${userId}`,
    details: [
      `App: ${a.id}${app.scope ? ` (${app.scope} scope)` : ''}. This installation only (${inst.installationId}): an app installed later under the same id must be granted again.`,
      `User: ${userId}. Only this installation's instances acting for ${userId}; never a sidecar, another user or another installation.`,
      wildcard
        ? (mode === 'existing'
          ? `Mode: EXISTING keys only: the ${keys.length} key(s) below. A matching key created later is NOT included.`
          : `Mode: ALSO FUTURE keys: every key matching ${selector} in ${userId}'s vault or the System Context, now (${keys.length} below) and created later.`)
        : `Key: ${keys.length ? describeKey(keys[0]!) : `${selector} (not set yet: granted once it exists)`}`,
      ...(wildcard ? keys.map((k) => `  ${describeKey(k)}`) : []),
      ...(protectedSkipped ? [`Protected keys are never included (${core.CONTEXT_PROTECTED_KEYS_INVARIANT}): ${protectedSkipped} matching name(s) left out.`] : []),
      ...(declaredToo.length ? [`The manifest declares ${declaredToo.join(', ')} too; this grant counts with or without the declaration.`] : []),
      'Takes effect at the next start of each instance; running instances keep their env until they restart.',
    ],
  });
  if (actor instanceof Response) return actor;
  try {
    const r = await deps.grants.grant({ kind: 'app', id: a.id }, a.permission, {
      by: actor.by, ...(app.scope ? { appScope: app.scope } : {}), installationId: inst.installationId, scope: core.userScope(userId), context,
    });
    await deps.audit(actor, 'grant', {
      target: `app:${a.id}`,
      detail: { permission: a.permission, appScope: app.scope ?? null, installationId: inst.installationId, user: userId, mode, ...(context.keys ? { keys: context.keys } : {}), changed: r.changed },
    });
    return jsonResponse({ ok: true, changed: r.changed, record: r.record, matching: keys, warnings: [] });
  } catch (err) {
    return fail(err);
  }
}

/** The running instances of `appId` for `userId` holding a value no grant covers any more. */
async function restartRequired(deps: ContextGrantsDeps, appId?: string, userId?: string) {
  const out: Array<{ instanceId: string; appId: string; userId: string; keys: string[]; revoked: string[] }> = [];
  for (const use of await deps.grants.contextKeyUses((id) => deps.running(id))) {
    if ((appId && use.appId !== appId) || (userId && use.userId !== userId)) continue;
    const revoked = await deps.grants.revokedContextKeys(use, await deps.binding(use.appId));
    out.push({ instanceId: use.instanceId, appId: use.appId, userId: use.userId, keys: Object.keys(use.keys).sort(), revoked });
  }
  return out;
}

/** DELETE: revoke (one click), and which running instances still hold a value. */
export async function deleteContextKeyGrant(
  ctx: Ctx, a: { id: string; permission: string; src: Record<string, unknown> }, deps: ContextGrantsDeps = liveContextGrantsDeps(),
): Promise<Response> {
  const userId = String(a.src['userId'] ?? a.src['user'] ?? core.ownerUserId());
  const actor = await deps.ownerAction(ctx, {
    action: 'admin.revoke', level: 'session',
    payload: { subjectKind: 'app', subjectId: a.id, permission: a.permission, userId },
    title: `Revoke ${a.id}'s Context key grant ${selectorOf(a.permission)} for ${userId}`,
    details: ['Stops the key(s) at every next start and for context.get at once. A running instance that already has a value is shown as "restart required"; it is not restarted without you.'],
  });
  if (actor instanceof Response) return actor;
  try {
    const removed = await deps.grants.revoke({ kind: 'app', id: a.id }, a.permission, core.userScope(userId));
    const stale = (await restartRequired(deps, a.id, userId)).filter((i) => i.revoked.length);
    await deps.audit(actor, 'revoke', {
      target: `app:${a.id}`,
      detail: { permission: a.permission, user: userId, changed: !!removed, restartRequired: stale.map((i) => i.instanceId) },
    });
    return jsonResponse({ ok: true, changed: !!removed, removed, restartRequired: stale });
  } catch (err) {
    return fail(err);
  }
}

/** GET ?view=context: grants, instances holding granted keys, migration suggestions. Names only, never a value. */
export async function getContextKeyGrants(ctx: Ctx, deps: ContextGrantsDeps = liveContextGrantsDeps()): Promise<Response> {
  const actor = await deps.ownerAction(ctx, { action: 'admin.read', payload: { view: 'context-grants' }, level: 'session', title: 'Show the Context key grants' });
  if (actor instanceof Response) return actor;
  const all = await deps.grants.listAll();
  const grants = [];
  for (const g of all) {
    if (g.subject.kind !== 'app' || !core.CONTEXT_KEY_GRANT_PERMISSION_RE.test(g.permission) || g.scope.kind !== 'user') continue;
    grants.push({
      appId: g.subject.id, installationId: g.installationId ?? null, userId: g.scope.id, selector: selectorOf(g.permission),
      mode: g.context?.mode ?? 'exact', ...(g.context?.keys ? { keys: g.context.keys } : {}), grantedAt: g.grantedAt, grantedBy: g.grantedBy,
      counts: core.appGrantCounts(g, await deps.binding(g.subject.id)),
    });
  }
  // The D120 migration: a declared-key grant whose key the manifest no longer declares, not yet covered.
  const suggestions = [];
  for (const appId of deps.appIds()) {
    const app = deps.app(appId);
    if (!app) continue;
    const binding = await deps.binding(appId);
    const mine = all.filter((g) => g.subject.kind === 'app' && g.subject.id === appId && core.appGrantCounts(g, binding));
    for (const g of mine) {
      const vault = core.CREDENTIAL_READ_PERMISSION_RE.test(g.permission) && g.scope.kind === 'user';
      if (!vault && !core.CONTEXT_READ_PERMISSION_RE.test(g.permission)) continue;
      const key = g.permission.slice(g.permission.indexOf(':') + 1);
      if (app.declared.includes(key) || core.isProtectedContextKey(key)) continue;
      const userId = vault ? (g.scope as { id: string }).id : core.ownerUserId();
      const covered = mine.some((c) => core.CONTEXT_KEY_GRANT_PERMISSION_RE.test(c.permission) && c.scope.kind === 'user'
        && c.scope.id === userId && core.contextKeyGrantCovers(c, key));
      if (covered) continue;
      suggestions.push({ appId, userId, key, from: g.permission, command: `aura grant ctx ${appId} ${key}${core.isOwnerUserId(userId) ? '' : ` --user ${userId}`}` });
    }
  }
  return jsonResponse({ grants, instances: await restartRequired(deps), suggestions, protected: core.CONTEXT_PROTECTED_KEYS });
}
