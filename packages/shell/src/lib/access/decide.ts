import * as core from '@aura/core';
import type { AccessPrincipal, AuthzMissing, InstancePrincipal, Principal } from '@aura/core';
import { OWNER_AGENT_APPS, OWNER_AGENT_EXCLUDED_TARGETS, OWNER_UPSTREAM_APPS, SESSION_HOST_APPS, isOwnerPrincipal } from './identify.ts';
import { declaresDelegation, interfaceGrantForInput, openInterfaceAt, protectedProvider } from './interfaceGrants.ts';
import type {
  AccessReason, AccessRule, AccessTarget, Decide, DecideInput, DecideResult, InterfaceGrantRef, PolicyResource, PolicyTransport, RefusalFacts,
} from './types.ts';

/**
 * The central access decision (5.11), over a manifest rule. The middleware
 * (enforce.ts), the gateway (gatewayCaller.ts), the surface gate and the
 * report (observer.ts) all ask it. Permission checks go through core's
 * `Authorizer`, so its answers and its auto-grants stay the single source;
 * `strict` (`enforce`) stops an auto-grant from counting.
 *
 * `owner` is satisfied by the host operator (its one-time ticket), the
 * owner's login (a verified `user`, identify.ts `resolvePrincipal`), and a
 * trusted owner agent (D29): the System Terminal
 * or the owner's shell MCP by its own token, never on the owner's login
 * session or a shell screen.
 *
 * D85 A1: before any of that, a principal whose `systemId` is set and is not
 * this system's is refused (`foreign-system`); its role is never read. A
 * member (I.2) satisfies no `owner` level; it holds only its own `user`
 * grants (core `Authorizer`), on a rule's `permissions` or, where the rule
 * names them, its `memberPermissions` (D82: `app.use` / `app.jump` of the
 * target app, on the member's own instances only).
 *
 * D89 B6: an address is never a principal. A call through `/api/proxy` is
 * decided on its credential like any other (the `proxy-upstream` rules),
 * and an owner agent's upstream and the Console's (OWNER_UPSTREAM_APPS) take the `owner` level
 * only, never `app-permission`; the one exception is a member's own
 * `memberPermissions` grant to its own session host (I.2 + D69): its
 * Terminal, whose owner `sessionHostReachable` checks next.
 *
 * D112 (per-app interface grants), two narrow exceptions, both fail closed:
 *   (a) an app instance by its own token that holds an interface grant
 *       (interfaceGrants.ts `interfaceGrantFor`, asked through
 *       `deps.interfaceGrant`) reaches that one interface of a protected
 *       provider through /api/proxy: its exact address, an Astro route
 *       (never a WS upgrade or an App Host), GET, POST or DELETE. The result
 *       carries the grant for the proxy's MCP filter.
 *   (b) a provider's onward call that identify.ts resolved, from a verified
 *       relay note, to the CONSUMER (`delegation`, via `relay-delegation`)
 *       takes a rule's `owner` level only where the rule is `delegable`, its
 *       target is not an excluded or upstream target and not a protected app
 *       (OWNER_AGENT_APPS), and the provider is still a trusted copy; never
 *       `own-instance`; `app-permission` as the consumer, strict.
 * Protected providers (owner 2026-12-02 §2, Q1): the upstream of a trusted
 * system copy whose manifest offers an `http/mcp` interface for delegation
 * (interfaceGrants.ts `protectedProvider`, `deps.protectedProvider`) is not
 * any app's by its own token, on EVERY path (its files and history too, not
 * only the MCP address): the owner level, the user's own use of it (a member's
 * `memberPermissions` grant to its own instance, also through the member's
 * Terminal agent: Q2, no more than its user), the provider's own instance,
 * or (a) an interface grant for exactly the declared address. Authentication
 * does not imply authorization; no app id is named here.
 * P2 (fail-closed deputy mode, updates D29): an app that offers delegation
 * has the owner-agent level only on a call carrying an owner-level relay
 * note (`auth.relayedFor`), never by its bare token.
 *
 * D69 (stream T): a System Terminal instance is ONE user's session host.
 * Whoever reaches its upstream (its PTY, MCP, session API: `proxy-upstream`)
 * must act for that user (`actingUser`, the user an instance acts for,
 * the operator for the owner), whatever level let them in: the owner's login
 * never reaches a member's sessions, and an unclaimed pool member nobody's.
 * A user's own session host (another of their Terminal instances: the
 * session router, MCP across instances) reaches theirs (`own-session`).
 */

