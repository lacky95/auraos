import type {
  AccessPrincipal, AppInstance, AppManager, InstancePrincipal, OperatorPrincipal, Principal, UserPrincipal, UserRole,
} from '@aura/core';
import { RELAY_CLAIM_HEADER, isForeignPrincipal, isOwnerUserId } from '@aura/core';
// The file-only entry, as the CLI uses it: one subject rule on both sides.
import { operatorRequestSubject } from '@aura/core/setup-tickets';
import { localSystemId } from '@aura/core/system-identity';
import { isIP } from 'node:net';
import { loadAppHostServices, type AppHostServices } from '../../../server/app-host-auth.mjs';
import { gatewayClaimOf, ownerSsrClaimOf, ownerUiActs, ownerUiApp } from '../../../server/gateway-identity.mjs';
import { OWNER_AGENT_APPS as OWNER_AGENT_APP_IDS, OWNER_UPSTREAM_APPS as OWNER_UPSTREAM_APP_IDS, SESSION_HOST_APPS } from '../../../server/session-hosts.mjs';
import { declaresDelegation, resolveRelayNote, liveInterfaceGrantDeps, type InterfaceGrantDeps } from './interfaceGrants.ts';
import type { AccessTarget, AccessVia, VerifiedIdentity } from './types.ts';

/**
 * The instance a signed App Host gateway claim names (server/app-gateway.mjs).
 * Null when the request has no claim, `invalid` when it has one that doesn't
 * verify or whose instance is no longer that app. The only caller identity
 * here that is proved rather than asserted, and it never falls back.
 */
export function gatewayInstance(
  request: Request,
  mgr: Pick<AppManager, 'getInstance'>,
): AppInstance | 'invalid' | null {
  const claim = gatewayClaimOf(request);
  if (claim === null) return null;
  if (!claim || !claim.instanceId) return 'invalid';
  const inst = mgr.getInstance(claim.instanceId);
  return inst && inst.appId === claim.appId ? inst : 'invalid';
}

/** What `gatewayOwner` reads. Structural, so tests can fake it. */
export interface GatewayOwnerDeps {
  mgr: Pick<AppManager, 'getInstance' | 'isTrustedSystemCopy'>;
  services?: () => Promise<Pick<AppHostServices, 'registry' | 'sessionLive'> | null>;
}

const owners = new WeakMap<Request, Promise<UserPrincipal | null>>();

/** One owner check per request: the middleware and the route both ask. */
function cachedOwner(request: Request, resolve: () => Promise<UserPrincipal | null>): Promise<UserPrincipal | null> {
  let found = owners.get(request);
  if (!found) {
    found = resolve().catch(() => null);
    owners.set(request, found);
  }
  return found;
}

/**
 * Targets the owner's authority never reaches through an app, whatever the
 * rule says (C3: the one list, with who it binds and why):
 *
 *   session          the owner's login session and handoff: only the owner's
 *                    own login, never an app or agent acting for it
 *   client-session   a shell screen's client session: the desktop itself
 *   proxy-upstream   another app's upstream, which includes the Terminal (D23,
 *                    D29): not through a trusted UI (D45). A trusted owner
 *                    agent does reach it: the System Terminal's agents call
 *                    app MCPs through /api/proxy.
 *
 * OWNER_UI_EXCLUDED_TARGETS binds the owner acting through a trusted UI (the
 * gateway, gatewayCaller.ts, and the access gate, enforce.ts);
 * OWNER_AGENT_EXCLUDED_TARGETS binds a trusted owner agent (decide.ts).
 */
const OWNER_EXCLUDED_TARGETS: Readonly<Record<string, { agents: boolean }>> = {
  'session':        { agents: true },
  'client-session': { agents: true },
  'proxy-upstream': { agents: false },
};
export const OWNER_UI_EXCLUDED_TARGETS: ReadonlySet<AccessTarget> = new Set(Object.keys(OWNER_EXCLUDED_TARGETS) as AccessTarget[]);
export const OWNER_AGENT_EXCLUDED_TARGETS: ReadonlySet<AccessTarget> = new Set(
  (Object.keys(OWNER_EXCLUDED_TARGETS) as AccessTarget[]).filter((t) => OWNER_EXCLUDED_TARGETS[t]!.agents),
);