export interface DecideDeps {
  authorizer: { authorize(principal: Principal, action: string): Promise<{ allow: boolean; reason: string; missing?: AuthzMissing }> };
  /**
   * D29: whether this instance acts for the owner (identify.ts
   * `isTrustedOwnerAgent`). Never asked at the gateway. `relayedForOwner`
   * (P2): the call carries a verified owner-level relay note.
   */
  ownerAgent?(principal: InstancePrincipal, opts?: { relayedForOwner?: boolean }): boolean;
  /** D112 (a): the interface grant this proxy-upstream call holds (interfaceGrants.ts `interfaceGrantForInput`). Absent: none counts. */
  interfaceGrant?(input: DecideInput): Promise<InterfaceGrantRef | null>;
  /**
   * Owner §2: whether an app is a protected provider (interfaceGrants.ts
   * `protectedProvider`). Absent: none is (the owner agents and the Console
   * stay protected by OWNER_UPSTREAM_APPS).
   */
  protectedProvider?(appId: string): boolean;
  /**
   * D113: whether `path` is exactly an `open` interface's address on a
   * protected provider that is not a trusted deputy (interfaceGrants.ts
   * `openInterfaceAt`). Absent: never (the whole upstream stays protected).
   */
  openInterface?(appId: string, path: string): boolean;
  /** D112 (b): whether a delegating provider app is still the trusted system copy. Absent: a delegated call takes no owner level. */
  trustedProvider?(appId: string): boolean;
  /** D63: the owner's switch (`freshAuthRequiresHttps`). Absent: its default, off. */
  freshAuthRequiresHttps?(): Promise<boolean>;
  /**
   * The user an instance belongs to (its `owner`); null for an unclaimed pool
   * member or an unknown instance. Absent: session hosts are refused to
   * everyone (D69) and a member reaches no named instance (I.2): fail closed.
   */
  instanceOwner?(instanceId: string): string | null;
  /** I.2: the app's current installation id, for `app.use:<installationId>`. Absent or null: not held. */
  installationOf?(appId: string): Promise<string | null>;
}

/**
 * The user a principal acts for (D46, D69): a user, the user an instance acts
 * for (its token's `u` or its owner, identify.ts), and the owner for the host
 * operator and an API key (both the owner's, host-issued, in the alpha).
 * Null for anyone else: never a guess. An API key acting for the owner is a
 * transitional alpha system delegation (D131): its authority stays its scopes.
 */
// @security-control inv.delegation.owner-api-key
export function actingUser(p: AccessPrincipal | { kind: 'operator' }): string | null {
  const q = p as AccessPrincipal & { userId?: unknown };
  if (q.kind === 'operator' || q.kind === 'apiKey') return core.ownerUserId();
  if ((q.kind === 'user' || q.kind === 'instance') && typeof q.userId === 'string' && q.userId) return q.userId;
  return null;
}

/**
 * D69: whether `principal` may reach this session host target. Only for a
 * `proxy-upstream` target of a SESSION_HOST_APPS app; any other is not a
 * session host and passes. A named instance must belong to the user the
 * caller acts for; a bare app id (the route then picks the caller's own
 * instance) needs a caller that acts for a user at all.
 */
export function sessionHostReachable(
  principal: AccessPrincipal, rule: AccessRule, resource: PolicyResource, deps: Pick<DecideDeps, 'instanceOwner'>,
): boolean {
  if (rule.target !== 'proxy-upstream' || !resource.appId || !SESSION_HOST_APPS.has(resource.appId)) return true;
  const user = actingUser(principal);
  if (!user) return false;
  if (!resource.instanceId) return true;
  const owner = deps.instanceOwner?.(resource.instanceId) ?? null;
  return owner !== null && owner === user;
}

/** A protected provider's own instance calling its own upstream (never a sidecar or a delegated principal). */
function ownProviderInstance(p: AccessPrincipal, resource: PolicyResource): boolean {
  return p.kind === 'instance' && !p.sidecar && !p.delegation && p.appId === resource.appId
    && (resource.instanceId === undefined || resource.instanceId === p.instanceId);
}

/** A session host of the same user calling another of that user's (stream T: the session router, MCP). */
function ownSessionHost(p: AccessPrincipal, resource: PolicyResource): boolean {
  return p.kind === 'instance' && !p.sidecar && SESSION_HOST_APPS.has(p.appId) && !!resource.appId && SESSION_HOST_APPS.has(resource.appId)
    && typeof p.userId === 'string' && !!p.userId;
}

// ── fresh authentication and transport (D18, D63) ───────────────────────────

/**
 * How the owner gives a `fresh` confirmation: `password` in the shell's own
 * dialog, or `operator` (`aura approve <id>` on the host, which works in
 * every mode). The one place transport decides it: the access decision
 * below, the approve route and the dialog's view all ask this.
 *
 * D63 (owner, 2026-11-26): over plain HTTP the dialog takes the password by
 * default; the security option `fresh-auth-require-https` makes HTTP the
 * host operator's again (D18). HTTPS counts only as `requestScheme` /
 * `edgeView` decide it: `X-Forwarded-Proto` only from a trusted proxy.
 */
export type FreshAuthPath = 'password' | 'operator';

export const freshAuthPath = (transport: PolicyTransport, requireHttps: boolean): FreshAuthPath =>
  transport === 'https' || !requireHttps ? 'password' : 'operator';

/**
 * The switch, from the security options registry (D64). A tampered record
 * reads as the default (off; core reports it). No store, or a read that
 * fails, keeps HTTP to the host operator.
 */
export async function freshAuthRequiresHttps(
  store: { get(): Promise<core.SecurityPolicy> } | null = core.getAuthServices().securityPolicy,
): Promise<boolean> {
  try {
    if (!store) return true;
    // @security-control fresh-auth-require-https
    return core.securityPolicyValue(await store.get(), core.FRESH_AUTH_REQUIRE_HTTPS) === true;
  } catch {
    return true;
  }
}

const allow = (reason: AccessReason): DecideResult => ({ outcome: 'allow', reason });
const deny = (reason: AccessReason, facts?: RefusalFacts): DecideResult =>
  (facts ? { outcome: 'deny', reason, facts } : { outcome: 'deny', reason });

/** The one owner test (identify.ts `isOwnerPrincipal`, A1 included). */
const isOwner = (p: AccessPrincipal): boolean => isOwnerPrincipal(p);

/** I.2: a local user whose record role is not `owner` (A1 already refused a foreign one). */
const isMember = (p: AccessPrincipal): p is Extract<AccessPrincipal, { kind: 'user' }> =>
  p.kind === 'user' && p.role !== 'owner';

const INSTALLATION_PLACEHOLDER = '<installationId>';

/**
 * A member's `memberPermissions` on this resource (I.2, D82): the target
 * instance, when named, is the member's own, and every listed grant is held,
 * `<installationId>` filled from the target app. Null when allowed, else why not.
 */
async function memberHolds(
  deps: DecideDeps, p: Extract<AccessPrincipal, { kind: 'user' }>, permissions: readonly string[], resource: PolicyResource,
): Promise<AccessReason | null> {
  if (resource.instanceId !== undefined) {
    const owner = deps.instanceOwner?.(resource.instanceId) ?? null;
    if (owner === null || owner !== p.userId) return 'wrong-target';
  }
  const concrete: string[] = [];
  for (const permission of permissions) {
    if (!permission.includes(INSTALLATION_PLACEHOLDER)) { concrete.push(permission); continue; }
    const installationId = resource.appId ? await deps.installationOf?.(resource.appId) ?? null : null;
    if (!installationId) return 'missing-permission';
    concrete.push(permission.replace(INSTALLATION_PLACEHOLDER, installationId));
  }
  return (await checkPermissions(deps, p as Principal, concrete, true)).ok ? null : 'missing-permission';
}

/**
 * Owner decision (5-main, member semantics): a session host acting for a
 * member (a member's own System Terminal: its token's `u`) is that member's
 * agent. On the permission levels it holds the MEMBER's own grants (strict),
 * never its app's (the Terminal's app grants are the owner's), so nothing a
 * member runs in its Terminal implicitly reaches other apps or owner
 * operations. Its own-instance rules stay the instance's. Null otherwise.
 */