/**
 * D45: the owner acting through a trusted system UI, or null. The gateway
 * signs an `owner` claim only for such a UI; this checks it again against the
 * live state, so a claim minted a moment before any of it changed buys nothing:
 *
 *   - a verified claim for a live instance of that app (gatewayInstance)
 *   - its installed copy is the trusted system one (its active `system` copy:
 *     AppManager `isTrustedSystemCopy`), and the one scope decision
 *     (gateway-identity.mjs `ownerUiActs`) holds for the path called: an
 *     OWNER_UI_APPS entry that covers it, the claim's installation is that
 *     active `system` installation, and the owner's session is live
 *
 * The route manifest check (gatewayCaller.ts) and `authenticate()` (auth.ts)
 * both ask this, so no caller can skip the path scope.
 * The principal is the user, carrying the app it acts through. Cached per request.
 */
export function gatewayOwner(request: Request, deps: GatewayOwnerDeps): Promise<UserPrincipal | null> {
  return cachedOwner(request, async () => {
    const claim = gatewayClaimOf(request);
    if (!claim || !claim.owner || claim.owner.userId !== claim.userId) return null;
    const inst = gatewayInstance(request, deps.mgr);
    if (!inst || inst === 'invalid') return null;
    return ownerThrough(request, inst, { installationId: claim.installationId, ...claim.owner }, deps);
  });
}

/**
 * D45 for a trusted system UI's own server: the owner SSR claim the router
 * handed its page request (app-hosts.mjs `ownerSsrHeader`), sent back on a
 * GET or HEAD next to the instance token of the very instance it names.
 * `inst` is the running instance that token verified as; then the same
 * checks as `gatewayOwner`.
 * Anything else ignores the claim. Cached per request.
 */
function ssrOwner(
  request: Request, inst: Pick<AppInstance, 'appId' | 'instanceId'>, deps: GatewayOwnerDeps,
): Promise<UserPrincipal | null> {
  return cachedOwner(request, async () => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return null;
    const claim = ownerSsrClaimOf(request);
    if (!claim || claim.instanceId !== inst.instanceId || claim.appId !== inst.appId) return null;
    return ownerThrough(request, inst, { installationId: claim.installationId, ...claim.owner }, deps);
  });
}

/**
 * The owner through `inst`, if its `system` copy acts for that live owner
 * session on this path (D45). `ownerUiActs` checks the session is live and
 * its user's record has the `owner` role (I.2: never a member's).
 */
async function ownerThrough(
  request: Request, inst: Pick<AppInstance, 'appId' | 'instanceId'>,
  ref: { installationId: string; userId: string; sid: string }, deps: GatewayOwnerDeps,
): Promise<UserPrincipal | null> {
  if (!ownerUiApp(inst.appId)) return null;
  if (!deps.mgr.isTrustedSystemCopy(inst.appId)) return null;
  const svc = await (deps.services ?? loadAppHostServices)();
  if (!svc) return null;
  const path = new URL(request.url).pathname;
  if (!(await ownerUiActs({ appId: inst.appId, path, ...ref }, svc))) return null;
  return userPrincipal(ref.userId, ref.sid, 'owner', { appId: inst.appId, instanceId: inst.instanceId });
}

// ── the one principal resolver ──────────────────────────────────────────────

/**
 * Why a presented credential did not verify. `authenticate()` answers each
 * with its own 401; the access report counts it as `foreign-or-invalid`.
 */
export type CredentialRejection =
  | 'gateway-identity-invalid'
  | 'api-key-invalid'
  | 'unsupported-scheme'
  | 'credential-invalid'
  | 'instance-not-running'
  | 'operator-ticket-invalid'
  /** X-Aura-Authorization together with an Authorization that carries an AuraOS credential too. */
  | 'credential-ambiguous'
  /** D112 (P2): a relay note that doesn't verify, isn't in flight, or no longer matches a live grant. */
  | 'delegation-invalid';

/** Who a request can authenticate as: a core principal, or the host operator (`X-Aura-Operator`). */
export type CallerPrincipal = Principal | OperatorPrincipal;

export interface ResolvedPrincipal extends VerifiedIdentity {
  principal: CallerPrincipal;
  /** Set when a credential was presented and did not verify. The principal is then anonymous. */
  rejected?: { reason: CredentialRejection; instanceId?: string };
}