function actingMember(p: AccessPrincipal): Extract<AccessPrincipal, { kind: 'user' }> | null {
  if (p.kind !== 'instance' || p.sidecar || !SESSION_HOST_APPS.has(p.appId)) return null;
  if (typeof p.userId !== 'string' || !p.userId || core.isOwnerUserId(p.userId)) return null;
  return {
    kind: 'user', userId: p.userId, role: 'member', sessionId: '', verification: 'verified',
    ...(p.systemId !== undefined ? { systemId: p.systemId } : {}),
  } as Extract<AccessPrincipal, { kind: 'user' }>;
}

/** Core's wording is the only signal of an MVP auto-grant; a test pins it. */
const isAutoGrant = (reason: string): boolean => reason.includes('MVP auto-grant');

function ownsTarget(p: Extract<AccessPrincipal, { kind: 'instance' }>, r: PolicyResource): boolean {
  switch (r.target) {
    case 'instance':
    case 'sidecar':
    case 'activity':
      return r.instanceId === p.instanceId;
    case 'instance-pair':
      return r.instanceId === p.instanceId && (r.peerInstanceId === undefined || r.peerInstanceId === p.instanceId);
    case 'app':
      return r.appId === p.appId;
    default:
      return true;
  }
}

/**
 * Whether each permission is held; `auto` when any was only auto-granted. In
 * `strict` an auto-grant is not held: the permission has to be declared.
 * A refusal names the first permission not held and what core's Authorizer
 * says is missing (for the answer only; an unresolved `<…>` names nothing).
 */
async function checkPermissions(
  deps: DecideDeps, principal: Principal, permissions: readonly string[], strict = false,
): Promise<{ ok: boolean; auto: boolean; refused?: { permission: string; missing?: AuthzMissing } }> {
  let auto = false;
  for (const permission of permissions) {
    if (permission.includes('<')) return { ok: false, auto };
    const d = await deps.authorizer.authorize(principal, permission);
    if (!d.allow) return { ok: false, auto, refused: { permission, ...(d.missing ? { missing: d.missing } : {}) } };
    if (isAutoGrant(d.reason)) {
      if (strict) return { ok: false, auto: true, refused: { permission, missing: 'declaration' } };
      auto = true;
    }
  }
  return { ok: true, auto };
}

/**
 * Whether `principal` holds `permission`, as a rule's `permissions` check
 * decides it (`osClient.permissions.has`, D48). In `strict` an auto-grant
 * is not held.
 */
export async function permissionHeld(
  deps: DecideDeps, principal: Principal, permission: string, strict = false,
): Promise<boolean> {
  try { return (await checkPermissions(deps, principal, [permission], strict)).ok; } catch { return false; }
}

/** The whole `targetPermissions` check of a rule, held by the TARGET app. */
export async function targetPermissionsHeld(
  deps: DecideDeps, rule: AccessRule, resource: PolicyResource, strict = false,
): Promise<DecideResult> {
  if (!rule.targetPermissions?.length) return allow('public');
  if (!resource.appId) return deny('wrong-target');
  const target: Principal = {
    kind: 'instance',
    appId: resource.appId,
    instanceId: resource.instanceId ?? resource.appId,
    verification: 'verified',
  };
  const held = await checkPermissions(deps, target, rule.targetPermissions, strict);
  if (!held.ok) {
    return deny('missing-target-permission', held.refused
      ? { ...held.refused, holder: 'target', targetAppId: resource.appId }
      : undefined);
  }
  return allow(held.auto ? 'auto-granted' : 'public');
}

/** A rule no app level satisfies: only the owner, so there is nothing to grant. */
const ownerOnly = (rule: AccessRule): boolean =>
  rule.allow.includes('owner') && !rule.allow.some((l) => l !== 'owner');

async function matchLevel(
  input: DecideInput, rule: AccessRule, deps: DecideDeps,
): Promise<{ granted: AccessReason | null; failure: AccessReason; member?: true; facts?: RefusalFacts }> {
  const p = input.principal;
  let failure: AccessReason = p.kind === 'anonymous' ? 'unauthenticated' : 'wrong-principal';
  let facts: RefusalFacts | undefined = failure === 'wrong-principal' && ownerOnly(rule) ? { ownerOnly: true } : undefined;

  // D112 (b): a provider acting for a consumer under an interface grant.
  if (p.kind === 'instance' && p.delegation) return matchDelegated(input, rule, deps);

  if (rule.allow.includes('owner')) {
    if (isOwner(p)) return { granted: 'owner', failure };
    if (p.kind === 'instance' && input.auth.via === 'instance-token'
      && !OWNER_AGENT_EXCLUDED_TARGETS.has(rule.target)
      && deps.ownerAgent?.(p, { relayedForOwner: input.auth.relayedFor === 'owner' })) {
      return { granted: 'owner', failure };
    }
  }

  if (rule.allow.includes('own-instance') && p.kind === 'instance') {
    if (ownsTarget(p, input.resource)) return { granted: 'own-instance', failure };
    failure = 'wrong-target';
    // A system app's own route (the owner's tools): for any other app it is the owner's.
    if (rule.systemApp) facts = { ownerOnly: true };
  }

  // I.2 (D82): a member's own grants, on the rules that name them. Strict: an
  // auto-grant never counts for a member, and only `user` grants exist for one.
  // A member's session host acts as that member (actingMember).
  const asMember = actingMember(p);
  const memberView = isMember(p) ? p : asMember;
  if (rule.memberPermissions && memberView) {
    const why = await memberHolds(deps, memberView, rule.memberPermissions, input.resource);
    if (why === null) return { granted: 'app-permission', failure, member: true };
    failure = why;
    facts = undefined;   // a member's own grants: what is missing is its user grant, not an app's
  }

  if (rule.allow.includes('app-permission')) {
    const permissions = rule.permissions ?? [];
    // A member holds its own `user` grants (I.2, C7); the owner matched above.
    // A member's session host holds the member's grants only (actingMember), never its app's.
    const holder: AccessPrincipal = asMember ?? p;
    const canHold = (holder.kind === 'instance' || holder.kind === 'apiKey' || (holder.kind === 'user' && holder.role !== 'owner' && permissions.length > 0)
      || (holder.kind === 'anonymous' && permissions.length > 0));
    if (canHold) {
      const held = await checkPermissions(deps, holder as Principal, permissions, input.strict || asMember !== null);
      if (held.ok) return { granted: held.auto ? 'auto-granted' : 'app-permission', failure };
      if (p.kind !== 'anonymous' && failure !== 'wrong-target') {
        failure = 'missing-permission';
        facts = held.refused
          ? { ...held.refused, holder: held.refused.missing === 'grant' ? 'owner-grant' : 'caller' }
          : undefined;
      }
    }
  }
  return { granted: null, failure, ...(facts ? { facts } : {}) };
}

/** Targets a delegated principal never takes the owner level on (decide (b)): the excluded ones, and every app's upstream. */
const NOT_DELEGABLE_TARGETS: ReadonlySet<AccessTarget> = new Set([...OWNER_AGENT_EXCLUDED_TARGETS, 'proxy-upstream']);

/**
 * Whether the operation's effective target is a protected app (P3/P4): the
 * kernel's own records name it (observer.ts `resourceFor`: the instance's,
 * the activity's or the app id's app), never the request's words. A named
 * instance or activity the kernel can't place is refused too.
 */
function protectedTarget(rule: AccessRule, resource: PolicyResource, deps: DecideDeps): boolean {
  // OWNER_UPSTREAM_APPS: the owner agents and (IR-3) the Console, whose collected logs are the owner's;
  // a protected provider (owner 2026-12-02 §2, the same rule as its upstream): its windows and instances too.
  if (resource.appId && (OWNER_UPSTREAM_APPS.has(resource.appId) || deps.protectedProvider?.(resource.appId) === true)) return true;
  if (resource.instanceId !== undefined && !resource.appId) return true;
  return (rule.target === 'instance' || rule.target === 'activity' || rule.target === 'sidecar') && !resource.instanceId;
}

/**
 * D112 (b), P2: the levels a delegated principal (identify.ts: the consumer,
 * from a verified relay note; `via` `relay-delegation`) can match.
 */