/** The live objects the resolver reads. A missing one makes what needs it `unverified`. */
export interface PrincipalDeps {
  mgr: (Pick<AppManager, 'getInstance' | 'getManifest' | 'isTrustedSystemCopy'> & {
    tokens: Pick<AppManager['tokens'], 'verify'> & Partial<Pick<AppManager['tokens'], 'hasNonce' | 'lifetimeId'>>;
  }) | null;
  apiKeys: { verify(key: string): Promise<{ id: string; name: string; scopes: string[] } | null> } | null;
  /**
   * The login token a request carries in its session cookie, and the live
   * password session of the enabled user it names, with that user's role
   * from the verified record (authSurface `sessionCookieToken` /
   * `userSessionOf`, the checks the desktop's sign-in uses; C2, C3). Null:
   * login is unavailable here.
   */
  login: {
    cookieToken(request: Request): string | null;
    userSession(token: string): Promise<{ sessionId: string; userId: string; role: UserRole } | null>;
  } | null;
  /** App Host services for the D45 owner check; loaded when absent. */
  ownerServices?: GatewayOwnerDeps['services'];
  /**
   * The host operator's one-time tickets (core `FileSetupTickets`, purpose
   * `operator`): `claim` uses one up, `peek` (the report) only looks. Absent:
   * an operator header is `unverified`.
   */
  operatorTickets?: {
    claim?(code: string, purpose: 'operator'): Promise<{ subject?: string } | null>;
    peek?(code: string, purpose: 'operator'): Promise<{ subject?: string } | null>;
  } | null;
  /**
   * D112: what a relay note a provider sends back is checked against
   * (interfaceGrants.ts `resolveRelayNote`). Absent: the running shell's.
   */
  relayNotes?: InterfaceGrantDeps;
}

/**
 * An App Host cookie session, verified where the cookie is read
 * (server/app-hosts.mjs `appSession`: signature, audience, installation and
 * a live owner session). Never the cookie itself.
 */
export interface AppHostSession {
  appId: string;
  instanceId?: string;
  userId: string;
  sid: string;
  /** The user's role, read from the record when the session was checked live; absent counts as `member`. */
  role?: UserRole;
}

const API_KEY_PREFIX = 'aura_k1_';
const LOGIN_SESSION_PREFIX = 'aura-sess1.';
const INSTANCE_TOKEN_PREFIX = 'aura1.';

const ANONYMOUS = Object.freeze({ kind: 'anonymous', verification: 'unverified' }) as Principal;

const seen = (principal: CallerPrincipal, via: AccessVia): ResolvedPrincipal => ({ principal, via });
const rejected = (reason: CredentialRejection, instanceId?: string): ResolvedPrincipal => ({
  principal: ANONYMOUS, via: 'foreign-or-invalid', rejected: { reason, ...(instanceId ? { instanceId } : {}) },
});
const unverified = (): ResolvedPrincipal => seen(ANONYMOUS, 'unverified');

/**
 * The canonical header a caller presents its AuraOS credential in. With it,
 * `Authorization` is the called app's own credential: never read as the
 * caller's, forwarded unchanged (server/shell-credentials.mjs, which never
 * forwards this one).
 */
export const AURA_AUTHORIZATION_HEADER = 'x-aura-authorization';