async function matchDelegated(
  input: DecideInput, rule: AccessRule, deps: DecideDeps,
): Promise<{ granted: AccessReason | null; failure: AccessReason; facts?: RefusalFacts }> {
  const p = input.principal as InstancePrincipal;
  const refused = { granted: null, failure: 'not-delegable' as AccessReason };
  if (input.auth.via !== 'relay-delegation' || p.sidecar || !p.delegation) return refused;
  if (rule.allow.includes('owner') && rule.delegable === true && !NOT_DELEGABLE_TARGETS.has(rule.target)
    && !protectedTarget(rule, input.resource, deps) && deps.trustedProvider?.(p.delegation.provider) === true) {
    return { granted: 'delegated', failure: 'not-delegable' };
  }
  // The consumer's own declared and granted permissions, strict: what it could do directly anyway
  // (a rule without permissions: any verified app, the consumer included; its handler acts on the caller's own).
  if (rule.allow.includes('app-permission') && !protectedTarget(rule, input.resource, deps)) {
    const held = await checkPermissions(deps, p, rule.permissions ?? [], true);
    if (held.ok) return { granted: 'app-permission', failure: 'not-delegable' };
    return { granted: null, failure: 'missing-permission', ...(held.refused ? { facts: { ...held.refused, holder: 'caller' as const } } : {}) };
  }
  return refused;
}

/** D112 (a): the methods an MCP client uses (Streamable HTTP: POST, GET for the stream, DELETE to end a session). */
const GRANT_METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'DELETE']);

async function evaluate(input: DecideInput, deps: DecideDeps): Promise<DecideResult> {
  const { principal, resource, action: { rule } } = input;
  if (core.isSystemPrincipal(principal)) return allow('system');
  if (!rule) return deny('unclassified');
  if (rule.allow.length === 0) return deny('rule-denied');
  if (input.deployment === 'public' && input.transport === 'http' && rule.target === 'session') {
    return { outcome: 'needs-https', reason: 'https-required' };
  }
  if (rule.allow.includes('public')) return allow('public');

  // D85 A1: a remote owner is never a local owner. Absent systemId means local.
  if (core.isForeignPrincipal(principal as { systemId?: unknown })) return deny('foreign-system');

  const via = input.auth.via;
  const refusedAs: AccessReason = principal.kind === 'anonymous' ? 'unauthenticated' : 'wrong-principal';
  if (rule.credentials && !(via && rule.credentials.includes(via))) {
    return deny(refusedAs, refusedAs === 'wrong-principal' ? { credentials: rule.credentials } : undefined);
  }

  const matched = await matchLevel(input, rule, deps);
  let granted = matched.granted;
  // An owner agent's upstream (the Terminal's PTY, MCP and sessions, aurashelld's
  // MCP; H2, D89 B3/B6) and the Console's (IR-3: the owner's logs): the owner level only, or (D69) its user's own session host,
  // or (I.2 + D69) a member's own memberPermissions grant to a session host (its own
  // Terminal: memberHolds checked a named instance, sessionHostReachable checks it again).
  // A protected provider's upstream (owner §2): the same, plus its own instance and the user's own use of it.
  const ownerUpstream = !!resource.appId && OWNER_UPSTREAM_APPS.has(resource.appId);
  // D113: an app protected only because it ALSO provides an `access: grant` interface keeps the exact
  // addresses of its `open` interfaces open, as before (interfaceGrants.ts `openInterfaceAt`; absent: none).
  const openHere = !ownerUpstream && !!resource.appId && typeof resource.path === 'string'
    && deps.openInterface?.(resource.appId, resource.path) === true;
  if (rule.target === 'proxy-upstream' && resource.appId && granted !== 'owner'
    && (ownerUpstream || (deps.protectedProvider?.(resource.appId) === true && !openHere))) {
    if (ownSessionHost(principal, resource)) granted = 'own-session';
    else if (!ownerUpstream && ownProviderInstance(principal, resource)) granted = 'own-instance';
    else if (!(matched.member && (!ownerUpstream || SESSION_HOST_APPS.has(resource.appId)))) {
      // D112 (a): an app instance by its own token holding an interface grant for exactly this address;
      // D113 F8: or a forwarder's onward call for a caller it serves under a grant (identify.ts `relay-delegation`):
      // both grants must count (interfaceGrants.ts `chainGrantCheck`).
      const direct = principal.kind === 'instance' && !principal.sidecar && !principal.delegation && input.auth.via === 'instance-token';
      const chained = principal.kind === 'instance' && !principal.sidecar && !!principal.delegation && input.auth.via === 'relay-delegation';
      if ((direct || chained) && input.action.surface === 'api' && GRANT_METHODS.has(input.action.method) && deps.interfaceGrant) {
        const grant = await deps.interfaceGrant(input);
        if (grant) {
          // D69 (owner 2026-12-02 decision B: the Terminal's MCP is grantable): a session host's grant reaches only
          // the instances of the user the consumer acts for.
          if (!sessionHostReachable(principal, rule, resource, deps)) return deny('not-session-owner');
          return { outcome: 'allow', reason: 'interface-grant', grant };
        }
      }
      return deny(granted ? 'wrong-target' : matched.failure, granted ? undefined : matched.facts);
    }
  }
  // D113 F8: a forwarder's relay note reaches another app's upstream only as a grant chain (above), never an open one.
  if (rule.target === 'proxy-upstream' && via === 'relay-delegation') return deny('not-delegable');
  if (!granted) return deny(matched.failure, matched.facts);
  if (!sessionHostReachable(principal, rule, resource, deps)) return deny('not-session-owner');

  let reason: AccessReason = granted;
  const target = await targetPermissionsHeld(deps, rule, resource, input.strict);
  if (target.outcome !== 'allow') return target;
  if (target.reason === 'auto-granted') reason = 'auto-granted';

  if (rule.freshAuth && !input.auth.fresh) {
    const requireHttps = input.transport === 'http' && (await deps.freshAuthRequiresHttps?.() ?? false);
    return freshAuthPath(input.transport, requireHttps) === 'password'
      ? { outcome: 'needs-fresh-auth', reason: 'fresh-auth-required' }
      : { outcome: 'needs-operator', reason: 'operator-required' };
  }
  return allow(reason);
}

export function createDecide(deps: DecideDeps): Decide {
  return async (input) => {
    try {
      return await evaluate(input, deps);
    } catch {
      return deny('policy-error');
    }
  };
}

/** The live decision, on the shell's `Authorizer`. */
export const decide: Decide = (input) => createDecide({
  authorizer: core.getAuthServices().authorizer,
  interfaceGrant: (i) => interfaceGrantForInput(i),
  trustedProvider: (appId) => liveTrustedProvider(appId),
  protectedProvider: (appId) => liveProtectedProvider(appId),
  openInterface: (appId, path) => liveOpenInterface(appId, path),
  freshAuthRequiresHttps: () => freshAuthRequiresHttps(),
  instanceOwner: (id) => liveInstanceOwner(id),
  installationOf: (appId) => liveInstallationOf(appId),
})(input);

/**
 * D112 (b): a delegating provider is the trusted system copy of an owner-agent
 * app that offers delegation (a deputy, P2). D113: an owner agent whose MCP is
 * only `access: grant` (the Terminal, owner decision B) is no deputy, so a
 * note echoed by it never lends the consumer the owner-agent level (fail
 * closed on any error).
 */
export function liveTrustedProvider(appId: string): boolean {
  try {
    const m = core.getAppManager();
    return OWNER_AGENT_APPS.has(appId) && m.isTrustedSystemCopy(appId) === true
      && declaresDelegation(m.getManifest(appId) as Parameters<typeof declaresDelegation>[0]);
  } catch { return false; }
}

/**
 * Owner §2: whether an app is a protected provider, live. Fails closed: when
 * the app manager can't answer, the app is treated as protected (its upstream
 * then takes no bare app token; the owner and the user still reach it).
 */
export function liveProtectedProvider(appId: string): boolean {
  try { return protectedProvider(appId, core.getAppManager() as unknown as Parameters<typeof protectedProvider>[1]); } catch { return true; }
}

/** D113: `openInterfaceAt` live. Fails closed: when the app manager can't answer, no address is open. */
export function liveOpenInterface(appId: string, path: string): boolean {
  try { return openInterfaceAt(appId, path, core.getAppManager() as unknown as Parameters<typeof openInterfaceAt>[2]); } catch { return false; }
}

/** The live owner of an instance: null for an unknown one or an unclaimed pool member. */
export function liveInstanceOwner(instanceId: string): string | null {
  try {
    const inst = core.getAppManager().getInstance(instanceId) as { owner?: string; inPool?: boolean } | undefined;
    return inst && !inst.inPool && typeof inst.owner === 'string' ? inst.owner : null;
  } catch {
    return null;
  }
}

/** The live installation id of an app (App Host registry); null when it can't be read. */
export async function liveInstallationOf(appId: string): Promise<string | null> {
  try { return await core.getAppManager().installationIdOf(appId); } catch { return null; }
}