/** An AuraOS credential readable in a header value, in any scheme; not one encoded in it, such as Basic (server/shell-credentials.mjs strips the same). */
const AURA_CREDENTIAL = /(?:^|[\s,="'])(?:aura1\.|aura_k1_|aura-sess1\.|aura-admin1\.)/i;
const bearerOf = (header: string): string => /^Bearer\s+(\S+)\s*$/i.exec(header)?.[1] ?? '';

/**
 * The AuraOS credential a request presents: `X-Aura-Authorization`, else a
 * legacy `Authorization`. `ambiguous` when X-Aura-Authorization comes with an
 * `Authorization` that carries an AuraOS credential too: refused, never
 * guessed. A repeated header arrives joined (`a, b`) and is no bearer.
 */
function auraCredential(request: Request): { token: string | null; ambiguous?: true } {
  const namespaced = request.headers.get(AURA_AUTHORIZATION_HEADER);
  const header = request.headers.get('authorization');
  if (namespaced === null) return { token: header === null || header.trim() === '' ? null : bearerOf(header) };
  if (header !== null && AURA_CREDENTIAL.test(header)) return { token: '', ambiguous: true };
  return { token: bearerOf(namespaced) };
}

/** The caller's bearer token (`auraCredential`); '' for a header of another shape or an ambiguous pair, null without one. */
export function bearerToken(request: Request): string | null {
  return auraCredential(request).token;
}

/**
 * The Aura a verified principal belongs to (D47): always this one in the
 * alpha, read rather than assumed. Left out if the identity is unreadable.
 */
export function systemOf(): { systemId?: string } {
  try { return { systemId: localSystemId() }; } catch { return {}; }
}

/**
 * The one "is this the owner" test for a handler (I.2 audit, D85 A1): the
 * host operator, or a LOCAL user whose record role is `owner`. A principal
 * of another Aura is never the owner, whatever its role; a member never is.
 * An app instance is not: a trusted owner agent (D29) is decided by the
 * access policy (decide.ts), never assumed by a handler.
 */
export function isOwnerPrincipal(p: { kind: string; role?: unknown; systemId?: unknown } | null | undefined): boolean {
  if (!p) return false;
  if (p.kind === 'operator') return true;
  return p.kind === 'user' && p.role === 'owner' && !isForeignPrincipal(p);
}

/**
 * A verified user. The role is the record's (C2), read by the same lookup
 * that checked `disabled`; anything but `owner` is `member` (fail closed).
 */
function userPrincipal(userId: string, sessionId: string, role: UserRole | undefined, through?: UserPrincipal['through']): UserPrincipal {
  return {
    kind: 'user', userId, role: role === 'owner' ? 'owner' : 'member', sessionId, verification: 'verified',
    ...systemOf(), ...(through ? { through } : {}),
  };
}

/**
 * An instance token's claims. An unknown nonce is refused before the MAC, so
 * a stray token can't create the key file.
 */
function instanceTokenClaims(token: string, tokens: NonNullable<PrincipalDeps['mgr']>['tokens']) {
  if (tokens.hasNonce) {
    let p: { i?: unknown; s?: unknown };
    try { p = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf-8')) as typeof p; } catch { return null; }
    if (typeof p.i !== 'string' || (p.s !== undefined && typeof p.s !== 'string')) return null;
    if (!tokens.hasNonce(p.i, p.s as string | undefined)) return null;
  }
  return tokens.verify(token);
}

function instancePrincipal(
  inst: Pick<AppInstance, 'appId' | 'instanceId'> & { owner?: string },
  extra: { sidecar?: string; userId?: string; lifetime?: string | null },
): InstancePrincipal {
  return {
    kind: 'instance', appId: inst.appId, instanceId: inst.instanceId,
    ...(extra.sidecar ? { sidecar: extra.sidecar } : {}),
    ...(extra.userId ? { userId: extra.userId } : {}),
    // D85 A9: this spawn of the instance (a reused id is a new lifetime).
    ...(extra.lifetime ? { lifetime: extra.lifetime } : {}),
    verification: 'verified',
    ...systemOf(),
  };
}

const lifetimeOf = (deps: PrincipalDeps, instanceId: string): string | null => {
  try { return deps.mgr?.tokens.lifetimeId?.(instanceId) ?? null; } catch { return null; }
};

async function resolveGateway(request: Request, deps: PrincipalDeps): Promise<ResolvedPrincipal> {
  const mgr = deps.mgr;
  if (!mgr) return unverified();
  const inst = gatewayInstance(request, mgr);
  if (!inst || inst === 'invalid') return rejected('gateway-identity-invalid');
  const owner = await gatewayOwner(request, { mgr, services: deps.ownerServices });
  if (owner) return seen(owner, 'gateway');
  // The app acts for the user whose App Host session the gateway checked (a
  // claim with `sid`); a claim without one (the runtime script) names nobody.
  const claim = gatewayClaimOf(request);
  const userId = claim && claim.sid && typeof claim.userId === 'string' ? claim.userId : undefined;
  return seen(instancePrincipal(inst, { ...(userId ? { userId } : {}), lifetime: lifetimeOf(deps, inst.instanceId) }), 'gateway');
}

async function resolveBearer(token: string, deps: PrincipalDeps): Promise<ResolvedPrincipal> {
  if (token === '') return rejected('unsupported-scheme');
  if (token.startsWith(API_KEY_PREFIX)) {
    if (!deps.apiKeys) return unverified();
    const rec = await deps.apiKeys.verify(token);
    if (!rec) return rejected('api-key-invalid');
    return seen({ kind: 'apiKey', keyId: rec.id, name: rec.name, scopes: [...rec.scopes], verification: 'verified' }, 'api-key');
  }
  if (token.startsWith(LOGIN_SESSION_PREFIX)) {
    if (!deps.login) return unverified();
    const s = await deps.login.userSession(token);
    return s ? seen(userPrincipal(s.userId, s.sessionId, s.role), 'login-session') : rejected('credential-invalid');
  }
  if (!token.startsWith(INSTANCE_TOKEN_PREFIX)) return rejected('credential-invalid');
  if (!deps.mgr) return unverified();
  const claims = instanceTokenClaims(token, deps.mgr.tokens);
  if (!claims) return rejected('credential-invalid');
  const inst = deps.mgr.getInstance(claims.instanceId) as (AppInstance & { owner?: string }) | undefined;
  if (!inst) return rejected('instance-not-running', claims.instanceId);
  // The `u` claim, else the instance's server-side owner (a token minted
  // before the claim, or when a pool member was claimed).
  return seen(instancePrincipal(inst, { sidecar: claims.sidecar, userId: claims.userId ?? inst.owner, lifetime: lifetimeOf(deps, inst.instanceId) }), 'instance-token');
}

/** The header the host CLI sends its one-time operator code in (aura-cli `resolveIdentity`). */
export const OPERATOR_HEADER = 'x-aura-operator';
const OPERATOR: OperatorPrincipal = Object.freeze({ kind: 'operator', verification: 'verified' });
const operatorClaims = new WeakMap<Request, Promise<ResolvedPrincipal>>();

/**
 * The host operator (plan 5.8: `aura` through `docker exec` into the master):
 * a one-time ticket only a process that can write the master's secrets
 * directory can create, bound to this request's method and path. The claim
 * uses it up, so it is made once per request and shared by the gate, the
 * report and the route. The report only peeks, unless the claim was made.
 */
function resolveOperator(request: Request, code: string, deps: PrincipalDeps): Promise<ResolvedPrincipal> {
  const claimed = operatorClaims.get(request);
  if (claimed) return claimed;
  const tickets = deps.operatorTickets;
  const subject = operatorRequestSubject(request.method, new URL(request.url).pathname);
  const check = async (find: ((code: string, purpose: 'operator') => Promise<{ subject?: string } | null>) | undefined) => {
    if (!find) return unverified();
    const ticket = await find.call(tickets, code, 'operator');
    return ticket?.subject === subject ? seen(OPERATOR, 'operator-ticket') : rejected('operator-ticket-invalid');
  };
  if (!tickets?.claim) return check(tickets?.peek);
  const result = check(tickets.claim).catch(() => unverified());
  operatorClaims.set(request, result);
  return result;
}

/**
 * D112 (P2): a call that carries a relay note (`x-aura-relay`): a provider's
 * onward OS call, sending back the note of the relayed call it serves. Only
 * with its own instance token (never a sidecar's, a gateway call or any other
 * credential), and only a note `resolveRelayNote` verifies: genuine (the
 * instance's per-start key), in flight for THIS instance, bound to the same
 * caller, installations and operation, its grant still live. Then:
 *   owner-level note  the provider itself, `relayedFor: 'owner'`
 *   grant note        the CONSUMER, with `delegation`, via `relay-delegation`
 * Anything else is a 401 (`delegation-invalid`), never the provider's own rights.
 */
async function resolveNoted(request: Request, token: string | null, note: string, deps: PrincipalDeps): Promise<ResolvedPrincipal> {
  if (gatewayClaimOf(request) !== null || token === null || !token.startsWith(INSTANCE_TOKEN_PREFIX)) return rejected('delegation-invalid');
  const r = await resolveBearer(token, deps);
  if (r.rejected || r.via !== 'instance-token' || r.principal.kind !== 'instance' || r.principal.sidecar) {
    return r.rejected ? r : rejected('delegation-invalid');
  }
  let found: Awaited<ReturnType<typeof resolveRelayNote>> = null;
  try { found = await resolveRelayNote(note, r.principal, deps.relayNotes ?? liveInterfaceGrantDeps()); } catch { found = null; }
  if (!found) return rejected('delegation-invalid', r.principal.instanceId);
  if (found.kind === 'owner') return { ...r, relayedFor: 'owner' };
  const lifetime = lifetimeOf(deps, found.principal.instanceId);
  return seen({ ...found.principal, ...(lifetime ? { lifetime } : {}), ...systemOf() }, 'relay-delegation');
}

/**
 * THE principal resolver (D36): `authenticate()` and the access observer both
 * ask it, for Astro routes and for the plain servers' surfaces alike.
 *
 *   App Host cookie session (verified by app-hosts.mjs) → user, through that app
 *   signed gateway claim     → user through a trusted system UI (D45); else the
 *                              instance, acting for the claim's session user
 *   Bearer aura1.…           → instance, acting for its `u` claim or owner;
 *     + owner SSR claim        user through that trusted system UI (D45, `ssrOwner`)
 *     + relay note (D112)      the provider for an owner-level caller, or the
 *                              consumer it acts for under a grant (`resolveNoted`)
 *   relay note otherwise     → rejected
 *   Bearer aura_k1_…         → apiKey
 *   Bearer aura-sess1.…      → user (a live password session of an enabled user; role from the record)
 *   any other Authorization  → rejected
 * The bearer is X-Aura-Authorization's when present (then Authorization is the
 * called app's and never read here), else Authorization's (legacy); both
 * carrying an AuraOS credential → rejected (`credential-ambiguous`).
 *   X-Aura-Operator: <code>  → operator (the host CLI's one-time ticket for this request)
 *   login cookie             → user; expired, revoked or unreadable → anonymous
 *   nothing                  → anonymous
 *
 * A bearer always wins over the cookie. Hints are not identity and stay out.
 * The result is the verified principal only, never a credential.
 */
// @security-control inv.identity-by-token
export async function resolvePrincipal(
  request: Request, deps: PrincipalDeps, opts: { appHost?: AppHostSession | null } = {},
): Promise<ResolvedPrincipal> {
  if (opts.appHost) {
    const { appId, instanceId, userId, sid, role } = opts.appHost;
    return seen(userPrincipal(userId, sid, role, { appId, ...(instanceId ? { instanceId } : {}) }), 'app-host');
  }
  const { token, ambiguous } = auraCredential(request);
  if (ambiguous) return rejected('credential-ambiguous');
  const note = request.headers.get(RELAY_CLAIM_HEADER);
  if (note !== null) return resolveNoted(request, token, note, deps);
  if (gatewayClaimOf(request) !== null) return resolveGateway(request, deps);
  if (token !== null) {
    const r = await resolveBearer(token, deps);
    // A trusted system UI's server reading for the owner (D45, `ssrOwner`): never a sidecar's token.
    if (r.principal.kind !== 'instance' || r.principal.sidecar || !deps.mgr) return r;
    const owner = await ssrOwner(request, r.principal, { mgr: deps.mgr, services: deps.ownerServices });
    return owner ? seen(owner, r.via) : r;
  }
  const operatorCode = request.headers.get(OPERATOR_HEADER);
  if (operatorCode !== null) return resolveOperator(request, operatorCode, deps);

  const cookie = deps.login?.cookieToken(request) ?? null;
  if (cookie === null) return seen(ANONYMOUS, 'none');
  // A cookie is not a presented credential: an expired, revoked or
  // unreadable session is anonymous, never a 401 or an error.
  try {
    const s = await deps.login!.userSession(cookie);
    return s ? seen(userPrincipal(s.userId, s.sessionId, s.role), 'login-session') : seen(ANONYMOUS, 'foreign-or-invalid');
  } catch {
    return unverified();
  }
}

// ── what a verified principal speaks for ────────────────────────────────────

/**
 * The app instance a caller is, when it is one: an instance (by token or
 * gateway claim), or a user acting through an app instance (D45, App Hosts),
 * judged as that instance. Null for the owner's own login, the operator, API keys
 * and anonymous callers. The routes that name their caller app (KV, data,
 * interfaces) and the `app-callers` guard ask this; it never reads a hint.
 */
export function actingInstance(p: AccessPrincipal): InstancePrincipal | null {
  if (p.kind === 'instance') return p;
  if (p.kind === 'user' && p.through?.instanceId) {
    return { kind: 'instance', appId: p.through.appId, instanceId: p.through.instanceId, verification: 'verified' };
  }
  return null;
}

/**
 * The apps whose `system` copy acts for the owner (D29):
 *   com.aura.terminal    the System Terminal, a trusted terminal: the owner's
 *                        shell, `aura` CLI and coding agents
 *   com.aura.aurashelld  the owner's shell-control MCP, which those agents
 *                        drive (it reached the OS as `system` without a token
 *                        before Phase 3). Its MCP answers only calls the shell
 *                        relays (src/mcp/serve.ts), and the shell relays an
 *                        app's call to it only for the System Terminal
 *                        (decide.ts, H2, H3), or for an app holding an
 *                        interface grant for its MCP (D112, decide.ts (a)).
 *                        It offers that MCP for delegation, so it is a deputy:
 *                        owner agent only on an owner-level note (P2).
 *
 * Their upstreams take the `owner` level only (decide.ts, H2, D89 B6): no
 * other app instance reaches them through /api/proxy, whatever its token.
 */
export const OWNER_AGENT_APPS: ReadonlySet<string> = OWNER_AGENT_APP_IDS;

/**
 * The upstreams only the `owner` level reaches (decide.ts) and the shell
 * relay-signs (relay.ts): the owner agents' and the Console's (IR-3: the
 * console output of the owner's shell and app iframes). Membership gives an
 * app no authority as a caller; that is OWNER_AGENT_APPS.
 */
export const OWNER_UPSTREAM_APPS: ReadonlySet<string> = OWNER_UPSTREAM_APP_IDS;

/** D69 (stream T): the session host apps, one list (server/terminal-embed.mjs). */
export { SESSION_HOST_APPS };

/**
 * D29: the owner and trusted terminals have full control. A trusted owner
 * agent is an instance of the trusted system copy of an OWNER_AGENT_APPS
 * app (its active `system` copy: AppManager `isTrustedSystemCopy`), calling
 * with its own instance token
 * (never one of its sidecars). A gateway call is judged as the app's page,
 * by its instance rules only (gatewayCaller.ts never asks this).
 *
 * C4 (I.2): and only the OWNER's instance. Its server-side `owner` (and the
 * user it acts for, when the token names one) must be the owner account,
 * which is always `default` (D47 rule 2), is created only by setup and can't
 * be disabled (ValkeyUserStore `setDisabled`). An unclaimed pool member has
 * no owner and is never trusted; a member's System Terminal is an ordinary
 * instance acting for that member.
 *
 * D112 P2 (fail-closed deputy mode, updates D29): an app whose `provides[]`
 * offers an interface for delegation (aurashelld first; generic, by its
 * manifest, never by id) acts for other principals, so its bare token is no
 * owner agent: only a call carrying a verified owner-level relay note
 * (`relayedForOwner`, identify.ts `resolveNoted`) is. Its own lifecycle and
 * service calls run as an ordinary app, on the permissions it declares.
 *
 * A transitional alpha system delegation (D131): listed in the registry, never widened.
 */
// @security-control inv.delegation.owner-agent
export function isTrustedOwnerAgent(
  p: InstancePrincipal,
  mgr: (Pick<AppManager, 'isTrustedSystemCopy' | 'getInstance'> & { getManifest?: AppManager['getManifest'] }) | null,
  opts: { relayedForOwner?: boolean } = {},
): boolean {
  if (!OWNER_AGENT_APPS.has(p.appId) || p.sidecar || p.delegation || !mgr) return false;
  if (mgr.isTrustedSystemCopy(p.appId) !== true) return false;
  if (!opts.relayedForOwner && deputy(p.appId, mgr)) return false;
  const inst = mgr.getInstance(p.instanceId) as (AppInstance & { owner?: string; inPool?: boolean }) | undefined;
  if (!inst || inst.appId !== p.appId || inst.inPool || !isOwnerUserId(inst.owner)) return false;
  return p.userId === undefined || isOwnerUserId(p.userId);
}

/**
 * P2: whether an app offers delegation (then its bare token is no owner
 * agent). A manifest that can't be read counts as offering it (fail closed);
 * a manager without a manifest reader (a structural fake) reads none.
 */
function deputy(appId: string, mgr: { getManifest?: AppManager['getManifest'] }): boolean {
  if (!mgr.getManifest) return false;
  try { return declaresDelegation(mgr.getManifest(appId) as Parameters<typeof declaresDelegation>[0]); } catch { return true; }
}

// ── peer addresses: report-only (D89 B7), never identity (D28 removed, B6) ──

export const normalizePeer = (addr: string | null | undefined): string | null => {
  const a = String(addr ?? '').trim().toLowerCase().replace(/^::ffff:/, '');
  return isIP(a) ? a : null;
};
